import { NextResponse } from "next/server";
import { AppointmentStatus, type Prisma } from "@prisma/client";
import type { PrismaLike, Tx } from "@/lib/prisma";
import { forbiddenResponse } from "@/lib/auth-helpers";
import { isNamedExpertOfPlan } from "@/lib/enterprise/membership-guards";
import { BookingRuleError } from "./booking-rule-error";
import { HELD_TIME_TAKEN } from "./approve-recheck";
import { BEING_MOVED } from "@/lib/data/needs-you";
import {
  stageNoticesForAppointmentHolds,
  type StagedBackupInterestNotices,
} from "./backup-interest";
import { transitionParticipant } from "./participants";
import { declineOpenReschedules } from "./reschedule-decline";
import { transitionOccurrenceCompletion } from "./transitions";
import { BookingLockUnavailableError } from "@/utils/appointmentlock";
import { expirePendingPaymentsInTx } from "./pending-payment-expiry";
import { knowsRequest, type RequestKind } from "./knows-booking";

import {
  EVENT_ID_INVALID_MESSAGE,
  isEventIdFormat,
} from "@/schemas/slotAllocation/validationSchemas";
import {
  APPROVAL_STATUSES_DETAIL_ONLY,
  USE_DETAIL_APPROVAL_MESSAGE,
  parseRequestListQuery,
  type RequestListQuery,
} from "./list-query";
export { APPROVAL_STATUSES_DETAIL_ONLY };

/**
 * The response halves of the #1704 guards, shared by the consultation and
 * mentorship request routes so each rule has one body. Server-only:
 * lib/booking/list-query.ts stays importable from the client tab.
 */

export function parseRequestListQueryOrRespond(
  searchParams: URLSearchParams,
):
  | { query: RequestListQuery; response: null }
  | { query: null; response: NextResponse } {
  const parsed = parseRequestListQuery(searchParams);
  if (!parsed.ok) {
    return {
      query: null,
      response: NextResponse.json(
        { error: parsed.error, code: parsed.code },
        { status: 400 },
      ),
    };
  }
  return { query: parsed.query, response: null };
}

const REQUEST_NOT_FOUND: Record<RequestKind, string> = {
  consultation: "Consultation not found",
  mentorship: "Mentorship not found",
};

/** The 404 of a request door for an id that does not exist. */
export const requestNotFoundResponse = (kind: RequestKind): NextResponse =>
  NextResponse.json({ error: REQUEST_NOT_FOUND[kind] }, { status: 404 });

/** A request door's answer to someone who may not act on it: `message` as a 403 to anyone tied to it, else the unknown id's 404. */
export async function refuseRequestStranger(
  db: Parameters<typeof knowsRequest>[0],
  userId: string,
  request: { kind: RequestKind; id: string },
  message: string,
): Promise<NextResponse> {
  return (await knowsRequest(db, userId, request.kind, request.id))
    ? forbiddenResponse(message)
    : requestNotFoundResponse(request.kind);
}

/**
 * The answer when the approval lock is not granted: a lock-service outage is
 * its typed 503; anything else the lock raises is contention with another approval.
 */
export function approvalLockRefusal(error: unknown): NextResponse {
  if (error instanceof BookingLockUnavailableError) {
    return NextResponse.json(
      { error: error.message, code: error.code },
      { status: error.httpStatus },
    );
  }
  if (!(error instanceof Error)) throw error;
  return NextResponse.json({ error: error.message }, { status: 409 });
}

/** The approval's slot-taken refusal: another booking has the time, or is taking it now. */
export const heldTimeTaken = () =>
  new BookingRuleError("SCHEDULE_CONFLICT", HELD_TIME_TAKEN);

/**
 * 400 VALIDATION_ERROR for a path id that is not a UUID/CUID, so no read
 * (including the authz lookup) ever runs on an arbitrary string.
 */
export function refuseMalformedEventId(id: string): NextResponse | null {
  if (isEventIdFormat(id)) return null;
  return NextResponse.json(
    { error: EVENT_ID_INVALID_MESSAGE, code: "VALIDATION_ERROR" },
    { status: 400 },
  );
}

/**
 * Whether the caller answers a request as the expert its plan names; on an
 * organisation's plan, only while its active expert.
 */
export function answersAsPlanExpert(
  db: PrismaLike,
  plan:
    | { organizationId: string | null; expertProfile: { id: string } | null }
    | null
    | undefined,
  expertProfileId: string | null | undefined,
): Promise<boolean> {
  return isNamedExpertOfPlan(
    db,
    plan && {
      expertProfileId: plan.expertProfile?.id ?? null,
      organizationId: plan.organizationId,
    },
    expertProfileId,
  );
}

/** 409 USE_DETAIL_APPROVAL for a status only the `[id]` PATCH may write. */
export function refuseApprovalOnListRoute(
  status: AppointmentStatus,
): NextResponse | null {
  if (!APPROVAL_STATUSES_DETAIL_ONLY.has(status)) return null;
  return NextResponse.json(
    { error: USE_DETAIL_APPROVAL_MESSAGE, code: "USE_DETAIL_APPROVAL" },
    { status: 409 },
  );
}

/**
 * Shared guard for `PATCH /api/bookings/{consultations,mentorships}` list
 * endpoints: only `REJECTED` (by the expert or privileged actor) is legal.
 */
export function validateListRequestStatusPatch(
  status: AppointmentStatus,
  isExpert: boolean,
  isPrivilegedActor: boolean,
): NextResponse | null {
  const approvalRefusal = refuseApprovalOnListRoute(status);
  if (approvalRefusal) return approvalRefusal;

  if (
    status === AppointmentStatus.REJECTED &&
    !isExpert &&
    !isPrivilegedActor
  ) {
    return forbiddenResponse(
      "Only the expert can decline a request. Cancel it instead.",
    );
  }

  if (status === AppointmentStatus.CANCELLED) {
    return NextResponse.json(
      {
        error:
          "Cancel this booking from its cancel dialog, which shows the refund first.",
        code: "USE_CANCEL_ENDPOINT",
      },
      { status: 400 },
    );
  }

  if (status !== AppointmentStatus.REJECTED) {
    return NextResponse.json(
      {
        error:
          "Only REJECTED status transitions are permitted on this endpoint.",
        code: "UNSUPPORTED_STATUS_PATCH",
      },
      { status: 400 },
    );
  }

  return null;
}

/**
 * Shared guard for `PATCH /api/bookings/{consultations,mentorships}/[id]`
 * detail endpoints: only `APPROVED` and `REJECTED` (by the expert or
 * privileged actor, and never self-approved) are legal.
 */
export function validateDetailRequestStatusPatch(
  status: AppointmentStatus,
  isExpert: boolean,
  isPrivilegedActor: boolean,
  isSelfApproval: boolean,
): NextResponse | null {
  if (
    APPROVAL_STATUSES_DETAIL_ONLY.has(status) &&
    isSelfApproval &&
    !isPrivilegedActor
  ) {
    return NextResponse.json(
      { error: "You cannot approve your own request", code: "SELF_APPROVAL" },
      { status: 403 },
    );
  }

  if (
    status === AppointmentStatus.REJECTED &&
    !isExpert &&
    !isPrivilegedActor
  ) {
    return forbiddenResponse(
      "Only the expert can decline a request. Cancel it instead.",
    );
  }

  if (
    status === AppointmentStatus.APPROVED &&
    !isExpert &&
    !isPrivilegedActor
  ) {
    return forbiddenResponse("Only the expert can approve a request.");
  }

  if (status === AppointmentStatus.CANCELLED) {
    return NextResponse.json(
      {
        error:
          "Cancel this booking from its cancel dialog, which shows the refund first.",
        code: "USE_CANCEL_ENDPOINT",
      },
      { status: 400 },
    );
  }

  if (
    status !== AppointmentStatus.APPROVED &&
    status !== AppointmentStatus.REJECTED
  ) {
    return NextResponse.json(
      {
        error:
          "Only APPROVED and REJECTED status transitions are permitted on this endpoint.",
        code: "UNSUPPORTED_STATUS_PATCH",
      },
      { status: 400 },
    );
  }

  return null;
}

/**
 * The status PATCH answers requests only. A booking being moved (an open
 * reschedule, or released sessions not yet re-placed) is answered through
 * respond / withdraw, re-placed through the allocator, or ended through
 * Cancel — never declined or approved here. A friendly 409 before the write;
 * the write itself also carries `NOT_BEING_MOVED` in its CAS WHERE.
 */
export async function assertNotBeingMoved(
  tx: Tx,
  where: { consultationId: string } | { mentorshipId: string },
  intent: "decline" | "approve",
): Promise<void> {
  const held = await tx.appointment.findFirst({
    where: { ...where, deletedAt: null },
    select: {
      rescheduleRequests: {
        where: { status: "PENDING_REVIEW" },
        select: { id: true },
        take: 1,
      },
      occurrences: {
        where: {
          isTentative: true,
          completionStatus: "RESCHEDULED",
          deletedAt: null,
        },
        select: { id: true },
        take: 1,
      },
    },
  });
  if (!held) return;
  if (held.rescheduleRequests.length > 0) {
    throw new BookingRuleError(
      "USE_RESCHEDULE_RESPOND",
      intent === "decline"
        ? "This booking is being moved, not requested. Keep the original time or answer the new one instead."
        : "This booking is being moved. Accept the new time from the request instead.",
    );
  }
  if (held.occurrences.length > 0) {
    throw intent === "decline"
      ? new BookingRuleError(
          "USE_CANCEL_ENDPOINT",
          "This booking was already confirmed. Set times for it, or cancel it to refund the client.",
        )
      : new BookingRuleError(
          "PLACE_RELEASED_SESSIONS",
          "Some sessions were released and need a new time. Place them from the booking instead.",
        );
  }
}

/** The status-PATCH CAS clause: never write a booking that is being moved. */
export const NOT_BEING_MOVED = {
  NOT: { appointment: BEING_MOVED },
} satisfies Prisma.ConsultationWhereInput & Prisma.MentorshipWhereInput;

/**
 * Release any tentative appointment occurrences, participant seats, open
 * reschedule proposals, and pending payment rows held by a declined request.
 */
export async function releaseDeclinedRequestHold(
  tx: Tx,
  where: { consultationId: string } | { mentorshipId: string },
  actorUserId?: string | null,
): Promise<StagedBackupInterestNotices> {
  const held = await tx.appointment.findFirst({
    where: { ...where, deletedAt: null },
    select: { id: true },
  });
  if (!held) return { bells: [], emails: [] };
  const holdNotices = await stageNoticesForAppointmentHolds(tx, held.id);
  await transitionOccurrenceCompletion(tx, {
    actorUserId: actorUserId ?? null,
    reason: "Request declined by expert",
    where: { appointmentId: held.id, deletedAt: null },
    to: "CANCELLED",
    data: { deletedAt: new Date(), isTentative: false },
    allowZero: true,
  });
  await transitionParticipant(tx, { appointmentId: held.id }, "CANCELLED");
  await declineOpenReschedules(tx, held.id, {
    actorUserId: actorUserId ?? null,
    reason: "Request declined by expert",
  });
  // A capture landing after this is parked and refunded by the capture-after-release path.
  await expirePendingPaymentsInTx(tx, {
    appointmentId: held.id,
    reason: "Request declined by expert",
  });
  return holdNotices ?? { bells: [], emails: [] };
}
