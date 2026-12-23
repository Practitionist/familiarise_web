/**
 * Which hand refunds must say what they are for, and how the back office words it. A plan nets money given back
 * with no session taken off it against what it owes later, unless the person who sent it marked it as goodwill.
 * Pure: the refund doors and their dialogs both read it.
 */
import type { RefundPurposeChoice } from "@/schemas/refund-purpose";

export const REFUND_PURPOSE_COPY: Readonly<
  Record<RefundPurposeChoice, { label: string; hint: string }>
> = {
  PART_OF_OWED: {
    label: "Part of what they are owed",
    hint: "Taken off what the plan pays back later, if it is cancelled, ends early or a session is lost to a problem on our side.",
  },
  GOODWILL: {
    label: "Goodwill, on top",
    hint: "Never taken off a later refund. All refunds together still stop at what was paid.",
  },
};

export type PurposeProblem = {
  code: "REFUND_PURPOSE_REQUIRED" | "INVALID_BODY";
  message: string;
};

/** Why the choice sent with a refund is refused, or null. */
export function refundPurposeProblem(refund: {
  /** The payment bought a mentorship plan. */
  isPlan: boolean;
  /** An amount that pays no named session, no recorded top-up and is not everything left. */
  moneyOnly: boolean;
  purpose: RefundPurposeChoice | undefined;
}): PurposeProblem | null {
  const asked = refund.isPlan && refund.moneyOnly;
  if (asked && !refund.purpose) {
    return {
      code: "REFUND_PURPOSE_REQUIRED",
      message:
        "Say what this refund is for: part of what they are owed, or goodwill on top.",
    };
  }
  if (!asked && refund.purpose) {
    return {
      code: "INVALID_BODY",
      message:
        "Only a refund of an amount on a mentorship plan says what it is for.",
    };
  }
  return null;
}
