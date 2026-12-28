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

/** One window's limit from each source, and the one in force. */
export interface QuotaLimitView {
  window: "daily" | "monthly";
  inForce: number | null;
  read: number | null;
  plan: number | null;
}

/** System health's view of sending: the stop, the quota per window, the tiers held, and the limits. */
export interface SendingStopView {
  /** `fromLimit`: written because usage reached the limit in force, so a higher limit lifts it; otherwise Resend refused. */
  stop: (SendingStopNotice & { fromLimit: boolean }) | null;
  usage: { window: "daily" | "monthly"; used: number; limit: number }[];
  /** Held tiers, most important first, by their names in `lib/email/mail-tier.ts`. */
  heldTiers: string[];
  waiting: number;
  limits: QuotaLimitView[];
  /** Where the limits in force come from: Resend's current usage read, or else the admin's. */
  limitsFrom: "resend" | "admin";
  usageReadAt: string | null;
  planSetBy: { name: string | null; at: string } | null;
  /** No monthly limit is known from either source while a real sender is configured. */
  reserveOff: boolean;
}

export const RESERVE_OFF_WARNING =
  "We don’t know how many emails our plan allows in a month, so nothing keeps some back for sign-in and booking emails";

/** Which source the limits in force come from, in words; null when neither gives one. */
export function limitSourceWords(
  view: Pick<SendingStopView, "limits" | "limitsFrom" | "planSetBy">,
  formatTime: (iso: string) => string,
): string | null {
  if (view.limits.every((l) => l.inForce === null)) return null;
  if (view.limitsFrom === "resend") return "from Resend";
  const by = view.planSetBy;
  if (!by) return "set by an admin";
  return `set by ${by.name ?? "an admin"} on ${formatTime(by.at)}`;
}

const counted = (n: number) => n.toLocaleString("en-IN");
const WINDOW_WORDS = { daily: "today", monthly: "this month" } as const;

const TIER_WORDS: Record<string, string> = {
  SIGN_IN: "sign-in",
  REQUIRED: "booking and money",
  OPTIONAL: "optional",
  CAMPAIGN: "newsletter",
};

/** "80 of 100 emails sent today, so optional and newsletter emails wait until there is room." */
export function quotaReserveSentence(view: SendingStopView): string | null {
  if (view.heldTiers.length === 0) return null;
  const used = view.usage
    .map(
      (u) =>
        `${counted(u.used)} of ${counted(u.limit)} emails sent ${WINDOW_WORDS[u.window]}`,
    )
    .join(" and ");
  const tiers = view.heldTiers.map((tier) => TIER_WORDS[tier] ?? tier);
  const list =
    tiers.length === 1
      ? tiers[0]
      : `${tiers.slice(0, -1).join(", ")} and ${tiers.at(-1)}`;
  return `${used}, so ${list} emails wait until there is room`;
}
