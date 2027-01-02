/**
 * A mentorship's "completed of total" as every screen prints it. Prisma-free
 * on purpose: the list mappers and Home run it in the browser.
 */

import {
  isCompletedOccurrence,
  schedulableSessionsOf,
} from "@/lib/booking/entitlement";
import { openProposalTarget } from "./learner-affordances";

/** A mentorship the expert approved: its sold sessions are the plan's total. */
const SOLD_MENTORSHIP_STATUSES: ReadonlySet<string> = new Set([
  "APPROVED",
  "APPROVED_PENDING_PAYMENT",
  "COMPLETED",
]);

/** Sold now, or before an open whole-booking move parked it at PENDING. */
function wasSold(
  status: string,
  moveOrigin: string | null | undefined,
): boolean {
  return (
    SOLD_MENTORSHIP_STATUSES.has(status) ||
    (typeof moveOrigin === "string" && SOLD_MENTORSHIP_STATUSES.has(moveOrigin))
  );
}

type SoldTerms = Parameters<typeof schedulableSessionsOf>[0];
type ProposalCarrier = Parameters<typeof openProposalTarget>[0][number];
/** A booking's wrapper: its open move, and its payments where the read carries them. */
type SoldCarrier =
  | (NonNullable<ProposalCarrier> & {
      payments?: ReadonlyArray<{ paymentStatus?: string }> | null;
    })
  | null
  | undefined;

/**
 * A paid mentorship with no session yet is stored PENDING, but nobody answers
 * it: the expert owes its first times.
 */
export function awaitsFirstTimes(plan: {
  kind?: string | null;
  status: string | null | undefined;
  paid?: boolean;
  liveSessions: number;
}): boolean {
  return (
    plan.kind === "MENTORSHIP" &&
    plan.status?.toUpperCase() === "PENDING" &&
    plan.paid === true &&
    plan.liveSessions === 0
  );
}

/** Whether the plan was sold: approved, or paid and waiting for its first times. A request neither paid nor approved has no total to count against. */
export function isSoldPlan(
  status: string,
  appointments: readonly SoldCarrier[],
): boolean {
  const paid = appointments.some((a) =>
    a?.payments?.some((p) => p.paymentStatus === "SUCCEEDED"),
  );
  return (
    (status === "PENDING" && paid) ||
    wasSold(status, openProposalTarget(appointments)?.proposal.originStatus)
  );
}

/** A sold plan totals its sessions sold minus refunded; a never-sold request counts its live rows. */
function soldPlanTotal(
  mentorship: SoldTerms | null | undefined,
  status: string,
  appointments: readonly SoldCarrier[],
  liveCount: number,
): number {
  const sold =
    mentorship && isSoldPlan(status, appointments)
      ? schedulableSessionsOf(mentorship)
      : null;
  return sold ?? liveCount;
}

/**
 * Completed counts held sessions only (COMPLETED or UNVERIFIED, not parked for
 * ops); a voided, parked or not-yet-swept session is not done.
 */
export function planProgressOf(args: {
  mentorship: SoldTerms | null | undefined;
  /** The mentorship's status, upper-cased. */
  status: string;
  appointments: readonly SoldCarrier[];
  /** The plan's live (not cancelled, released or deleted) sessions. */
  live: ReadonlyArray<{ completionStatus?: string | null; parked?: boolean }>;
}): { total: number; completed: number } {
  return {
    total: soldPlanTotal(
      args.mentorship,
      args.status,
      args.appointments,
      args.live.length,
    ),
    completed: args.live.filter((o) => isCompletedOccurrence(o) && !o.parked)
      .length,
  };
}
