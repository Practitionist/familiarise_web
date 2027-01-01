/**
 * What an organisation that only pays for a session may read of whether it took place: nothing
 * until its verdict can no longer be reported, or a person has settled it. The organisation that
 * hosts the session, its learner, its expert and staff read the verdict as written.
 */
import type { AppointmentsType, Prisma } from "@prisma/client";

import { onOrgPlanWhere } from "@/lib/enterprise/hosted-sessions";
import { Refusal } from "@/lib/errors/refusal";
import type { PrismaLike } from "@/lib/prisma";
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

/** The sessions of these bookings whose verdict is not final. A staff ruling settles a session at once. */
export async function readOpenVerdicts(
  db: PrismaLike,
  bookings: Prisma.AppointmentWhereInput,
  now: Date,
): Promise<OpenVerdicts> {
  const rows = await db.appointmentOccurrence.findMany({
    where: { ...openVerdictWhere(now), appointment: bookings },
    select: { id: true, appointmentId: true, completionStatus: true },
  });
  const judged = rows.filter((r) => r.completionStatus === "COMPLETED");
  const ruled =
    judged.length === 0
      ? []
      : await db.opsActionLog.findMany({
          where: {
            targetKind: "AppointmentOccurrence",
            targetId: { in: judged.map((r) => r.id) },
            action: "session.set-outcome",
            // A refused ruling leaves a row too.
            after: { path: ["status"], equals: "SUCCEEDED" },
          },
          select: { targetId: true },
        });
  const settled = new Set(ruled.map((r) => r.targetId));
  const open = new Map<string, Set<string>>();
  for (const row of rows) {
    if (settled.has(row.id)) continue;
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
