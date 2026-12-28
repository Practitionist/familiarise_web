import { DisputeStatus } from "@prisma/client";

import type { Tone } from "@/lib/ui/tone";

/** The five states the Disputes pages show over the nine stored statuses. Display only. */
export const DISPUTE_STATES = [
  "needs_response",
  "under_review",
  "won",
  "lost",
  "closed",
] as const;
export type DisputeState = (typeof DISPUTE_STATES)[number];

/** Every stored status has exactly one state; a refunded charge ended without a verdict, so it reads as closed. */
const STATE_OF_STATUS: Record<DisputeStatus, DisputeState> = {
  NEEDS_RESPONSE: "needs_response",
  WARNING_NEEDS_RESPONSE: "needs_response",
  UNDER_REVIEW: "under_review",
  WARNING_UNDER_REVIEW: "under_review",
  WON: "won",
  LOST: "lost",
  CLOSED: "closed",
  CHARGE_REFUNDED: "closed",
  WARNING_CLOSED: "closed",
};

export function disputeStateOf(status: DisputeStatus): DisputeState {
  return STATE_OF_STATUS[status];
}

const statusesIn = (state: DisputeState): DisputeStatus[] =>
  Object.values(DisputeStatus).filter(
    (status) => STATE_OF_STATUS[status] === state,
  );

export const DISPUTE_STATE_STATUSES: Record<
  DisputeState,
  readonly DisputeStatus[]
> = {
  needs_response: statusesIn("needs_response"),
  under_review: statusesIn("under_review"),
  won: statusesIn("won"),
  lost: statusesIn("lost"),
  closed: statusesIn("closed"),
};

export const DISPUTE_STATE_BADGE: Record<
  DisputeState,
  { label: string; tone: Tone }
> = {
  needs_response: { label: "Needs our evidence", tone: "warning" },
  under_review: { label: "With the bank", tone: "info" },
  won: { label: "We won", tone: "success" },
  lost: { label: "We lost", tone: "critical" },
  closed: { label: "Closed", tone: "neutral" },
};

export const disputeStateBadge = (status: DisputeStatus) =>
  DISPUTE_STATE_BADGE[disputeStateOf(status)];

/** A list filter: the open set the Disputes badge counts, or one state. */
export const OPEN_DISPUTES_VIEW = "open";
export const DISPUTE_VIEWS = [OPEN_DISPUTES_VIEW, ...DISPUTE_STATES] as const;
export type DisputeView = (typeof DISPUTE_VIEWS)[number];

const DAY_MS = 24 * 60 * 60 * 1000;

/** Days inside which a response is "due this week": the summary line and the rows it counts. */
export const RESPONSE_DUE_SOON_DAYS = 7;
/** At this many days left or fewer, the deadline reads as urgent. */
const URGENT_DAYS = 2;

export interface DisputeDeadline {
  /** "3 days left" or "Overdue by 2 days". */
  text: string;
  overdue: boolean;
  /** Overdue, or two days or fewer left. */
  urgent: boolean;
  /** Overdue, or due within `RESPONSE_DUE_SOON_DAYS`. */
  dueSoon: boolean;
}

const days = (count: number) => (count === 1 ? "1 day" : `${count} days`);

/**
 * How long is left to answer by `dueAt`, in the words every surface uses; null
 * when there is no readable date.
 */
export function responseDeadline(
  dueAt: string | Date | null | undefined,
  now: number,
): DisputeDeadline | null {
  if (!dueAt) return null;
  const left = new Date(dueAt).getTime() - now;
  if (Number.isNaN(left)) return null;
  if (left < 0) {
    const late = Math.max(1, Math.ceil(-left / DAY_MS));
    return {
      text: `Overdue by ${days(late)}`,
      overdue: true,
      urgent: true,
      dueSoon: true,
    };
  }
  const daysLeft = Math.ceil(left / DAY_MS);
  return {
    text: daysLeft === 0 ? "Due now" : `${days(daysLeft)} left`,
    overdue: false,
    urgent: daysLeft <= URGENT_DAYS,
    dueSoon: left <= RESPONSE_DUE_SOON_DAYS * DAY_MS,
  };
}

/**
 * The response deadline of a dispute that waits on us; null once evidence is
 * in, a verdict is reached, or when the gateway sent no date.
 */
export function disputeDeadline(
  dispute: { status: DisputeStatus; dueAt: string | Date | null },
  now: number,
): DisputeDeadline | null {
  if (disputeStateOf(dispute.status) !== "needs_response") return null;
  return responseDeadline(dispute.dueAt, now);
}
