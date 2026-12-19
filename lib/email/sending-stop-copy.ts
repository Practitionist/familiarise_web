/**
 * The words people read about the sending stop and the quota reserves: the
 * auth screens' refusal and System health's banners. No server import, so
 * client components can use it.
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

/** System health's view of sending: the stop, the quota per window, and the tiers held. */
export interface SendingStopView {
  stop: SendingStopNotice | null;
  usage: { window: "daily" | "monthly"; used: number; limit: number }[];
  /** Held tiers, most important first, by their names in `lib/email/mail-tier.ts`. */
  heldTiers: string[];
  waiting: number;
}

const TIER_WORDS: Record<string, string> = {
  SIGN_IN: "sign-in",
  REQUIRED: "required",
  OPTIONAL: "optional",
  CAMPAIGN: "campaign",
};

/** "Email quota: daily 80 of 100 used; optional and campaign mail held until the quota resets." */
export function quotaReserveSentence(view: SendingStopView): string | null {
  if (view.heldTiers.length === 0) return null;
  const used = view.usage
    .map((u) => `${u.window} ${u.used} of ${u.limit} used`)
    .join(", ");
  const tiers = view.heldTiers.map((tier) => TIER_WORDS[tier] ?? tier);
  const list =
    tiers.length === 1
      ? tiers[0]
      : `${tiers.slice(0, -1).join(", ")} and ${tiers.at(-1)}`;
  return `Email quota: ${used}; ${list} mail held until the quota resets or allows more`;
}
