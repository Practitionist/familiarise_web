import type { RescheduleInitiatorRole } from "@prisma/client";
import type { Session } from "@/lib/auth";
import { readJsonBody } from "@/lib/api/parse";
import { NextRequest, NextResponse } from "next/server";
import { requestDeadline } from "@/lib/api/request-budget";
import { requireApiAuth } from "@/lib/auth-helpers";
import {
  applyRateLimit,
  eventMutationLimiter,
  rescheduleAppointmentLimiter,
} from "@/lib/rate-limit";
import prisma from "@/lib/prisma";
import { apiError } from "@/lib/errors";
import {
  acceptProposal,
  declineProposal,
} from "@/lib/booking/reschedule-respond";
import type { RescheduleRespondCode } from "@/lib/booking/reschedule-proposals";
import { RESCHEDULE_OPEN_STATUSES } from "@/lib/booking/transitions";
import { hasActiveDisputeForAppointment } from "@/lib/payments/dispute-guard";
import {
  actsForRescheduleSide,
  isSuspendedLearnerOf,
  RESCHEDULE_SIDE_APPOINTMENT_SELECT,
} from "@/lib/booking/reschedule-side";
import { membershipSuspendedResponse } from "@/lib/enterprise/suspended-member-sessions";
import {
  AppointmentBusyError,
  BookingLockUnavailableError,
  withAppointmentLock,
} from "@/utils/appointmentlock";
import type { EventType } from "@/utils/scheduling-engine/types";
import { confirmTrialProposal } from "@/lib/booking/trial-reschedule";
import { TRIAL_WITHOUT_TIME_TEXT } from "@/lib/novu/humanize";
import { RescheduleRespondSchema } from "@/schemas/appointments";

/** Why an accept was refused, in the counterparty's words. */
const ACCEPT_FAILURE_COPY: Record<string, string> = {
  NO_PROPOSED_TIMES:
    "This request proposes no concrete times — place times on the calendar instead.",
  PROPOSAL_EXPIRED:
    "This proposal has expired, so the session keeps its original time.",
  RESCHEDULE_NO_LONGER_OPEN:
    "This proposal was answered or expired while it was being accepted, so the booking did not move.",
  TOO_CLOSE_TO_START:
    "That time is now less than 24 hours away, so the trial keeps its original time.",
  TIMES_TAKEN:
    "That time has been taken since it was proposed, so the booking did not move. Decline it to keep the original time.",
  NO_AVAILABILITY:
    "That time is no longer in the expert's open hours, so the booking did not move. Decline it to keep the original time.",
  PROGRAM_CAP_EXHAUSTED:
    "The organisation paying for this booking has used up its limit for now, so the booking did not move. Decline it to keep the original time.",
  ORGANISATION_PAYMENT_FAILED:
    "The organisation's payment for this booking did not go through, so the booking did not move. Try again later, or decline it to keep the original time.",
  // The allocator's answer for a held lock and for a spent request budget alike: no write started.
  LOCK_CONTENTION:
    "We couldn't confirm these times just now, so nothing was changed. Please try again in a moment.",
};
const ACCEPT_FAILURE_FALLBACK = "The proposed times could not be confirmed.";

const DECLINE_OUTCOME_COPY: Record<RescheduleRespondCode, string> = {
  DECLINED:
    "Proposal declined. Your original session times have been put back and stand.",
  RELEASED:
    "Proposal declined. That original time has since been booked, so the expert will place those sessions at new times.",
};

const declineMessage = (
  outcome: RescheduleRespondCode,
  isTrial: boolean,
): string =>
  outcome === "RELEASED" && isTrial
    ? `Proposal declined. That original time has since been booked. ${TRIAL_WITHOUT_TIME_TEXT}`
    : DECLINE_OUTCOME_COPY[outcome];

interface AnswerableRequest {
  initiatedById: string;
  initiatorRole: RescheduleInitiatorRole;
  appointment: Parameters<typeof actsForRescheduleSide>[1];
}

const noOpenRequest = () =>
  NextResponse.json(
    { error: "No open reschedule request for this booking." },
    { status: 404 },
  );

/**
 * The answer to a caller who may not respond, or null when they may. "No open
 * request", "not a participant" and "you are the initiator" share one 404, so
 * the route cannot be walked to learn which bookings hold live reschedules.
 */
async function answerRefusal(
  open: AnswerableRequest,
  session: Session,
): Promise<NextResponse | null> {
  const isCounterparty =
    open.initiatedById !== session.user.id &&
    (await actsForRescheduleSide(
      open.initiatorRole === "EXPERT" ? "LEARNER" : "EXPERT",
      open.appointment,
      session,
    ));
  if (!isCounterparty) return noOpenRequest();
  // After the 404 gate: a suspended learner can't answer a proposal on an org-funded booking.
  if (await isSuspendedLearnerOf(open.appointment, session.user.id)) {
    return membershipSuspendedResponse();
  }
  return null;
}

/**
 * POST /api/appointments/[appointmentId]/reschedule/respond
 *
 * The counterparty answers the open proposal (#1163). Accept re-validates the
 * proposed times through the full allocator; decline ends the request and puts
 * the released slots back where they were, or — when the original time has been
 * taken while the proposal was open — leaves them in the expert's allocate
 * queue. The initiator's withdraw reaches the same restore.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ appointmentId: string }> },
) {
  // The accept's allocation runs on a budget from the instant the request started.
  const deadline = requestDeadline();
  try {
    const { appointmentId } = await params;
    // #1583 D-P0-02 — fresh, ban-aware read; 401 / 403 / 503 shapes are the helper's.
    const authResult = await requireApiAuth({ expectUser: true });
    if (authResult.error) return authResult.error;
    const { session } = authResult;
    // Same budget as the sibling reschedule route: both move slots and money.
    const limited = await applyRateLimit(eventMutationLimiter, session.user.id);
    if (limited) return limited;
    const apptLimited = await applyRateLimit(
      rescheduleAppointmentLimiter,
      `${session.user.id}:${appointmentId}`,
    );
    if (apptLimited) return apptLimited;
    const read = await readJsonBody(request);
    if (read.error) return read.error;
    const parsed = RescheduleRespondSchema.safeParse(read.body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'action must be "accept" or "decline"' },
        { status: 400 },
      );
    }

    const open = await prisma.rescheduleRequest.findFirst({
      where: {
        appointmentId,
        status: { in: RESCHEDULE_OPEN_STATUSES },
      },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        initiatedById: true,
        initiatorRole: true,
        appointment: { select: RESCHEDULE_SIDE_APPOINTMENT_SELECT },
      },
    });

    if (!open) return noOpenRequest();
    const refused = await answerRefusal(open, session);
    if (refused) return refused;

    // Asked again under the lock: a role lost while this request waited writes nothing.
    const lost: { response: NextResponse | null } = { response: null };
    const mayStillAnswer = async () => {
      lost.response = await answerRefusal(open, session);
      return lost.response === null;
    };

    if (parsed.data.action === "decline") {
      const result = await declineProposal({
        rescheduleRequestId: open.id,
        resolvedById: session.user.id,
        mayStillAnswer,
      });
      if (lost.response) return lost.response;
      if (!result.done) {
        return NextResponse.json(
          {
            error: "This proposal can no longer be answered.",
            code: result.reason,
          },
          { status: 409 },
        );
      }
      // A partial restore is reported as RELEASED, like the module's own
      // notification does: a session still owing a time is the stranded
      // problem, and it is the arm that tells the counterparty so.
      //
      // `result.restoredFully` is the restore's matched count as read inside the
      // transaction that did the restoring. This route used to recount the rows
      // itself, AFTER the lock was released — a second reader of a decision
      // already committed, free to disagree with it: a slot cancelled in the
      // gap turned a completed restore into "we could not put your times back"
      // and told an expert their sessions were gone when they were not. The
      // module reports the outcome; this route words it.
      const outcome: RescheduleRespondCode = result.restoredFully
        ? "DECLINED"
        : "RELEASED";
      return NextResponse.json({
        declined: true,
        // #1846 — the released slots are restored by this decline, so the one
        // fixed sentence this route returned for every successful decline
        // ("they stay in the allocate queue") named the STRANDED outcome while
        // the slots had just been put back. The code is what a client branches
        // on; the message beside it is prose.
        outcome,
        message: declineMessage(outcome, !!open.appointment?.trial),
      });
    }

    // #1008 — accept MOVES the booking's slots to new times, and a booking with
    // a live payment dispute is frozen: its state is evidence and must not move
    // while the dispute is contested. Both sibling routes (cancel, reschedule)
    // refuse the same movement.
    //
    // Deliberately placed AFTER the counterparty gate, not before it: answering
    // 409 to an unauthorized caller would turn this route into the dispute
    // oracle the 404 discipline above exists to prevent. Decline is exempt — it
    // moves the booking to no NEW time (it ends the request and, since #1846,
    // puts the released slots back where they were, which is where the hourly
    // expiry job leaves them regardless of any dispute).
    if (await hasActiveDisputeForAppointment(appointmentId)) {
      return NextResponse.json(
        {
          error:
            "This appointment has an open payment dispute and can't be rescheduled until it resolves.",
          code: "DISPUTE_ACTIVE",
        },
        { status: 409 },
      );
    }

    // A trial moves its one session in place; there is no allocation flow.
    if (open.appointment?.trial) {
      const moved = await withAppointmentLock(
        appointmentId,
        async (lock) =>
          (await answerRefusal(open, session)) ??
          confirmTrialProposal({
            rescheduleRequestId: open.id,
            to: "ACCEPTED",
            resolvedById: session.user.id,
            heldAppointmentLock: lock,
          }),
      );
      if (moved instanceof NextResponse) return moved;
      if (!moved.confirmed) {
        return NextResponse.json(
          {
            error: ACCEPT_FAILURE_COPY[moved.reason] ?? ACCEPT_FAILURE_FALLBACK,
            code: moved.reason,
          },
          { status: moved.reason === "NO_PROPOSED_TIMES" ? 422 : 409 },
        );
      }
      return NextResponse.json({
        accepted: true,
        message: "Proposal accepted — the trial has moved to the new time.",
      });
    }

    let eventType: EventType | null = null;
    if (open.appointment?.consultationId) eventType = "consultation";
    else if (open.appointment?.mentorshipId) eventType = "mentorship";
    const eventId =
      open.appointment?.consultationId ?? open.appointment?.mentorshipId;
    if (!eventType || !eventId) {
      return NextResponse.json(
        { error: "This booking type cannot accept proposals." },
        { status: 422 },
      );
    }

    // #1340 — accept is a lifecycle mutation: it moves this appointment's slots
    // to new times. The sibling cancel and reschedule routes already serialize
    // on the `appointment-lock:` atom, so an accept that ran outside it was the
    // one mover that could interleave with a concurrent cancel — the allocator's
    // own expert/learner locks are keyed by person, not by appointment,
    // and never contend with a cancel at all. Lock order is unchanged: the
    // appointment atom is the coarsest and is taken before the allocator's.
    const result = await withAppointmentLock(
      appointmentId,
      async (lock) =>
        (await answerRefusal(open, session)) ??
        acceptProposal({
          rescheduleRequestId: open.id,
          eventType,
          eventId,
          resolvedById: session.user.id,
          heldAppointmentLock: lock,
          deadline,
        }),
    );
    if (result instanceof NextResponse) return result;
    if (!result.done) {
      // Only "there is nothing here to accept" is a request-shape problem; every
      // other refusal is a state conflict.
      const status = result.reason === "NO_PROPOSED_TIMES" ? 422 : 409;
      return NextResponse.json(
        {
          error: ACCEPT_FAILURE_COPY[result.reason] ?? ACCEPT_FAILURE_FALLBACK,
          code: result.reason,
        },
        { status },
      );
    }
    return NextResponse.json({
      accepted: true,
      message:
        "Proposal accepted — the booking has moved to the proposed times.",
    });
  } catch (error) {
    // #1340 — lock outcomes are structured answers, never a 500, exactly as the
    // reschedule route already reports them: 423 while another lifecycle
    // mutation holds the appointment, 503 when the locking service itself is
    // unreachable and the guard fails closed.
    if (error instanceof AppointmentBusyError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus },
      );
    }
    if (error instanceof BookingLockUnavailableError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus },
      );
    }
    return apiError({ tag: "[Reschedule.Respond]", error });
  }
}
