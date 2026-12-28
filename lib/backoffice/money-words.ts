/** What the Payments and Refunds lists call a status. Client-safe: no Prisma client. */

import type { PaymentStatus, RefundStatus } from "@prisma/client";

import type { Tone } from "@/lib/ui/tone";

interface Word {
  label: string;
  tone: Tone;
}

export const PAYMENT_WORDS: Record<PaymentStatus, Word> = {
  PENDING: { label: "Not paid yet", tone: "caution" },
  SUCCEEDED: { label: "Paid", tone: "success" },
  FAILED: { label: "Failed", tone: "critical" },
  EXPIRED: { label: "Never paid", tone: "neutral" },
};

/** A refund stays "not finished" until the gateway says it went through, whether or not it has left. */
export const REFUND_WORDS: Record<RefundStatus, Word> = {
  PENDING: { label: "Not finished yet", tone: "info" },
  SUCCEEDED: { label: "Sent back", tone: "success" },
  FAILED: { label: "Failed", tone: "critical" },
  CANCELLED: { label: "Cancelled", tone: "neutral" },
};
