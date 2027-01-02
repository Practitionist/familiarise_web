/**
 * What a buyer's picked time turns into at each door: the consultation
 * checkout URL, the request-for-approval body and the trial body. Checkout and
 * the request door need the availability row the time was cut from.
 */

import { z } from "zod";

import type { AvailabilityWindowRef } from "@/lib/scheduling/single-session-options";

export interface PickedTime {
  startsAt: string;
  endsAt: string;
  window?: AvailabilityWindowRef;
}

/** `availabilityWindowWeeklyId` or `availabilityWindowCustomId`, whichever row the pick came from. */
export function pickedWindowFields(
  pick: PickedTime,
):
  | { availabilityWindowWeeklyId: string }
  | { availabilityWindowCustomId: string }
  | Record<string, never> {
  if (!pick.window) return {};
  return pick.window.type === "WEEKLY"
    ? { availabilityWindowWeeklyId: pick.window.id }
    : { availabilityWindowCustomId: pick.window.id };
}

export function consultationCheckoutHref(
  planId: string,
  pick: PickedTime,
): string {
  const params = new URLSearchParams({
    ...pickedWindowFields(pick),
    startsAt: pick.startsAt,
    endsAt: pick.endsAt,
  });
  return `/checkout/plans/consultation/${planId}?${params.toString()}`;
}

/** The expert's page with the plan's booking dialog open on this time; the picker re-reads whether it is free. */
export function bookTimeHref(
  expertProfileId: string,
  planId: string,
  pick: Pick<PickedTime, "startsAt" | "endsAt">,
): string {
  const query = new URLSearchParams({
    action: "book",
    plan: planId,
    startsAt: pick.startsAt,
    endsAt: pick.endsAt,
  });
  return `/explore/experts/${expertProfileId}?${query.toString()}`;
}

export function requestForApprovalBody(args: {
  expertProfileId: string;
  consultationPlanId: string;
  pick: PickedTime;
  acceptSeatClash?: boolean;
}) {
  return {
    expertProfileId: args.expertProfileId,
    consultationPlanId: args.consultationPlanId,
    startsAt: args.pick.startsAt,
    endsAt: args.pick.endsAt,
    ...pickedWindowFields(args.pick),
    acceptSeatClash: args.acceptSeatClash,
  };
}

/** The request door's 409 body when the learner holds a seat then: which event, and when it starts. */
export const seatClashAnswerSchema = z.object({
  seat: z.object({
    event: z.enum(["webinar", "class"]),
    startsAt: z.string().datetime(),
  }),
});
export type ClashingSeat = z.infer<typeof seatClashAnswerSchema>["seat"];

export function trialCreateBody(args: {
  /** Omitted before the buyer has one: the route creates it. */
  learnerProfileId?: string;
  expertProfileId: string;
  mentorshipPlanId: string;
  notes?: string;
  pick: PickedTime;
  acceptSeatClash?: boolean;
}) {
  return {
    learnerProfileId: args.learnerProfileId,
    expertProfileId: args.expertProfileId,
    mentorshipPlanId: args.mentorshipPlanId,
    notes: args.notes,
    slot: { startsAt: args.pick.startsAt, endsAt: args.pick.endsAt },
    acceptSeatClash: args.acceptSeatClash,
  };
}
