/**
 * @jest-environment node
 */

// Invariant: one auto-complete run keeps deciding past its first bite while the time budget lasts, so a backlog drains.

import "../../booking-algorithm/setup";

type Slot = { id: string; startsAt: Date; endsAt: Date; appointmentId: string };

const BITE = 25;
const BACKLOG = 100;
let queue: Slot[] = [];
const decided: string[] = [];
const confirmDeadlines: boolean[] = [];
let queueAgeReads = 0;
/** Where the window-close pass says its next run resumes. */
const CONFIRM_CHECKPOINT = "2026-11-25T12:00:00.000Z|occ-9";
/** When set, every session's Stream read is throttled: the pass marks the run and defers it. */
let throttled = false;
const reportSentryError = jest.fn();

jest.mock("../../../lib/observability/report", () => ({
  ...jest.requireActual("../../../lib/observability/report"),
  reportSentryError: (...a: unknown[]) => reportSentryError(...a),
}));

jest.mock("../../../lib/prisma", () => ({
  __esModule: true,
  default: jest.requireActual("./checkout-harness/setup").db,
}));
jest.mock("../../../lib/cron/with-cron-lock", () => ({
  __esModule: true,
  withCronLock: jest.requireActual("../../fixtures/lock-mocks").runWithLease,
}));
jest.mock("../../../lib/booking/session-outcome-sweep", () => ({
  __esModule: true,
  OUTCOME_SLOT_SELECT: {},
  readOutageWindows: async () => [],
  alertStaleNeedsHuman: async () => undefined,
  escalateAgedNeedsHuman: async () => 0,
  readOutcomeQueueAge: async () => {
    queueAgeReads++;
    return {
      oldestUndecidedMinutes: 400,
      needsHuman: 7,
      oldestNeedsHumanMinutes: 9000,
    };
  },
  confirmClosedOutcomes: async (_now: Date, pastDeadline: () => boolean) => {
    confirmDeadlines.push(pastDeadline());
    return {
      confirmed: 0,
      weak: 0,
      errors: [],
      checkpoint: CONFIRM_CHECKPOINT,
    };
  },
  decideSlotOutcome: async (
    slot: Slot,
    ctx: { stream?: { throttled: boolean; deferred: number } },
  ) => {
    queue = queue.filter((s) => s.id !== slot.id);
    if (throttled) {
      if (ctx.stream) {
        ctx.stream.throttled = true;
        ctx.stream.deferred++;
      }
      return { kind: "deferred", reason: "attendance-unsettled" };
    }
    decided.push(slot.id);
    return {
      kind: "written",
      to: "COMPLETED",
      verdict: "attended",
      moved: true,
    };
  },
}));
jest.mock("../../../lib/email/senders/booking", () => ({
  __esModule: true,
  prepareAppointmentCompletedEmails: jest.fn(async () => null),
  stageAppointmentCompletedEmails: jest.fn(async () => []),
  stageSubscriptionLifecycleEmail: jest.fn(async () => []),
  prepareTrialLifecycleEmail: jest.fn(async () => null),
  stageTrialLifecycleEmail: jest.fn(async () => []),
  stageTrialLifecycleEmailOrAbort: jest.fn(async () => []),
}));
jest.mock("../../../lib/novu/service", () => ({
  __esModule: true,
  notifyAppointmentCompleted: jest.fn(async () => []),
  notifyTrialCompleted: jest.fn(async () => []),
}));
jest.mock("../../../lib/novu/stage-then-attempt", () => ({
  __esModule: true,
  flushNotificationsAfter: jest.fn(async () => undefined),
}));

import { autoCompleteAppointments } from "../../../scripts/appointments/auto-complete-appointments";
import { calls, resetDouble } from "./checkout-harness/setup";

beforeEach(() => {
  decided.length = 0;
  confirmDeadlines.length = 0;
  queueAgeReads = 0;
  throttled = false;
  reportSentryError.mockClear();
  queue = Array.from({ length: BACKLOG }, (_, i) => ({
    id: `slot-${i}`,
    startsAt: new Date(Date.now() - 5 * 3600_000),
    endsAt: new Date(Date.now() - 4 * 3600_000),
    appointmentId: `appt-${i}`,
  }));
  resetDouble({
    "appointmentOccurrence.findMany": (args) => {
      const take = (args as { take?: number }).take ?? queue.length;
      return queue.slice(0, take).map((s) => ({ ...s, appointment: {} }));
    },
  });
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("autoCompleteAppointments backlog", () => {
  it("decides the whole backlog in one run, not just the first bite", async () => {
    await autoCompleteAppointments({ maxParents: BITE, maxSlotOutcomes: BITE });

    expect(decided).toHaveLength(BACKLOG);
  });

  it("stops starting sessions at half the start budget, leaving the rest to the next run", async () => {
    const startedAt = Date.now();
    // Each decision costs one simulated second of the 16 s budget.
    jest
      .spyOn(Date, "now")
      .mockImplementation(() => startedAt + decided.length * 1000);

    await autoCompleteAppointments({
      maxParents: BITE,
      maxSlotOutcomes: BITE,
      startedAt,
    });

    // Sessions settle from Stream, so they get half the 16 s start budget, as classes do.
    expect(decided).toHaveLength(8);
  });

  it("measures the window-close pass's share from the request's start, so a slow start leaves it no time", async () => {
    // Setup and the lock took 5 s, past the pass's quarter of the 16 s budget.
    const startedAt = Date.now() - 5000;

    await autoCompleteAppointments({
      maxParents: BITE,
      maxSlotOutcomes: BITE,
      startedAt,
    });

    expect(confirmDeadlines).toEqual([true]);
    expect(decided.length).toBeGreaterThan(0);
  });

  it("reports a throttled Stream once for the run, however many sessions it left waiting", async () => {
    throttled = true;

    await autoCompleteAppointments({ maxParents: BITE, maxSlotOutcomes: BITE });

    const reports = reportSentryError.mock.calls.filter(
      ([, opts]) => opts.op === "session-outcome-sweep.stream-throttled",
    );
    expect(reports).toHaveLength(1);
    expect(reports[0][1]).toMatchObject({
      level: "warning",
      extra: { count: 1, sample: [{ deferred: BACKLOG }] },
    });
  });

  it("returns the queue's age in the run summary", async () => {
    const result = await autoCompleteAppointments({
      maxParents: BITE,
      maxSlotOutcomes: BITE,
    });

    expect(result).toMatchObject({
      success: true,
      oldestUndecidedSessionMinutes: 400,
      needsHumanSessions: 7,
      oldestNeedsHumanMinutes: 9000,
    });
  });

  it("a run that has spent its start budget skips the queue's age and still returns the window-close checkpoint", async () => {
    const startedAt = Date.now();
    // Each decision costs two simulated seconds, and the last one overruns to the end of the 16 s budget.
    jest
      .spyOn(Date, "now")
      .mockImplementation(
        () => startedAt + (decided.length < 4 ? decided.length * 2000 : 16_000),
      );

    const result = await autoCompleteAppointments({
      maxParents: BITE,
      maxSlotOutcomes: BITE,
      startedAt,
    });

    expect(decided).toHaveLength(4);
    expect(queueAgeReads).toBe(0);
    expect(result).toMatchObject({
      success: true,
      oldestUndecidedSessionMinutes: null,
      needsHumanSessions: null,
      oldestNeedsHumanMinutes: null,
      checkpoint: CONFIRM_CHECKPOINT,
    });
  });

  it("re-reads parents while the slot pass is still draining", async () => {
    await autoCompleteAppointments({ maxParents: BITE, maxSlotOutcomes: BITE });

    const webinarReads = calls.filter((c) => c.path === "webinar.findMany");
    // Four full slot bites, then one short: the parent pass reads every round.
    expect(webinarReads).toHaveLength(5);
  });
});
