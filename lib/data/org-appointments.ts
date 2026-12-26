/**
 * Shared read for the org-scoped appointments list (#674 / B1-hybrid).
 *
 * Single source of truth for the table the org Appointments page renders.
 * The org appointments server page calls this directly in its SSR prefetch
 * (queryKey ["org-appointments", orgId, page]) so the default page hydrates
 * without a fetch waterfall, and the payload matches the client useQuery
 * shape. The `/api/organizations/[orgId]/appointments` route calls the same
 * function so both sources stay identical.
 *
 * Auth is enforced UPSTREAM (route via requireOrgAccess; the page is already
 * inside the MANAGER+ org dashboard segment). This trusts its caller.
 *
 * Wrapped in toPlain: appointment rows spread #780/#781 money-$extends
 * models (Proxy-backed, carrying the inspect symbol), which React's RSC
 * serializer rejects until flattened to genuinely plain objects.
 */

import type { AppointmentsType } from "@prisma/client";
import prisma from "@/lib/prisma";
import {
  buildWhere,
  listAppointmentsScoped,
  type ListAppointmentsResult,
} from "@/lib/api/scope/list-appointments";
import { toPlain } from "@/lib/data/serialize";
import {
  liveOccurrenceWhere,
  REJOIN_GRACE_MS,
} from "@/lib/appointments/occurrences";
import { suspendedMemberAttendeeWhere } from "@/lib/enterprise/suspended-member-sessions";

export interface GetOrgAppointmentsArgs {
  appointmentType?: AppointmentsType;
  page?: number;
  perPage?: number;
  /** #1527 decision 6 — only sessions whose attendee is suspended here. */
  suspendedMembersOnly?: boolean;
}

export async function getOrgAppointments(
  orgId: string,
  args: GetOrgAppointmentsArgs = {},
): Promise<ListAppointmentsResult> {
  const result = await listAppointmentsScoped({
    scope: { kind: "org", orgId },
    // Org scope filters by organizationId only — the userId is unused for
    // this kind (see buildWhere), so a stable sentinel is safe here.
    userId: "",
    appointmentType: args.appointmentType,
    page: args.page ?? 1,
    perPage: args.perPage ?? 20,
    ...(args.suspendedMembersOnly && {
      extraWhere: suspendedMemberAttendeeWhere(orgId),
    }),
  });
  return toPlain(result);
}

/**
 * #org-appts — ONE member's own appointments within an org (booked as a learner
 * OR delivered as an expert). Powers the per-user "Org Appointments" page.
 * Distinct from getOrgAppointments (all-org, MANAGER+). Auth is enforced upstream
 * (membership at orgId); this trusts its caller.
 */
export async function getOrgMemberAppointments(
  orgId: string,
  userId: string,
  args: GetOrgAppointmentsArgs = {},
): Promise<ListAppointmentsResult> {
  const result = await listAppointmentsScoped({
    scope: { kind: "orgMember", orgId, userId },
    userId,
    appointmentType: args.appointmentType,
    page: args.page ?? 1,
    perPage: args.perPage ?? 20,
  });
  return toPlain(result);
}

/** How many of a member's bookings the Overview reads. */
const UPCOMING_TAKE = 100;

/**
 * One member's bookings here with a session ahead or open to rejoin, the
 * soonest sessions first into the limit.
 */
export async function getOrgMemberUpcoming(
  orgId: string,
  userId: string,
  now: Date = new Date(),
): Promise<ListAppointmentsResult> {
  const scope = { kind: "orgMember" as const, orgId, userId };
  const since = new Date(now.getTime() - REJOIN_GRACE_MS);
  const ahead = { ...liveOccurrenceWhere, endsAt: { gte: since } };
  // The shared list orders by booking date, so the ids are chosen by session time.
  const soonest = await prisma.appointmentOccurrence.findMany({
    where: { ...ahead, appointment: buildWhere({ scope, userId }) },
    orderBy: { startsAt: "asc" },
    distinct: ["appointmentId"],
    take: UPCOMING_TAKE,
    select: { appointmentId: true },
  });
  const result = await listAppointmentsScoped({
    scope,
    userId,
    perPage: UPCOMING_TAKE,
    now,
    occurrencesSince: since,
    extraWhere: { id: { in: soonest.map((o) => o.appointmentId) } },
  });
  return toPlain(result);
}
