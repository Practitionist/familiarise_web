import { HELD_PRE_LAUNCH } from "@/lib/email/held";
import { findSuppressed, normaliseEmail } from "@/lib/email/suppression";
import type { PrismaLike } from "@/lib/prisma";
import { ERASURE_RECEIVED_EMAIL } from "./notices";

/** What became of the mail that tells an account's owner about an erasure request they did not make themselves. */
export type OpeningWarning =
  | { state: "sent"; sentAt: Date }
  | { state: "waiting" }
  /** `why` is for an admin; `ourFault` when the address itself may be fine. */
  | { state: "undelivered"; why: string; ourFault: boolean }
  /** The mail's row is gone: sent ones are deleted after 30 days. */
  | { state: "unrecorded" };

/** Resend's reports that a message it took did not reach the reader, or was marked as spam. */
const NOT_DELIVERED = [
  "email.bounced",
  "email.complained",
  "email.suppressed",
  "email.failed",
];

type MailDb = Pick<
  PrismaLike,
  "emailOutbox" | "emailEvent" | "emailSuppression"
>;

/** The warning of each request, by request id; a request with no such mail is `unrecorded`. */
export async function readOpeningWarnings(
  db: MailDb,
  requestIds: string[],
): Promise<Map<string, OpeningWarning>> {
  const states = await readMailStates(
    db,
    requestIds.map((id) => `erasure:${id}`),
    ERASURE_RECEIVED_EMAIL,
  );
  return new Map(
    [...states].map(([ref, state]) => [ref.slice("erasure:".length), state]),
  );
}

/** What became of the mail of this type about each `entityRef`. */
export async function readMailStates(
  db: MailDb,
  entityRefs: string[],
  emailType: string,
): Promise<Map<string, OpeningWarning>> {
  const warnings = new Map<string, OpeningWarning>(
    entityRefs.map((ref) => [ref, { state: "unrecorded" }]),
  );
  if (entityRefs.length === 0) return warnings;
  const mails = await db.emailOutbox.findMany({
    where: { entityRef: { in: entityRefs }, emailType },
    // The newest last: a mail sent once more stands for the earlier ones.
    orderBy: { createdAt: "asc" },
    select: {
      entityRef: true,
      status: true,
      sentAt: true,
      resendId: true,
      recipient: true,
      lastError: true,
    },
  });
  const sent = mails.filter((mail) => mail.status === "SENT");
  const reports = await db.emailEvent.findMany({
    where: {
      resendId: { in: sent.flatMap(({ resendId }) => resendId ?? []) },
      type: { in: NOT_DELIVERED },
    },
    select: { resendId: true },
  });
  const reported = new Set(reports.map(({ resendId }) => resendId));
  const suppressed = await findSuppressed(
    sent.map(({ recipient }) => recipient),
    db,
  );
  for (const mail of mails) {
    const id = mail.entityRef ?? "";
    if (mail.status === "SENT" && mail.sentAt) {
      const bounced =
        (mail.resendId !== null && reported.has(mail.resendId)) ||
        suppressed.has(normaliseEmail(mail.recipient));
      warnings.set(
        id,
        bounced
          ? {
              state: "undelivered",
              why: "it bounced or was reported as spam",
              ourFault: false,
            }
          : { state: "sent", sentAt: mail.sentAt },
      );
    } else if (mail.status === "DEAD_LETTER" || mail.status === "FAILED") {
      warnings.set(id, {
        state: "undelivered",
        ...whyNotSent(mail.lastError),
      });
    } else {
      warnings.set(id, { state: "waiting" });
    }
  }
  return warnings;
}

function whyNotSent(lastError: string | null): {
  why: string;
  ourFault: boolean;
} {
  if (lastError === HELD_PRE_LAUNCH)
    return { why: "email was on hold", ourFault: true };
  if (lastError?.startsWith("suppressed:")) {
    return {
      why: "we may not write to this address, because earlier mail bounced or was reported as spam",
      ourFault: false,
    };
  }
  return { why: "it could not be sent", ourFault: true };
}
