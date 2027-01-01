/**
 * #support-hub — ONE authz gate for the appointment-scoped support routes
 * (detail, feedback, support thread). The support and feedback routes used to
 * carry twin `authorize` copies — Sonar flagged them as PR-wide duplication;
 * this is the single definition.
 *
 * The org-party branch (#support-hub, ADR 20) grants an org OPERATOR their OWN
 * conversation on their org's appointment — org-party intents only, never
 * anyone else's transcript. The grant is OPT-IN via the `orgParty` flag and
 * the return type narrows accordingly, so a route with no org-party surface
 * (detail, feedback) cannot silently accept the operator grant.
 */

import type { NextResponse } from "next/server";
import { getSession } from "@/lib/auth-server";
import { isPrivileged } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { managesGroupPlanAsNamedExpert } from "@/lib/enterprise/membership-guards";
import prisma from "@/lib/prisma";
import {
  readAppointmentDetail,
  canAccessAppointment,
  scopeAppointmentDetail,
  viewerMayWithdrawReschedule,
  type TAppointmentDetail,
} from "@/lib/data/appointment-detail";
import { supportError } from "@/lib/api/support-http";
import { knowsBooking } from "@/lib/booking/knows-booking";
import { seatOrganizationId } from "@/lib/booking/participants";
import { orgOwnedAppointmentWhere } from "@/lib/api/scope/list-appointments";

/** Coded authz failure — map through `appointmentAuthzError`. */
export type CodedAuthz = {
  code: "UNAUTHORIZED" | "NOT_FOUND" | "FORBIDDEN";
  status: number;
};

/** Org-party success — METADATA ONLY. `detail` is deliberately absent: the
 *  full appointment graph (recordings, payments, participants, sibling slots)
 *  must never be reachable through an org operator's grant (ADR 20), not even
 *  by a future consumer's convenience. */
export type PartyAuthz = {
  userId: string;
  isOrgParty: true;
  /** The appointment's owning org (org-party intent scoping). */
  organizationId: string | null;
};

/** Participant/staff success — carries the already-loaded detail so callers
 *  needing the payload reuse it instead of paying a second read. */
export type ParticipantAuthz = {
  userId: string;
  isOrgParty: false;
  /** The caller's seat org on a group session, else the appointment's org
   *  (CSAT attribution, #1852). */
  organizationId: string | null;
  detail: TAppointmentDetail;
};

export async function authorizeAppointment(
  appointmentId: string,
  orgParty: true,
): Promise<CodedAuthz | PartyAuthz | ParticipantAuthz>;
export async function authorizeAppointment(
  appointmentId: string,
  orgParty?: false,
): Promise<CodedAuthz | ParticipantAuthz>;
export async function authorizeAppointment(
  appointmentId: string,
  orgParty = false,
): Promise<CodedAuthz | PartyAuthz | ParticipantAuthz> {
  const session = await getSession();
  if (!session?.user?.id) return { code: "UNAUTHORIZED", status: 401 };
  const detail = await readAppointmentDetail(appointmentId);
  if (!detail) return { code: "NOT_FOUND", status: 404 };
  // #1852 — the caller's seat org on a group session, not the host's. The
  // org-party branch below keeps the host org: it is about the org's own
  // appointment, not about anyone's seat.
  const hostOrganizationId = detail.appointment.organizationId ?? null;
  // #1854 — read only on the branches that admit the caller.
  const seatOrg = () =>
    seatOrganizationId(prisma, detail.appointment, session.user.id);
  // Staff who are also on the roster keep the whole view: privilege is
  // decided here, not by which branch admitted them.
  const privileged = isPrivileged(session.user.role);
  // What the caller reads of a group booking's seats and money.
  const scoped = async (asPrivileged: boolean) =>
    scopeAppointmentDetail(detail, {
      userId: session.user.id,
      privileged: asPrivileged,
      managesGroupPlan: await managesGroupPlanAsNamedExpert(
        prisma,
        detail.appointment,
        session.user.id,
      ),
      mayWithdrawReschedule: await viewerMayWithdrawReschedule(detail, session),
    });
  if (canAccessAppointment(session.user.id, detail)) {
    return {
      userId: session.user.id,
      isOrgParty: false,
      organizationId: await seatOrg(),
      detail: await scoped(privileged),
    };
  }
  if (privileged) {
    return {
      userId: session.user.id,
      isOrgParty: false,
      organizationId: await seatOrg(),
      detail,
    };
  }
  // #1527 QA — the support routes (the only `orgParty` callers) also admit
  // the PAYER: "Problem with this charge" opens a thread on the booking, and
  // a released or never-rostered seat must not lock the buyer out of asking
  // about their own money. Threads are keyed by (appointment, user), so this
  // reads only the payer's own conversation; group payments stay scoped.
  if (
    orgParty &&
    detail.appointment.payments.some((p) => p.userId === session.user.id)
  ) {
    return {
      userId: session.user.id,
      isOrgParty: false,
      organizationId: await seatOrg(),
      detail: await scoped(false),
    };
  }
  // #support-hub — org-party branch. Grants the operator their OWN thread on
  // this appointment (org-party intents only); never widens read access to
  // another user's conversation. Only routes that declare an org-party
  // surface may take this branch — and the grant returns no session content.
  if (orgParty) {
    if (hostOrganizationId) {
      const membership = await prisma.orgMembership.findFirst({
        where: {
          userId: session.user.id,
          organizationId: hostOrganizationId,
          status: "ACTIVE",
        },
        select: { role: true },
      });
      // The org must own the booking on the same grounds its lists use
      // (readable org, and unpaid, org-funded or on its plan), not the tag alone.
      if (
        membership &&
        hasOrgPermission(membership, "operations.read") &&
        (await prisma.appointment.count({
          where: {
            id: appointmentId,
            ...orgOwnedAppointmentWhere(hostOrganizationId),
          },
        })) > 0
      ) {
        return {
          userId: session.user.id,
          isOrgParty: true,
          organizationId: hostOrganizationId,
        };
      }
    }
  }
  return (await knowsBooking(prisma, session.user.id, appointmentId))
    ? { code: "FORBIDDEN", status: 403 }
    : { code: "NOT_FOUND", status: 404 };
}

/** Map a coded authz failure onto the support error envelope. */
export function appointmentAuthzError(
  auth: CodedAuthz,
  context: Record<string, unknown>,
): NextResponse {
  return supportError({ status: auth.status, code: auth.code, context });
}
