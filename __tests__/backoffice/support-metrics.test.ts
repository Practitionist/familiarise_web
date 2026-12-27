/**
 * @vitest-environment node
 */

/**
 * Metrics over a fixed set of cases. Each rate has one cohort: first reply is
 * judged on the cases that reached staff in the period, resolution on the cases
 * resolved in it. The fixture holds a case on each period boundary, a case
 * opened before the period and resolved inside it, and one case for every
 * verdict, so every numerator, denominator and median is a known number. Cases
 * staff opened sit on both sides of each boundary: they are stored as replied
 * to at the instant they were opened, and no first-reply figure counts them.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

const mockCases: Row[] = vi.hoisted(() => []);
const mockCaseReads: Row[] = vi.hoisted(() => []);
const mockEvents: Row[] = vi.hoisted(() => []);
const mockOperators: Row[] = vi.hoisted(() => []);
const mockDeflection = vi.hoisted(() => vi.fn());

function mockFieldMatches(value: unknown, cond: unknown): boolean {
  if (cond === null) return value === null;
  if (cond instanceof Date || typeof cond !== "object") return value === cond;
  const rule = cond as {
    in?: unknown[];
    not?: unknown;
    gte?: Date;
    lt?: Date;
  };
  if (rule.in) return rule.in.includes(value);
  if ("not" in rule) return value !== rule.not;
  if (!(value instanceof Date)) return false;
  return (!rule.gte || value >= rule.gte) && (!rule.lt || value < rule.lt);
}

const mockMatches = vi.hoisted(
  () =>
    (row: Row, where: Where = {}) =>
      Object.entries(where).every(([field, cond]) =>
        mockFieldMatches(row[field], cond),
      ),
);

function mockOrdered(rows: Row[], orderBy: Array<Record<string, string>>) {
  const fields = orderBy.map((entry) => Object.keys(entry)[0]);
  return [...rows].sort((a, b) => {
    for (const field of fields) {
      const left =
        a[field] instanceof Date ? Number(a[field]) : String(a[field]);
      const right =
        b[field] instanceof Date ? Number(b[field]) : String(b[field]);
      if (left < right) return -1;
      if (left > right) return 1;
    }
    return 0;
  });
}

interface FindManyArgs {
  where?: Where;
  orderBy?: Array<Record<string, string>>;
  take?: number;
}

/** Reads in flight now, and the most there were at once. */
const mockReads = { inFlight: 0, peak: 0 };
async function mockRead<T>(answer: () => T): Promise<T> {
  mockReads.inFlight += 1;
  mockReads.peak = Math.max(mockReads.peak, mockReads.inFlight);
  await new Promise((resolve) => setImmediate(resolve));
  mockReads.inFlight -= 1;
  return answer();
}

const mockFindMany = vi.hoisted(
  () => (rows: Row[]) => (args: FindManyArgs) =>
    mockRead(() => {
      const matched = rows.filter((row) => mockMatches(row, args.where));
      const ordered = args.orderBy
        ? mockOrdered(matched, args.orderBy)
        : matched;
      return args.take === undefined ? ordered : ordered.slice(0, args.take);
    }),
);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    supportCase: {
      findMany: (args: FindManyArgs & Row) => {
        mockCaseReads.push(args);
        return mockFindMany(mockCases)(args);
      },
    },
    supportCaseEvent: {
      findMany: (args: FindManyArgs) => mockFindMany(mockEvents)(args),
    },
    user: {
      findMany: (args: FindManyArgs) => mockFindMany(mockOperators)(args),
    },
  },
}));
vi.mock("../../lib/support/deflection", () => ({
  deflectionSince: (since: Date) => mockDeflection(since),
}));

import {
  countReopenedResolutions,
  firstReplyVerdict,
  median,
  metricsPeriod,
  readSupportMetrics,
  type MetricsCase,
} from "../../lib/backoffice/support-metrics";
import { METRICS_COHORT_CAP } from "../../lib/backoffice/support-metrics-schema";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** An India wall time in April 2026. */
const ist = (day: number, hour = 0, minute = 0) =>
  new Date(Date.UTC(2026, 3, day, hour, minute) - 330 * MINUTE);

// 11:30 IST on 16 April: the 7-day period is 10 April 00:00 IST up to 17 April 00:00 IST.
const NOW = ist(16, 11, 30);
const FROM = ist(10);
const TO = ist(17);

type FixtureCase = MetricsCase & { deletedAt: Date | null };

function supportCase(id: string, fields: Partial<FixtureCase>): FixtureCase {
  return {
    id,
    status: fields.resolvedAt ? "RESOLVED" : "OPEN",
    deletedAt: null,
    receivedAt: null,
    firstAgentReplyAt: null,
    acknowledgedAt: fields.firstAgentReplyAt ?? null,
    ackDueAt: null,
    resolvedAt: null,
    resolutionDueAt: null,
    statutoryDueAt: null,
    reopenedAt: null,
    awaitingUserSinceAt: null,
    pausedSeconds: 0,
    assignedToId: null,
    messages: [],
    ...fields,
  };
}

/** What the read returns for a case whose opening message staff wrote. */
const STAFF_OPENING = [{ id: "opening-message" }];

const FIXTURE: Row[] = [
  // Reached staff at the period's first instant; replied to in 60 minutes, on time.
  supportCase("on-from", {
    receivedAt: FROM,
    ackDueAt: ist(11),
    firstAgentReplyAt: ist(10, 1),
    assignedToId: "op-a",
  }),
  // Reached staff a minute before the period, resolved inside it and on time.
  supportCase("before-from", {
    receivedAt: ist(9, 23, 59),
    ackDueAt: ist(10, 23, 59),
    firstAgentReplyAt: ist(9, 23, 59),
    resolvedAt: ist(12, 10),
    resolutionDueAt: ist(16),
    assignedToId: "op-a",
  }),
  // Replied to an hour late (540 minutes), resolved a day late.
  supportCase("late-both", {
    receivedAt: ist(11, 9),
    ackDueAt: ist(11, 17),
    firstAgentReplyAt: ist(11, 18),
    resolvedAt: ist(13, 9),
    resolutionDueAt: ist(12, 9),
    assignedToId: "op-b",
  }),
  // No reply yet, and the deadline is half an hour ahead of now.
  supportCase("still-within", {
    receivedAt: ist(15, 12),
    ackDueAt: ist(16, 12),
  }),
  // No reply, and the deadline passed three days ago.
  supportCase("unanswered-late", {
    receivedAt: ist(12, 8),
    ackDueAt: ist(13, 8),
  }),
  // Closed before its first-reply deadline with no reply and no resolution deadline.
  supportCase("closed-unanswered", {
    receivedAt: ist(13, 10),
    ackDueAt: ist(14, 10),
    resolvedAt: ist(13, 12),
  }),
  // Replied to in 30 minutes; resolved an hour past the raw deadline, inside it once the 2-hour wait counts.
  supportCase("paused", {
    receivedAt: ist(14, 10),
    ackDueAt: ist(14, 12),
    firstAgentReplyAt: ist(14, 10, 30),
    resolvedAt: ist(15, 16),
    resolutionDueAt: ist(15, 15),
    pausedSeconds: 2 * 60 * 60,
    reopenedAt: ist(14, 15),
    assignedToId: "op-b",
  }),
  // Resolved at the period's first instant.
  supportCase("resolved-on-from", {
    receivedAt: ist(5),
    resolvedAt: FROM,
    resolutionDueAt: ist(12),
    assignedToId: "op-a",
  }),
  // Resolved a minute before the period.
  supportCase("resolved-before-from", {
    receivedAt: ist(5),
    resolvedAt: ist(9, 23, 59),
    resolutionDueAt: ist(12),
  }),
  // Reaches staff at the period's end, which the period excludes.
  supportCase("on-to", { receivedAt: TO, ackDueAt: ist(18) }),
  // Replied to in 120 minutes; resolved before its own target but after the statutory date.
  supportCase("statutory", {
    receivedAt: ist(10, 12),
    ackDueAt: ist(11, 12),
    firstAgentReplyAt: ist(10, 14),
    resolvedAt: ist(14, 12),
    resolutionDueAt: ist(17),
    statutoryDueAt: ist(13, 12),
    assignedToId: "op-a",
  }),
  // Deleted, and a help flow that never reached staff: in no cohort.
  supportCase("deleted", {
    receivedAt: ist(12),
    ackDueAt: ist(13),
    deletedAt: ist(12, 1),
  }),
  supportCase("self-serve", { resolvedAt: ist(12) }),
  // Resolved before the period and reopened inside it; still open.
  supportCase("old-reopen", { receivedAt: ist(1), reopenedAt: ist(11) }),
  // Opened by staff inside the period; resolved 48 hours later, on time.
  supportCase("staff-opened", {
    messages: STAFF_OPENING,
    receivedAt: ist(12, 9),
    ackDueAt: ist(13, 9),
    firstAgentReplyAt: ist(12, 9),
    resolvedAt: ist(14, 9),
    resolutionDueAt: ist(15, 9),
    assignedToId: "op-a",
  }),
  // Opened by staff at the period's first instant; still open.
  supportCase("staff-opened-on-from", {
    messages: STAFF_OPENING,
    receivedAt: FROM,
    ackDueAt: ist(11),
    firstAgentReplyAt: FROM,
    assignedToId: "op-b",
  }),
  // Opened by staff a minute before the period; resolved inside it 24 hours later, half a day late.
  supportCase("staff-opened-before-from", {
    messages: STAFF_OPENING,
    receivedAt: ist(9, 23, 59),
    ackDueAt: ist(10, 23, 59),
    firstAgentReplyAt: ist(9, 23, 59),
    resolvedAt: ist(10, 23, 59),
    resolutionDueAt: ist(10, 12),
    assignedToId: "op-b",
  }),
  // Opened by staff at the period's end, which the period excludes.
  supportCase("staff-opened-on-to", {
    messages: STAFF_OPENING,
    receivedAt: TO,
    ackDueAt: ist(18),
    firstAgentReplyAt: TO,
  }),
];

const statusEvent = (
  caseId: string,
  kind: string,
  fromValue: string | null,
  toValue: string | null,
  createdAt: Date,
) => ({
  id: `${caseId}-${createdAt.toISOString()}`,
  caseId,
  kind,
  fromValue,
  toValue,
  createdAt,
});

const EVENTS: Row[] = [
  // "paused" was resolved once, reopened two hours later, then resolved again.
  statusEvent(
    "paused",
    "STATUS_CHANGED",
    "IN_PROGRESS",
    "RESOLVED",
    ist(14, 13),
  ),
  statusEvent("paused", "REOPENED", "RESOLVED", "IN_PROGRESS", ist(14, 15)),
  statusEvent(
    "paused",
    "STATUS_CHANGED",
    "IN_PROGRESS",
    "RESOLVED",
    ist(15, 16),
  ),
  // The resolution this reopen undid was made before the period.
  statusEvent("old-reopen", "STATUS_CHANGED", "OPEN", "RESOLVED", ist(2)),
  statusEvent("old-reopen", "REOPENED", "RESOLVED", "OPEN", ist(11)),
];

const OPERATORS: Row[] = [
  { id: "op-a", name: "Asha", email: "asha@example.test" },
  { id: "op-b", name: "Bala", email: "bala@example.test" },
];

const DEFLECTION = {
  resolved: 30,
  escalated: 10,
  total: 40,
  deflectionRate: 75,
  resolvedUsers: 24,
  recontactedUsers: 3,
  recontactRate7d: 12.5,
  capped: false,
};

const ADMIN_VIEW = { selfServe: true, byPerson: true };
const STAFF_VIEW = { selfServe: false, byPerson: false };

beforeEach(() => {
  mockCases.splice(0, mockCases.length, ...FIXTURE);
  mockCaseReads.length = 0;
  mockEvents.splice(0, mockEvents.length, ...EVENTS);
  mockOperators.splice(0, mockOperators.length, ...OPERATORS);
  mockReads.inFlight = 0;
  mockReads.peak = 0;
  mockDeflection.mockReset();
  mockDeflection.mockImplementation(() => mockRead(() => DEFLECTION));
});

describe("the period", () => {
  it("is whole India days ending today, whatever the server's zone", () => {
    expect(metricsPeriod(7, NOW)).toEqual({ days: 7, from: FROM, to: TO });
    // 01:30 IST on 16 April is still 15 April in UTC.
    expect(metricsPeriod(30, ist(16, 1, 30))).toEqual({
      days: 30,
      from: new Date(TO.getTime() - 30 * DAY),
      to: TO,
    });
  });
});

describe("readSupportMetrics", () => {
  it("judges first reply on the cases that reached staff in the period", async () => {
    const metrics = await readSupportMetrics(7, STAFF_VIEW, NOW);
    // on-from, late-both, still-within, unanswered-late, closed-unanswered, paused, statutory,
    // and the two staff opened in the period.
    expect(metrics.opened).toBe(9);
    expect(metrics.firstReply).toEqual({
      met: 3, // on-from, paused, statutory
      judged: 5, // plus late-both and unanswered-late, which missed
      stillWithinTarget: 1,
      notJudged: 1, // closed-unanswered
      staffOpened: 2, // staff-opened, staff-opened-on-from
      replied: 4,
      medianMs: 90 * MINUTE, // 30, 60, 120, 540
    });
    const { firstReply } = metrics;
    expect(
      firstReply.judged +
        firstReply.stillWithinTarget +
        firstReply.notJudged +
        firstReply.staffOpened,
    ).toBe(metrics.opened);
  });

  it("leaves a case staff opened out of every first-reply figure, and says how many", async () => {
    const withStaffOpened = await readSupportMetrics(7, STAFF_VIEW, NOW);
    mockCases.splice(
      0,
      mockCases.length,
      ...FIXTURE.filter((row) => !String(row.id).startsWith("staff-opened")),
    );
    const without = await readSupportMetrics(7, STAFF_VIEW, NOW);
    expect(without.firstReply.staffOpened).toBe(0);
    expect(withStaffOpened.firstReply).toEqual({
      ...without.firstReply,
      staffOpened: 2,
    });
    // They are still cases that were opened and resolved.
    expect(withStaffOpened.opened).toBe(without.opened + 2);
    expect(withStaffOpened.resolved).toBe(without.resolved + 2);
  });

  it("tells a case staff opened by its stored opening message, read in the cohort's own statement", async () => {
    await readSupportMetrics(7, STAFF_VIEW, NOW);
    const cohortReads = mockCaseReads.filter(
      (args) =>
        args.take === METRICS_COHORT_CAP + 1 &&
        "select" in args &&
        "resolvedAt" in Object(args.select),
    );
    expect(cohortReads).toHaveLength(2);
    for (const args of cohortReads) {
      expect(args).toMatchObject({
        relationLoadStrategy: "join",
        select: {
          messages: {
            where: { seq: 1, sender: "AGENT" },
            select: { id: true },
          },
        },
      });
    }
  });

  it("judges resolution on the cases resolved in the period, wherever they were opened", async () => {
    const metrics = await readSupportMetrics(7, STAFF_VIEW, NOW);
    // before-from, late-both, closed-unanswered, paused, resolved-on-from, statutory,
    // staff-opened and staff-opened-before-from.
    expect(metrics.resolved).toBe(8);
    expect(metrics.resolution).toEqual({
      // before-from, paused (its wait moves the deadline), resolved-on-from, staff-opened
      met: 4,
      judged: 7, // plus late-both, statutory and staff-opened-before-from, which missed
      notJudged: 1, // closed-unanswered stores no deadline
      // 2 h, 24 h, 30 h, 48 h, 48 h, 58 h 1 min, 96 h, 120 h.
      medianMs: 48 * HOUR,
    });
  });

  it("counts a resolution as reopened only when its own reopen is in the history", async () => {
    const metrics = await readSupportMetrics(7, STAFF_VIEW, NOW);
    // The eight that stand, and the first resolution of "paused".
    expect(metrics.reopened).toEqual({ within7Days: 1, resolutions: 9 });
  });

  it("names the period and reports an uncapped read", async () => {
    const metrics = await readSupportMetrics(7, STAFF_VIEW, NOW);
    expect(metrics.period).toEqual({
      days: 7,
      from: FROM.toISOString(),
      to: TO.toISOString(),
    });
    expect(metrics.capped).toBe(false);
  });

  it("gives the per-person rows and the self-serve figures only to a viewer who may read them", async () => {
    const staff = await readSupportMetrics(7, STAFF_VIEW, NOW);
    expect(staff.byPerson).toBeNull();
    expect(staff.selfServe).toBeNull();
    expect(mockDeflection).not.toHaveBeenCalled();

    const admin = await readSupportMetrics(7, ADMIN_VIEW, NOW);
    expect(admin.byPerson).toEqual([
      {
        operator: OPERATORS[0],
        resolved: 4, // before-from, resolved-on-from, statutory, staff-opened
        replied: 2, // on-from 60 min, statutory 120 min; not the case staff opened
        medianFirstReplyMs: 90 * MINUTE,
      },
      {
        operator: OPERATORS[1],
        resolved: 3, // late-both, paused, staff-opened-before-from
        replied: 2, // 540 min and 30 min; not the case staff opened
        medianFirstReplyMs: 285 * MINUTE,
      },
      { operator: null, resolved: 1, replied: 0, medianFirstReplyMs: null },
    ]);
    expect(admin.selfServe).toEqual({
      solved: 30,
      flows: 40,
      passedToStaff: 10,
      cameBack: 3,
      people: 24,
    });
    expect(mockDeflection).toHaveBeenCalledWith(FROM);
  });

  it("reports every figure as zero or null for a period with no cases", async () => {
    mockCases.length = 0;
    mockEvents.length = 0;
    const metrics = await readSupportMetrics(7, ADMIN_VIEW, NOW);
    expect(metrics).toMatchObject({
      opened: 0,
      resolved: 0,
      firstReply: {
        met: 0,
        judged: 0,
        staffOpened: 0,
        replied: 0,
        medianMs: null,
      },
      resolution: { met: 0, judged: 0, medianMs: null },
      reopened: { within7Days: 0, resolutions: 0 },
      byPerson: [],
    });
  });

  it("says so when a cohort holds more cases than one read takes", async () => {
    mockCases.length = 0;
    for (let i = 0; i <= METRICS_COHORT_CAP; i += 1) {
      mockCases.push(
        supportCase(`bulk-${String(i).padStart(6, "0")}`, {
          receivedAt: ist(12),
          ackDueAt: ist(13),
        }),
      );
    }
    const metrics = await readSupportMetrics(7, STAFF_VIEW, NOW);
    expect(metrics.capped).toBe(true);
    expect(metrics.opened).toBe(METRICS_COHORT_CAP);
  });

  it("says so when more cases were reopened than the history read takes", async () => {
    mockCases.length = 0;
    mockEvents.length = 0;
    // Reached staff and were resolved before the period, so they are in neither cohort.
    for (let i = 0; i <= METRICS_COHORT_CAP; i += 1) {
      mockCases.push(
        supportCase(`reopened-${String(i).padStart(6, "0")}`, {
          receivedAt: ist(1),
          reopenedAt: ist(11),
        }),
      );
    }
    const metrics = await readSupportMetrics(7, STAFF_VIEW, NOW);
    expect(metrics.opened).toBe(0);
    expect(metrics.capped).toBe(true);
  });

  it("says so when the self-serve read was capped", async () => {
    mockDeflection.mockResolvedValue({ ...DEFLECTION, capped: true });
    expect((await readSupportMetrics(7, ADMIN_VIEW, NOW)).capped).toBe(true);
    // A viewer who may not read the self-serve figures does not run that read.
    expect((await readSupportMetrics(7, STAFF_VIEW, NOW)).capped).toBe(false);
  });

  it("keeps one read in flight, so none waits behind another on a one-connection pool", async () => {
    await readSupportMetrics(7, ADMIN_VIEW, NOW);
    expect(mockDeflection).toHaveBeenCalledTimes(1);
    expect(mockReads.peak).toBe(1);
  });
});

describe("firstReplyVerdict", () => {
  const base = supportCase("verdict", {
    receivedAt: ist(12),
    ackDueAt: ist(13),
  });

  it("counts a reply at the deadline's own instant as met", () => {
    expect(
      firstReplyVerdict({ ...base, firstAgentReplyAt: ist(13) }, NOW),
    ).toBe("met");
  });

  it("leaves an unanswered case out until its deadline passes, then counts it as missed", () => {
    expect(firstReplyVerdict(base, ist(13))).toBe("stillWithinTarget");
    expect(firstReplyVerdict(base, ist(13, 0, 1))).toBe("missed");
  });

  it("does not judge a case that stores no deadline", () => {
    expect(firstReplyVerdict({ ...base, ackDueAt: null }, NOW)).toBe(
      "notJudged",
    );
  });

  it("counts an unanswered case closed after its deadline as missed", () => {
    expect(firstReplyVerdict({ ...base, resolvedAt: ist(13, 5) }, NOW)).toBe(
      "missed",
    );
  });
});

describe("countReopenedResolutions", () => {
  const period = { days: 30 as const, from: ist(1), to: ist(31) };
  const event = (
    caseId: string,
    kind: string,
    fromValue: string,
    toValue: string,
    createdAt: Date,
  ) => ({ caseId, kind, fromValue, toValue, createdAt });

  it("separates a reopen within 7 days from a later one", () => {
    expect(
      countReopenedResolutions(
        [
          event("a", "STATUS_CHANGED", "OPEN", "RESOLVED", ist(2)),
          event("a", "REOPENED", "RESOLVED", "OPEN", ist(9)),
          event("b", "STATUS_CHANGED", "OPEN", "RESOLVED", ist(2)),
          event("b", "REOPENED", "RESOLVED", "OPEN", ist(9, 0, 1)),
        ],
        period,
      ),
    ).toEqual({ reopened: 2, within7Days: 1 });
  });

  it("times a reopen from the resolution, not from the later close", () => {
    expect(
      countReopenedResolutions(
        [
          event("a", "STATUS_CHANGED", "OPEN", "RESOLVED", ist(2)),
          event("a", "STATUS_CHANGED", "RESOLVED", "CLOSED", ist(8)),
          event("a", "REOPENED", "CLOSED", "OPEN", ist(12)),
        ],
        period,
      ),
    ).toEqual({ reopened: 1, within7Days: 0 });
  });

  it("ignores a reopen whose resolution is not in the history, and one on a case moved back to open", () => {
    expect(
      countReopenedResolutions(
        [
          event("a", "REOPENED", "RESOLVED", "OPEN", ist(3)),
          event("b", "STATUS_CHANGED", "OPEN", "RESOLVED", ist(2)),
          event("b", "STATUS_CHANGED", "RESOLVED", "OPEN", ist(3)),
          event("b", "REOPENED", "OPEN", "OPEN", ist(4)),
          // The second case's resolution does not carry over to the third.
          event("c", "REOPENED", "RESOLVED", "OPEN", ist(5)),
        ],
        period,
      ),
    ).toEqual({ reopened: 0, within7Days: 0 });
  });
});

describe("median", () => {
  it("is the middle value, or the mean of the two middle values", () => {
    expect(median([])).toBeNull();
    expect(median([5])).toBe(5);
    expect(median([9, 1, 5])).toBe(5);
    expect(median([10, 2, 4, 8])).toBe(6);
  });
});
