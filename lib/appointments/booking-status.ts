/**
 * The one status a booking or seat shows to every viewer: one of these words
 * (Requested, Awaiting payment, Confirmed or Registered, Being moved, Waiting
 * on a decision, Completed, Missed, Cancelled, Refunded, Partly refunded) with
 * one plain reason line. An organisation that only pays for a one-to-one reads
 * Waiting for confirmation, then Attended or Missed. A host's own webinar or class keeps its event words, except Waiting on
 * a decision and Missed. Prisma-free: lists, the detail page
 * and the back office all call it. It names what the rows say; legality lives
 * in `lib/booking/transitions.ts`.
 */

import type { BookingHistoryEntity } from "@prisma/client";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import { SUPPORT_NAME } from "@/lib/appointments/move-side";
import { isShortNotice } from "@/lib/booking/lead-time";
import { eventStatusBadge } from "@/lib/labels/session-labels";
import { toneClass, type Tone } from "@/lib/ui/tone";
import { formatCurrencyAmount } from "@/utils/formatting";
import type { PayerAttendance } from "@/lib/booking/payer-attendance";
import { REQUESTED_AGAIN_REASON } from "@/lib/booking/request-again-rules";

/** Where the booking is in its life; several stages share one word. */
export const BOOKING_STAGES = [
  "REQUESTED",
  "AWAITING_PAYMENT",
  "PAYMENT_LAPSED",
  "CONFIRMED",
  "AWAITING_ALLOCATION",
  "BEING_MOVED",
  "AWAITING_DECISION",
  "COMPLETED",
  "CANCELLED",
  "DECLINED",
] as const;
export type BookingStage = (typeof BOOKING_STAGES)[number];

/** Every word; "Registered" is how a seat says Confirmed, and two are only a paying organisation's. */
export const BOOKING_WORDS = [
  "Requested",
  "Awaiting payment",
  "Confirmed",
  "Registered",
  "Being moved",
  "Waiting on a decision",
  "Completed",
  "Waiting for confirmation",
  "Attended",
  "Missed",
  "Cancelled",
  "Refunded",
  "Partly refunded",
] as const;
export type BookingWord = (typeof BOOKING_WORDS)[number];

export type StatusViewer = "EXPERT" | "LEARNER" | "ORG_ADMIN" | "STAFF";

/** One lifecycle edge; `by` is the side that wrote it, null for the system. */
export type HistoryEdgeInput = {
  fromStatus: string;
  toStatus: string;
  reason?: string | null;
  by?: "EXPERT" | "REQUESTER" | "OTHER" | null;
  createdAt?: Date | string | null;
};

/** An open reschedule: who proposed it, the first proposed and the original start. */
export interface OpenRescheduleInput {
  by: "EXPERT" | "REQUESTER" | "OPERATOR";
  /** The viewer proposed it; undefined when the read cannot say (then the side decides). */
  mine?: boolean;
  /** The viewer's side answers it, by accepting, declining or setting the time. */
  toAnswer?: boolean;
  proposedStartsAt: Date | string | null;
  originalStartsAt: Date | string | null;
  /** An earlier build gave the time up when the move was asked for, so it may be taken meanwhile. */
  releasedFirst?: boolean;
  expiresAt: Date | string | null;
}

export interface BookingStatusFacts {
  /** CONSULTATION, MENTORSHIP, WEBINAR, CLASS or TRIAL. */
  kind: string;
  /** The stored lifecycle status of the booking (or the event, for a seat). */
  status: string | null | undefined;
  /** DIRECT_CHECKOUT (pay first) or REQUEST_SUBMITTED. */
  source?: string | null;
  /** The viewer's own seat on a webinar or class. */
  seatStatus?: string | null;
  /** When that seat was given back, for its reason line. */
  seatReleasedAt?: Date | string | null;
  /** Set when that seat was ended by removing its learner: by the host's side, or by our team or nobody we can name. */
  seatRemovedBy?: "HOST" | "OTHER" | null;
  /** The row is a whole webinar or class (a back-office list), not a seat. */
  eventView?: boolean;
  /** A charge on the booking succeeded. */
  paid?: boolean;
  /** When the unpaid pay window closes; null or undefined when none is known. */
  payDeadline?: Date | string | null;
  /** Evidence the hold lapsed: its payment expired or failed and nothing payable is open. */
  payLapsed?: boolean;
  /** An unpaid pay link was minted at some point (reads a history-less EXPIRED row). */
  unpaidLinkSeen?: boolean;
  reschedule?: OpenRescheduleInput | null;
  /** Refunds that have landed, summed, beside what was paid. */
  refunded?: {
    paise: number;
    paidPaise: number;
    currency: string;
    at: Date | string | null;
  } | null;
  /** The learner's refund that is recorded and not sent yet. */
  refundOnItsWay?: { paise: number; currency: string } | null;
  /** Live sessions on the calendar; omitted when the read carries none. */
  sessions?: {
    live: number;
    allTentative: boolean;
    done: boolean;
    /** Every session's time has passed with no outcome recorded yet. */
    awaitingOutcome?: boolean;
  };
  /** Sessions parked for ops (`AWAITING_HUMAN`); the booking settles only once they decide. */
  parkedSessions?: number;
  /** Set only for an organisation that pays and does not host: what it may read of the attendance. */
  attendance?: PayerAttendance;
  /** From `missedSessionOf`: a one-session booking whose session was voided. */
  missed?: { outcome: string | null };
  /** A plan's end has passed; until then held sessions never complete the plan. */
  planEnded?: boolean;
  /** A paid plan waiting for its first or its next placement. */
  planWait?: "CYCLE_1" | "NEXT_CYCLE" | null;
  allocateBy?: Date | string | null;
  nextBatch?: number;
  /** A session of the plan's last week was held; without one the wait never says "Week done". */
  weekHeld?: boolean;
  history?: HistoryEdgeInput[];
  cancelledAt?: Date | string | null;
  /** A short line a completed plan carries (the sessions it never held). */
  completedNote?: string | null;
  names?: { payer: string; expert: string };
}

export interface BookingStatus {
  stage: BookingStage;
  label: string;
  tone: Tone;
  /** One plain sentence under the badge; empty when the word says it all. */
  line: string;
}

export interface BookingStatusOptions {
  now?: Date;
  zone?: string | null;
}

const WORD_TONE: Record<BookingWord, Tone> = {
  Requested: "caution",
  "Awaiting payment": "warning",
  Confirmed: "success",
  Registered: "success",
  "Being moved": "info",
  "Waiting on a decision": "caution",
  Completed: "success",
  "Waiting for confirmation": "neutral",
  Attended: "success",
  Missed: "warning",
  Cancelled: "neutral",
  Refunded: "neutral",
  "Partly refunded": "neutral",
};

const EVENT_TONE: Record<string, Tone> = {
  DRAFT: "caution",
  SCHEDULED: "info",
  COMPLETED: "success",
  CANCELLED: "neutral",
};

const GROUP_KINDS = new Set(["WEBINAR", "CLASS"]);
const ONE_SESSION_KINDS = new Set(["CONSULTATION", "TRIAL", "WEBINAR"]);
const UNPAID_OPEN = new Set([
  "PENDING",
  "APPROVED_PENDING_PAYMENT",
  "AWAITING_PAYMENT",
]);
const CONFIRMED_FAMILY = new Set(["APPROVED", "SCHEDULED", ""]);
const COMPLETED_FAMILY = new Set(["COMPLETED", "CONVERTED"]);
const RELEASED_SEAT = new Set(["CANCELLED", "REFUNDED"]);
// The expert's withdraw-approval and the capture write these reasons.
const WITHDRAWN_BY_EXPERT = "WITHDRAWN_BY_EXPERT";
const PAYMENT_CAPTURED = "payment captured";

const upper = (v: string | null | undefined) => v?.toUpperCase() ?? "";
const cap = (v: string) => v.charAt(0).toUpperCase() + v.slice(1);
const asDate = (v: Date | string | null | undefined): Date | null =>
  v === null || v === undefined ? null : v instanceof Date ? v : new Date(v);
const zoneOf = (zone?: string | null) =>
  zone ??
  (typeof Intl === "undefined"
    ? "UTC"
    : Intl.DateTimeFormat().resolvedOptions().timeZone);

type EndCause =
  | "DECLINED"
  | "UNANSWERED"
  | "UNPLACED"
  | "PAYMENT_LAPSED"
  | "REQUEST_WITHDRAWN"
  | "APPROVAL_WITHDRAWN"
  | "SEAT_RELEASED"
  | "CANCELLED";

/**
 * Set when every live session of a one-session booking was voided: nothing was
 * given, so it never reads Completed. A plan or class says so on its own rows.
 */
export function missedSessionOf(
  kind: string,
  live: ReadonlyArray<{
    completionStatus?: string | null;
    outcome?: string | null;
  }>,
): BookingStatusFacts["missed"] {
  if (!ONE_SESSION_KINDS.has(upper(kind)) || live.length === 0) return;
  if (!live.every((s) => s.completionStatus === "VOIDED")) return;
  return { outcome: live.at(-1)?.outcome ?? null };
}

function missedLine(outcome: string | null, viewer: StatusViewer): string {
  if (outcome === "PLATFORM_OUTAGE") {
    return "The session was lost to a platform problem on our side.";
  }
  if (outcome === "HOST_ABSENT") {
    return viewer === "EXPERT"
      ? "You did not join, so the session does not count."
      : "The expert did not join, so the session does not count.";
  }
  return outcome === "CUT_SHORT"
    ? "The session ended early, so it does not count."
    : "The session does not count.";
}

/** What a paying organisation reads once the session's time has passed. */
const PAYER_WORD: Record<
  NonNullable<PayerAttendance>,
  { label: BookingWord; line: string }
> = {
  WAITING: {
    label: "Waiting for confirmation",
    line: "You can see whether it took place once nobody can report a mistake any more: 48 hours after we record it, or when a report is settled.",
  },
  ATTENDED: { label: "Attended", line: "" },
  ABSENT: { label: "Missed", line: "Your member did not join." },
};

/** Is this a host looking at their own webinar or class? */
function isHostEvent(f: BookingStatusFacts, viewer: StatusViewer): boolean {
  return (
    GROUP_KINDS.has(upper(f.kind)) && (viewer === "EXPERT" || !!f.eventView)
  );
}

/** The latest edge into the booking's current status. */
/** The history entities whose edges describe the booking itself; `edgeInto` reads them oldest first. */
export const LIFECYCLE_HISTORY_ENTITIES: BookingHistoryEntity[] = [
  "CONSULTATION",
  "MENTORSHIP",
  "TRIAL",
  "WEBINAR",
  "CLASS",
];

function edgeInto(f: Pick<BookingStatusFacts, "history">, status: string) {
  const edges = (f.history ?? []).filter((e) => upper(e.toStatus) === status);
  return edges.at(-1) ?? null;
}

/** The edge that closed this booking because the learner requested again, if that is how it ended. */
export function requestedAgainEdge(
  f: Pick<BookingStatusFacts, "history" | "status">,
): HistoryEdgeInput | null {
  const edge = edgeInto(f, upper(f.status));
  return edge?.reason === REQUESTED_AGAIN_REASON ? edge : null;
}

/** Why an EXPIRED or CANCELLED booking ended, read off its history edge. */
function endCause(f: BookingStatusFacts, status: string): EndCause {
  const source = upper(f.source);
  const edge = edgeInto(f, status);
  const from = upper(edge?.fromStatus);
  if (status === "REJECTED") return "DECLINED";
  if (status === "EXPIRED") {
    if (!edge) return f.unpaidLinkSeen ? "PAYMENT_LAPSED" : "UNANSWERED";
    if (from === "APPROVED") return "UNPLACED";
    if (from === "PENDING" && source !== "DIRECT_CHECKOUT") return "UNANSWERED";
    return "PAYMENT_LAPSED";
  }
  if (edge?.reason === WITHDRAWN_BY_EXPERT) return "APPROVAL_WITHDRAWN";
  if (edge && !edge.by && UNPAID_OPEN.has(from)) return "PAYMENT_LAPSED";
  if (
    edge?.by === "REQUESTER" &&
    source === "REQUEST_SUBMITTED" &&
    (from === "PENDING" || from === "APPROVED_PENDING_PAYMENT")
  ) {
    return "REQUEST_WITHDRAWN";
  }
  return "CANCELLED";
}

function stageOf(
  f: BookingStatusFacts,
  now: Date,
): { stage: BookingStage; cause?: EndCause } {
  const status = upper(f.status);
  const kind = upper(f.kind);
  const seat = upper(f.seatStatus);
  const deadline = asDate(f.payDeadline);
  // Lapsed only on evidence: a known deadline passed, or the payment expired or failed.
  // An unknown deadline reads "Awaiting payment" without a countdown.
  const lapsed = (!!deadline && deadline <= now) || f.payLapsed === true;

  // The host cancelling the event and the learner's own seat being released read differently.
  if (RELEASED_SEAT.has(seat)) {
    return {
      stage: "CANCELLED",
      cause: status === "CANCELLED" ? "CANCELLED" : "SEAT_RELEASED",
    };
  }
  // An unpaid seat on an event that has ended can no longer be paid for.
  if (seat === "HELD" && !f.paid && status === "CANCELLED") {
    return { stage: "CANCELLED", cause: "CANCELLED" };
  }
  if (seat === "HELD" && !f.paid && COMPLETED_FAMILY.has(status)) {
    return { stage: "PAYMENT_LAPSED" };
  }
  if (seat === "HELD" && !f.paid) {
    return lapsed ? { stage: "PAYMENT_LAPSED" } : { stage: "AWAITING_PAYMENT" };
  }
  if (status === "REJECTED") return { stage: "DECLINED", cause: "DECLINED" };
  if (status === "EXPIRED" || status === "CANCELLED") {
    const cause = endCause(f, status);
    return cause === "PAYMENT_LAPSED"
      ? { stage: "PAYMENT_LAPSED", cause }
      : { stage: "CANCELLED", cause };
  }
  // A parked session outranks a stored COMPLETED: nothing settles until ops decide.
  const parked = (f.parkedSessions ?? 0) > 0;
  if (status === "COMPLETED" && parked) {
    return { stage: "AWAITING_DECISION" };
  }
  if (COMPLETED_FAMILY.has(status)) return { stage: "COMPLETED" };
  if (f.reschedule) return { stage: "BEING_MOVED" };
  if (f.planWait) return { stage: "AWAITING_ALLOCATION" };
  if (status === "DRAFT") return { stage: "AWAITING_ALLOCATION" };
  if (UNPAID_OPEN.has(status)) {
    const payFirst = upper(f.source) === "DIRECT_CHECKOUT" || kind === "TRIAL";
    if (f.paid) return { stage: payFirst ? "CONFIRMED" : "REQUESTED" };
    if (status === "PENDING" && !payFirst) return { stage: "REQUESTED" };
    return lapsed ? { stage: "PAYMENT_LAPSED" } : { stage: "AWAITING_PAYMENT" };
  }
  const sessions = f.sessions;
  if (sessions && sessions.live === 0) return { stage: "AWAITING_ALLOCATION" };
  if (CONFIRMED_FAMILY.has(status) && sessions) {
    if (sessions.allTentative) {
      return { stage: f.paid ? "CONFIRMED" : "AWAITING_PAYMENT" };
    }
    // A plan completes at its stored end or its plan end, not when the placed sessions are held.
    const finished = kind !== "MENTORSHIP" || f.planEnded;
    const over = sessions.done || sessions.awaitingOutcome;
    if (finished && over && parked) {
      return { stage: "AWAITING_DECISION" };
    }
    if (sessions.done && finished) return { stage: "COMPLETED" };
  }
  // A read without sessions still knows a one-session booking, or a plan past its end, with a parked session is over.
  if (
    !sessions &&
    parked &&
    CONFIRMED_FAMILY.has(status) &&
    (ONE_SESSION_KINDS.has(kind) || (kind === "MENTORSHIP" && f.planEnded))
  ) {
    return { stage: "AWAITING_DECISION" };
  }
  return { stage: "CONFIRMED" };
}

function wordOf(
  stage: BookingStage,
  f: BookingStatusFacts,
  viewer: StatusViewer,
): BookingWord {
  switch (stage) {
    case "REQUESTED":
      return "Requested";
    case "AWAITING_PAYMENT":
      return "Awaiting payment";
    case "BEING_MOVED":
      return "Being moved";
    case "AWAITING_DECISION":
      return "Waiting on a decision";
    case "COMPLETED":
      return "Completed";
    case "CONFIRMED":
    case "AWAITING_ALLOCATION":
      return GROUP_KINDS.has(upper(f.kind)) && viewer !== "EXPERT"
        ? "Registered"
        : "Confirmed";
    default: {
      const back = f.refunded;
      if (!back || back.paise <= 0) return "Cancelled";
      // Billing's words: Refunded only once everything paid has come back.
      return back.paise < back.paidPaise ? "Partly refunded" : "Refunded";
    }
  }
}

const APPENDS_PARKED_LINE = new Set<BookingStage>([
  "AWAITING_ALLOCATION",
  "BEING_MOVED",
]);

/** A booking waiting on a decision, counted: staff are pointed at the queue, others are told what happens. */
function waitingLine(parked: number, viewer: StatusViewer): string {
  const one = parked <= 1;
  if (viewer === "STAFF") {
    return one
      ? "A session is in Sessions that need a decision; settlement waits for it."
      : `${parked} sessions are in Sessions that need a decision; settlement waits for them.`;
  }
  return one
    ? "Our team is checking what happened in a session. This booking settles once they decide."
    : `Our team is checking what happened in ${parked} sessions. This booking settles once they decide.`;
}

/** A live booking keeps its word; its parked sessions are named under it. */
function parkedLine(f: BookingStatusFacts): string {
  const n = f.parkedSessions ?? 0;
  if (n === 0) return "";
  return n === 1
    ? "1 session is waiting on a decision."
    : `${n} sessions are waiting on a decision.`;
}

function reasonOf(
  stage: BookingStage,
  cause: EndCause | undefined,
  word: BookingWord,
  f: BookingStatusFacts,
  viewer: StatusViewer,
  zone: string,
  now: Date,
): string {
  const expert = f.names?.expert ?? "the expert";
  const payer = f.names?.payer ?? "the learner";
  const isExpert = viewer === "EXPERT";
  const isLearner = viewer === "LEARNER";
  const day = (d: Date) => formatInViewerZone(d, zone, "d MMM");
  const dayTime = (d: Date) => formatInViewerZone(d, zone, "EEE d MMM, h:mm a");
  const deadline = asDate(f.payDeadline);
  // Billing's words for the same money.
  const onItsWay =
    isLearner && f.refundOnItsWay
      ? `${formatCurrencyAmount(f.refundOnItsWay.paise, f.refundOnItsWay.currency)} refund on its way.`
      : "";

  if ((word === "Refunded" || word === "Partly refunded") && f.refunded) {
    const at = asDate(f.refunded.at);
    const amount = formatCurrencyAmount(f.refunded.paise, f.refunded.currency);
    const money = at
      ? `${amount} refunded on ${day(at)}.`
      : `${amount} refunded.`;
    // How it ended, and by whom, is read before what came back.
    const ended =
      stage === "CANCELLED" || stage === "DECLINED"
        ? endedReason(cause, f, viewer, expert, payer, day)
        : "";
    return [ended, money, onItsWay].filter(Boolean).join(" ");
  }
  switch (stage) {
    case "REQUESTED":
      if (f.paid) return `Paid; ${expert} is asked to approve next.`;
      if (isExpert) return `${cap(payer)} is waiting for your answer.`;
      return `Waiting for ${expert} to answer (within 48 hours).`;
    case "AWAITING_PAYMENT":
      if (!deadline)
        return isLearner
          ? "Pay to confirm it."
          : `Waiting for ${payer} to pay.`;
      return isLearner
        ? `Pay by ${dayTime(deadline)}.`
        : `${cap(payer)} has until ${dayTime(deadline)} to pay.`;
    case "AWAITING_ALLOCATION": {
      if (upper(f.status) === "DRAFT")
        return "Publish it once a session is set.";
      const by = asDate(f.allocateBy);
      if (f.planWait === "NEXT_CYCLE") {
        const next = f.nextBatch ?? 0;
        const wait = isExpert
          ? `Set times for the next ${next}.`
          : `${cap(expert)} is placing the next ${next}.`;
        return f.weekHeld ? `Week done. ${wait}` : wait;
      }
      if (isExpert) {
        if (by)
          return `Paid. Set times for the first sessions by ${dayTime(by)}.`;
        return f.planWait === "CYCLE_1"
          ? "Paid. Set times for the first sessions within 48 hours of the payment."
          : "Set times for the sessions.";
      }
      if (f.planWait === "CYCLE_1" && by && by.getTime() <= now.getTime()) {
        return isLearner
          ? `Paid. ${cap(expert)} has not arranged times yet; they were due by ${dayTime(by)}. You can cancel this plan from this page.`
          : `Paid. ${cap(expert)} has not arranged times yet; they were due by ${dayTime(by)}.`;
      }
      return f.planWait === "CYCLE_1"
        ? isLearner
          ? "Paid. Your expert is arranging times (within 48 hours)."
          : `Paid. ${cap(expert)} is arranging times (within 48 hours).`
        : `${cap(expert)} has not placed the sessions on the calendar yet.`;
    }
    case "BEING_MOVED": {
      const r = f.reschedule;
      if (!r) return "";
      const mine =
        r.mine ??
        ((r.by === "EXPERT" && isExpert) ||
          (r.by === "REQUESTER" && isLearner));
      const opener =
        r.by === "OPERATOR" ? SUPPORT_NAME : r.by === "EXPERT" ? expert : payer;
      const who = cap(mine ? "you" : opener);
      const proposed = asDate(r.proposedStartsAt);
      const original = asDate(r.originalStartsAt);
      const asked = proposed
        ? `${who} proposed ${dayTime(proposed)}`
        : `${who} asked for a new time`;
      const until = proposed ? "that is accepted" : "one is set";
      const place = r.releasedFirst
        ? `originally ${original && dayTime(original)}`
        : `it stays on ${original && dayTime(original)} until ${until}`;
      const line = original ? `${asked}; ${place}.` : `${asked}.`;
      const by = asDate(r.expiresAt);
      if (!by) return line;
      const answerer = r.by === "EXPERT" ? payer : expert;
      const answersHere =
        !mine && (isExpert || (isLearner && r.by !== "OPERATOR"));
      const ask = answersHere
        ? `Answer by ${dayTime(by)}.`
        : `${cap(answerer)} has until ${dayTime(by)} to answer.`;
      const kept =
        !r.releasedFirst ||
        (original && isShortNotice(original.getTime(), now.getTime()));
      return `${line} ${ask} If nobody answers by then, the original time stands${kept ? "" : " where it is still free"}.`;
    }
    case "CONFIRMED":
      if (f.paid && f.sessions?.allTentative) {
        return "Payment received; the session is being locked in.";
      }
      if (parkedLine(f)) return parkedLine(f);
      return f.sessions?.awaitingOutcome
        ? "This session's time has passed. We're confirming what happened."
        : "";
    case "AWAITING_DECISION":
      return waitingLine(f.parkedSessions ?? 1, viewer);
    case "COMPLETED":
      return f.completedNote ?? "";
    case "PAYMENT_LAPSED":
      // The learner closed the lapsed link themselves to book again.
      if (requestedAgainEdge(f)) {
        return isLearner
          ? "You closed this payment link and requested again."
          : "The learner closed this payment link and requested again.";
      }
      return "Payment was not completed in time.";
    default:
      return [endedReason(cause, f, viewer, expert, payer, day), onItsWay]
        .filter(Boolean)
        .join(" ");
  }
}

function endedReason(
  cause: EndCause | undefined,
  f: BookingStatusFacts,
  viewer: StatusViewer,
  expert: string,
  payer: string,
  day: (d: Date) => string,
): string {
  const isExpert = viewer === "EXPERT";
  const isLearner = viewer === "LEARNER";
  switch (cause) {
    case "DECLINED":
      return isExpert
        ? "You declined this request."
        : "The expert declined this request.";
    case "UNANSWERED":
      return isExpert
        ? "You did not answer in 48 hours."
        : "The expert did not answer in 48 hours.";
    case "UNPLACED":
      return isExpert
        ? "You did not place the sessions in time."
        : "The expert did not place the sessions in time.";
    case "REQUEST_WITHDRAWN":
      return isLearner
        ? "You withdrew this request."
        : `${cap(payer)} withdrew this request.`;
    case "SEAT_RELEASED": {
      const at = asDate(f.seatReleasedAt);
      const when = at ? ` on ${day(at)}` : "";
      if (f.seatRemovedBy === "HOST")
        return `The host removed you from this event${when}.`;
      return f.seatRemovedBy === "OTHER"
        ? `You were removed from this event${when}.`
        : `Your place on this event was released${when}.`;
    }
    case "APPROVAL_WITHDRAWN":
      return isExpert
        ? "You withdrew the approval before it was paid."
        : `${cap(expert)} withdrew the approval before it was paid.`;
    default: {
      const status = upper(f.status);
      const edge = edgeInto(f, status);
      if (RELEASED_SEAT.has(upper(f.seatStatus))) {
        let canceller = "";
        if (edge?.by === "EXPERT") canceller = " by the host";
        // As the cancel notice says it, for staff and an organisation alike.
        else if (edge?.by === "OTHER") canceller = " by the platform";
        return `This event was cancelled${canceller}.`;
      }
      const at = asDate(edge?.createdAt ?? f.cancelledAt);
      const by = edge?.by;
      const mine =
        (by === "EXPERT" && isExpert) || (by === "REQUESTER" && isLearner);
      let who = "";
      if (mine) who = " by you";
      else if (by === "EXPERT") who = ` by ${expert}`;
      else if (by === "REQUESTER") who = ` by ${payer}`;
      // With no history edge or date there is no reason to give; the chip already says Cancelled.
      if (!who && !at) return "";
      return `Cancelled${who}${at ? ` on ${day(at)}` : ""}.`;
    }
  }
}

/** The badge word, its tone and the reason line for this viewer. */
export function bookingStatus(
  f: BookingStatusFacts,
  viewer: StatusViewer,
  options: BookingStatusOptions = {},
): BookingStatus {
  const now = options.now ?? new Date();
  const zone = zoneOf(options.zone);
  const { stage, cause } = stageOf(f, now);
  const status = upper(f.status);
  if (f.attendance && (stage === "COMPLETED" || stage === "CONFIRMED")) {
    const { label, line } = PAYER_WORD[f.attendance];
    return { stage, label, tone: WORD_TONE[label], line };
  }
  // A voided session reads Missed to every viewer, whatever status is stored.
  if (f.missed && (stage === "COMPLETED" || stage === "CONFIRMED")) {
    return {
      stage,
      label: "Missed",
      tone: WORD_TONE.Missed,
      line: missedLine(f.missed.outcome, viewer),
    };
  }
  if (
    isHostEvent(f, viewer) &&
    status in EVENT_TONE &&
    stage !== "AWAITING_DECISION"
  ) {
    return {
      stage,
      label: eventStatusBadge(status).label,
      tone: EVENT_TONE[status],
      line: parkedLine(f),
    };
  }
  const word = wordOf(stage, f, viewer);
  const line = reasonOf(stage, cause, word, f, viewer, zone, now);
  return {
    stage,
    label: word,
    tone: WORD_TONE[word],
    // A placement or move prompt stays first; the parked sessions are named after it.
    line:
      APPENDS_PARKED_LINE.has(stage) && parkedLine(f)
        ? [line, parkedLine(f)].filter(Boolean).join(" ")
        : line,
  };
}

/** `StatusBadge` props for a status. */
export function bookingStatusBadge(s: Pick<BookingStatus, "label" | "tone">) {
  return { label: s.label, ...toneClass(s.tone) };
}

/** The first edge that is the expert approving a submitted request, if any. */
export function expertApproval(
  f: Pick<BookingStatusFacts, "history" | "source">,
): HistoryEdgeInput | null {
  if (upper(f.source) === "DIRECT_CHECKOUT") return null;
  return (
    (f.history ?? []).find(
      (e) =>
        upper(e.fromStatus) === "PENDING" &&
        (upper(e.toStatus) === "APPROVED" ||
          upper(e.toStatus) === "APPROVED_PENDING_PAYMENT") &&
        e.reason !== PAYMENT_CAPTURED,
    ) ?? null
  );
}
