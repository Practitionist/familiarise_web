import { z } from "zod";

import type { SessionDecision } from "@/lib/backoffice/void-word";

const count = z.number().int().nonnegative();

/** `GET /api/admin/users/[userId]/cancel-impact`: the live bookings a ban or suspension cancels. */
export const cancelImpactSchema = z.object({
  /** Bookings and seats the person bought. */
  booked: count,
  /** Bookings, classes and webinars the person hosts, each with everyone in it. */
  hosted: count,
});
export type CancelImpact = z.infer<typeof cancelImpactSchema>;

/** `GET /api/admin/sessions/[occurrenceId]/outcome`: what voiding the session leaves for its paid seats. */
export const voidImpactSchema = z.object({
  /** Seats the settle job refunds if the session is not made up. */
  refundedSeats: count,
  /** Seats it hands to a person: still on hold, paid with credit, or with no record of what they bought. */
  reviewSeats: count,
});
export type VoidImpact = z.infer<typeof voidImpactSchema>;

const SESSION_DECISIONS = [
  "HELD",
  "CUT_SHORT",
  "PLATFORM_OUTAGE",
  "HOST_ABSENT",
  "LEARNER_ABSENT",
  "NOBODY_JOINED",
  "INCONCLUSIVE",
  "OFFLINE",
  "CANCEL_SESSION",
] as const satisfies readonly SessionDecision[];

/** `GET /api/admin/sessions/[occurrenceId]/refund`: the outcome being set or confirmed, or the cancel of a class session. */
export const sessionDecisionQuerySchema = z.object({
  decision: z.enum(SESSION_DECISIONS),
});

/** What the decision can refund, and the sentence that says an admin must take it; null when this operator may. */
export const sessionRefundPreviewSchema = z.object({
  refundPaise: count,
  refusal: z.string().nullable(),
});
export type SessionRefundPreview = z.infer<typeof sessionRefundPreviewSchema>;
