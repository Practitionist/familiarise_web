import { z } from "zod";

/** The sessions a plan's first weeks owe the buyer, and how many of them have open time. */
export const planRoomSchema = z.object({
  fits: z.number().int().nonnegative(),
  needed: z.number().int().positive(),
  /** The plan weeks counted. */
  weeks: z.number().int().positive(),
});

export type PlanRoom = z.infer<typeof planRoomSchema>;

/** The buyer-facing feasibility read (`GET /api/plans/mentorships/[id]/feasibility`). */
export const planFeasibilitySchema = planRoomSchema.extend({
  /** A later start whose first week has open time, when the chosen one has none; never for a renewal. */
  nextStartsAt: z.string().datetime().nullish(),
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

/** The 409 checkout answers until the buyer accepts how many sessions have no time yet. */
export const roomUnconfirmedSchema = planRoomSchema.extend({
  code: z.literal("ROOM_UNCONFIRMED"),
});

/** The sessions of the counted weeks that have no open time. */
export function unplacedSessions(room: PlanRoom): number {
  return Math.max(0, room.needed - room.fits);
}

function fitSentence({ fits, needed, weeks }: PlanRoom): string {
  const span = weeks === 1 ? "week" : `${weeks} weeks`;
  if (needed === 1) {
    return `Your session in the first ${span} can't get a time right now.`;
  }
  const count = fits === 0 ? "None" : `Only ${fits}`;
  return `${count} of your ${needed} sessions in the first ${span} can get a time right now.`;
}

/**
 * What a buyer reads when some sessions have no open time; null when all fit.
 * The review step, checkout and the server's refusal share it.
 */
export function planRoomWarning(
  room: PlanRoom,
  plan: {
    totalSessions: number;
    sessionMinutes: number;
    /** False when an organisation or credits pay, or the plan is free: the money sentences don't apply. */
    buyerPays: boolean;
  },
): string | null {
  if (unplacedSessions(room) === 0) return null;
  const sentences = [fitSentence(room)];
  if (plan.sessionMinutes > 60) {
    // Single free hours may be open, so a longer session names the block it needs.
    const length =
      plan.sessionMinutes % 30 === 0
        ? `${plan.sessionMinutes / 60}-hour`
        : `${plan.sessionMinutes}-minute`;
    sentences.push(`Each session needs a free ${length} block.`);
  }
  if (plan.buyerPays) {
    const { totalSessions } = plan;
    if (totalSessions === 1) sentences.push("You pay for it today.");
    else if (totalSessions === room.needed) {
      sentences.push(`You pay for all ${totalSessions} today.`);
    } else {
      sentences.push(
        `You pay for all ${totalSessions} sessions of the plan today.`,
      );
    }
    sentences.push(
      "If no session gets a time within 48 hours, you get a full refund.",
    );
    if (totalSessions > 1) {
      sentences.push("If some do, the rest is refunded when the plan ends.");
    }
  }
  return sentences.join(" ");
}

/**
 * Checkout's pay button is off when the server's read turns this viewer away:
 * the expert is fully booked, or they already have the plan.
 */
export function mentorshipCheckoutBlocked(
  feasibility: PlanFeasibility | null,
): boolean {
  return feasibility?.fullyBooked === true || !!feasibility?.alreadyHeld;
}

/** The disabled pay button's label, naming which of the blocks applies. */
export function mentorshipCheckoutBlockedLabel(
  feasibility: PlanFeasibility | null,
): string {
  return feasibility?.fullyBooked === true
    ? "Fully booked"
    : "You already have this plan";
}
