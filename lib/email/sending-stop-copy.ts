/**
 * The words people read about the sending stop: the auth screens' refusal and
 * System health's banner. No server import, so client components can use it.
 */
import type { EmailSendingStopReason } from "@prisma/client";

/** The auth error code a credential request answers with while sending is stopped. */
export const EMAIL_SENDING_STOPPED = "EMAIL_SENDING_STOPPED";

/** What the refusal carries: the deadline as an ISO instant, shown in the reader's own locale. */
export interface SendingStopNotice {
  reason: EmailSendingStopReason;
  until: string;
}

const REASON_WORDS: Record<EmailSendingStopReason, string> = {
  DAILY_QUOTA: "daily sending quota reached",
  MONTHLY_QUOTA: "monthly sending quota reached",
  RATE_LIMIT: "rate limited",
};

export function stopReasonWords(reason: EmailSendingStopReason): string {
  return REASON_WORDS[reason];
}

/** Only a daily stop has a known end; a monthly stop or a long pause says "later". */
export function sendingStoppedMessage(
  notice: SendingStopNotice,
  formatTime: (at: Date) => string,
): string {
  const when =
    notice.reason === "DAILY_QUOTA"
      ? `after ${formatTime(new Date(notice.until))}`
      : "later";
  return `We can't send email right now. Please try again ${when}.`;
}

export function waitingEmails(count: number): string {
  return count === 1 ? "1 email waiting" : `${count} emails waiting`;
}
