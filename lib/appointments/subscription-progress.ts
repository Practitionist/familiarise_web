/**
 * A subscription's "completed of total" as every screen prints it. Prisma-free
 * on purpose: the list mappers and Home run it in the browser.
 */

import {
  isCompletedOccurrence,
  schedulableSessionsOf,
} from "@/lib/booking/entitlement";
import { openProposalTarget } from "./consultee-affordances";

/** A subscription the expert approved: its sold sessions are the plan's total. */
const SOLD_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set([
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
    SOLD_SUBSCRIPTION_STATUSES.has(status) ||
    (typeof moveOrigin === "string" &&
      SOLD_SUBSCRIPTION_STATUSES.has(moveOrigin))
  );
}

type SoldTerms = Parameters<typeof schedulableSessionsOf>[0];
type ProposalCarrier = Parameters<typeof openProposalTarget>[0][number];

/** Whether the plan was sold; a request nobody approved has no total to count against. */
export function isSoldPlan(
  status: string,
  appointments: readonly ProposalCarrier[],
): boolean {
  return wasSold(
    status,
    openProposalTarget(appointments)?.proposal.originStatus,
  );
}

/** A sold plan totals its sessions sold minus refunded; a never-sold request counts its live rows. */
function soldPlanTotal(
  subscription: SoldTerms | null | undefined,
  status: string,
  appointments: readonly ProposalCarrier[],
  liveCount: number,
): number {
  const sold =
    subscription && isSoldPlan(status, appointments)
      ? schedulableSessionsOf(subscription)
      : null;
  return sold ?? liveCount;
}

/**
 * Completed counts held sessions only (COMPLETED or UNVERIFIED, not parked for
 * ops); a voided, parked or not-yet-swept session is not done.
 */
export function planProgressOf(args: {
  subscription: SoldTerms | null | undefined;
  /** The subscription's status, upper-cased. */
  status: string;
  appointments: readonly ProposalCarrier[];
  /** The plan's live (not cancelled, released or deleted) sessions. */
  live: ReadonlyArray<{ completionStatus?: string | null; parked?: boolean }>;
}): { total: number; completed: number } {
  return {
    total: soldPlanTotal(
      args.subscription,
      args.status,
      args.appointments,
      args.live.length,
    ),
    completed: args.live.filter((o) => isCompletedOccurrence(o) && !o.parked)
      .length,
  };
}
