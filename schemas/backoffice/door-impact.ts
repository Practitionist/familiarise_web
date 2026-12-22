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

/** `GET /api/admin/sessions/[occurrenceId]/outcome`: the paid seats that held the session. */
export const voidImpactSchema = z.object({ paidSeats: count });
export type VoidImpact = z.infer<typeof voidImpactSchema>;
