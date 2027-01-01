/**
 * Lifecycle bucketing for the appointments VM. One place decides which tab
 * (Upcoming / Needs action / Waiting / Past / Cancelled) a row belongs to; schedule
 * proximity ("Today", "in 45 min") is deliberately NOT a status here — it is
 * derived display text (slots.getProximityLabel), fixing the expert
 * page's old conflation of proximity and lifecycle in a single badge.
 */

import {
  isCancelledLikeStatus,
  isCompletedLikeStatus,
  isPendingPaymentStatus,
  isPendingStatus,
  normalizeStatus,
} from "./status";
import { liveOccurrences, allOccurrencesOver } from "./occurrences";
import { sessionGapOf } from "./normalize";
import { awaitsFirstTimes } from "./mentorship-progress";
import type {
  AppointmentBucket,
  NeedsActionReason,
  OccurrenceVM,
} from "./view-model";

export interface BucketInput {
  status: string | null | undefined;
  occurrences: OccurrenceVM[];
  /** Expert-side event with no Appointment rows yet — always needs scheduling. */
  isUnscheduled?: boolean;
  /** A consultation is one agreed session, so losing it means re-timing it. */
  kind?: string;
  /** DIRECT_CHECKOUT marks a pay-first hold: the learner's to pay, not the expert's to answer. */
  source?: string | null;
  /** Whether that hold's pay window is still open; undefined when the read does not say. */
  holdOpen?: boolean;
  /** A charge on the booking succeeded: a paid plan waiting for its times owes nothing. */
  paid?: boolean;
  /** An open reschedule: the booking waits on the other side's answer, not on a payment. */
  moving?: boolean;
  /** The viewer's side is the one that answers that move; undefined when the caller cannot say. */
  moveToAnswer?: boolean;
  /** The viewer's own webinar or class seat is held on a payment that has not succeeded. */
  unpaidSeat?: boolean;
  /** A mentorship past its end takes no more times. */
  planEnded?: boolean;
  /** Sessions a running mentorship's open plan week has room for; 0 once its last week is full. */
  sessionsToPlace?: number;
  now?: Date;
}

/**
 * Whose list the row is for (#1527). Omitted = the viewer-neutral split, which
 * callers like the learner Home strip still read.
 */
export type BucketViewer = "expert" | "learner";

export interface BucketResult {
  bucket: AppointmentBucket;
  needsActionReason: NeedsActionReason | null;
}

/** The expert has times to set; the learner waits for them. */
const awaitingTimes = (viewer: BucketViewer | undefined): BucketResult => ({
  bucket: viewer === "learner" ? "waiting" : "needsAction",
  needsActionReason: "AWAITING_SCHEDULING",
});

export function deriveBucket(
  input: BucketInput,
  viewer?: BucketViewer,
): BucketResult {
  const { occurrences, isUnscheduled } = input;
  const now = input.now ?? new Date();
  const status = normalizeStatus(input.status);

  // The viewer's own lapsed seat decides placement before the host's event status;
  // an unpaid seat on an ended event can no longer be paid for.
  if (
    input.unpaidSeat &&
    (input.holdOpen === false ||
      isCompletedLikeStatus(status) ||
      isCancelledLikeStatus(status))
  ) {
    return { bucket: "cancelled", needsActionReason: null };
  }
  if (isCancelledLikeStatus(status)) {
    return { bucket: "cancelled", needsActionReason: null };
  }
  if (isCompletedLikeStatus(status)) {
    return { bucket: "past", needsActionReason: null };
  }
  if (isUnscheduled) {
    return { bucket: "needsAction", needsActionReason: "UNSCHEDULED" };
  }
  // A captured payment the status has not caught up with owes nothing.
  if (isPendingPaymentStatus(status) && !input.paid) {
    // A pay window known to be closed is over; nothing is left to pay.
    if (input.holdOpen === false) {
      return { bucket: "cancelled", needsActionReason: null };
    }
    // The expert can't act on an unpaid approval here — Requests owns it.
    return {
      bucket: viewer === "expert" ? "inRequests" : "needsAction",
      needsActionReason: "PAY_NOW",
    };
  }
  // A move waits on the side that answers it. To the side that asked, the
  // session is still on at its time, so a confirmed booking stays where it is.
  if (input.moving && input.moveToAnswer) {
    return { bucket: "needsAction", needsActionReason: "ANSWER_MOVE" };
  }
  if (input.moving && input.moveToAnswer === false && isPendingStatus(status)) {
    return { bucket: "waiting", needsActionReason: "PENDING_APPROVAL" };
  }
  // The viewer's own unpaid seat decides a group row: pay while it holds, else it is over.
  if (input.unpaidSeat) {
    return input.holdOpen === false
      ? { bucket: "cancelled", needsActionReason: null }
      : { bucket: "needsAction", needsActionReason: "PAY_NOW" };
  }
  // A paid plan with no times yet waits on the expert, never on an answer.
  if (
    !input.moving &&
    awaitsFirstTimes({
      kind: input.kind,
      status,
      paid: input.paid,
      liveSessions: liveOccurrences(occurrences).length,
    })
  ) {
    return awaitingTimes(viewer);
  }
  // An unpaid pay-first hold is the learner's to pay; a paid one or a move is not.
  if (
    isPendingStatus(status) &&
    input.source === "DIRECT_CHECKOUT" &&
    !input.paid &&
    !input.moving
  ) {
    if (input.holdOpen === false) {
      return { bucket: "cancelled", needsActionReason: null };
    }
    return {
      bucket: viewer === "expert" ? "inRequests" : "needsAction",
      needsActionReason: "PAY_NOW",
    };
  }
  if (isPendingStatus(status)) {
    let bucket: AppointmentBucket = "needsAction";
    if (viewer === "learner") bucket = "waiting";
    else if (viewer === "expert") bucket = "inRequests";
    return { bucket, needsActionReason: "PENDING_APPROVAL" };
  }
  const active = liveOccurrences(occurrences);
  // Over by the clock: listed under Past, where the badge still waits for the outcome.
  const over = allOccurrencesOver(occurrences, now);
  if (input.planEnded && (over || active.length === 0)) {
    return { bucket: "past", needsActionReason: null };
  }
  // A running plan with room for a session owes times between its weeks; an open move of one waits under Upcoming.
  if (over && active.length > 0 && input.sessionsToPlace) {
    return input.moving
      ? { bucket: "upcoming", needsActionReason: null }
      : awaitingTimes(viewer);
  }
  // An approved booking with no live session is never "past" and never silent.
  const gap = sessionGapOf({
    kind: input.kind,
    rows: occurrences.length,
    liveRows: active.length,
  });
  if (gap) return { bucket: "needsAction", needsActionReason: gap };
  if (over) return { bucket: "past", needsActionReason: null };

  if (active.length > 0 && active.every((s) => s.isTentative)) {
    return { bucket: "needsAction", needsActionReason: "TENTATIVE" };
  }

  return { bucket: "upcoming", needsActionReason: null };
}

/** The time a row is listed at: its next session, else the time an open move keeps until answered. */
export function listedAt(vm: {
  nextAt: Date | null;
  reschedule?: { originalStartsAt: Date | string | null } | null;
}): Date | null {
  const kept = vm.reschedule?.originalStartsAt;
  return vm.nextAt ?? (kept ? new Date(kept) : null);
}

/** The day a row is filed under: its time, or for a seat given back the day it was. */
export function filedAt(
  vm: Parameters<typeof listedAt>[0] & {
    seatReleasedAt?: Date | string | null;
  },
): Date | null {
  return (
    listedAt(vm) ?? (vm.seatReleasedAt ? new Date(vm.seatReleasedAt) : null)
  );
}

/** What a row with no live session says in place of a time. */
export function noSessionLabel(reason: NeedsActionReason | null): string {
  if (reason === "AWAITING_SCHEDULING") return "Awaiting scheduling";
  if (reason === "NEEDS_RESCHEDULING") return "Needs rescheduling";
  if (reason === "ANSWER_MOVE") return "Answer the new time";
  return "Not scheduled";
}
