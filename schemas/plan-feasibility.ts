import { z } from "zod";

/** The buyer-facing feasibility read (`GET /api/plans/mentorships/[id]/feasibility`). */
export const planFeasibilitySchema = z.object({
  verdict: z.enum(["impossible", "tight", "ok"]),
  firstWeekPlaceable: z.number().int().nonnegative(),
  /** Fewer than half of the assessed sessions fit: checkout refuses the sale. */
  tooLittleRoom: z.boolean().optional(),
  sessionsPerWeek: z.number().int().positive(),
  /** One session's length, so a refusal can name the block that is missing. */
  sessionMinutes: z.number().int().positive().optional(),
  notice: z.string().nullable(),
  /** The expert's plan-client limit turns this buyer away; never the limit itself. */
  fullyBooked: z.boolean(),
  /** The refusal a buyer who already has this plan with sessions left gets at checkout; null when they may buy it. */
  alreadyHeld: z.string().nullish(),
  /** The expert's scheduling zone, which the server cuts the first cycle in. */
  zone: z.string().min(1),
  /** A renewal's start as checkout will store it; null when not a renewal. */
  renewalStartsAt: z.string().datetime().nullish(),
});

export type PlanFeasibility = z.infer<typeof planFeasibilitySchema>;

/** "free time", or for a session over an hour the block it needs: single free hours may be open. */
function missingTime(sessionMinutes = 60): string {
  if (sessionMinutes <= 60) return "free time";
  return sessionMinutes % 30 === 0
    ? `free ${sessionMinutes / 60}-hour block`
    : `free ${sessionMinutes}-minute block`;
}

/** The NOT_PLACEABLE sentence: the checkout banner and the server refusal share it. */
export const notPlaceableMessage = (sessionMinutes?: number): string =>
  `This expert has no ${missingTime(sessionMinutes)} in the first week of this plan right now. Pick a later start date, or ask them to open more hours.`;

/** The NOT_PLACEABLE sentence when the first week has room but most of the plan does not. */
export const TOO_LITTLE_ROOM_MESSAGE =
  "Most of this plan's sessions don't fit this expert's open hours right now. Pick a later start date, or ask them to open more hours.";

/** The sentence that refuses this plan for want of open hours; null when it can be bought. */
export function noRoomMessage(
  feasibility: PlanFeasibility | null,
): string | null {
  if (feasibility?.firstWeekPlaceable === 0)
    return notPlaceableMessage(feasibility.sessionMinutes);
  return feasibility?.tooLittleRoom ? TOO_LITTLE_ROOM_MESSAGE : null;
}

/**
 * Checkout's pay button is off when the server's read turns this viewer away
 * (fully booked, or they already have the plan) or finds too little free time (NOT_PLACEABLE).
 * A renewal skips the room block: this read checks the current week, not the renewal's.
 */
export function mentorshipCheckoutBlocked(
  feasibility: PlanFeasibility | null,
  { renewal = false }: { renewal?: boolean } = {},
): boolean {
  return (
    feasibility?.fullyBooked === true ||
    !!feasibility?.alreadyHeld ||
    (!renewal && noRoomMessage(feasibility) !== null)
  );
}

/** The disabled pay button's label, naming which of the blocks applies. */
export function mentorshipCheckoutBlockedLabel(
  feasibility: PlanFeasibility | null,
): string {
  if (feasibility?.fullyBooked === true) return "Fully booked";
  if (feasibility?.alreadyHeld) return "You already have this plan";
  return feasibility?.firstWeekPlaceable === 0
    ? `No ${missingTime(feasibility.sessionMinutes)} in the first week`
    : "Not enough open hours";
}
