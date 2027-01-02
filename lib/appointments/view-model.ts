import type { TAppointment } from "@/types/appointment";
import type { BookingStatusFacts, OpenRescheduleInput } from "./booking-status";

/**
 * Normalized appointment view-model shared by the expert and learner
 * appointments surfaces. The two dashboards read very different shapes
 * (learner: 5-type grouped union; expert: flat TAppointment[] plus
 * trials/unscheduled side-queries) — each side has a mapper into this VM so
 * the list/hero/sheet/calendar components render one type.
 */

export type AppointmentKind =
  "CONSULTATION" | "MENTORSHIP" | "WEBINAR" | "CLASS" | "TRIAL";

/**
 * `waiting` (learner: awaiting the expert's approval) and `inRequests`
 * (expert: pre-confirmation work the Requests inbox owns) are
 * per-viewer splits of what used to be "Needs action".
 */
export type AppointmentBucket =
  "upcoming" | "needsAction" | "waiting" | "inRequests" | "past" | "cancelled";

export type NeedsActionReason =
  | "PAY_NOW"
  | "PENDING_APPROVAL"
  | "UNSCHEDULED"
  | "TENTATIVE"
  /** Approved, and no session has been placed yet (a plan awaiting its first cycle). */
  | "AWAITING_SCHEDULING"
  /** Approved, but every session it had was released or cancelled. */
  | "NEEDS_RESCHEDULING"
  /** The other side proposed a move; the viewer answers it. */
  | "ANSWER_MOVE";

/**
 * Minimal structural occurrence shape. Both Prisma's bare AppointmentOccurrence
 * and the relation-carrying TAppointmentOccurrence satisfy it, and API payloads
 * may deliver dates as ISO strings — consumers must go through `new Date(...)`.
 */
export interface OccurrenceLike {
  id: string;
  appointmentId?: string | null;
  startsAt: Date | string;
  endsAt?: Date | string | null;
  isTentative: boolean;
  completionStatus?: string | null;
  outcome?: string | null;
  /** A10 soft-delete tombstone (#676) — a set value means the row is gone. */
  deletedAt?: Date | string | null;
  /** Stamped by the reader: the session is parked for ops (`AWAITING_HUMAN`). */
  parked?: boolean;
  meeting?: {
    id: string;
    endedAt: Date | string | null;
    /** #1270 — required; see the note in lib/appointments/occurrences.ts. */
    endedReason: string | null;
  } | null;
}

/**
 * The scheduling fields, and nothing else.
 *
 * `readAppointmentDetail`'s occurrences are built with `include`, so each row
 * also drags along the session's recording URLs. Those rows are fine to READ
 * on the server, but handing one to a client component serializes all of it
 * into the RSC payload. Same class of leak as the expert-PII one #946
 * fixed with a select-allowlist; this is that allowlist, applied on the way
 * out.
 */
export function toOccurrenceLike(row: OccurrenceLike): OccurrenceLike {
  return {
    id: row.id,
    appointmentId: row.appointmentId ?? null,
    startsAt: row.startsAt,
    endsAt: row.endsAt ?? null,
    isTentative: row.isTentative,
    completionStatus: row.completionStatus ?? null,
    deletedAt: row.deletedAt ?? null,
  };
}

/** One held call as the list, hero, sheet and timeline render it (#1554). */
export interface OccurrenceVM {
  occurrenceId: string;
  /** Owning appointment — differs per call inside subscription/class groups. */
  appointmentId: string | null;
  startsAt: Date;
  endsAt: Date | null;
  isTentative: boolean;
  /** Raw OccurrenceCompletionStatus (CANCELLED/RESCHEDULED mark a dead call). */
  completionStatus: string | null;
  /** Persisted OccurrenceOutcome (DELIVERED, CUT_SHORT, *_NO_SHOW, INCONCLUSIVE). */
  outcome?: string | null;
  /** Meeting ended early by the host — the call is over regardless of endsAt. */
  meetingEndedAt: Date | null;
  /**
   * #1270 — carried alongside `meetingEndedAt` because the two are only
   * meaningful together. A session ended by Stream's 30-second inactivity
   * timeout is not a session the host closed, and treating them alike locked
   * people out of their own booking mid-hour.
   */
  meetingEndedReason: string | null;
  /** Parked for ops: the session reads "Waiting on a decision". */
  parked: boolean;
}

export interface PersonVM {
  name: string;
  image: string | null;
  /** A host's webinar or class audience: a label, never a person to address. */
  audience?: boolean;
}

export interface AppointmentVMRaw {
  /** What the existing action hooks (join/cancel/reschedule/timings) consume. */
  appointment?: TAppointment;
  /** Future/ongoing occurrences in action-hook shape (learner useEventActions input). */
  rawOccurrences?: OccurrenceLike[];
  /** All child appointments of a subscription/class group, sorted. */
  groupAppointments?: TAppointment[];
  /** The original role-specific list item (trial, unscheduled event, …). */
  source?: unknown;
  /** Live buyer seats on a webinar or class (HELD, CONFIRMED, ATTENDED); gates Set times and Move. */
  liveSeats?: number;
}

export interface AppointmentVM {
  /** Stable row key — synthetic for unscheduled rows. */
  id: string;
  /** Null ⇒ no detail page exists for this row (Sheet-only). */
  appointmentId: string | null;
  kind: AppointmentKind;
  title: string;
  /** The "other side" — expert for learner views, learner/host for expert views. */
  counterpart: PersonVM;
  /**
   * The expert delivering this booking, for surfaces that need to load
   * their availability (the reschedule picker).
   *
   * Required rather than optional so the compiler names every mapper: it is
   * NOT derivable from `raw.appointment` on the learner side, where the read
   * starts at the Consultation and nests the appointment beneath it — leaving
   * the plan a sibling, not a child. Reading it off the appointment there
   * silently yields null, which reads as "this expert has no availability"
   * rather than as a bug.
   */
  expertProfileId: string | null;
  /** Whether that expert's public profile is served; set by the detail mapper, absent on list rows. */
  expertProfileIsPublic?: boolean;
  /** Normalized (uppercase) lifecycle status from the owning event's enum. */
  status: string;
  bucket: AppointmentBucket;
  needsActionReason: NeedsActionReason | null;
  /** Sort/day-group anchor: next upcoming call, else the most recent one. */
  nextAt: Date | null;
  /** Full timeline (every occurrence, past + future), chronological. */
  occurrences: OccurrenceVM[];
  /**
   * Multi-call (subscription/class) progress; null for one-off events. A host's class that can
   * still take sessions also carries `scheduled`, and its total is then the plan's.
   */
  group: { total: number; completed: number; scheduled?: number } | null;
  /** Secondary descriptor line (plan cadence, duration, …). */
  meta: string | null;
  organizationId: string | null;
  pendingPaymentUrl: string | null;
  /** #1775 P-1 — the payable Payment behind the pay-link; keys the pay page. */
  pendingPaymentId?: string | null;
  collaborators: Array<PersonVM & { role: string }>;
  /** The Trial row's id, for its branded checkout page; null for other kinds. */
  trialId?: string | null;
  /** DIRECT_CHECKOUT or REQUEST_SUBMITTED, where the read carries it. */
  bookingSource?: string | null;
  /** The viewer's own seat on a webinar or class. */
  seatStatus?: string | null;
  /** When the learner's own seat was released, for its Cancelled line. */
  seatReleasedAt?: Date | string | null;
  /** Who removed the learner from that seat, when that is how it ended. */
  seatRemovedBy?: "HOST" | "OTHER" | null;
  /** A charge on the booking succeeded; undefined when the read does not say. */
  paid?: boolean;
  /** When the unpaid pay window closes; null when none is open, undefined when not read. */
  payDeadline?: Date | null;
  /** The hold lapsed on evidence: its payment expired or failed with nothing payable left. */
  payLapsed?: boolean;
  reschedule?: OpenRescheduleInput | null;
  /** Refunds that have landed on the booking, summed; null when none. */
  refunded?: BookingStatusFacts["refunded"];
  /** A refund recorded and not sent yet, where the learner's own read carries it. */
  refundOnItsWay?: BookingStatusFacts["refundOnItsWay"];
  /** An unpaid pay link was minted at some point, so a history-less EXPIRED row lapsed unpaid. */
  unpaidLinkSeen?: boolean;
  /** The booking's EXPIRED edge, where the read carries it, for its end reason. */
  history?: BookingStatusFacts["history"];
  /** Sessions parked for ops, counted by the reader with `AWAITING_HUMAN`. */
  parkedSessions?: number;
  /** A mentorship's plan end has passed; until then it never reads finished. */
  planEnded?: boolean;
  /**
   * A mentorship's sessions the allocate page would place now (`placeableNow`):
   * the open plan week's batch, 0 when no week has room. Absent on other kinds.
   */
  sessionsToPlace?: number;
  /** Expert view: the viewer's own role on a collaborative event. */
  collaboratorRole: string | null;
  raw: AppointmentVMRaw;
}

export function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

export function toDateOrNull(
  value: Date | string | null | undefined,
): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

export function toOccurrenceVM(row: OccurrenceLike): OccurrenceVM {
  return {
    occurrenceId: row.id,
    appointmentId: row.appointmentId ?? null,
    startsAt: toDate(row.startsAt),
    endsAt: toDateOrNull(row.endsAt),
    isTentative: row.isTentative,
    completionStatus: row.completionStatus ?? null,
    outcome: row.outcome ?? null,
    meetingEndedAt: toDateOrNull(row.meeting?.endedAt),
    meetingEndedReason: row.meeting?.endedReason ?? null,
    parked: row.parked === true,
  };
}

export function sortOccurrences(occurrences: OccurrenceVM[]): OccurrenceVM[] {
  return [...occurrences].sort(
    (a, b) => a.startsAt.getTime() - b.startsAt.getTime(),
  );
}

/**
 * The expert delivering this appointment, when the payload carries a plan.
 *
 * The reschedule proposal UI needs it to render that expert's availability,
 * so the learner picks a real bookable time rather than guessing and hoping.
 * Group events return null: they are organizer-rescheduled only, so no proposal
 * surface is offered for them.
 */
