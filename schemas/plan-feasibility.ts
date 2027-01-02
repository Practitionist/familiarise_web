import { z } from "zod";

import { PLAN_START_HORIZON_DAYS } from "@/lib/booking/lead-time";
import { formatInViewerZone } from "@/lib/time/viewer-zone";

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
  /** The start the plan gets instead, when the first week asked for has no free time; the counts are then from it. */
  nextStartsAt: z.string().datetime().nullish(),
  /** The expert's plan-client limit turns this buyer away; never the limit itself. */
  fullyBooked: z.boolean(),
  /** Why the plan is not sold now: no start in reach has free time. Null when one has. */
  noFreeTime: z.string().nullish(),
  /** The refusal a buyer who already has this plan with sessions left gets at checkout; null when they may buy it. */
  alreadyHeld: z.string().nullish(),
  /** The expert's scheduling zone, which the server cuts the first cycle in. */
  zone: z.string().min(1),
  /** A renewal's own start, the end of the plan it renews at the earliest; null when not a renewal. */
  renewalStartsAt: z.string().datetime().nullish(),
});

export type PlanFeasibility = z.infer<typeof planFeasibilitySchema>;

/** The 409 checkout answers until the buyer accepts how many sessions have no time yet. */
export const roomUnconfirmedSchema = planRoomSchema.extend({
  code: z.literal("ROOM_UNCONFIRMED"),
});

/** The 409 checkout answers for a start whose first week has no free time, with the start the plan gets. */
export const planStartMovedSchema = z.object({
  code: z.literal("PLAN_START_MOVED"),
  nextStartsAt: z.string().datetime(),
  /** The expert's scheduling zone, whose calendar day the start is. */
  zone: z.string().min(1),
  /** The plan being renewed ends later than the page showed. */
  afterRenewedPlan: z.boolean().default(false),
});

/** The 409 checkout answers when the plan is not what the page showed. */
export const planTermsChangedSchema = z.object({
  code: z.literal("PLAN_TERMS_CHANGED"),
});

/** What a buyer reads when the plan starts later than they asked; the pages and the server's refusal share it. */
export function planStartNotice(
  nextStartsAt: string,
  zone: string,
  afterRenewedPlan = false,
): string {
  const day = formatInViewerZone(nextStartsAt, zone, "d MMMM");
  return afterRenewedPlan
    ? `Your plan starts on ${day}, when the plan you renew ends.`
    : `Your plan starts on ${day}. Your expert is full before that.`;
}

/** No start in reach has free time: on none from today (`AT_ALL`), or on none from the start asked for (`FROM_START`). */
export type NoFreeTime = "AT_ALL" | "FROM_START";

/** What a buyer reads when a plan is not sold because its expert has no free time; the pages and the refusal share it. */
export function noFreeTimeNotice(
  reach: NoFreeTime,
  sale: { startMs: number; zone: string; isRenewal: boolean },
): string {
  if (reach === "AT_ALL") {
    return `This expert has no free time in the next ${PLAN_START_HORIZON_DAYS} days. You can buy this plan once they open more hours.`;
  }
  const day = formatInViewerZone(new Date(sale.startMs), sale.zone, "d MMMM");
  return `This expert has no free time for a plan that starts on ${day} or later. ${
    sale.isRenewal
      ? "You can renew once they open more hours."
      : "Pick an earlier start date."
  }`;
}

/** The sessions of the counted weeks that have no open time. */
export function unplacedSessions(room: PlanRoom): number {
  return Math.max(0, room.needed - room.fits);
}

function fitSentence({ fits, needed, weeks }: PlanRoom): string {
  const span = weeks === 1 ? "week" : `${weeks} weeks`;
  return `Only ${fits} of your ${needed} sessions in the first ${span} can get a time right now.`;
}

/**
 * What a buyer reads when some sessions have no open time; null when all fit.
 * At least one always fits: a plan with none is not sold.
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
    if (totalSessions === room.needed) {
      sentences.push(`You pay for all ${totalSessions} today.`);
    } else {
      sentences.push(
        `You pay for all ${totalSessions} sessions of the plan today.`,
      );
    }
    sentences.push(
      "If no session gets a time within 48 hours, you get a full refund.",
      "If some do, the rest is refunded when the plan ends.",
    );
  }
  return sentences.join(" ");
}

/** What the sale notice says when a sold plan's first sessions do not all fit: the count, and the refund at 48 hours. */
export interface PlanShortfall {
  fits: number;
  needed: number;
  /** When a plan with no session set is refunded. */
  refundAt: Date;
  /** Nothing was paid, so nothing comes back. */
  free: boolean;
}

/** The expert's line for a sold plan; null when every counted session has open time. */
export function planShortfallOf(
  room: PlanRoom,
  sale: Pick<PlanShortfall, "refundAt" | "free">,
): PlanShortfall | null {
  return unplacedSessions(room) === 0
    ? null
    : { fits: room.fits, needed: room.needed, ...sale };
}

/** `until` is the refund time, already written in the expert's zone. */
export function planShortfallLine(
  { fits, needed, free }: Omit<PlanShortfall, "refundAt">,
  until: string,
): string {
  const count =
    needed === 1
      ? "The first session doesn't fit your open hours."
      : `${fits} of the first ${needed} sessions ${fits === 1 ? "fits" : "fit"} your open hours.`;
  const unset = `If no session is set by ${until}, the`;
  return [
    count,
    `Open time for ${needed - fits} more.`,
    ...(free
      ? [`${unset} plan is cancelled.`]
      : [
          `${unset} payment is refunded in full.`,
          "If some are set, the rest is refunded when the plan ends.",
        ]),
  ].join(" ");
}

/**
 * Checkout's pay button is off when the server's read turns this viewer away:
 * the expert is fully booked or has no free time, or they already have the plan.
 */
export function mentorshipCheckoutBlocked(
  feasibility: PlanFeasibility | null,
): boolean {
  return (
    feasibility?.fullyBooked === true ||
    !!feasibility?.alreadyHeld ||
    !!feasibility?.noFreeTime
  );
}

/** The disabled pay button's label, naming which of the blocks applies. */
export function mentorshipCheckoutBlockedLabel(
  feasibility: PlanFeasibility | null,
): string {
  if (feasibility?.fullyBooked) return "Fully booked";
  return feasibility?.alreadyHeld
    ? "You already have this plan"
    : "No free time";
}
