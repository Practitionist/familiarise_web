/**
 * What an organisation that only pays for a session may read of whether it took place: nothing
 * until its verdict can no longer be reported and no complaint sent in time is still with our team,
 * or a person has settled it. The organisation that hosts the session, its learner, its expert and staff read the verdict as written.
 */
import type { AppointmentsType, Prisma } from "@prisma/client";

import { onOrgPlanWhere } from "@/lib/enterprise/hosted-sessions";
import { Refusal } from "@/lib/errors/refusal";
import type { PrismaLike } from "@/lib/prisma";
import { ATTENDANCE_REPORT_REASONS } from "./outcome-reports";
import {
  AWAITING_HUMAN,
  NEGATIVE_MONEY_OUTCOMES,
  OUTCOME_REPORT_WINDOW_HOURS,
} from "./misses";

/** What a paying organisation reads of one session; null when there is nothing to say yet. */
export type PayerAttendance = "WAITING" | "ATTENDED" | "ABSENT" | null;

/** The sessions of each booking whose verdict is not final yet, by booking id. */
export type OpenVerdicts = ReadonlyMap<string, ReadonlySet<string>>;

const NONE: ReadonlySet<string> = new Set();

export const openIn = (open: OpenVerdicts, appointmentId: string) =>
  open.get(appointmentId) ?? NONE;

/** Bookings this organisation hosts, a free extra session of one included: it keeps the host's view of them. */
export function hostedByWhere(orgId: string): Prisma.AppointmentWhereInput {
  const own = onOrgPlanWhere(orgId);
  return { OR: [own, { extraOf: { is: own } }] };
}

/** An ended session with no final verdict: undecided, or one that can still be reported. Staff rulings are left to the reader below. */
function openVerdictWhere(now: Date): Prisma.AppointmentOccurrenceWhereInput {
  const windowOpen = new Date(
    now.getTime() - OUTCOME_REPORT_WINDOW_HOURS * 3_600_000,
  );
  const reportable = {
    OR: [
      { outcomeAt: { gt: windowOpen } },
      { outcomeAt: null, endsAt: { gt: windowOpen } },
    ],
  };
  const {
    completionStatus: _unverified,
    deletedAt: _live,
    ...parked
  } = AWAITING_HUMAN;
  return {
    deletedAt: null,
    isTentative: false,
    endsAt: { lte: now },
    OR: [
      { completionStatus: "SCHEDULED" },
      { completionStatus: "UNVERIFIED", OR: [parked, reportable] },
      {
        completionStatus: { in: ["COMPLETED", "VOIDED"] },
        outcome: { in: [...NEGATIVE_MONEY_OUTCOMES] },
        outcomeConfirmedAt: null,
      },
      // A void that blames nobody is final as written (`voidFinalAt`).
      {
        completionStatus: "COMPLETED",
        AND: [
          {
            OR: [
              { outcome: null },
              { outcome: { notIn: [...NEGATIVE_MONEY_OUTCOMES] } },
            ],
          },
          reportable,
        ],
      },
    ],
  };
}

/**
 * A person's own support case about whether a session took place. Asked positively: a case with no
 * category fails a negated filter. An organisation's own case is never one.
 */
export const NO_SHOW_CASE: Prisma.SupportCaseWhereInput = {
  ownershipScope: "PERSONAL",
  OR: [
    { category: { in: ["NO_SHOW", "EXPERT_NO_SHOW"] } },
    // The subject can change after the report; what was reported stays on the case.
    { issueType: "EXPERT_NO_SHOW" },
    { flowReason: { in: ATTENDANCE_REPORT_REASONS } },
  ],
};

/** What tells which sessions such a case is about, and when it came in. */
export const NO_SHOW_CASE_SELECT = {
  createdAt: true,
  receivedAt: true,
  appointmentOccurrenceId: true,
  appointment: {
    select: {
      id: true,
      appointmentType: true,
      occurrences: {
        where: {
          deletedAt: null,
          isTentative: false,
          completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
        },
        orderBy: { startsAt: "asc" },
        select: {
          id: true,
          startsAt: true,
          endsAt: true,
          completionStatus: true,
          outcome: true,
          outcomeAt: true,
          outcomeConfirmedAt: true,
        },
      },
    },
  },
} satisfies Prisma.SupportCaseSelect;
type NoShowCase = Prisma.SupportCaseGetPayload<{
  select: typeof NO_SHOW_CASE_SELECT;
}>;
export type ReportedSession = NonNullable<
  NoShowCase["appointment"]
>["occurrences"][number];

/** When our team got the case, or when it was begun if it never did. */
export const noShowCaseFiledAt = (c: NoShowCase): Date =>
  c.receivedAt ?? c.createdAt;

/** The session the case names, else those begun when it came in, else any of the booking. */
export function sessionsOfNoShowCase(c: NoShowCase): ReportedSession[] {
  const live = c.appointment?.occurrences ?? [];
  if (c.appointmentOccurrenceId) {
    return live.filter((s) => s.id === c.appointmentOccurrenceId);
  }
  const begun = live.filter((s) => s.startsAt <= noShowCaseFiledAt(c));
  return begun.length > 0 ? begun : live;
}

/** Until when this session's verdict takes a report; one that blames nobody takes none once written. */
function reportableUntil(s: ReportedSession): Date {
  const from = s.outcomeAt ?? s.endsAt;
  return s.outcome === "PLATFORM_OUTAGE"
    ? from
    : new Date(from.getTime() + OUTCOME_REPORT_WINDOW_HOURS * 3_600_000);
}

/** Judged, unconfirmed sessions that a complaint sent in time, and still with our team, keeps open. */
async function readDisputedSessions(
  db: PrismaLike,
  bookings: Prisma.AppointmentWhereInput,
): Promise<{ id: string; appointmentId: string }[]> {
  const cases = await db.supportCase.findMany({
    relationLoadStrategy: "join",
    where: {
      AND: [NO_SHOW_CASE],
      deletedAt: null,
      // A self-service conversation nobody sent to us holds nothing.
      activeChannel: "HUMAN",
      status: { notIn: ["RESOLVED", "CLOSED"] },
      appointment: bookings,
    },
    select: { ...NO_SHOW_CASE_SELECT, reopenedAt: true },
  });
  return cases.flatMap((c) => {
    const appointmentId = c.appointment?.id;
    if (!appointmentId) return [];
    // A case reopened after the verdict was told does not take it back.
    const last = Math.max(
      noShowCaseFiledAt(c).getTime(),
      c.reopenedAt?.getTime() ?? 0,
    );
    return sessionsOfNoShowCase(c)
      .filter(
        (s) =>
          s.completionStatus !== "SCHEDULED" &&
          s.outcomeConfirmedAt === null &&
          last <= reportableUntil(s).getTime(),
      )
      .map((s) => ({ id: s.id, appointmentId }));
  });
}

/** When staff last ruled on each of these sessions. A refused ruling leaves a log row too, and does not count. */
export async function readStaffRulings(
  db: PrismaLike,
  sessionIds: readonly string[],
): Promise<ReadonlyMap<string, Date>> {
  if (sessionIds.length === 0) return new Map();
  const rows = await db.opsActionLog.findMany({
    where: {
      targetKind: "AppointmentOccurrence",
      targetId: { in: [...sessionIds] },
      action: "session.set-outcome",
      after: { path: ["status"], equals: "SUCCEEDED" },
    },
    orderBy: { createdAt: "asc" },
    select: { targetId: true, createdAt: true },
  });
  return new Map(rows.map((r) => [r.targetId, r.createdAt]));
}

/** The sessions of these bookings whose verdict is not final. A staff ruling settles a session at once. */
export async function readOpenVerdicts(
  db: PrismaLike,
  bookings: Prisma.AppointmentWhereInput,
  now: Date,
): Promise<OpenVerdicts> {
  const [unfinished, disputed] = await Promise.all([
    db.appointmentOccurrence.findMany({
      where: { ...openVerdictWhere(now), appointment: bookings },
      select: { id: true, appointmentId: true, completionStatus: true },
    }),
    readDisputedSessions(db, bookings),
  ]);
  const waiting = unfinished.filter((r) => r.completionStatus !== "COMPLETED");
  const rulable = [
    ...unfinished.filter((r) => r.completionStatus === "COMPLETED"),
    ...disputed,
  ];
  const rulings = await readStaffRulings(
    db,
    rulable.map((r) => r.id),
  );
  const open = new Map<string, Set<string>>();
  for (const row of [
    ...waiting,
    ...rulable.filter((r) => !rulings.has(r.id)),
  ]) {
    const of = open.get(row.appointmentId) ?? new Set<string>();
    open.set(row.appointmentId, of.add(row.id));
  }
  return open;
}

/** Which of these bookings the organisation hosts. Asked positively: a plan with no organisation fails a negated filter. */
export async function hostedAmong(
  db: PrismaLike,
  orgId: string,
  appointmentIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (appointmentIds.length === 0) return NONE;
  const rows = await db.appointment.findMany({
    where: { id: { in: [...appointmentIds] }, ...hostedByWhere(orgId) },
    select: { id: true },
  });
  return new Set(rows.map((r) => r.id));
}

/** `readOpenVerdicts` without the bookings this organisation hosts, whose verdicts it reads as written. */
export async function readPayerOpenVerdicts(
  db: PrismaLike,
  orgId: string,
  bookings: Prisma.AppointmentWhereInput,
  now: Date,
): Promise<OpenVerdicts> {
  const open = await readOpenVerdicts(db, bookings, now);
  const hosted = await hostedAmong(db, orgId, [...open.keys()]);
  return new Map([...open].filter(([id]) => !hosted.has(id)));
}

/** The sessions whose recordings this organisation may know of: any it hosts, else one that ended with a final verdict. */
export async function visibleRecordingWhere(
  db: PrismaLike,
  orgId: string,
  bookings: Prisma.AppointmentWhereInput,
  now: Date,
): Promise<Prisma.AppointmentOccurrenceWhereInput> {
  const open = await readPayerOpenVerdicts(db, orgId, bookings, now);
  return {
    OR: [
      { appointment: hostedByWhere(orgId) },
      {
        endsAt: { lte: now },
        id: { notIn: [...open.values()].flatMap((ids) => [...ids]) },
      },
    ],
  };
}

/**
 * A payer's cancel, its quote and its request to move an ended one-to-one all answer this while the
 * verdict is open: each door's own refusal would tell how the session went. Someone on the booking is not held.
 */
export async function refusePayerBeforeVerdict(
  db: PrismaLike,
  booking: { appointmentId: string; userId: string },
  now: Date,
): Promise<void> {
  const open = await readOpenVerdicts(
    db,
    {
      id: booking.appointmentId,
      consultationId: { not: null },
      participants: { none: { userId: booking.userId } },
    },
    now,
  );
  if (open.size === 0) return;
  throw new Refusal({
    code: "SESSION_AWAITS_CONFIRMATION",
    httpStatus: 409,
    userMessage:
      "This session's time has passed and what happened is still being confirmed, so it can't be cancelled or moved.",
  });
}

interface SessionVerdict {
  id: string;
  endsAt: Date;
  completionStatus: string;
  outcome?: string | null;
}

const isOpen = (o: SessionVerdict, open: ReadonlySet<string>) =>
  open.has(o.id) || o.completionStatus === "SCHEDULED";

/** A session as a paying organisation reads it: one with no final verdict looks as it did before it began. */
export function maskVerdict<T extends SessionVerdict>(
  session: T,
  open: ReadonlySet<string>,
): T {
  if (!isOpen(session, open)) return session;
  return {
    ...session,
    completionStatus: "SCHEDULED",
    outcome: null,
    ...("meeting" in session && { meeting: null }),
  };
}

/** A booking's status as a paying organisation reads it: completed only once every session's verdict is final. */
export function maskStatus<S extends string>(
  status: S,
  kind: AppointmentsType,
  open: ReadonlySet<string>,
): S | "APPROVED" | "SCHEDULED" {
  if (status !== "COMPLETED" || open.size === 0) return status;
  return kind === "CONSULTATION" || kind === "MENTORSHIP"
    ? "APPROVED"
    : "SCHEDULED";
}

/** Whether the learner of a one-to-one session came, once that is final; a void is told by its own words. */
export function sessionAttendance(
  session: SessionVerdict,
  open: ReadonlySet<string>,
): PayerAttendance {
  if (open.has(session.id)) return "WAITING";
  if (
    session.outcome === "LEARNER_ABSENT" ||
    session.outcome === "NOBODY_JOINED"
  ) {
    return "ABSENT";
  }
  return session.completionStatus === "COMPLETED" ? "ATTENDED" : null;
}

/** A whole booking's attendance: waiting while its last ended session is open and none is ahead, else a one-session call's own. */
export function bookingAttendance(
  kind: AppointmentsType,
  live: readonly SessionVerdict[],
  open: ReadonlySet<string>,
  now: Date,
): PayerAttendance {
  const ahead = live.some((o) => o.endsAt > now);
  if (open.size > 0) return ahead ? null : "WAITING";
  const [only] = live;
  return kind === "CONSULTATION" && live.length === 1
    ? sessionAttendance(only, open)
    : null;
}
