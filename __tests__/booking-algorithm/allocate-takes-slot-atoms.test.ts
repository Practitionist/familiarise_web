/**
 * The allocator takes the slot atoms of every time it places, after its search
 * and never waiting: a held time is excluded and searched around (at most
 * twice, inside one shared search budget), then the answer is a retryable
 * ALLOCATION_RACE. The learner lock is held only from the batch to the
 * write, never across a search, and the batch is released after the write.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from "vitest";
import "../fixtures/no-open-dispute";
import "../fixtures/host-time-locks-free";
import "./setup";

// The in-transaction availability re-read has its own suite; these isolate the allocator.
vi.mock("../../lib/booking/allocation/coverage", () => ({
  assertSlotsStillPublished: vi.fn(async () => undefined),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: { findUnique: vi.fn().mockResolvedValue(null) },
    collaborator: { findMany: vi.fn().mockResolvedValue([]) },
    appointment: { findMany: vi.fn().mockResolvedValue([]) },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({})),
  },
  ALLOCATION_TX_MAX_WAIT_MS: 8000,
  ALLOCATION_TX_TIMEOUT_MS: 30000,
}));

vi.mock("../../utils/appointmentlock", async () => ({
  ...(
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).lockDoubles(),
  ALLOCATOR_LOCK_RETRY_CONFIG: undefined,
  byCodeUnit: undefined,
  slotBatchKeys: undefined,
  lockAutoAllocate: vi.fn().mockResolvedValue({ key: "auto" }),
  unlockAutoAllocate: vi.fn().mockResolvedValue(undefined),
  lockLearnerBooking: vi.fn().mockResolvedValue({ key: "learner" }),
  unlockLearnerBooking: vi.fn().mockResolvedValue(undefined),
  tryLockSlotBatch: vi.fn(),
  extendSlotInterval: vi.fn().mockResolvedValue(true),
  unlockSlotInterval: vi.fn().mockResolvedValue(undefined),
  // `slot-booking:<cp>:<atomISO>`, the key shape a refused batch reports.
  parseSlotKey: (key: string) => {
    const [, expertProfileId, ...iso] = key.split(":");
    const startsAt = new Date(iso.join(":"));
    return { expertProfileId, startsAt, endsAt: startsAt };
  },
}));

vi.mock("../../lib/booking/allocation/identity", () => ({
  getExpertProfileId: vi.fn().mockResolvedValue("cp-host"),
  getLearnerUserId: vi.fn().mockResolvedValue("u-buyer"),
}));
vi.mock("../../lib/booking/allocation/event-data", () => ({
  fetchEventData: vi.fn().mockResolvedValue({
    expert: { userId: "u-host", scheduleType: "WEEKLY" },
    config: { durationInHours: 1 },
    learnerUserId: "u-buyer",
    organizationId: null,
    planId: "plan-1",
  }),
  updateEventStatus: vi.fn().mockResolvedValue("approved"),
  holdUntilPaid: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/booking/allocation/search/find-available-slots", () => ({
  findAvailableSlots: vi.fn(),
}));
vi.mock("../../lib/booking/allocation/idempotency", () => ({
  findIdempotentAllocation: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../lib/booking/allocation/preference", () => ({
  findAllocationPreference: vi.fn().mockResolvedValue(undefined),
  resolveConsumedPreferenceRequests: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/booking/allocation/guards", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/booking/allocation/guards")
  >("../../lib/booking/allocation/guards")),
  guardAllocationInTx: vi.fn().mockResolvedValue(null),
  assertExpectedTentativeSlotCountInTx: vi.fn().mockResolvedValue(undefined),
  assertNoConfirmedSlots: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/booking/allocation/collaborators", () => ({
  assertCollaboratorsFree: vi.fn().mockResolvedValue(undefined),
  lockPlanForAllocation: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/booking/allocation/commit/release-tentative", () => ({
  deleteExistingAppointments: vi.fn().mockResolvedValue({
    enrolledUserIds: [],
    deletedAppointmentIds: [],
    freedOrdinals: [],
    freedWindows: [],
    reusableAppointmentId: undefined,
  }),
}));
vi.mock("../../lib/booking/allocation/commit/create-appointments", () => ({
  createAppointments: vi
    .fn()
    .mockResolvedValue({ appointments: [], overageNotice: null }),
}));
vi.mock("../../lib/booking/allocation/notify", () => ({
  stageAllocationNotices: vi.fn().mockResolvedValue([]),
  stageDatesSet: async () => undefined,
}));
vi.mock("../../utils/scheduling-engine/ScheduleValidationService", () => ({
  ScheduleValidationService: vi.fn().mockImplementation(function () {
    return {
      validate: async () => ({ isValid: true, errors: [], warnings: [] }),
      revalidateConflicts: async () => ({
        isValid: true,
        errors: [],
        warnings: [],
      }),
    };
  }),
}));

import { autoAllocate } from "@/lib/booking/allocation/modes/auto";
import {
  lockAutoAllocate,
  lockLearnerBooking,
  tryLockSlotBatch,
  unlockAutoAllocate,
  unlockLearnerBooking,
  unlockSlotInterval,
} from "@/utils/appointmentlock";
import prisma from "@/lib/prisma";
import {
  REQUEST_DEADLINE_MS,
  RequestBudgetSpentError,
  requestDeadline,
} from "@/lib/api/request-budget";
import { ALLOCATION_GRANT_TTL_MS } from "@/lib/booking/allocation/budget";
import { findAvailableSlots } from "@/lib/booking/allocation/search/find-available-slots";

const tryLock = tryLockSlotBatch as Mock;
const search = findAvailableSlots as Mock;
const T1 = new Date("2031-03-03T10:00:00.000Z");
const T2 = new Date("2031-03-03T14:00:00.000Z");
const halfHour = (d: Date) => new Date(d.getTime() + 30 * 60_000);
const heldAt = (d: Date) => ({
  ok: false,
  heldKeys: [`slot-booking:cp-host:${d.toISOString()}`],
});

beforeEach(() => {
  vi.clearAllMocks();
  tryLock.mockReset();
  search
    .mockReset()
    .mockResolvedValueOnce([T1, halfHour(T1)])
    .mockResolvedValueOnce([T2, halfHour(T2)])
    .mockResolvedValue([T2, halfHour(T2)]);
});

it("takes the atoms of the chosen times after the search and the learner lock", async () => {
  tryLock.mockResolvedValueOnce({ ok: true, grant: [{ key: "k" }] });

  const result = await autoAllocate("consultation", "cons-1");

  expect(result.success).toBe(true);
  const [entries] = tryLock.mock.calls[0];
  expect(entries).toEqual([
    expect.objectContaining({ expertProfileId: "cp-host", startsAt: T1 }),
    expect.objectContaining({
      expertProfileId: "cp-host",
      startsAt: halfHour(T1),
    }),
  ]);
  const searchedAt = search.mock.invocationCallOrder[0];
  const learnerAt = (lockLearnerBooking as Mock).mock.invocationCallOrder[0];
  expect(learnerAt).toBeGreaterThan(searchedAt);
  expect(tryLock.mock.invocationCallOrder[0]).toBeGreaterThan(learnerAt);
  expect(unlockSlotInterval).toHaveBeenCalledWith([{ key: "k" }]);
});

it("searches around a time another writer holds, then places the free one", async () => {
  tryLock
    .mockResolvedValueOnce(heldAt(T1))
    .mockResolvedValueOnce({ ok: true, grant: [{ key: "k2" }] });

  const result = await autoAllocate("consultation", "cons-1");

  expect(result.success).toBe(true);
  expect(search).toHaveBeenCalledTimes(2);
  // The re-search treats the held interval as booked.
  const heldArg = search.mock.calls[1].at(-4);
  expect(heldArg).toEqual([T1.toISOString()]);
  expect(tryLock.mock.calls[1][0][0]).toMatchObject({ startsAt: T2 });
});

it("answers a retryable ALLOCATION_RACE after two re-searches, never a partial", async () => {
  tryLock
    .mockResolvedValueOnce(heldAt(T1))
    .mockResolvedValueOnce(heldAt(T2))
    .mockResolvedValueOnce(heldAt(T2));

  await expect(autoAllocate("consultation", "cons-1")).rejects.toMatchObject({
    errorCode: "ALLOCATION_RACE",
    httpStatus: 409,
  });
  expect(search).toHaveBeenCalledTimes(3);
  expect(unlockSlotInterval).not.toHaveBeenCalled();
});

it("gives the learner lock back before it re-searches", async () => {
  tryLock
    .mockResolvedValueOnce(heldAt(T1))
    .mockResolvedValueOnce({ ok: true, grant: [{ key: "k2" }] });

  await autoAllocate("consultation", "cons-1");

  const released = (unlockLearnerBooking as Mock).mock.invocationCallOrder[0];
  expect(released).toBeLessThan(search.mock.invocationCallOrder[1]);
  expect(lockLearnerBooking).toHaveBeenCalledTimes(2);
  expect(unlockLearnerBooking).toHaveBeenCalledTimes(2);
});

it("shares one search budget across the first search and every re-search", async () => {
  tryLock
    .mockResolvedValueOnce(heldAt(T1))
    .mockResolvedValueOnce({ ok: true, grant: [{ key: "k2" }] });

  await autoAllocate("consultation", "cons-1");

  const budgetOf = (call: unknown[]) => call.at(-3);
  expect(budgetOf(search.mock.calls[0])).toBeDefined();
  expect(budgetOf(search.mock.calls[1])).toBe(budgetOf(search.mock.calls[0]));
  // The re-search judges the notice by the first search's clock too.
  const clockOf = (call: unknown[]) => call.at(-1);
  expect(clockOf(search.mock.calls[0])).toBeInstanceOf(Date);
  expect(clockOf(search.mock.calls[1])).toBe(clockOf(search.mock.calls[0]));
});

it("answers ALLOCATION_RACE without re-searching once the shared budget is spent", async () => {
  let clock = 1_000_000;
  const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
  search.mockReset().mockImplementationOnce(async () => {
    clock += 11_000;
    return [T1, halfHour(T1)];
  });
  tryLock.mockResolvedValueOnce(heldAt(T1));

  try {
    await expect(autoAllocate("consultation", "cons-1")).rejects.toMatchObject({
      errorCode: "ALLOCATION_RACE",
    });
    expect(search).toHaveBeenCalledTimes(1);
  } finally {
    now.mockRestore();
  }
});

describe("under the request budget", () => {
  const T0 = 1_000_000;
  const clock = { now: T0 };
  let now: MockInstance;
  const transaction = prisma.$transaction as Mock;
  /** Auto mode for a request that started at T0, with the clock wherever the case put it. */
  const allocateUnderBudget = () =>
    autoAllocate(
      "consultation",
      "cons-1",
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      { deadline: requestDeadline(T0) },
    );
  /** The search takes `ms` of the request and finds T1. */
  const searchTakes = (ms: number) =>
    search.mockReset().mockImplementation(async () => {
      clock.now += ms;
      return [T1, halfHour(T1)];
    });

  beforeEach(() => {
    clock.now = T0;
    now = vi.spyOn(Date, "now").mockImplementation(() => clock.now);
    tryLock.mockResolvedValue({ ok: true, grant: [{ key: "k" }] });
  });
  afterEach(() => now.mockRestore());

  it("holds every grant for the request budget plus its margin, not 150 s and 53 s", async () => {
    await allocateUnderBudget();

    expect(ALLOCATION_GRANT_TTL_MS).toBeGreaterThan(REQUEST_DEADLINE_MS);
    expect(ALLOCATION_GRANT_TTL_MS).toBeLessThanOrEqual(30_000);
    expect(lockAutoAllocate).toHaveBeenCalledWith(
      "cp-host",
      ALLOCATION_GRANT_TTL_MS,
      expect.objectContaining({ deadlineAt: T0 + 20_000 }),
    );
    expect(lockLearnerBooking).toHaveBeenCalledWith(
      "u-buyer",
      ALLOCATION_GRANT_TTL_MS,
      expect.objectContaining({ deadlineAt: T0 + 20_000 }),
    );
    expect(tryLock.mock.calls[0][1]).toBe(ALLOCATION_GRANT_TTL_MS);
  });

  it("sizes the write from what is left after the search, not a fixed 8 s wait and 30 s run", async () => {
    searchTakes(9_000);

    await allocateUnderBudget();

    expect(transaction.mock.calls[0][1]).toEqual({
      maxWait: 2_000,
      timeout: 11_000,
    });
  });

  it("gives the search what the request has left less the write's 6 s, never its full 10 s late in the request", async () => {
    clock.now = T0 + 10_000;

    await allocateUnderBudget();

    const budget = search.mock.calls[0].at(-3);
    expect(budget.limitMs).toBe(6_000);
  });

  it("takes no further lock once the write could not start after it", async () => {
    searchTakes(20_001);

    await expect(allocateUnderBudget()).rejects.toBeInstanceOf(
      RequestBudgetSpentError,
    );
    expect(lockLearnerBooking).not.toHaveBeenCalled();
    expect(tryLock).not.toHaveBeenCalled();
    expect(unlockAutoAllocate).toHaveBeenCalledTimes(1);
  });

  it("starts no search the write could not follow, and releases the expert's lock", async () => {
    clock.now = T0 + 16_001;

    await expect(allocateUnderBudget()).rejects.toBeInstanceOf(
      RequestBudgetSpentError,
    );
    expect(search).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(unlockAutoAllocate).toHaveBeenCalledTimes(1);
  });

  it("starts no write with under 2 s left: nothing is written and every grant is released", async () => {
    searchTakes(5_000);
    // The slot batch answers late, leaving the write under its floor.
    tryLock.mockReset().mockImplementation(async () => {
      clock.now += 15_001;
      return { ok: true, grant: [{ key: "k" }] };
    });

    await expect(allocateUnderBudget()).rejects.toBeInstanceOf(
      RequestBudgetSpentError,
    );
    expect(transaction).not.toHaveBeenCalled();
    expect(unlockSlotInterval).toHaveBeenCalledWith([{ key: "k" }]);
    expect(unlockLearnerBooking).toHaveBeenCalledTimes(1);
    expect(unlockAutoAllocate).toHaveBeenCalledTimes(1);
  });
});
