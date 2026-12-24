import { z } from "zod";

import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import type { Door } from "./DoorDialog";

const planExpiryAnswer = z.object({
  result: z.object({
    expired: z.boolean(),
    issued: z.number(),
    failures: z.number(),
  }),
});

/** What expiring an unbooked plan did, from the route's own answer. */
export function planExpiryToast(data: Record<string, unknown>): string {
  const parsed = planExpiryAnswer.safeParse(data);
  if (!parsed.success) return "Done";
  const { expired, issued, failures } = parsed.data.result;
  if (failures > 0) {
    return expired
      ? "Plan expired, but its refund did not go through; run this again"
      : "The refund did not go through; run this again";
  }
  if (expired) {
    return issued > 0
      ? "Plan expired and refunded in full"
      : "Plan expired; its refund will follow";
  }
  return issued > 0
    ? "Refund sent for the expired plan"
    : "Nothing changed: this plan is not 48 hours past payment with no session booked";
}

/**
 * Expires one paid mentorship that has no session booked 48 hours after
 * payment and refunds it in full; any other plan is left as it is.
 */
export function expireUnbookedPlanDoor(mentorshipId: string): Door {
  return {
    url: "/api/admin/class-series/sweeps/unallocated",
    title: "Expire this plan and refund it in full",
    description:
      "This applies only to a paid plan with no session booked 48 hours after payment: the plan is expired and the learner is refunded in full. Any other plan is left as it is.",
    confirm: "Expire and refund",
    body: { mentorshipId },
    success: planExpiryToast,
  };
}

const sessionRefundAnswer = z.object({
  result: z.object({
    scanned: z.number(),
    stamped: z.number(),
    refunded: z.number(),
  }),
});

const seats = (n: number) => (n === 1 ? "1 seat" : `${n} seats`);

/** What refunding a missed class session did, from the route's own answer. */
export function missedSessionRefundToast(
  data: Record<string, unknown>,
): string {
  const parsed = sessionRefundAnswer.safeParse(data);
  if (!parsed.success) return "Done";
  const { scanned, stamped, refunded } = parsed.data.result;
  if (scanned === 0) {
    return "Nothing changed: the 14 days are not over yet, or this session is already settled";
  }
  if (stamped === 0) {
    return `${seats(refunded)} refunded; the rest are still being sent, so run this again later`;
  }
  return refunded > 0
    ? `Missed session refunded to ${seats(refunded)}`
    : "Session settled; no refund was due";
}

/**
 * Settles one missed class session whose 14 days for a make-up are over: every
 * seat that held it gets one session's price back. Before that it does nothing.
 */
export function refundMissedSessionDoor(occurrenceId: string): Door {
  return {
    url: "/api/admin/class-series/sweeps/settle-session",
    title: "Refund this missed session",
    description:
      "Every seat that held this session gets one session's price back, once 14 days have passed with no make-up. If the 14 days are not over yet, nothing changes.",
    confirm: "Refund seats",
    body: { occurrenceId },
    success: missedSessionRefundToast,
    typed: TYPED_CONFIRM_WORDS.refund,
    warning:
      "If the 14 days have passed with no make-up, every seat that held this session is refunded one session's price. A session that was made up refunds nobody. A refund cannot be undone.",
  };
}
