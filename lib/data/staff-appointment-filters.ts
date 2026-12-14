/**
 * The staff appointments list's filters as DB conditions: the status groups
 * and what the search box matches.
 */

import type { Prisma } from "@prisma/client";

import { lapsedMoveWhere } from "@/lib/appointments/lapsed-move-where";
import { gatewayIdWhere } from "@/lib/backoffice/money-search";
import { AWAITING_HUMAN } from "@/lib/booking/misses";
import { RESCHEDULE_OPEN_STATUSES } from "@/lib/booking/transitions";
import { searchId } from "@/schemas/common/id";

type BookingWhere = Prisma.AppointmentWhereInput;

/** A booking removed or cancelled; a trial wrapper whose trial row is gone reads cancelled. */
export const CANCELLED_WHERE = {
  OR: [
    { deletedAt: { not: null } },
    { consultation: { status: "CANCELLED" } },
    { mentorship: { status: "CANCELLED" } },
    { webinar: { status: "CANCELLED" } },
    { class: { status: "CANCELLED" } },
    { trial: { status: "CANCELLED" } },
    { appointmentType: "TRIAL", trial: { is: null } },
  ],
} satisfies BookingWhere;

/**
 * A group of stored lifecycle statuses as a DB condition across the five
 * booking kinds, so filtering and tab counts run in the query. Returns null
 * for an unknown status.
 */
export function buildStatusWhere(
  status: string | null,
  now: Date = new Date(),
): BookingWhere | null {
  if (status === "scheduled") {
    // A confirmed 1:1 or plan is stored APPROVED; events and trials are SCHEDULED.
    return {
      OR: [
        { consultation: { status: "APPROVED" } },
        { mentorship: { status: "APPROVED" } },
        // A lapsed move reads its consultation or plan back at its origin status.
        {
          AND: [
            {
              OR: [
                { consultationId: { not: null } },
                { mentorshipId: { not: null } },
              ],
            },
            lapsedMoveWhere(now, "APPROVED"),
          ],
        },
        { webinar: { status: "SCHEDULED" } },
        { class: { status: "SCHEDULED" } },
        { trial: { status: "SCHEDULED" } },
      ],
    };
  }
  if (status === "completed") {
    // A stored COMPLETED booking with a parked session reads "Waiting on a decision"; a converted trial is done.
    return {
      OR: [
        { trial: { status: "CONVERTED" } },
        {
          AND: [
            { occurrences: { none: AWAITING_HUMAN } },
            {
              OR: [
                { consultation: { status: "COMPLETED" } },
                { mentorship: { status: "COMPLETED" } },
                { webinar: { status: "COMPLETED" } },
                { class: { status: "COMPLETED" } },
                { trial: { status: "COMPLETED" } },
              ],
            },
          ],
        },
      ],
    };
  }
  if (status === "cancelled") return CANCELLED_WHERE;
  if (status === "requested") {
    // A booking mid-move is stored PENDING too; it is not a request.
    return {
      AND: [
        {
          OR: [
            { consultation: { status: "PENDING" } },
            { mentorship: { status: "PENDING" } },
          ],
        },
        {
          rescheduleRequests: {
            none: { status: { in: RESCHEDULE_OPEN_STATUSES } },
          },
        },
      ],
    };
  }
  if (status === "awaiting-payment") {
    return {
      OR: [
        { consultation: { status: "APPROVED_PENDING_PAYMENT" } },
        { mentorship: { status: "APPROVED_PENDING_PAYMENT" } },
        { trial: { status: "AWAITING_PAYMENT" } },
      ],
    };
  }
  if (status === "declined") {
    return {
      OR: [
        { consultation: { status: { in: ["REJECTED", "EXPIRED"] } } },
        { mentorship: { status: { in: ["REJECTED", "EXPIRED"] } } },
      ],
    };
  }
  return null;
}

/**
 * What the search box matches: a `pay_` or `order_` id is the booking that
 * payment paid for, an id-shaped text is the booking's own id, and any text
 * is part of a plan title or of the name or email of someone on the booking.
 */
export function searchWhere(search: string): BookingWhere {
  const gatewayId = gatewayIdWhere(search);
  if (gatewayId) return { payments: { some: gatewayId } };
  const text = { contains: search, mode: "insensitive" } as const;
  const person = {
    OR: [{ name: text }, { email: text }],
  } satisfies Prisma.UserWhereInput;
  const host = { expertProfile: { user: person } };
  const searchedId = searchId(search);
  return {
    OR: [
      ...(searchedId ? [{ id: searchedId }] : []),
      { consultation: { consultationPlan: { title: text } } },
      { consultation: { consultationPlan: host } },
      { consultation: { requestedBy: { user: person } } },
      { mentorship: { mentorshipPlan: { title: text } } },
      { mentorship: { mentorshipPlan: host } },
      { mentorship: { requestedBy: { user: person } } },
      { webinar: { webinarPlan: { title: text } } },
      { webinar: { webinarPlan: host } },
      { class: { classPlan: { title: text } } },
      { class: { classPlan: host } },
      // Trial search: its plan, its expert and its learner
      { trial: { mentorshipPlan: { title: text } } },
      { trial: host },
      { trial: { learnerProfile: { user: person } } },
      // Everyone holding a seat, which is how a webinar or class names its learners.
      { participants: { some: { user: person } } },
    ],
  };
}
