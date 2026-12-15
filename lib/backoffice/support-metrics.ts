import type { Prisma } from "@prisma/client";

import { istDayStart } from "@/lib/compliance/ist-period";
import prisma from "@/lib/prisma";
import { deflectionSince } from "@/lib/support/deflection";
import { effectiveResolutionDueAt } from "@/lib/support/sla";

import {
  METRICS_COHORT_CAP,
  type MetricsPeriodDays,
  type SupportMetrics,
  type SupportMetricsPersonRow,
  type SupportMetricsSelfServe,
} from "./support-metrics-schema";

// India has no daylight saving, so an India day is always 24 hours.
const DAY_MS = 24 * 60 * 60 * 1000;
const REOPEN_WINDOW_MS = 7 * DAY_MS;

export interface MetricsPeriod {
  days: MetricsPeriodDays;
  from: Date;
  to: Date;
}

/** The last `days` India days ending today, as `[from, to)`. */
export function metricsPeriod(
  days: MetricsPeriodDays,
  now: Date = new Date(),
): MetricsPeriod {
  const to = new Date(istDayStart(now).getTime() + DAY_MS);
  return { days, from: new Date(to.getTime() - days * DAY_MS), to };
}

const CASE_SELECT = {
  id: true,
  status: true,
  receivedAt: true,
  firstAgentReplyAt: true,
  acknowledgedAt: true,
  ackDueAt: true,
  resolvedAt: true,
  resolutionDueAt: true,
  statutoryDueAt: true,
  reopenedAt: true,
  awaitingUserSinceAt: true,
  pausedSeconds: true,
  assignedToId: true,
  // The opening message, only when staff wrote it. At most one row: a case has one message per number.
  messages: { where: { seq: 1, sender: "AGENT" }, select: { id: true } },
} satisfies Prisma.SupportCaseSelect;

export type MetricsCase = Prisma.SupportCaseGetPayload<{
  select: typeof CASE_SELECT;
}>;

type OpenedCase = MetricsCase & { receivedAt: Date };
type ResolvedCase = OpenedCase & { resolvedAt: Date };

const reachedStaff = (c: MetricsCase): c is OpenedCase => c.receivedAt !== null;
/**
 * Staff wrote the opening message, so the case is stored as replied to from the instant it was
 * opened. It has no first reply to time and is left out of every first-reply figure.
 */
const openedByStaff = (c: MetricsCase) => c.messages.length > 0;
const isResolved = (c: MetricsCase): c is ResolvedCase =>
  c.receivedAt !== null && c.resolvedAt !== null;

/** The two cohorts: cases that reached staff in the period, and cases resolved in it and still resolved. */
export function metricsCohortWhere(period: MetricsPeriod) {
  const within = { gte: period.from, lt: period.to };
  return {
    opened: { deletedAt: null, receivedAt: within },
    resolved: {
      deletedAt: null,
      receivedAt: { not: null },
      resolvedAt: within,
    },
  } satisfies Record<string, Prisma.SupportCaseWhereInput>;
}

export type FirstReplyVerdict =
  "met" | "missed" | "stillWithinTarget" | "notJudged";

/**
 * A case's first staff reply against the first-reply deadline it stores. A case with no reply
 * whose deadline is still ahead is "stillWithinTarget" and counts as neither met nor missed, so
 * cases too new to judge pull the rate neither way. A case with no stored deadline, or closed
 * before its deadline without a reply, is not judged either.
 */
export function firstReplyVerdict(
  c: MetricsCase,
  now: Date,
): FirstReplyVerdict {
  if (!c.ackDueAt) return "notJudged";
  const due = c.ackDueAt.getTime();
  if (c.firstAgentReplyAt) {
    return c.firstAgentReplyAt.getTime() <= due ? "met" : "missed";
  }
  if ((c.resolvedAt ?? now).getTime() > due) return "missed";
  return c.resolvedAt ? "notJudged" : "stillWithinTarget";
}

type ResolutionVerdict = "met" | "missed" | "notJudged";

/** A resolved case against its resolution deadline, moved by the time it spent waiting on the customer. */
function resolutionVerdict(c: ResolvedCase): ResolutionVerdict {
  const due = effectiveResolutionDueAt(c, c.resolvedAt);
  if (!due) return "notJudged";
  return c.resolvedAt.getTime() <= due.getTime() ? "met" : "missed";
}

/** The middle value, or the mean of the two middle values; null for no values. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

const sinceReceived = (c: OpenedCase, at: Date) =>
  Math.max(0, at.getTime() - c.receivedAt.getTime());

function firstReplyTimes(opened: readonly OpenedCase[]): number[] {
  const times: number[] = [];
  for (const c of opened) {
    if (c.firstAgentReplyAt) times.push(sinceReceived(c, c.firstAgentReplyAt));
  }
  return times;
}

function firstReplyFigures(
  opened: readonly OpenedCase[],
  now: Date,
): SupportMetrics["firstReply"] {
  const counts: Record<FirstReplyVerdict, number> = {
    met: 0,
    missed: 0,
    stillWithinTarget: 0,
    notJudged: 0,
  };
  const awaitedReply = opened.filter((c) => !openedByStaff(c));
  for (const c of awaitedReply) counts[firstReplyVerdict(c, now)] += 1;
  const times = firstReplyTimes(awaitedReply);
  return {
    met: counts.met,
    judged: counts.met + counts.missed,
    stillWithinTarget: counts.stillWithinTarget,
    notJudged: counts.notJudged,
    staffOpened: opened.length - awaitedReply.length,
    replied: times.length,
    medianMs: median(times),
  };
}

function resolutionFigures(
  resolved: readonly ResolvedCase[],
): SupportMetrics["resolution"] {
  const counts: Record<ResolutionVerdict, number> = {
    met: 0,
    missed: 0,
    notJudged: 0,
  };
  for (const c of resolved) counts[resolutionVerdict(c)] += 1;
  return {
    met: counts.met,
    judged: counts.met + counts.missed,
    notJudged: counts.notJudged,
    // Wall time from reaching staff to the resolution that stands, waits on the customer included.
    medianMs: median(resolved.map((c) => sinceReceived(c, c.resolvedAt))),
  };
}

export interface MetricsCohorts {
  opened: readonly MetricsCase[];
  resolved: readonly MetricsCase[];
}

/** The team figures of the two cohorts; `now` only decides which unanswered cases are still within target. */
export function summariseCohorts(cohorts: MetricsCohorts, now: Date) {
  const opened = cohorts.opened.filter(reachedStaff);
  const resolved = cohorts.resolved.filter(isResolved);
  return {
    opened: opened.length,
    resolved: resolved.length,
    firstReply: firstReplyFigures(opened, now),
    resolution: resolutionFigures(resolved),
  };
}

export interface MetricsOperator {
  id: string;
  name: string | null;
  email: string | null;
}

interface PersonTally {
  resolved: number;
  replyTimes: number[];
}

function tallyFor(
  tallies: Map<string | null, PersonTally>,
  assigneeId: string | null,
): PersonTally {
  const existing = tallies.get(assigneeId);
  if (existing) return existing;
  const created: PersonTally = { resolved: 0, replyTimes: [] };
  tallies.set(assigneeId, created);
  return created;
}

function byResolvedThenName(
  a: SupportMetricsPersonRow,
  b: SupportMetricsPersonRow,
): number {
  if (a.resolved !== b.resolved) return b.resolved - a.resolved;
  // The unassigned row closes its group of equal counts.
  if (a.operator === null) return 1;
  if (b.operator === null) return -1;
  return (a.operator.name ?? "").localeCompare(b.operator.name ?? "");
}

/**
 * The same cohorts split by the person each case is assigned to now: cases they resolved, and
 * the median first reply on the cases opened in the period, less those staff opened.
 * Unassigned cases share one row.
 */
export function summariseByPerson(
  cohorts: MetricsCohorts,
  operators: readonly MetricsOperator[],
): SupportMetricsPersonRow[] {
  const tallies = new Map<string | null, PersonTally>();
  for (const c of cohorts.resolved.filter(isResolved)) {
    tallyFor(tallies, c.assignedToId).resolved += 1;
  }
  for (const c of cohorts.opened.filter(reachedStaff)) {
    if (!c.firstAgentReplyAt || openedByStaff(c)) continue;
    tallyFor(tallies, c.assignedToId).replyTimes.push(
      sinceReceived(c, c.firstAgentReplyAt),
    );
  }
  const known = new Map(operators.map((operator) => [operator.id, operator]));
  const rows = [...tallies].map(([assigneeId, person]) => ({
    operator:
      assigneeId === null
        ? null
        : (known.get(assigneeId) ?? {
            id: assigneeId,
            name: null,
            email: null,
          }),
    resolved: person.resolved,
    replied: person.replyTimes.length,
    medianFirstReplyMs: median(person.replyTimes),
  }));
  return rows.sort(byResolvedThenName);
}

export interface StatusEvent {
  caseId: string;
  kind: string;
  fromValue: string | null;
  toValue: string | null;
  createdAt: Date;
}

const SETTLED_STATUSES: ReadonlySet<string> = new Set(["RESOLVED", "CLOSED"]);
const isSettled = (status: string | null) =>
  status !== null && SETTLED_STATUSES.has(status);

/** When the resolution in force was made, after one status change: closing a resolved case keeps its time. */
function resolutionAfter(event: StatusEvent, current: number | null) {
  if (!isSettled(event.toValue)) return null;
  return isSettled(event.fromValue) ? current : event.createdAt.getTime();
}

/**
 * Resolutions made in the period that a later reopen undid, read from the status history in
 * time order per case. A reopen with no resolution before it in the history is not counted.
 */
export function countReopenedResolutions(
  events: readonly StatusEvent[],
  period: MetricsPeriod,
): { reopened: number; within7Days: number } {
  const counts = { reopened: 0, within7Days: 0 };
  let caseId: string | null = null;
  let resolvedAt: number | null = null;
  for (const event of events) {
    if (event.caseId !== caseId) {
      caseId = event.caseId;
      resolvedAt = null;
    }
    if (event.kind !== "REOPENED") {
      resolvedAt = resolutionAfter(event, resolvedAt);
      continue;
    }
    if (resolvedAt !== null && resolvedAt < period.to.getTime()) {
      counts.reopened += 1;
      const gap = event.createdAt.getTime() - resolvedAt;
      if (gap <= REOPEN_WINDOW_MS) counts.within7Days += 1;
    }
    resolvedAt = null;
  }
  return counts;
}

/**
 * The status history, from the period's start, of every case reopened since then.
 * One case is read past the cap so a capped read is known.
 */
async function readReopenHistory(
  period: MetricsPeriod,
): Promise<{ events: StatusEvent[]; capped: boolean }> {
  const reopened = await prisma.supportCase.findMany({
    where: {
      deletedAt: null,
      receivedAt: { not: null },
      reopenedAt: { gte: period.from },
    },
    select: { id: true },
    orderBy: [{ reopenedAt: "asc" }, { id: "asc" }],
    take: METRICS_COHORT_CAP + 1,
  });
  if (reopened.length === 0) return { events: [], capped: false };
  const events = await prisma.supportCaseEvent.findMany({
    where: {
      caseId: {
        in: reopened.slice(0, METRICS_COHORT_CAP).map((c) => c.id),
      },
      kind: { in: ["STATUS_CHANGED", "REOPENED"] },
      createdAt: { gte: period.from },
    },
    select: {
      caseId: true,
      kind: true,
      fromValue: true,
      toValue: true,
      createdAt: true,
    },
    orderBy: [{ caseId: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  return { events, capped: reopened.length > METRICS_COHORT_CAP };
}

function readOperators(cohorts: MetricsCohorts): Promise<MetricsOperator[]> {
  const ids = new Set<string>();
  for (const c of [...cohorts.opened, ...cohorts.resolved]) {
    if (c.assignedToId) ids.add(c.assignedToId);
  }
  if (ids.size === 0) return Promise.resolve([]);
  return prisma.user.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true, name: true, email: true },
  });
}

async function readSelfServe(
  period: MetricsPeriod,
): Promise<{ figures: SupportMetricsSelfServe; capped: boolean }> {
  // The period ends after now, so "since its start" is the whole period.
  const summary = await deflectionSince(period.from);
  return {
    figures: {
      solved: summary.resolved,
      flows: summary.total,
      passedToStaff: summary.escalated,
      cameBack: summary.recontactedUsers,
      people: summary.resolvedUsers,
    },
    capped: summary.capped,
  };
}

/** One cohort in one statement, oldest first, with one row past the cap so a capped read is known. */
function readCohort(
  where: Prisma.SupportCaseWhereInput,
  oldestFirst: Prisma.SupportCaseOrderByWithRelationInput,
) {
  return prisma.supportCase.findMany({
    where,
    relationLoadStrategy: "join",
    select: CASE_SELECT,
    orderBy: [oldestFirst, { id: "asc" }],
    take: METRICS_COHORT_CAP + 1,
  });
}

export interface SupportMetricsViewer {
  /** May read the self-serve figures. */
  selfServe: boolean;
  /** May read the per-person rows. */
  byPerson: boolean;
}

/**
 * Metrics for one period. Each rate comes from one cohort: first reply from the cases that
 * reached staff in the period and that a customer opened, resolution from the cases resolved
 * in it. A resolution counts as reopened only once it has been; one made in the last 7 days
 * may still be.
 */
export async function readSupportMetrics(
  days: MetricsPeriodDays,
  viewer: SupportMetricsViewer,
  now: Date = new Date(),
): Promise<SupportMetrics> {
  const period = metricsPeriod(days, now);
  const where = metricsCohortWhere(period);
  // One read at a time: on a one-connection pool a read waiting behind three others
  // can spend its whole connection wait in the queue.
  const openedRead = await readCohort(where.opened, { receivedAt: "asc" });
  const resolvedRead = await readCohort(where.resolved, { resolvedAt: "asc" });
  const history = await readReopenHistory(period);
  const selfServe = viewer.selfServe ? await readSelfServe(period) : null;
  const cohorts: MetricsCohorts = {
    opened: openedRead.slice(0, METRICS_COHORT_CAP),
    resolved: resolvedRead.slice(0, METRICS_COHORT_CAP),
  };
  const team = summariseCohorts(cohorts, now);
  const reopened = countReopenedResolutions(history.events, period);
  const byPerson = viewer.byPerson
    ? summariseByPerson(cohorts, await readOperators(cohorts))
    : null;
  return {
    period: {
      days,
      from: period.from.toISOString(),
      to: period.to.toISOString(),
    },
    ...team,
    reopened: {
      within7Days: reopened.within7Days,
      // Every resolution made in the period: those that stand and those since reopened.
      resolutions: team.resolved + reopened.reopened,
    },
    capped:
      openedRead.length > METRICS_COHORT_CAP ||
      resolvedRead.length > METRICS_COHORT_CAP ||
      history.capped ||
      (selfServe?.capped ?? false),
    selfServe: selfServe?.figures ?? null,
    byPerson,
  };
}
