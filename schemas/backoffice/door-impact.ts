import { z } from "zod";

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
