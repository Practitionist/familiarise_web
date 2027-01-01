/**
 * Search and status for the organisation's appointments list. Search reaches
 * only what the list already shows: the title, the expert, the person who
 * asked for a one-to-one booking or a trial, and this organisation's paid seats. Another
 * sponsor's or the public's seats are never matched.
 */
import type { Prisma } from "@prisma/client";
import { z } from "zod";

import { orgFundedLegsWhere } from "@/lib/payments/org-funded";

export const OrgAppointmentStatusSchema = z.enum([
  "waiting",
  "confirmed",
  "completed",
  "cancelled",
]);
export type OrgAppointmentStatus = z.infer<typeof OrgAppointmentStatusSchema>;

export function orgAppointmentSearchWhere(
  orgId: string,
  q: string,
): Prisma.AppointmentWhereInput {
  const has = { contains: q, mode: "insensitive" as const };
  const person = { OR: [{ name: has }, { email: has }] };
  const plan = {
    OR: [{ title: has }, { expertProfile: { user: { name: has } } }],
  };
  return {
    OR: [
      { consultation: { consultationPlan: plan } },
      { consultation: { requestedBy: { user: person } } },
      { mentorship: { mentorshipPlan: plan } },
      { mentorship: { requestedBy: { user: person } } },
      { webinar: { webinarPlan: plan } },
      { class: { classPlan: plan } },
      { trial: { mentorshipPlan: { title: has } } },
      { trial: { expertProfile: { user: { name: has } } } },
      { trial: { learnerProfile: { user: person } } },
      {
        payments: {
          some: {
            organizationId: orgId,
            ...orgFundedLegsWhere(),
            user: person,
          },
        },
      },
    ],
  };
}

const REQUEST_STATUSES = {
  waiting: ["PENDING", "APPROVED_PENDING_PAYMENT"],
  confirmed: ["APPROVED"],
  completed: ["COMPLETED"],
  cancelled: ["CANCELLED", "REJECTED", "EXPIRED"],
} as const;

const TRIAL_STATUSES = {
  waiting: ["AWAITING_PAYMENT"],
  confirmed: ["SCHEDULED"],
  completed: ["COMPLETED", "CONVERTED"],
  cancelled: ["CANCELLED"],
} as const;

/** A webinar or class has no waiting state of its own. */
const EVENT_STATUS = {
  waiting: null,
  confirmed: "SCHEDULED",
  completed: "COMPLETED",
  cancelled: "CANCELLED",
} as const;

/**
 * `open` names the bookings this organisation only pays for whose attendance is not final: they
 * are listed as confirmed, so neither filter tells how the session went.
 */
export function orgAppointmentStatusWhere(
  status: OrgAppointmentStatus,
  open: readonly string[] = [],
): Prisma.AppointmentWhereInput {
  const stored = storedStatusWhere(status);
  if (open.length === 0) return stored;
  const ids = { in: [...open] };
  if (status === "completed") return { AND: [stored, { NOT: { id: ids } }] };
  return status === "confirmed"
    ? { OR: [stored, { AND: [storedStatusWhere("completed"), { id: ids }] }] }
    : stored;
}

function storedStatusWhere(
  status: OrgAppointmentStatus,
): Prisma.AppointmentWhereInput {
  const request = { status: { in: [...REQUEST_STATUSES[status]] } };
  const event = EVENT_STATUS[status];
  return {
    OR: [
      { consultation: request },
      { mentorship: request },
      { trial: { status: { in: [...TRIAL_STATUSES[status]] } } },
      ...(event
        ? [{ webinar: { status: event } }, { class: { status: event } }]
        : []),
    ],
  };
}
