import type { Tx } from "@/lib/prisma";
/**
 * Central guarded status transitions for the B2C booking lifecycles — the
 * consumer-side sibling of `lib/enterprise/transitions.ts` (#836, #837).
 *
 * Same doctrine (docs/enterprise/70-design-decisions/13-postgres-native-concurrency.md):
 * the allowed-from set is baked into the UPDATE's WHERE clause, so an illegal
 * transition — a capture webhook racing a cancel, a stale expert tab
 * approving a cancelled request, a double-submitted decline — matches zero
 * rows instead of corrupting state. The WHERE clause is the state machine;
 * app-level pre-checks are only friendly error text.
 *
 * Maps are keyed by TARGET state: `ALLOWED_FROM[to]` lists the only states
 * the row may currently be in. Dependency-light (Prisma types only).
 */
import type {
  BookingHistoryEntity,
  Prisma,
  AppointmentStatus,
  RescheduleRequestStatus,
  OccurrenceCompletionStatus,
  TrialStatus,
  ScheduledEventStatus,
} from "@prisma/client";

import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { casMiss } from "@/lib/cron/run-counters";
import { reportSentryMessage } from "@/lib/observability/report";

/**
 * The two `fromStatus` values on `BookingStatusHistory` that are NOT members of
 * any status enum.
 *
 * The column is a bare `String` because seven lifecycles with seven different
 * enums share one log (see the model comment), so these two cannot be enum
 * members — they have to be named constants, which is what makes them a
 * documented part of the audit format instead of a magic string that four files
 * had to spell identically.
 *
 * `CREATED` — "this row never moved; it is the creation record". Defensible and
 * load-bearing: `appendCreationHistory` writes one per booking, and
 * `lib/booking/response-rate.ts` uses them as the request's clock (the EARLIEST
 * `fromStatus: CREATED` row per entity is when the learner asked). A booking that
 * exists and has never moved must still have a timeline, and NULL cannot say that
 * without being indistinguishable from a lost pre-read.
 *
 * `UNKNOWN` — "the pre-read did not see this row, so its from-status was not
 * captured". Honest, but a gap in an audit trail must be COUNTABLE, so
 * `appendHistory` reports it. It is never a silent "we don't know": the
 * transition itself is real — `updateManyAndReturn` returned the row's id — and
 * only the from-status is missing. Dropping the row instead would lose the
 * `toStatus`, which is the part recording what actually happened.
 */
export const HISTORY_FROM_CREATED = "CREATED";
export const HISTORY_FROM_UNKNOWN = "UNKNOWN";

// #1319 A12 — every guarded transition appends one BookingStatusHistory row in
// the same tx. The from-status is read before the CAS because updateMany
// cannot return the pre-image; a lost race between the read and the write logs
// a stale from-status on an append-only audit row, never a wrong state change.
type HistoryTx = Pick<Tx, "bookingStatusHistory">;
interface HistoryMeta {
  /** Audit attribution. Optional so no existing caller changes. */
  actorUserId?: string | null;
  reason?: string | null;
  organizationId?: string | null;
  /**
   * #1333 — optional because every helper below resolves it from the row's own
   * pre-image when the caller omits it. A caller that knows better still wins.
   */
  appointmentId?: string | null;
  /** One instant for every row a single act writes, so the act is countable as one. */
  at?: Date;
  /** The row's own id, for a caller that writes one row and finds it again by that id. */
  historyId?: string;
}
async function appendHistory(
  tx: HistoryTx,
  entity: BookingHistoryEntity,
  entityId: string,
  fromStatus: string | null | undefined,
  toStatus: string,
  meta: HistoryMeta,
): Promise<void> {
  if (fromStatus === null || fromStatus === undefined) {
    // An audit trail must not record "we don't know" quietly. The A12 pre-read
    // missed this row — `transitionOccurrenceCompletion` says so directly for a
    // row that entered the from-set after the pre-read — and the durable row is
    // about to say the same thing forever. One report per occurrence makes the
    // rate answerable; `toStatus` is still recorded, because the transition DID
    // happen and dropping the row would lose the only record of it.
    //
    // `expected: true` so this is not an error-budget line: it is the documented
    // cost of reading before writing, not a fault.
    //
    // Wrapped because this runs INSIDE the caller's transaction. Telemetry must
    // never be the reason a booking fails — the same rule as the contention
    // report in utils/appointmentlock.ts.
    try {
      reportSentryMessage("booking history from-status pre-read missed", {
        subsystem: "bookings",
        op: "status-history",
        expected: true,
        extra: { entity, entityId, toStatus },
      });
    } catch {
      // Losing this line costs observability, nothing else.
    }
  }
  await tx.bookingStatusHistory.create({
    data: {
      ...(meta.historyId ? { id: meta.historyId } : {}),
      entity,
      entityId,
      fromStatus: fromStatus ?? HISTORY_FROM_UNKNOWN,
      toStatus,
      actorUserId: meta.actorUserId ?? null,
      reason: meta.reason ?? null,
      organizationId: meta.organizationId ?? null,
      appointmentId: meta.appointmentId ?? null,
      ...(meta.at ? { createdAt: meta.at } : {}),
    },
  });
}

/**
 * The one history row that is not a transition (#1333). Creation moves nothing,
 * so a freshly created request had an empty timeline until its first CAS fired —
 * the staff surface read "nothing has moved on this booking yet" for every new
 * booking. The from-status is `HISTORY_FROM_CREATED`, deliberately not the null
 * sentinel: `appendHistory` renders null as `HISTORY_FROM_UNKNOWN`, which on this
 * surface means "a concurrent writer moved the row between the pre-read and the
 * update", and creation is not that.
 *
 * Callers must invoke this in the same transaction as the create, so a booking
 * that exists always has its opening row.
 */
export async function appendCreationHistory(
  tx: HistoryTx,
  entity: BookingHistoryEntity,
  entityId: string,
  initialStatus: string,
  meta: HistoryMeta = {},
): Promise<void> {
  await appendHistory(
    tx,
    entity,
    entityId,
    HISTORY_FROM_CREATED,
    initialStatus,
    meta,
  );
}

/** The purchase wrapper's id for a history row, unless it was tombstoned. */
function liveWrapperId(
  appointment: { id: string; deletedAt: Date | null } | null | undefined,
): string | null {
  return appointment && !appointment.deletedAt ? appointment.id : null;
}

//////////////////////////////////////////////// Consultation / Mentorship ////////////////////////////////////////////////

// PENDING is the entry state; its only map re-entry is the payment-link reset.
// Reschedule re-enters PENDING from RESCHEDULABLE_FROM through its own policy-gated edge.
export const REQUEST_ALLOWED_FROM: Record<
  AppointmentStatus,
  AppointmentStatus[]
> = {
  PENDING: ["APPROVED_PENDING_PAYMENT"],
  APPROVED: ["PENDING", "APPROVED_PENDING_PAYMENT"],
  APPROVED_PENDING_PAYMENT: ["PENDING", "APPROVED"],
  COMPLETED: ["APPROVED"],
  REJECTED: ["PENDING", "APPROVED_PENDING_PAYMENT"],
  CANCELLED: ["PENDING", "APPROVED", "APPROVED_PENDING_PAYMENT"],
  // PR 2c (allocation-resilience money fix) — APPROVED joins EXPIRED's
  // allowed-from: a PAID mentorship whose expert never allocated any
  // session was previously immortal (no sweep cohort could touch it), leaving
  // a buyer paid with nothing scheduled forever. The sweep's cohort is
  // narrowed to APPROVED-with-zero-live-slots, so a legitimately approved
  // booking mid-allocation is untouched; only the abandoned shape expires.
  EXPIRED: ["PENDING", "APPROVED_PENDING_PAYMENT", "APPROVED"],
};

// Hoisted from cancel/reschedule routes (#838) so the map is the single
// source of legality. CANCELLED's allowed-from IS the cancellable set.
export const CANCELLABLE_FROM = REQUEST_ALLOWED_FROM.CANCELLED;
export const RESCHEDULABLE_FROM: AppointmentStatus[] = [
  "PENDING",
  "APPROVED",
  "APPROVED_PENDING_PAYMENT",
];

// Allocation re-stamps APPROVED when re-allocating an already-approved event
// (reschedule / in-progress reallocation), so the self-edge is legal THERE
// via `fromIn` — the guard's only job on that path is keeping terminal
// states dead. The PATCH approval path uses the strict map (#836).
export const ALLOCATION_APPROVABLE_FROM: AppointmentStatus[] = [
  "PENDING",
  "APPROVED_PENDING_PAYMENT",
  "APPROVED",
];

export async function transitionConsultationRequest(
  tx: Pick<Tx, "consultation" | "bookingStatusHistory">,
  args: HistoryMeta & {
    /**
     * Always one row, by id. Extra predicates are the doctrine's own idiom: a
     * condition that must still hold at write time belongs in this WHERE, not
     * in a read-then-write ahead of it (the stale-consultation sweep excludes
     * a request whose payment succeeded after the cohort read this way).
     */
    where: Prisma.ConsultationWhereInput & { id: string };
    to: AppointmentStatus;
    data?: Omit<Prisma.ConsultationUncheckedUpdateManyInput, "status">;
    /** Narrow or widen the from-set for flow-specific edges (overage-transitions idiom). */
    fromIn?: AppointmentStatus[];
  },
): Promise<void> {
  // #1333 — the pre-read also carries the appointment id, so the audit row is
  // resolvable by appointment rather than only by the polymorphic entity key.
  const before = await tx.consultation.findUnique({
    where: { id: args.where.id },
    select: { status: true, appointment: { select: { id: true } } },
  });
  const res = await tx.consultation.updateMany({
    where: {
      ...args.where,
      status: { in: args.fromIn ?? REQUEST_ALLOWED_FROM[args.to] },
    },
    data: { status: args.to, ...args.data },
  });
  if (res.count === 0) {
    casMiss();
    throw new IllegalTransitionError("Consultation", args.to, {
      entityId: args.where.id,
      from: before?.status ?? null,
    });
  }
  await appendHistory(
    tx,
    "CONSULTATION",
    args.where.id,
    before?.status,
    args.to,
    {
      ...args,
      appointmentId: args.appointmentId ?? before?.appointment?.id ?? null,
    },
  );
}

/** The statuses under which a mentorship still holds its entitlement. */
export const LIVE_MENTORSHIP_STATUSES: AppointmentStatus[] = [
  "PENDING",
  "APPROVED",
];

// A plan is paid at checkout, so it never awaits payment, and goes from APPROVED to COMPLETED.
export const MENTORSHIP_ALLOWED_FROM: Record<
  AppointmentStatus,
  AppointmentStatus[]
> = {
  PENDING: [],
  APPROVED: ["PENDING"],
  APPROVED_PENDING_PAYMENT: [],
  COMPLETED: ["APPROVED"],
  REJECTED: ["PENDING"],
  CANCELLED: ["PENDING", "APPROVED"],
  EXPIRED: ["PENDING", "APPROVED"],
};

/** A plan that ends in one of these ended early, or never began. */
const PLAN_CLOSED_EARLY: readonly AppointmentStatus[] = [
  "CANCELLED",
  "EXPIRED",
  "REJECTED",
];

export async function transitionMentorshipRequest(
  tx: Pick<Tx, "appointmentOccurrence" | "mentorship" | "bookingStatusHistory">,
  args: HistoryMeta & {
    /** Same idiom as the consultation helper: extra predicates that must still
     * hold at write time belong in this WHERE, not in a read ahead of it. */
    where: Prisma.MentorshipWhereInput & { id: string };
    to: AppointmentStatus;
    data?: Omit<Prisma.MentorshipUncheckedUpdateManyInput, "status">;
    /** Narrow or widen the from-set for flow-specific edges (overage-transitions idiom). */
    fromIn?: AppointmentStatus[];
  },
): Promise<void> {
  // #1333 — `take: 2` is the whole question: one live appointment resolves, two
  // #1554 — one wrapper per purchase, so its id is the history's anchor.
  const before = await tx.mentorship.findUnique({
    where: { id: args.where.id },
    select: {
      status: true,
      appointment: { select: { id: true, deletedAt: true } },
    },
  });
  const res = await tx.mentorship.updateMany({
    where: {
      ...args.where,
      status: { in: args.fromIn ?? MENTORSHIP_ALLOWED_FROM[args.to] },
    },
    data: { status: args.to, ...args.data },
  });
  if (res.count === 0) {
    casMiss();
    throw new IllegalTransitionError("Mentorship", args.to, {
      entityId: args.where.id,
      from: before?.status ?? null,
    });
  }
  await appendHistory(
    tx,
    "MENTORSHIP",
    args.where.id,
    before?.status,
    args.to,
    {
      ...args,
      appointmentId: args.appointmentId ?? liveWrapperId(before?.appointment),
    },
  );
  // Here so that every door that ends a plan early ends its free extras too; a plan that ran its course keeps them.
  if (PLAN_CLOSED_EARLY.includes(args.to) && before?.appointment) {
    await cancelExtrasAhead(tx, before.appointment.id, args);
  }
}

//////////////////////////////////////////////// Webinar / Class ////////////////////////////////////////////////

// One map serves both the webinar and the class lifecycle.
// SCHEDULED←SCHEDULED is the re-time re-entry; a live event stays SCHEDULED until it completes.
export const EVENT_ALLOWED_FROM: Record<
  ScheduledEventStatus,
  ScheduledEventStatus[]
> = {
  // Nothing returns to DRAFT: publishing is one-way. Unpublishing is what
  // archivedAt is for, so an offering that has ever been buyable keeps a stable
  // public identity.
  DRAFT: [],
  // Deliberately NOT reachable from DRAFT. This set is what reschedule
  // re-stamps, and a reschedule must never be able to publish an unpublished
  // offering as a side effect. Publishing has its own edge below.
  SCHEDULED: ["SCHEDULED"],
  COMPLETED: ["SCHEDULED"],
  // A draft with placed sessions is cancellable, so its host is never stuck with it.
  CANCELLED: ["DRAFT", "SCHEDULED"],
};

/** Whether the cancel route can still cancel a booking whose request or event is in this status; it never cancels a trial. */
export function isCancellableBooking(status: {
  request?: AppointmentStatus | null;
  event?: ScheduledEventStatus | null;
}): boolean {
  if (status.request) return CANCELLABLE_FROM.includes(status.request);
  return !!status.event && EVENT_ALLOWED_FROM.CANCELLED.includes(status.event);
}

// Publishing is the only way out of DRAFT, and it is one-way: withdrawing a
// published offering is `archivedAt`, not a trip back to DRAFT, so anything
// that was ever buyable keeps a stable public identity.
export const EVENT_PUBLISHABLE_FROM: ScheduledEventStatus[] = ["DRAFT"];

export async function transitionWebinarEvent(
  tx: Pick<Tx, "webinar" | "bookingStatusHistory">,
  args: HistoryMeta & {
    where: { id: string };
    to: ScheduledEventStatus;
    data?: Omit<Prisma.WebinarUncheckedUpdateManyInput, "status">;
    fromIn?: ScheduledEventStatus[];
    /** Extra predicates for the CAS UPDATE only, as on `transitionTrial`. */
    whereAnd?: Prisma.WebinarWhereInput;
  },
): Promise<void> {
  const before = await tx.webinar.findUnique({
    where: args.where,
    select: { status: true, appointment: { select: { id: true } } },
  });
  const res = await tx.webinar.updateMany({
    where: {
      ...args.where,
      ...(args.whereAnd ? { AND: [args.whereAnd] } : {}),
      status: { in: args.fromIn ?? EVENT_ALLOWED_FROM[args.to] },
    },
    data: { status: args.to, ...args.data },
  });
  if (res.count === 0) {
    casMiss();
    throw new IllegalTransitionError("Webinar", args.to, {
      entityId: args.where.id,
      from: before?.status ?? null,
    });
  }
  await appendHistory(tx, "WEBINAR", args.where.id, before?.status, args.to, {
    ...args,
    appointmentId: args.appointmentId ?? before?.appointment?.id ?? null,
  });
}

export async function transitionClassEvent(
  tx: Pick<Tx, "appointmentOccurrence" | "class" | "bookingStatusHistory">,
  args: HistoryMeta & {
    where: { id: string };
    to: ScheduledEventStatus;
    data?: Omit<Prisma.ClassUncheckedUpdateManyInput, "status">;
    fromIn?: ScheduledEventStatus[];
    /** Extra predicates for the CAS UPDATE only, as on `transitionTrial`. */
    whereAnd?: Prisma.ClassWhereInput;
  },
): Promise<void> {
  // #1554 — a class is one wrapper with N occurrences, so its id is the
  // history's anchor.
  const before = await tx.class.findUnique({
    where: args.where,
    select: {
      status: true,
      appointment: { select: { id: true, deletedAt: true } },
    },
  });
  const res = await tx.class.updateMany({
    where: {
      ...args.where,
      ...(args.whereAnd ? { AND: [args.whereAnd] } : {}),
      status: { in: args.fromIn ?? EVENT_ALLOWED_FROM[args.to] },
    },
    data: { status: args.to, ...args.data },
  });
  if (res.count === 0) {
    casMiss();
    throw new IllegalTransitionError("Class", args.to, {
      entityId: args.where.id,
      from: before?.status ?? null,
    });
  }
  await appendHistory(tx, "CLASS", args.where.id, before?.status, args.to, {
    ...args,
    appointmentId: args.appointmentId ?? liveWrapperId(before?.appointment),
  });
  // Here so that every door that cancels a class ends its free extras too; a class that completes keeps them.
  if (args.to === "CANCELLED" && before?.appointment) {
    await cancelExtrasAhead(tx, before.appointment.id, args);
  }
}

//////////////////////////////////////////////// AppointmentOccurrence ////////////////////////////////////////////////

// A reschedule may re-mark a SCHEDULED or already-RESCHEDULED slot tentative,
// but must never resurrect COMPLETED/CANCELLED history or touch UNVERIFIED
// past sessions (#837 — a COMPLETED past session inside a still-active
// mentorship stayed COMPLETED on cancel but was resurrected on reschedule).
export const SLOT_RESCHEDULABLE_FROM: OccurrenceCompletionStatus[] = [
  "SCHEDULED",
  "RESCHEDULED",
];

// #1319 — the completion lifecycle had no CAS at all: Stream webhooks, the
// orphan reconciler and the maintenance drain wrote it with a bare
// `where: { id }`, so a webhook landing after a cancel resurrected a CANCELLED
// slot as COMPLETED (the #837 shape, on the column that gates earnings).
// Keyed by TARGET like REQUEST_ALLOWED_FROM.
export const OCCURRENCE_COMPLETION_ALLOWED_FROM: Record<
  OccurrenceCompletionStatus,
  OccurrenceCompletionStatus[]
> = {
  SCHEDULED: ["RESCHEDULED"],
  // #1569 — VOIDED → COMPLETED is the ops overturn; the door refuses it once
  // the miss is settled or any `occ:` refund exists.
  COMPLETED: ["SCHEDULED", "UNVERIFIED", "VOIDED"],
  // COMPLETED → UNVERIFIED is the maintenance drain pulling a session it cut
  // short back for human review when the call-ended webhook landed first.
  // Automated completion (Stream webhooks) passes fromIn: ["SCHEDULED"] so it
  // never lifts a held-for-review slot; only a human does that.
  UNVERIFIED: ["SCHEDULED", "COMPLETED"],
  CANCELLED: ["SCHEDULED", "UNVERIFIED", "RESCHEDULED"],
  RESCHEDULED: ["SCHEDULED", "RESCHEDULED"],
  // #1569 — the end + 1 h sweep voids from SCHEDULED only; ops may void a
  // parked UNVERIFIED or overturn a forfeit (COMPLETED) it judges was ours.
  VOIDED: ["SCHEDULED", "UNVERIFIED", "COMPLETED"],
};

/**
 * Two deliberate departures from the five request/event helpers above, both
 * load-bearing: `where` is a full WhereInput because every caller sweeps by
 * appointmentId or a user relation rather than by occurrence id, and `allowZero`
 * exists because cancel/reschedule sweeps legitimately match zero live rows
 * and must not 409. Returns the matched count so sweeps can report honestly.
 *
 * The history guarantee is exact in both directions: an OCCURRENCE row exists only
 * for an occurrence THIS call moved, because the ids come from the UPDATE's own
 * RETURNING rather than from the pre-read. The pre-read supplies from-status
 * only, so the documented A12 limitation stays what it is — a stale
 * `fromStatus` on a row that did move, never a row that did not.
 */
export async function transitionOccurrenceCompletion(
  tx: Pick<Tx, "appointmentOccurrence" | "bookingStatusHistory">,
  args: HistoryMeta & {
    where: Prisma.AppointmentOccurrenceWhereInput;
    to: OccurrenceCompletionStatus;
    data?: Omit<
      Prisma.AppointmentOccurrenceUncheckedUpdateManyInput,
      "completionStatus"
    >;
    fromIn?: OccurrenceCompletionStatus[];
    allowZero?: boolean;
  },
): Promise<number> {
  const fromIn = args.fromIn ?? OCCURRENCE_COMPLETION_ALLOWED_FROM[args.to];
  const casWhere = { ...args.where, completionStatus: { in: fromIn } };
  // The pre-read carries the CAS's own from-set, not just the caller's where,
  // so it is a from-status lookup for the cohort the UPDATE may move. It does
  // NOT decide who gets a history row: a concurrent writer can pull a row out
  // of the from-set between the two statements, and logging the pre-read would
  // fabricate an audit row for an occurrence this call never touched.
  const before = await tx.appointmentOccurrence.findMany({
    where: casWhere,
    select: { id: true, completionStatus: true },
  });
  const moved = await tx.appointmentOccurrence.updateManyAndReturn({
    where: casWhere,
    data: { completionStatus: args.to, ...args.data },
    // #1333 — the owning appointment comes from the moved row itself, which is
    // exact whether the caller swept one appointmentId or an `in` list.
    select: { id: true, appointmentId: true },
  });
  if (moved.length === 0 && !args.allowZero) {
    casMiss();
    const entityId =
      typeof args.where.id === "string" ? args.where.id : undefined;
    throw new IllegalTransitionError(
      "AppointmentOccurrence",
      args.to,
      entityId ? { entityId } : undefined,
    );
  }
  const fromById = new Map(before.map((row) => [row.id, row.completionStatus]));
  for (const row of moved) {
    // A row that entered the from-set after the pre-read has no entry here and
    // logs HISTORY_FROM_UNKNOWN (and reports once) — the A12 stale-from-status
    // limitation, not a missing row.
    await appendHistory(
      tx,
      "OCCURRENCE",
      row.id,
      fromById.get(row.id),
      args.to,
      {
        ...args,
        appointmentId: args.appointmentId ?? row.appointmentId ?? null,
      },
    );
  }
  return moved.length;
}

/** Cancels a class's or plan's extra sessions that have not started, each with its own history row; none is owed anything. */
export async function cancelExtrasAhead(
  tx: Pick<Tx, "appointmentOccurrence" | "bookingStatusHistory">,
  parentAppointmentId: string,
  { appointmentId: _parent, ...meta }: HistoryMeta,
): Promise<void> {
  const at = meta.at ?? new Date();
  await transitionOccurrenceCompletion(tx, {
    ...meta,
    where: {
      appointment: { extraOfAppointmentId: parentAppointmentId },
      isTentative: false,
      deletedAt: null,
      startsAt: { gt: at },
    },
    to: "CANCELLED",
    fromIn: ["SCHEDULED"],
    data: { deletedAt: at },
    allowZero: true,
  });
}

//////////////////////////////////////////////// Trial ////////////////////////////////////////////////

// A trial is created SCHEDULED (free) or AWAITING_PAYMENT (paid); neither entry state has an
// edge into it. Keyed by TARGET.
export const TRIAL_ALLOWED_FROM: Record<TrialStatus, TrialStatus[]> = {
  AWAITING_PAYMENT: [],
  SCHEDULED: ["AWAITING_PAYMENT"],
  COMPLETED: ["SCHEDULED"],
  CONVERTED: ["COMPLETED"],
  CANCELLED: ["AWAITING_PAYMENT", "SCHEDULED"],
};

export async function transitionTrial(
  tx: Pick<Tx, "trial" | "bookingStatusHistory">,
  args: HistoryMeta & {
    where: { id: string };
    to: TrialStatus;
    data?: Omit<Prisma.TrialUncheckedUpdateManyInput, "status">;
    fromIn?: TrialStatus[];
    /**
     * Extra predicates merged into the CAS UPDATE's where only (the pre-read
     * stays id-keyed). Lets sweep callers repeat their cohort's stale-time
     * predicate inside the atomic write, so a deadline extended between the
     * cohort read and the write no longer matches.
     */
    whereAnd?: Prisma.TrialWhereInput;
  },
): Promise<void> {
  const before = await tx.trial.findUnique({
    where: { id: args.where.id },
    select: { status: true, appointmentId: true },
  });
  const res = await tx.trial.updateMany({
    // Identity stays outside the caller predicate: a conflicting whereAnd.id
    // would otherwise replace it and transition another row while history
    // logs this one. AND composes without that hazard.
    where: {
      ...args.where,
      ...(args.whereAnd ? { AND: [args.whereAnd] } : {}),
      status: { in: args.fromIn ?? TRIAL_ALLOWED_FROM[args.to] },
    },
    data: { status: args.to, ...args.data },
  });
  if (res.count === 0) {
    casMiss();
    throw new IllegalTransitionError("Trial", args.to, {
      entityId: args.where.id,
      from: before?.status ?? null,
    });
  }
  // Every trial carries its appointment from creation; the scalar stays nullable for legacy rows.
  await appendHistory(tx, "TRIAL", args.where.id, before?.status, args.to, {
    ...args,
    appointmentId: args.appointmentId ?? before?.appointmentId ?? null,
  });
}

//////////////////////////////////////////////// Reschedule proposals ////////////////////////////////////////////////

// A proposal is a two-party negotiation with no counter-round: the expert
// accepts or declines, and a decline is terminal (it puts the original time back,
// or leaves the released sessions in the expert's allocate queue).
// AUTO_ACCEPTED has no allowed-from: it is only ever written at creation, when a
// learner's times land in the expert's published availability and both
// calendars are free, so there is no state to move out of. `COUNTERED` was
// removed from this map with the enum member — the round-2 path was specified
// and never built, so its allowed-from and reverse edge described a conversation
// the system cannot hold.
export const RESCHEDULE_ALLOWED_FROM: Record<
  RescheduleRequestStatus,
  RescheduleRequestStatus[]
> = {
  AUTO_ACCEPTED: [],
  PENDING_REVIEW: [],
  ACCEPTED: ["PENDING_REVIEW"],
  DECLINED: ["PENDING_REVIEW"],
  WITHDRAWN: ["PENDING_REVIEW"],
  EXPIRED: ["PENDING_REVIEW"],
};

/** The states in which a proposal is still awaiting an answer. */
export const RESCHEDULE_OPEN_STATUSES: RescheduleRequestStatus[] = [
  "PENDING_REVIEW",
];

/** Terminal states — the request is answered and holds no claim on its slots. */
export const RESCHEDULE_TERMINAL_STATUSES: RescheduleRequestStatus[] = [
  "AUTO_ACCEPTED",
  "ACCEPTED",
  "DECLINED",
  "WITHDRAWN",
  "EXPIRED",
];

export async function transitionRescheduleRequest(
  tx: Pick<Tx, "rescheduleRequest" | "bookingStatusHistory">,
  args: HistoryMeta & {
    where: { id: string };
    to: RescheduleRequestStatus;
    data?: Omit<Prisma.RescheduleRequestUncheckedUpdateManyInput, "status">;
    /** Narrow or widen the from-set for flow-specific edges. */
    fromIn?: RescheduleRequestStatus[];
    /**
     * Extra predicates merged into the CAS UPDATE's where only (the pre-read
     * stays id-keyed). Lets sweep callers repeat their cohort's stale-time
     * predicate inside the atomic write — see transitionTrial.whereAnd.
     */
    whereAnd?: Prisma.RescheduleRequestWhereInput;
  },
): Promise<void> {
  // Reaching a terminal state also releases openForAppointmentId, so the
  // nullable-unique stops reserving the appointment and a fresh reschedule can
  // open. Callers must not have to remember this.
  const releasesLock = RESCHEDULE_TERMINAL_STATUSES.includes(args.to);
  const before = await tx.rescheduleRequest.findUnique({
    where: args.where,
    // `appointmentId` is required here, not the open-proposal lock
    // (`openForAppointmentId`), which is cleared by this very update.
    select: { status: true, appointmentId: true },
  });
  const res = await tx.rescheduleRequest.updateMany({
    // Identity stays outside the caller predicate — see transitionTrial.
    where: {
      ...args.where,
      ...(args.whereAnd ? { AND: [args.whereAnd] } : {}),
      status: { in: args.fromIn ?? RESCHEDULE_ALLOWED_FROM[args.to] },
    },
    data: {
      status: args.to,
      ...(releasesLock
        ? { openForAppointmentId: null, resolvedAt: new Date() }
        : {}),
      ...args.data,
    },
  });
  if (res.count === 0) {
    casMiss();
    throw new IllegalTransitionError("RescheduleRequest", args.to, {
      entityId: args.where.id,
      from: before?.status ?? null,
    });
  }
  await appendHistory(
    tx,
    "RESCHEDULE_REQUEST",
    args.where.id,
    before?.status,
    args.to,
    { ...args, appointmentId: args.appointmentId ?? before?.appointmentId },
  );
}
