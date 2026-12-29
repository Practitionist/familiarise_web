/**
 * The service emails of an erasure: one when the person files a request, one when they take it back,
 * one when it completes. None is gated by preferences or carries an unsubscribe header. The completion notice goes to
 * the address read before the scrub and is scrubbed like the rest of the person's mail once sent.
 */
import {
  stage,
  type RenderedEmail,
  type StagedEmail,
} from "@/lib/email/deliver";
import { REDACTED_ERASED_BODY } from "@/lib/email/classify";
import { EMAIL_BUDGET_MS, SENDERS, supportEmail } from "@/lib/email/config";
import type { RunReport } from "@/lib/email/send-report";
import { attemptStaged } from "@/lib/email/send-to-recipients";
import {
  ERASED_RECIPIENT_PREFIX,
  isErasedRecipient,
} from "@/lib/email/erased-recipient";
import type { Prisma } from "@prisma/client";
import type { Db, PrismaLike, Tx } from "@/lib/prisma";
import { OUTBOX_PARKED } from "@/lib/outbox/status";
import { erasedRecipientMarker, scrubDeliveryEventsTx } from "./mail-footprint";

export const ERASURE_RECEIVED_EMAIL = "ERASURE_REQUEST_RECEIVED";
export const ERASURE_WITHDRAWN_EMAIL = "ERASURE_REQUEST_WITHDRAWN";
export const ERASURE_COMPLETED_EMAIL = "ERASURE_COMPLETED";

type NoticeTx = Pick<Tx, "emailOutbox" | "emailSuppression">;

/** A notice staged in a transaction, sent by `sendNotice` after it commits. */
export interface StagedNotice {
  staged: StagedEmail | null;
  message: RenderedEmail;
  emailType: string;
}

function notice(to: string, subject: string, lines: string[]): RenderedEmail {
  return {
    from: SENDERS.dpdp,
    to,
    subject,
    text: lines.join("\n\n"),
    html: lines.map((line) => `<p>${line}</p>`).join(""),
  };
}

type OwnRequest = { id: string; userId: string; email: string };

/** A required notice to the account's own address. */
async function stageAccountNoticeTx(
  tx: NoticeTx,
  request: OwnRequest,
  emailType: string,
  message: RenderedEmail,
): Promise<StagedNotice> {
  message.deliveryPolicy = { userId: request.userId, category: null };
  const staged = await stage(message, emailType, {
    tx,
    entityRef: `erasure:${request.id}`,
  });
  return { staged, message, emailType };
}

/** In the transaction that files the request. */
export function stageReceivedNoticeTx(
  tx: NoticeTx,
  request: OwnRequest,
): Promise<StagedNotice> {
  return stageAccountNoticeTx(
    tx,
    request,
    ERASURE_RECEIVED_EMAIL,
    notice(
      request.email,
      "We have received your request to erase your account",
      [
        "We have received your request to erase your Familiarise account and the personal data it holds.",
        "Until we start, you can change your mind: open Settings, then Account, and choose Keep my account.",
        "We will process it and email this address once more when the erasure is complete.",
        `If you did not ask for this, write to ${supportEmail()} straight away.`,
      ],
    ),
  );
}

/** In the transaction that withdraws the request. */
export function stageWithdrawnNoticeTx(
  tx: NoticeTx,
  request: OwnRequest,
): Promise<StagedNotice> {
  return stageAccountNoticeTx(
    tx,
    request,
    ERASURE_WITHDRAWN_EMAIL,
    notice(request.email, "Your account stays open", [
      "You took back your request to erase your Familiarise account, so we will not erase it. Nothing was deleted, and you can book again.",
      "You can still delete your account at any time in Settings, under Account.",
      `If you did not do this, write to ${supportEmail()} straight away.`,
    ]),
  );
}

/** In the scrub's transaction: the address the completion notice goes to, read before the scrub. */
export async function noteNoticeAddressTx(
  tx: Pick<Tx, "erasureRequest">,
  requestId: string,
  email: string,
): Promise<void> {
  await tx.erasureRequest.updateMany({
    where: { id: requestId },
    data: { noticeEmail: email },
  });
}

/** In the transaction that completes the request. A notice that will never send keeps no address. */
export async function stageCompletionNoticeTx(
  tx: NoticeTx,
  requestId: string,
  email: string,
): Promise<StagedNotice> {
  const message = notice(email, "Your account has been erased", [
    "Your Familiarise account has been erased. Your profile, your files, your messages and the text of your reviews are gone, and so are the copies our processors held.",
    "We keep what the law makes us keep, such as payment and tax records, and the star ratings you gave, under a pseudonym that no longer leads to you.",
    "This is the last email we will send to this address.",
  ]);
  const staged = await stage(message, ERASURE_COMPLETED_EMAIL, {
    tx,
    entityRef: `erasure:${requestId}`,
  });
  if (staged && (staged.held || staged.suppressed)) {
    await tx.emailOutbox.updateMany({
      where: { id: staged.id },
      data: redactedNotice(email),
    });
  }
  return { staged, message, emailType: ERASURE_COMPLETED_EMAIL };
}

function redactedNotice(recipient: string) {
  return {
    recipient: isErasedRecipient(recipient)
      ? recipient
      : erasedRecipientMarker(recipient),
    subject: REDACTED_ERASED_BODY,
    htmlBody: REDACTED_ERASED_BODY,
    textBody: null,
  };
}

/** After commit: one inline send, reported once, or into a sweep's one report; the relay finishes what this leaves. */
export async function sendNotice(
  notice: StagedNotice | null,
  report?: RunReport,
): Promise<void> {
  if (!notice) return;
  await attemptStaged(
    [notice],
    notice.emailType,
    EMAIL_BUDGET_MS.LIFECYCLE,
    report,
  );
}

/**
 * In the delivery webhook's transaction: a report on a completion notice, or on any message whose
 * row an erasure already scrubbed, is kept without the address, and so is every earlier report on
 * it; a completion notice's row loses the address too. False when the message is neither.
 */
export async function scrubErasedMessageEventsTx(
  tx: Pick<Tx, "emailOutbox" | "$executeRaw">,
  resendId: string,
): Promise<boolean> {
  if (!resendId) return false;
  const row = await tx.emailOutbox.findFirst({
    where: {
      resendId,
      OR: [
        { emailType: ERASURE_COMPLETED_EMAIL },
        { recipient: { startsWith: ERASED_RECIPIENT_PREFIX } },
      ],
    },
    select: { recipient: true },
  });
  if (!row) return false;
  const redacted = redactedNotice(row.recipient);
  await tx.emailOutbox.updateMany({
    where: { resendId, emailType: ERASURE_COMPLETED_EMAIL },
    data: redacted,
  });
  await scrubDeliveryEventsTx(tx, {
    email: null,
    resendIds: [resendId],
    marker: redacted.recipient,
  });
  return true;
}

/**
 * A completion notice that still holds its address and will not be sent again: sent, with its
 * provider id stored after its reports arrived, or settled for good without one.
 */
const UNSCRUBBED_SETTLED_NOTICE = {
  emailType: ERASURE_COMPLETED_EMAIL,
  NOT: { recipient: { startsWith: ERASED_RECIPIENT_PREFIX } },
  OR: [{ resendId: { not: null } }, { status: { in: [...OUTBOX_PARKED] } }],
} satisfies Prisma.EmailOutboxWhereInput;

/** The erasure sweep's idle probe: a settled completion notice is still to be scrubbed. */
export async function hasUnscrubbedSentNotice(
  db: PrismaLike,
): Promise<boolean> {
  const row = await db.emailOutbox.findFirst({
    where: UNSCRUBBED_SETTLED_NOTICE,
    select: { id: true },
  });
  return row !== null;
}

/**
 * Each pass of the erasure sweep: scrubs settled completion notices that still hold an address,
 * with every report on a sent one.
 */
export async function scrubSentCompletionNotices(
  db: Db,
  limit: number,
): Promise<number> {
  const rows = await db.emailOutbox.findMany({
    where: UNSCRUBBED_SETTLED_NOTICE,
    select: { id: true, resendId: true, recipient: true },
    orderBy: { createdAt: "asc" },
    take: limit,
  });
  for (const { id, resendId, recipient } of rows) {
    await db.$transaction(async (tx) => {
      if (resendId) {
        await scrubErasedMessageEventsTx(tx, resendId);
        return;
      }
      await tx.emailOutbox.updateMany({
        where: { id, resendId: null, status: { in: [...OUTBOX_PARKED] } },
        data: redactedNotice(recipient),
      });
    });
  }
  return rows.length;
}
