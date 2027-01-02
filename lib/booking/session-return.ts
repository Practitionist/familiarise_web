/**
 * D8/D9 — the learner returns one live mentorship session to the plan.
 *
 * The session is released through the CAS helper to CANCELLED without a
 * tombstone (it stays countable, frees the expert's time and its ordinal), the
 * entitlement counts it as remaining again, and `planEndsAt` moves 7 days in
 * the same conditional write that spends one of the two returns. No money moves.
 * The read, the guards and the release are shared with the expert's drop (`session-drop.ts`).
 */
import {
  AppointmentStatus,
  OccurrenceCompletionStatus,
  Prisma,
} from "@prisma/client";

import prisma, { type Tx } from "@/lib/prisma";
import { withAppointmentLock } from "@/utils/appointmentlock";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { transitionOccurrenceCompletion } from "@/lib/booking/transitions";
import { DISPUTE_INACTIVE_FOR_GATING } from "@/lib/payments/dispute-status";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { stageBell } from "@/lib/novu/stage-bell";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import {
  DEFAULT_NOTIFICATION_TIMEZONE,
  formatNotificationDateTime,
  resolveRecipientTimezones,
} from "@/lib/novu/humanize";
import { stageAppointmentCancelledEmail } from "@/lib/email/senders/booking";
import { goHref } from "@/lib/dashboard/go";
import { BookingRuleError } from "./booking-rule-error";
import { mentorshipPlanEnd } from "./entitlement";
import { followPlanEnd, type RenewalShift } from "./renewal-window";
import {
  RETURN_BLOCK_COPY,
  RETURN_CAP,
  RETURN_EXTENSION_MS,
  RETURN_HISTORY_REASON,
  RETURN_NOTICE_HOURS,
} from "./session-return-rules";
import { stageNoticesForFreedWindows } from "@/lib/booking/backup-interest";

const HOUR_MS = 3_600_000;

/** The caller is not the side of the plan this release belongs to: 403. */
export class PlanSessionForbiddenError extends Error {}

export class SessionReturnForbiddenError extends PlanSessionForbiddenError {
  constructor() {
    super("Only the person who booked this plan can return its sessions.");
    this.name = "SessionReturnForbiddenError";
  }
}

export class SessionReturnNotFoundError extends Error {
  constructor() {
    super("Session not found");
    this.name = "SessionReturnNotFoundError";
  }
}

interface SessionReturnResult {
  occurrenceId: string;
  sessionsReturned: number;
  planEndsAt: string;
  /** What the later end did to the plan's renewal. */
  renewal: RenewalShift | null;
}

/** One plan session and its plan, as a release back to the plan (the learner's return, the expert's drop) reads it. */
const PLAN_SESSION_SELECT = {
  id: true,
  appointmentId: true,
  startsAt: true,
  endsAt: true,
  expertProfileId: true,
  completionStatus: true,
  isTentative: true,
  deletedAt: true,
  appointment: {
    select: {
      organizationId: true,
      mentorship: {
        select: {
          id: true,
          status: true,
          requestedById: true,
          sessionsReturned: true,
          sessionsDroppedByExpert: true,
          planEndsAt: true,
          schedulingPeriodStartsAt: true,
          schedulingTimezone: true,
          requestedBy: {
            select: { user: { select: { id: true, name: true } } },
          },
          mentorshipPlan: {
            select: {
              title: true,
              durationInMonths: true,
              expertProfileId: true,
              organizationId: true,
              expertProfile: {
                select: { user: { select: { id: true, name: true } } },
              },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.AppointmentOccurrenceSelect;

type PlanSessionRow = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof PLAN_SESSION_SELECT;
}>;
type PlanSession = PlanSessionRow & {
  appointment: {
    mentorship: NonNullable<PlanSessionRow["appointment"]["mentorship"]>;
  };
};

/** The session under the caller's lock, or 404 when it is not a session of this plan. */
export async function readPlanSession(
  tx: Tx,
  appointmentId: string,
  occurrenceId: string,
): Promise<PlanSession> {
  const occ = await tx.appointmentOccurrence.findUnique({
    where: { id: occurrenceId },
    select: PLAN_SESSION_SELECT,
  });
  const sub = occ?.appointment.mentorship;
  if (!occ || occ.appointmentId !== appointmentId || !sub) {
    throw new SessionReturnNotFoundError();
  }
  return { ...occ, appointment: { ...occ.appointment, mentorship: sub } };
}

/** The database clock as this statement runs; `now()` would be the transaction's start. */
export async function dbNow(tx: Tx): Promise<Date> {
  const [row] = await tx.$queryRaw<{ now: Date }[]>(
    Prisma.sql`SELECT clock_timestamp() AS now`,
  );
  return row.now;
}

const refuse = (
  code: ConstructorParameters<typeof BookingRuleError>[0],
  message: string,
) => new BookingRuleError(code, message);

const NOT_RETURNABLE =
  "This session can no longer be returned — it was moved, cancelled or already returned.";

/** A live plan's placed, confirmed session; otherwise the door's own refusal. */
export function assertLivePlanSession(
  occ: PlanSession,
  refusal: { plan: BookingRuleError; session: BookingRuleError },
): void {
  if (occ.appointment.mentorship.status !== AppointmentStatus.APPROVED) {
    throw refusal.plan;
  }
  if (
    occ.completionStatus !== OccurrenceCompletionStatus.SCHEDULED ||
    occ.isTentative ||
    occ.deletedAt
  ) {
    throw refusal.session;
  }
}

/** Refuses while a reschedule is open on the plan or a payment dispute keeps it frozen. */
export async function assertPlanSettled(
  tx: Tx,
  appointmentId: string,
  rescheduleOpen: BookingRuleError,
  disputeMessage: string,
): Promise<void> {
  const openReschedule = await tx.rescheduleRequest.findFirst({
    // Past its deadline a move is over, closed by the job or not yet.
    where: {
      openForAppointmentId: appointmentId,
      expiresAt: { gt: new Date() },
    },
    select: { id: true },
  });
  if (openReschedule) throw rescheduleOpen;
  const dispute = await tx.dispute.findFirst({
    where: {
      payment: { appointmentId },
      status: { notIn: DISPUTE_INACTIVE_FOR_GATING },
    },
    select: { id: true },
  });
  if (dispute) throw refuse("DISPUTE_ACTIVE", disputeMessage);
}

/** A release's result; `at` is the one database clock reading that cleared it, for every rule the caller times. */
export type PlanRelease =
  { kind: "moved" } | { kind: "late" } | { kind: "released"; at: Date };

/**
 * Releases the session to CANCELLED by CAS while it still starts at least
 * `leadMs` after `now` (strictly after for a drop), then re-checks that lead on
 * the database clock as the write lands; the caller rolls back a "late" one.
 * The expert's waiters are told the time is free.
 */
export async function releaseToPlan(
  tx: Tx,
  occ: PlanSession,
  args: {
    now: Date;
    leadMs: number;
    strictlyAfter?: boolean;
    reason: string;
    actorUserId: string;
  },
): Promise<PlanRelease> {
  const notBefore = new Date(args.now.getTime() + args.leadMs);
  const moved = await transitionOccurrenceCompletion(tx, {
    where: {
      id: occ.id,
      appointmentId: occ.appointmentId,
      isTentative: false,
      deletedAt: null,
      startsAt: args.strictlyAfter ? { gt: notBefore } : { gte: notBefore },
    },
    to: OccurrenceCompletionStatus.CANCELLED,
    fromIn: [OccurrenceCompletionStatus.SCHEDULED],
    actorUserId: args.actorUserId,
    reason: args.reason,
    organizationId: occ.appointment.organizationId,
    appointmentId: occ.appointmentId,
    allowZero: true,
  });
  if (moved === 0) return { kind: "moved" };
  const compare = args.strictlyAfter ? Prisma.sql`>` : Prisma.sql`>=`;
  // One clock_timestamp() call, so the lead check and the returned reading are the same instant.
  const [row] = await tx.$queryRaw<{ clear: boolean; at: Date }[]>(Prisma.sql`
    SELECT c.at, ("startsAt" - ${args.leadMs}::float8 * interval '1 millisecond') ${compare} c.at AS clear
    FROM "AppointmentOccurrence", (SELECT clock_timestamp() AS at) c
    WHERE "id" = ${occ.id}::uuid`);
  if (!row?.clear) return { kind: "late" };
  if (occ.expertProfileId) {
    await stageNoticesForFreedWindows(tx, occ.expertProfileId, [occ]);
  }
  return { kind: "released", at: row.at };
}

/** The plan end one release moves to: 7 days after the end as it stands. */
export const extendedPlanEnd = (sub: Parameters<typeof mentorshipPlanEnd>[0]) =>
  new Date(mentorshipPlanEnd(sub).getTime() + RETURN_EXTENSION_MS);

export async function returnSessionToPlan(args: {
  appointmentId: string;
  occurrenceId: string;
  actorUserId: string;
  learnerProfileId: string | null;
}): Promise<SessionReturnResult> {
  const committed = await withAppointmentLock(args.appointmentId, () =>
    withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          const occ = await readPlanSession(
            tx,
            args.appointmentId,
            args.occurrenceId,
          );
          const sub = occ.appointment.mentorship;
          if (
            !args.learnerProfileId ||
            sub.requestedById !== args.learnerProfileId
          ) {
            throw new SessionReturnForbiddenError();
          }
          assertLivePlanSession(occ, {
            plan: refuse(
              "SESSION_NOT_RETURNABLE",
              "Only a session of an active plan can be returned.",
            ),
            session: refuse("SESSION_NOT_RETURNABLE", NOT_RETURNABLE),
          });
          if (sub.sessionsReturned >= RETURN_CAP) {
            throw refuse("RETURN_CAP_REACHED", RETURN_BLOCK_COPY.CAP_REACHED);
          }
          const now = await dbNow(tx);
          const cutoff = new Date(
            now.getTime() + RETURN_NOTICE_HOURS * HOUR_MS,
          );
          if (occ.startsAt < cutoff) {
            throw refuse(
              "RETURN_WINDOW_CLOSED",
              RETURN_BLOCK_COPY.WINDOW_CLOSED,
            );
          }
          await assertPlanSettled(
            tx,
            args.appointmentId,
            refuse("RETURN_RESCHEDULE_OPEN", RETURN_BLOCK_COPY.RESCHEDULE_OPEN),
            "This plan has an open payment dispute, so its sessions can't be returned until it resolves.",
          );

          const released = await releaseToPlan(tx, occ, {
            now,
            leadMs: RETURN_NOTICE_HOURS * HOUR_MS,
            reason: RETURN_HISTORY_REASON,
            actorUserId: args.actorUserId,
          });
          if (released.kind === "late") {
            throw refuse(
              "RETURN_WINDOW_CLOSED",
              RETURN_BLOCK_COPY.WINDOW_CLOSED,
            );
          }
          if (released.kind === "moved") {
            throw refuse("SESSION_NOT_RETURNABLE", NOT_RETURNABLE);
          }

          // The counter and the extension move together, so a plan is extended
          // exactly once per return and never past RETURN_CAP returns.
          const endsAt = extendedPlanEnd(sub);
          const spent = await tx.mentorship.updateMany({
            where: {
              id: sub.id,
              status: AppointmentStatus.APPROVED,
              sessionsReturned: sub.sessionsReturned,
            },
            data: {
              sessionsReturned: { increment: 1 },
              planEndsAt: endsAt,
            },
          });
          if (spent.count === 0) {
            throw refuse("RETURN_CAP_REACHED", RETURN_BLOCK_COPY.CAP_REACHED);
          }
          const renewal = await followPlanEnd(tx, {
            mentorshipId: sub.id,
            from: mentorshipPlanEnd(sub),
            to: endsAt,
          });

          const expert = sub.mentorshipPlan.expertProfile?.user;
          const learnerName = sub.requestedBy?.user?.name ?? "Your client";
          const reason =
            "they returned it to their plan, so it can be booked again";
          const dashboardUrl = goHref("expert", "requests");
          let bell = null;
          let emails: Awaited<
            ReturnType<typeof stageAppointmentCancelledEmail>
          > = [];
          if (expert) {
            const zones = await resolveRecipientTimezones([expert.id], tx);
            const zone = zones.get(expert.id) ?? DEFAULT_NOTIFICATION_TIMEZONE;
            bell = await stageBell(tx, {
              workflowId: NOVU_WORKFLOWS.APPOINTMENT_CANCELLED,
              recipients: [expert.id],
              payload: {
                appointmentType: "mentorship session",
                planTitle: sub.mentorshipPlan.title,
                expertName: expert.name ?? "Expert",
                learnerName,
                cancelledBy: learnerName,
                reason,
                dateTime: formatNotificationDateTime(occ.startsAt, zone),
                dashboardUrl,
              },
              dedupeKey: `occ-return:${occ.id}`,
            });
            emails = await stageAppointmentCancelledEmail(tx, {
              appointmentId: args.appointmentId,
              userIds: [expert.id],
              attendeeUserIds: [],
              startsAt: occ.startsAt,
              cancelledBy: learnerName,
              reason,
              dashboardUrl,
            });
          }
          return {
            result: {
              occurrenceId: occ.id,
              sessionsReturned: sub.sessionsReturned + 1,
              planEndsAt: endsAt.toISOString(),
              renewal,
            },
            bell,
            emails,
          };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    ),
  );
  await flushNotificationsAfter(
    {
      bells: [committed.bell],
      emails: [{ rows: committed.emails, emailType: "APPOINTMENT_CANCELLED" }],
    },
    "session-return",
  );
  return committed.result;
}
