/**
 * which learner overflow actions are honest for each appointment kind.
 *
 * Server routes already 403 impossible actions; the UI must not offer them.
 */

import { moveHasLapsed } from "@/lib/appointments/lapsed-move";
import type { AppointmentKind } from "@/lib/appointments/view-model";

export type LearnerDestructiveAction =
  "cancel-booking" | "cancel-trial" | "leave-event" | "none";

/** Reschedule is 1:1 only — group events are organiser-managed. A trial moves once per side. */
export function learnerMayReschedule(kind: AppointmentKind): boolean {
  return kind === "CONSULTATION" || kind === "MENTORSHIP" || kind === "TRIAL";
}

/** The booking state a move starts from: a confirmed trial, or an approved request. */
export function rescheduleStatusOk(
  kind: AppointmentKind,
  status: string | null | undefined,
): boolean {
  return kind === "TRIAL"
    ? status?.toUpperCase() === "SCHEDULED"
    : status?.toUpperCase() === "APPROVED";
}

/** What destructive action the overflow menu should offer. */
export function learnerDestructiveAction(
  kind: AppointmentKind,
): LearnerDestructiveAction {
  switch (kind) {
    case "CONSULTATION":
    case "MENTORSHIP":
      return "cancel-booking";
    case "TRIAL":
      return "cancel-trial";
    case "WEBINAR":
    case "CLASS":
      return "leave-event";
    default:
      return "none";
  }
}

/**
 * A live reschedule proposal as the reads select it (#1163). Structural, not
 * Prisma-derived: the payload crosses JSON on the client path, so Date fields
 * may arrive as strings.
 */
export interface OpenRescheduleProposal {
  id: string;
  status: string;
  reason: string | null;
  expiresAt: string | Date;
  initiatorRole: string;
  initiatedById: string;
  /** The parent's status before an earlier build's whole-booking move parked it at PENDING. */
  originStatus?: string | null;
  /** The sessions it would move, each booked at its own time until it is accepted. */
  releasedOccurrenceIds?: string[];
  proposedTimes: {
    startsAt: string | Date;
    endsAt: string | Date;
  }[];
}

type AppointmentWithProposals =
  | { id: string; rescheduleRequests?: OpenRescheduleProposal[] }
  | null
  | undefined;

/**
 * The open proposal on a row, and WHICH appointment carries it.
 *
 * The reads already narrow `rescheduleRequests` to open statuses and take one,
 * so presence is the whole test. The id matters because a mentorship row
 * anchors on its next actionable child while the proposal may sit on another
 * child — navigating to the anchor would land on a detail page with no card.
 */
export function openProposalTarget(
  appointments: readonly AppointmentWithProposals[],
): { appointmentId: string; proposal: OpenRescheduleProposal } | null {
  for (const appointment of appointments) {
    const proposal = appointment?.rescheduleRequests?.[0];
    // Past its deadline the original stands; there is nothing to answer.
    if (proposal && !moveHasLapsed(proposal.expiresAt)) {
      return { appointmentId: appointment.id, proposal };
    }
  }
  return null;
}
