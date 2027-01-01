/**
 * The erased user's mailing footprint, scrubbed inside the erasure
 * transaction: newsletter rows are deleted, the address's pseudonymous newsletter
 * consent is withdrawn (kept as audit evidence like account consent), queued email
 * is dead-lettered and redacted, and every stored copy of the address is replaced
 * or removed, the stored headers included. `EmailSuppression` is kept so the
 * address stays unmailable.
 *
 * Their sent mail keeps its type, status, times and provider id, and their delivery events keep
 * the event type, the provider's ids and times and a bounce's class: enough for deliverability
 * counts and for support to trace a message, with no address or content.
 */

import { forgetMovedAddressTx } from "@/lib/auth/company-address-record";
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import { equalsIgnoringCase } from "@/lib/db/like-literal";
import { batchMessagesSchema } from "@/lib/email/batch-payload";
import { REDACTED_ERASED_BODY } from "@/lib/email/classify";
import { RECIPIENT_ERASED_REFUSAL } from "@/lib/email/delivery-policy";
import { ERASED_RECIPIENT_PREFIX } from "@/lib/email/erased-recipient";
import { lockPersonsMail } from "@/lib/email/queue-lock";
import { normaliseEmail } from "@/lib/email/suppression";
import {
  lockNewsletterRows,
  withdrawNewsletterSubjects,
} from "@/lib/newsletter/consent-link";
import { UNSETTLED } from "@/lib/retry/provider-window";

/** The provider may already hold the batch's key, so its other recipients need an operator. */
export const ERASED_BATCH_REVIEW = "review:erased_recipient";

type MailTx = Pick<
  Tx,
  | "newsletterMailingListMember"
  | "invitation"
  | "emailOutbox"
  | "emailBatchOutbox"
  | "consentArtifact"
  | "$executeRaw"
  | "$queryRaw"
>;

export interface MailFootprintScrub {
  newsletterDeleted: number;
  newsletterConsentWithdrawn: number;
  emailsDeadLettered: number;
  recipientsReplaced: number;
  entityRefsReplaced: number;
  replyTosCleared: number;
  deliveryEventsScrubbed: number;
  batchesNarrowed: number;
  batchesDeadLettered: number;
  settledBatchesScrubbed: number;
}

/** A stable, non-identifying stand-in for an erased address. */
export function erasedRecipientMarker(email: string): string {
  const digest = createHash("sha256")
    .update(normaliseEmail(email))
    .digest("hex");
  return `${ERASED_RECIPIENT_PREFIX}${digest.slice(0, 16)}`;
}

async function endNewsletter(
  tx: MailTx,
  { userId, email }: { userId: string; email: string },
) {
  const rows = { OR: [{ userId }, { email: equalsIgnoringCase(email) }] };
  const now = new Date();
  const subjects = await lockNewsletterRows(tx, rows, now);
  const { count } = await tx.newsletterMailingListMember.deleteMany({
    where: rows,
  });
  const consentWithdrawn = await withdrawNewsletterSubjects(tx, {
    email,
    subjectIds: subjects.map((row) => row.consentSubjectId),
    now,
  });
  return { deleted: count, consentWithdrawn };
}

export async function scrubMailFootprintTx(
  tx: MailTx,
  input: {
    userId: string;
    email: string;
    /** Leaves a subscription the person confirmed apart from the account. */
    keepNewsletter?: boolean;
  },
): Promise<MailFootprintScrub> {
  await forgetMovedAddressTx(tx, input.userId);
  const email = normaliseEmail(input.email);
  const sameAddress = equalsIgnoringCase(email);
  const theirs = {
    OR: [
      { deliveryUserId: input.userId },
      { recipient: sameAddress },
      // Direct mail about the account, some of it sent to an address it has left or never took.
      { deliveryUserId: null, entityRef: `user:${input.userId}` },
    ],
  };

  const newsletter = input.keepNewsletter
    ? { deleted: 0, consentWithdrawn: 0 }
    : await endNewsletter(tx, { userId: input.userId, email });
  // Every row the statements below write, taken in the order a sending stop takes them.
  await lockPersonsMail(tx, { userId: input.userId, email });
  // Read before the recipients below are replaced: the provider ids lead to their delivery events.
  const sent = await tx.emailOutbox.findMany({
    where: { ...theirs, resendId: { not: null } },
    select: { resendId: true },
  });
  const emails = await tx.emailOutbox.updateMany({
    where: { status: UNSETTLED, ...theirs },
    data: {
      status: "DEAD_LETTER",
      lastError: RECIPIENT_ERASED_REFUSAL,
      subject: REDACTED_ERASED_BODY,
      htmlBody: REDACTED_ERASED_BODY,
      textBody: null,
      headers: Prisma.DbNull,
    },
  });
  // Every row, settled ones included; the relay and the replay refuse the marker.
  const marker = erasedRecipientMarker(email);
  const recipients = await tx.emailOutbox.updateMany({
    where: theirs,
    data: {
      recipient: marker,
      subject: REDACTED_ERASED_BODY,
      htmlBody: REDACTED_ERASED_BODY,
      textBody: null,
      headers: Prisma.DbNull,
    },
  });
  // An open invitation has nobody left to accept it; the others stay as the organisation's record.
  await tx.invitation.updateMany({
    where: { status: "PENDING", email: sameAddress },
    data: { status: "CANCELED", email: marker },
  });
  await tx.invitation.updateMany({
    where: { OR: [{ userId: input.userId }, { email: sameAddress }] },
    data: { email: marker },
  });
  // Newsletter and contact-form mail is anchored on the address itself, and its
  // body is about the person, so it is redacted too; a queued one has nothing left to send.
  const anchored = {
    OR: ["newsletter", "contact"].map((kind) => ({
      entityRef: equalsIgnoringCase(`${kind}:${email}`),
    })),
  };
  const contact = await tx.emailOutbox.updateMany({
    where: { status: UNSETTLED, ...anchored },
    data: { status: "DEAD_LETTER", lastError: RECIPIENT_ERASED_REFUSAL },
  });
  const entityRefs = await tx.emailOutbox.updateMany({
    where: anchored,
    data: {
      entityRef: marker,
      subject: REDACTED_ERASED_BODY,
      htmlBody: REDACTED_ERASED_BODY,
      textBody: null,
      headers: Prisma.DbNull,
    },
  });
  // A contact form replies to the visitor.
  const replyTos = await tx.emailOutbox.updateMany({
    where: { replyTo: sameAddress },
    data: { replyTo: null },
  });
  const deliveryEvents = await scrubDeliveryEventsTx(tx, {
    email,
    resendIds: sent.flatMap(({ resendId }) => (resendId ? [resendId] : [])),
    marker,
  });
  const batches = await scrubBatches(tx, email);
  return {
    newsletterDeleted: newsletter.deleted,
    newsletterConsentWithdrawn: newsletter.consentWithdrawn,
    emailsDeadLettered: emails.count + contact.count,
    recipientsReplaced: recipients.count,
    entityRefsReplaced: entityRefs.count,
    replyTosCleared: replyTos.count,
    deliveryEventsScrubbed: deliveryEvents,
    ...batches,
  };
}

/**
 * Rewrites the delivery events sent to `email` or about the given messages: the recipient becomes
 * the marker and the provider's payload keeps only its event type, ids, times and bounce class.
 */
export function scrubDeliveryEventsTx(
  tx: Pick<Tx, "$executeRaw">,
  target: { email: string | null; resendIds: string[]; marker: string },
): Promise<number> {
  const byAddress = target.email
    ? Prisma.sql`"recipient" = ${target.email} OR`
    : Prisma.empty;
  return tx.$executeRaw`
    UPDATE "EmailEvent" SET
      "recipient" = ${target.marker},
      "payload" = jsonb_strip_nulls(jsonb_build_object(
        'type', "payload"->'type',
        'created_at', "payload"->'created_at',
        'data', jsonb_strip_nulls(jsonb_build_object(
          'email_id', "payload"->'data'->'email_id',
          'created_at', "payload"->'data'->'created_at',
          'bounce', CASE WHEN "payload"->'data'->'bounce' IS NOT NULL THEN
            jsonb_strip_nulls(jsonb_build_object(
              'type', "payload"->'data'->'bounce'->'type',
              'subType', "payload"->'data'->'bounce'->'subType'))
          END))))
    WHERE ${byAddress} "resendId" = ANY(${target.resendIds}::text[])`;
}

/**
 * Drops the address from every batch that holds it. A queued batch the
 * provider has never seen keeps sending to the rest; a queued one it may have
 * seen is dead-lettered for review, because a narrowed payload cannot reuse
 * the stored key. A settled batch is never replayed, so it just loses them.
 */
async function scrubBatches(
  tx: MailTx,
  email: string,
): Promise<
  Pick<
    MailFootprintScrub,
    "batchesNarrowed" | "batchesDeadLettered" | "settledBatchesScrubbed"
  >
> {
  // Batch addresses come from `NewsletterMailingListMember.email`, which is stored normalised.
  const rows = await tx.emailBatchOutbox.findMany({
    where: { payload: { array_contains: [{ to: email }] } },
    select: { id: true, status: true, payload: true, firstAttemptAt: true },
    orderBy: { id: "asc" },
  });
  const counts = {
    batchesNarrowed: 0,
    batchesDeadLettered: 0,
    settledBatchesScrubbed: 0,
  };
  for (const row of rows) {
    // An unparseable payload is dead-lettered by the relay without a send.
    const parsed = batchMessagesSchema.safeParse(row.payload);
    if (!parsed.success) continue;
    const payload = parsed.data.filter((m) => normaliseEmail(m.to) !== email);
    if (payload.length === parsed.data.length) continue;

    if (row.status === "SENT" || row.status === "DEAD_LETTER") {
      const scrubbed = await tx.emailBatchOutbox.updateMany({
        where: { id: row.id, status: row.status },
        data: { payload },
      });
      counts.settledBatchesScrubbed += scrubbed.count;
      continue;
    }
    if (!row.firstAttemptAt && payload.length > 0) {
      const narrowed = await tx.emailBatchOutbox.updateMany({
        where: { id: row.id, status: UNSETTLED, firstAttemptAt: null },
        data: { payload },
      });
      if (narrowed.count > 0) {
        counts.batchesNarrowed += 1;
        continue;
      }
    }
    const dead = await tx.emailBatchOutbox.updateMany({
      where: { id: row.id, status: UNSETTLED },
      data: {
        status: "DEAD_LETTER",
        lastError:
          payload.length === 0 ? RECIPIENT_ERASED_REFUSAL : ERASED_BATCH_REVIEW,
        payload,
      },
    });
    counts.batchesDeadLettered += dead.count;
  }
  return counts;
}
