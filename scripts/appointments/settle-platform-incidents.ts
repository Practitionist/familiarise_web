/**
 * Settles every declared platform incident: void the sessions it overlaps and
 * write their remedy rows, apply each remedy once its dueAt passes, send one
 * digest per learner and one ops report, then stamp the incident settled.
 * Every step is a CAS or a unique-key upsert, so a killed run converges on the next.
 *
 * Imported by app/api/cleanup/settle-platform-incidents (the ticker twin) and
 * the console's per-incident "Run now" door.
 */

import type { IncidentRemedyKind, Prisma } from "@prisma/client";

import prisma from "../../lib/prisma";
import type { PrismaLike, Tx } from "@/lib/prisma";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { startDeadline, untilAborted } from "@/lib/cron/run-deadline";
import { withAppointmentLock } from "@/utils/appointmentlock";
import { lockBookingPayments } from "@/lib/booking/plan-advances";
import { lockPlanTranches } from "@/lib/booking/subscription-cycle";
import { sessionsTotalOf } from "@/lib/booking/entitlement";
import { queuePartialCreditReturn } from "@/lib/booking/plan-late-no-show-refund";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import {
  DEAD_LETTER_PREFIX,
  MAX_REMEDY_ATTEMPTS,
} from "@/lib/booking/incident-keys";
import {
  enumerateIncident,
  extendPlanForIncident,
  hasUnreportedClaims,
  incidentsWithUnreportedClaims,
  OtherRefundOwedError,
  owePlanVoidInCash,
  reportClaimedNoShows,
  RETRO_SELECT,
  standsLost,
  type IncidentRow,
  type RetroOccurrence,
} from "@/lib/booking/platform-incidents";
import { freeTrialPair } from "@/lib/trials/free-trial-pair";
import { reportStandingFinding } from "@/lib/observability/standing-finding";
import { refundIncidentSeat } from "@/lib/payments/operations/incident-refunds";
import {
  sendIncidentDigests,
  stageAndSendIncidentReport,
} from "@/lib/booking/platform-incident-notices";

export interface SettlePlatformIncidentsResult {
  success: boolean;
  incidents: number;
  voided: number;
  remediesCreated: number;
  remediesDone: number;
  remediesRetried: number;
  deadLettered: number;
  digests: number;
  reports: number;
  settled: number;
  errors: number;
  timestamp: string;
}

const runFailures = createRunFailureReporter("bookings");
const DEFAULT_LIMIT = 10;
const INCIDENTS_PER_RUN = 20;
const MONEY_KINDS: IncidentRemedyKind[] = ["REFUND_AT_DUE", "REFUND_NOW"];

const INCIDENT_SELECT = {
  id: true,
  startsAt: true,
  endsAt: true,
  enumeratedAt: true,
  reportedAt: true,
} satisfies Prisma.PlatformIncidentSelect;

type IncidentState = IncidentRow & {
  enumeratedAt: Date | null;
  reportedAt: Date | null;
};

/** The verdict a remedy answers no longer stands. */
const UNVOIDED_NOTE = "skipped: the session is no longer voided";

const REMEDY_SELECT = {
  id: true,
  incidentId: true,
  occurrenceId: true,
  userId: true,
  paymentId: true,
  kind: true,
  attempts: true,
  occurrence: {
    select: {
      appointmentId: true,
      completionStatus: true,
      outcome: true,
      appointment: {
        select: {
          mentorshipId: true,
          classId: true,
          trial: { select: { id: true } },
        },
      },
    },
  },
} satisfies Prisma.IncidentRemedySelect;

type DueRemedy = Prisma.IncidentRemedyGetPayload<{
  select: typeof REMEDY_SELECT;
}>;

type Step =
  | { kind: "done"; note?: string }
  /** The effect and its done stamp already committed together. */
  | { kind: "applied"; count: number }
  /** An extension the plan can no longer take, now committed as the session's cash remedy. */
  | { kind: "recast"; remedy: DueRemedy }
  | { kind: "retry"; error: string; countAttempt: boolean };

// Shared by the run's reads and the ticker's idle probe.
const UNSETTLED_INCIDENT_WHERE = {
  settledAt: null,
} satisfies Prisma.PlatformIncidentWhereInput;

function dueRemedyWhere(now: Date) {
  return {
    doneAt: null,
    dueAt: { lte: now },
    attempts: { lt: MAX_REMEDY_ATTEMPTS },
  } satisfies Prisma.IncidentRemedyWhereInput;
}

export async function hasPlatformIncidentWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const incident = await db.platformIncident.findFirst({
    where: UNSETTLED_INCIDENT_WHERE,
    select: { id: true },
  });
  if (incident) return true;
  if (outOfTime()) return true;
  const remedy = await db.incidentRemedy.findFirst({
    where: dueRemedyWhere(now),
    select: { id: true },
  });
  if (remedy) return true;
  return hasUnreportedClaims(db, now, outOfTime);
}

/**
 * Every incident ended inside the review period, settled or not: a no-show
 * claim that committed inside one is never voided by its walk, so ops review it.
 */
async function reportRecentClaims(
  now: Date,
  pastDeadline: () => boolean,
  incidentId: string | null,
): Promise<void> {
  // Only incidents still holding an unreported claim, so older ones are reached run by run.
  const incidents = await incidentsWithUnreportedClaims(
    prisma,
    now,
    INCIDENTS_PER_RUN,
    incidentId,
  );
  for (const incident of incidents) {
    if (pastDeadline()) return;
    const claimed = await reportClaimedNoShows(incident);
    if (claimed.length > 0) {
      await reportStandingFinding({
        key: `settle-platform-incidents:no-show-claimed:${incident.id}`,
        ids: claimed,
        message: `${claimed.length} consultant no-show(s) were claimed inside incident ${incident.id}; check their refunds and strikes`,
      });
    }
  }
}

const emptyResult = (now: Date): SettlePlatformIncidentsResult => ({
  success: true,
  incidents: 0,
  voided: 0,
  remediesCreated: 0,
  remediesDone: 0,
  remediesRetried: 0,
  deadLettered: 0,
  digests: 0,
  reports: 0,
  settled: 0,
  errors: 0,
  timestamp: now.toISOString(),
});

export async function settlePlatformIncidents(
  opts: { limit?: number; startedAt?: number } = {},
): Promise<SettlePlatformIncidentsResult> {
  const pastDeadline = startDeadline(opts.startedAt);
  return withCronLock(
    "settle-platform-incidents",
    { failMode: "closed" },
    ({ signal }) =>
      settleUnlocked(
        opts.limit ?? DEFAULT_LIMIT,
        untilAborted(pastDeadline, signal),
        null,
      ),
  );
}

/**
 * The same lock, keys and steps, scoped to one incident. The console's Settle
 * now passes `replayCapped`, so the incident's dead-lettered remedies are due again.
 */
export async function settlePlatformIncidentForOne(
  incidentId: string,
  opts: { replayCapped?: boolean } = {},
): Promise<SettlePlatformIncidentsResult> {
  const pastDeadline = startDeadline();
  return withCronLock(
    "settle-platform-incidents",
    { failMode: "closed" },
    async ({ signal }) => {
      if (opts.replayCapped) await reopenCappedRemedies(incidentId);
      return settleUnlocked(
        DEFAULT_LIMIT,
        untilAborted(pastDeadline, signal),
        incidentId,
      );
    },
  );
}

/** Gives the incident's dead-lettered remedies their attempts back; every step is keyed, so a replay pays nothing twice. */
async function reopenCappedRemedies(incidentId: string): Promise<void> {
  await prisma.incidentRemedy.updateMany({
    where: { incidentId, doneAt: null, attempts: { gte: MAX_REMEDY_ATTEMPTS } },
    data: { attempts: 0, lastError: null },
  });
}

async function settleUnlocked(
  limit: number,
  pastDeadline: () => boolean,
  incidentId: string | null,
): Promise<SettlePlatformIncidentsResult> {
  const now = new Date();
  const result = emptyResult(now);
  try {
    const incidents: IncidentState[] = await prisma.platformIncident.findMany({
      where: {
        ...UNSETTLED_INCIDENT_WHERE,
        ...(incidentId ? { id: incidentId } : {}),
      },
      orderBy: [{ startsAt: "asc" }, { id: "asc" }],
      take: INCIDENTS_PER_RUN,
      select: INCIDENT_SELECT,
    });
    result.incidents = incidents.length;
    for (const incident of incidents) {
      if (incident.enumeratedAt || pastDeadline()) continue;
      incident.enumeratedAt = await enumerate(
        incident,
        limit,
        pastDeadline,
        now,
        result,
      );
    }
    await applyDueRemedies(limit, pastDeadline, now, incidentId, result);
    await reportRecentClaims(now, pastDeadline, incidentId);
    for (const incident of incidents) {
      if (!incident.enumeratedAt || pastDeadline()) continue;
      await noticeAndSettle(incident, limit, pastDeadline, result);
    }
  } finally {
    runFailures.flush();
  }
  result.success = result.errors === 0;
  return result;
}

/** The retroactive pass; stamps enumeratedAt once every overlapping session is decided. */
async function enumerate(
  incident: IncidentState,
  limit: number,
  pastDeadline: () => boolean,
  now: Date,
  result: SettlePlatformIncidentsResult,
): Promise<Date | null> {
  const tally = {
    voided: 0,
    remediesCreated: 0,
    failed: (occurrenceId: string, error: unknown) => {
      result.errors += 1;
      runFailures.add("settle-platform-incidents.void", error, {
        incidentId: incident.id,
        occurrenceId,
      });
    },
  };
  const complete = await enumerateIncident(
    incident,
    { limit, pastDeadline, now },
    tally,
  );
  result.voided += tally.voided;
  result.remediesCreated += tally.remediesCreated;
  if (!complete) return null;
  const stampedAt = new Date();
  await prisma.platformIncident.updateMany({
    where: { id: incident.id, enumeratedAt: null },
    data: { enumeratedAt: stampedAt },
  });
  return stampedAt;
}

/** Due remedies, poison rows rotated to the back by updatedAt; bites until the deadline. */
async function applyDueRemedies(
  limit: number,
  pastDeadline: () => boolean,
  now: Date,
  incidentId: string | null,
  result: SettlePlatformIncidentsResult,
): Promise<void> {
  const seen: string[] = [];
  while (!pastDeadline()) {
    const due: DueRemedy[] = await prisma.incidentRemedy.findMany({
      where: {
        ...dueRemedyWhere(now),
        ...(incidentId ? { incidentId } : {}),
        ...(seen.length > 0 ? { id: { notIn: seen } } : {}),
      },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: limit,
      select: REMEDY_SELECT,
    });
    seen.push(...due.map((r) => r.id));
    for (const remedy of due) {
      if (pastDeadline()) return;
      await applyOne(remedy, result);
    }
    if (due.length < limit) return;
  }
}

async function applyOne(
  remedy: DueRemedy,
  result: SettlePlatformIncidentsResult,
): Promise<void> {
  let step: Step;
  try {
    step = await stepFor(remedy);
  } catch (error) {
    // A lock held elsewhere or a lost CAS: not the row's fault, so no attempt is counted.
    result.errors += 1;
    runFailures.add("settle-platform-incidents.remedy", error, {
      remedyId: remedy.id,
      kind: remedy.kind,
    });
    return;
  }
  if (step.kind === "recast") return applyOne(step.remedy, result);
  if (step.kind === "applied") {
    result.remediesDone += step.count;
    return;
  }
  if (step.kind === "done") {
    result.remediesDone += await markDone(remedy, step.note);
    return;
  }
  result.remediesRetried += 1;
  const dead = await countFailure(remedy, step);
  if (dead) result.deadLettered += 1;
  // A dispute hold is expected and waits quietly; a conflict or failed drive reports once per run.
  if (step.countAttempt) {
    runFailures.add(
      "settle-platform-incidents.retry",
      new Error(step.error),
      { remedyId: remedy.id, kind: remedy.kind, dead },
      { level: "warning" },
    );
  }
}

/** What one due remedy does now, under the booking's lock; non-money kinds commit their effect with the done stamp. */
async function stepFor(remedy: DueRemedy): Promise<Step> {
  const occ = remedy.occurrence;
  if (!standsLost(occ)) {
    return { kind: "done", note: UNVOIDED_NOTE };
  }
  switch (remedy.kind) {
    case "CLASS_EXISTING":
      return { kind: "done" };
    case "TRIAL_REOFFER":
    case "MENTORSHIP_EXTEND":
      return withAppointmentLock(occ.appointmentId, () => applyInTx(remedy));
    case "REFUND_AT_DUE":
    case "REFUND_NOW":
      return withAppointmentLock(occ.appointmentId, () => refundStep(remedy));
  }
}

/** The remedy moved since it was read; thrown so the transaction rolls its effect back. */
class RemedyMovedError extends Error {
  constructor(remedyId: string) {
    super(`Remedy ${remedyId} changed while it was applied`);
    this.name = "RemedyMovedError";
  }
}

/** Closes or recasts the remedy by CAS on the open row of the kind read, in the commit of its effect. */
async function claimRemedy(
  tx: Tx,
  remedy: DueRemedy,
  data: Prisma.IncidentRemedyUncheckedUpdateManyInput,
): Promise<void> {
  const { count } = await tx.incidentRemedy.updateMany({
    where: { id: remedy.id, doneAt: null, kind: remedy.kind },
    data,
  });
  if (count === 0) throw new RemedyMovedError(remedy.id);
}

/**
 * The trial re-offer or the plan's remedy and its stamp, in one commit: the
 * plan's tranche lock and its payments, then the verdict read again, then rows. The caller
 * holds the booking's lock.
 */
async function applyInTx(remedy: DueRemedy): Promise<Step> {
  const now = new Date();
  const { mentorshipId, trial } = remedy.occurrence.appointment;
  try {
    return await prisma.$transaction(async (tx): Promise<Step> => {
      if (mentorshipId) {
        await lockPlanTranches(tx, remedy.occurrence.appointmentId);
        await lockBookingPayments(tx, remedy.occurrence.appointmentId);
      }
      const occ = await tx.appointmentOccurrence.findUnique({
        where: { id: remedy.occurrenceId },
        select: RETRO_SELECT,
      });
      if (occ?.completionStatus !== "VOIDED") {
        await claimRemedy(tx, remedy, {
          doneAt: now,
          lastError: UNVOIDED_NOTE,
        });
        return { kind: "applied", count: 1 };
      }
      if (
        remedy.kind === "MENTORSHIP_EXTEND" &&
        mentorshipId &&
        !(await extendPlanForIncident(tx, mentorshipId, now))
      ) {
        return settleUnextendable(tx, remedy, occ, now);
      }
      if (remedy.kind === "TRIAL_REOFFER" && trial) {
        await freeTrialPair(tx, trial.id, `incident:${remedy.incidentId}`);
      }
      await claimRemedy(tx, remedy, { doneAt: now });
      return { kind: "applied", count: 1 };
    });
  } catch (error) {
    if (!(error instanceof OtherRefundOwedError)) throw error;
    // Waits its turn behind the other refund, so the incident never settles with this session owed.
    return { kind: "retry", error: error.message, countAttempt: false };
  }
}

/** An extension the plan can no longer take: the session's cash remedy takes its place, unless the plan's own close priced the session. */
async function settleUnextendable(
  tx: Tx,
  remedy: DueRemedy,
  occ: RetroOccurrence,
  now: Date,
): Promise<Step> {
  const owed = await owePlanVoidInCash(tx, occ, remedy.incidentId, now);
  const close = async (note: string): Promise<Step> => {
    await claimRemedy(tx, remedy, { doneAt: now, lastError: note });
    return { kind: "applied", count: 1 };
  };
  if (owed === "priced-by-close") {
    return close("skipped: the plan's own close priced this session");
  }
  if (owed === "credit") {
    const plan = occ.appointment.mentorship;
    // A plan still waiting for its end returns the credit there; a closed one needs an operator.
    if (plan && plan.status !== "APPROVED" && remedy.paymentId) {
      await queuePartialCreditReturn(tx, {
        paymentId: remedy.paymentId,
        appointmentId: occ.appointmentId,
        occurrenceId: occ.id,
        sessionsTotal: sessionsTotalOf(plan),
      });
    }
    return close("skipped: the plan was bought in referral credit");
  }
  const [cash] = owed;
  if (!cash) return close("skipped: no payment holds this session");
  const recast = {
    kind: cash.kind,
    userId: cash.userId,
    paymentId: cash.paymentId ?? null,
    attempts: 0,
  };
  await claimRemedy(tx, remedy, { ...recast, dueAt: now, lastError: null });
  return { kind: "recast", remedy: { ...remedy, ...recast } };
}

async function refundStep(remedy: DueRemedy): Promise<Step> {
  // Re-read under the lock: a free rebook that committed first wins.
  const current = await prisma.incidentRemedy.findUnique({
    where: { id: remedy.id },
    select: { doneAt: true },
  });
  if (current?.doneAt) return { kind: "applied", count: 0 };
  // An ops un-void that landed first wins too.
  const occ = await prisma.appointmentOccurrence.findUnique({
    where: { id: remedy.occurrenceId },
    select: { completionStatus: true, outcome: true },
  });
  if (!occ || !standsLost(occ)) {
    return { kind: "done", note: UNVOIDED_NOTE };
  }
  if (!remedy.paymentId) return { kind: "done", note: "skipped: no payment" };
  const outcome = await refundIncidentSeat({
    incidentId: remedy.incidentId,
    occurrenceId: remedy.occurrenceId,
    userId: remedy.userId,
    paymentId: remedy.paymentId,
    trialId: remedy.occurrence.appointment.trial?.id ?? null,
    oneSession:
      !!remedy.occurrence.appointment.mentorshipId ||
      !!remedy.occurrence.appointment.classId,
  });
  switch (outcome.kind) {
    case "done":
      return { kind: "done" };
    case "nothing":
      return { kind: "done", note: "skipped: nothing left to refund" };
    case "conflict":
      return {
        kind: "retry",
        error: `marker conflict: payment already owes ${outcome.heldKey}`,
        countAttempt: true,
      };
    case "blocked":
      return {
        kind: "retry",
        error: "an open dispute holds the refund",
        countAttempt: false,
      };
    case "failed":
      return {
        kind: "retry",
        error:
          outcome.error instanceof Error
            ? outcome.error.message
            : String(outcome.error),
        countAttempt: true,
      };
  }
}

/** Stamps done by CAS; a money remedy's last seat settles the session for the day-14 sweep. */
async function markDone(remedy: DueRemedy, note?: string): Promise<number> {
  const now = new Date();
  const { count } = await prisma.incidentRemedy.updateMany({
    where: { id: remedy.id, doneAt: null },
    data: { doneAt: now, lastError: note ?? null },
  });
  if (count > 0 && MONEY_KINDS.includes(remedy.kind) && !note) {
    await settleSessionIfLastSeat(remedy.occurrenceId, now);
  }
  return count;
}

async function settleSessionIfLastSeat(
  occurrenceId: string,
  now: Date,
): Promise<void> {
  // A learner still in the class is owed a make-up or, at its deadline, their refund: the class sweep settles that.
  const left = await prisma.incidentRemedy.count({
    where: {
      occurrenceId,
      OR: [
        { doneAt: null, kind: { in: MONEY_KINDS } },
        { kind: "CLASS_EXISTING" },
      ],
    },
  });
  if (left > 0) return;
  await prisma.appointmentOccurrence.updateMany({
    where: {
      id: occurrenceId,
      completionStatus: "VOIDED",
      seatsSettledAt: null,
    },
    data: { seatsSettledAt: now },
  });
}

/** Records the failure and rotates the row; the cap dead-letters it. */
async function countFailure(
  remedy: DueRemedy,
  step: Extract<Step, { kind: "retry" }>,
): Promise<boolean> {
  const attempts = remedy.attempts + (step.countAttempt ? 1 : 0);
  const dead = attempts >= MAX_REMEDY_ATTEMPTS;
  await prisma.incidentRemedy.updateMany({
    where: { id: remedy.id, doneAt: null, attempts: remedy.attempts },
    data: {
      attempts,
      lastError: dead ? `${DEAD_LETTER_PREFIX} ${step.error}` : step.error,
    },
  });
  return dead;
}

/** Digests, then the ops report and the settle stamp once every remedy is terminal. */
async function noticeAndSettle(
  incident: IncidentState,
  limit: number,
  pastDeadline: () => boolean,
  result: SettlePlatformIncidentsResult,
): Promise<void> {
  try {
    result.digests += await sendIncidentDigests(incident.id, {
      limit,
      pastDeadline,
    });
    const open = await prisma.incidentRemedy.count({
      where: {
        incidentId: incident.id,
        OR: [
          { doneAt: null, attempts: { lt: MAX_REMEDY_ATTEMPTS } },
          { notifiedAt: null },
        ],
      },
    });
    if (open > 0) return;
    if (!incident.reportedAt) {
      result.reports += await stageAndSendIncidentReport(incident.id);
    }
    const { count } = await prisma.platformIncident.updateMany({
      where: { id: incident.id, settledAt: null, reportedAt: { not: null } },
      data: { settledAt: new Date() },
    });
    result.settled += count;
  } catch (error) {
    result.errors += 1;
    runFailures.add("settle-platform-incidents.notice", error, {
      incidentId: incident.id,
    });
  }
}
