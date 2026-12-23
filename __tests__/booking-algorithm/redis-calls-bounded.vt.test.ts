/**
 * Every Redis call a booking lock makes is cut at its bound, a hung Redis fails
 * closed, and the lock tiers of one request share one deadline.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
vi.mock("../../lib/redis", async () => {
  const { MockRedis } = await vi.importActual<
    typeof import("../../lib/redis-mock")
  >("../../lib/redis-mock");
  const client = new MockRedis();
  return {
    __esModule: true,
    default: client,
    withCircuitBreaker: vi.fn(async (fn: () => unknown) => fn()),
    checkRedisHealth: vi.fn(async () => true),
    __test: { client },
  };
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  REQUEST_LOCK_BUDGET_MS,
  extendLock,
  lockConsulteeBooking,
  lockRequestCap,
  lockSlotBatch,
  requestLockBudget,
  requestLockTiers,
  tryLockSlotBatch,
  unlockConsulteeBooking,
  withEventCheckoutLock,
} from "../../utils/appointmentlock";
import type { MockRedis } from "../../lib/redis-mock";

const redis = await vi.hoisted(async () => {
  const { MockRedis } = await import("../../lib/redis-mock");
  return (await import("../../lib/redis")) as unknown as {
    checkRedisHealth: Mock;
    __test: { client: MockRedis };
  };
});
const { client } = vi.hoisted(() => redis.__test);

const hang = () => new Promise<never>(() => undefined);
const CALL_BOUND_MS = 1_500;
const WINDOW = [
  {
    expertProfileId: "cp-1",
    startsAt: "2027-03-01T10:00:00.000Z",
    endsAt: "2027-03-01T10:30:00.000Z",
  },
];

/** What `pending` settled to after `ms` of fake time, or "pending". */
async function after<T>(pending: Promise<T>, ms: number) {
  const settled = pending.then(
    (value) => ({ value }),
    (error: unknown) => ({ error: (error as Error).name }),
  );
  await vi.advanceTimersByTimeAsync(ms);
  return Promise.race([settled, Promise.resolve("pending" as const)]);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.restoreAllMocks();
  client.clear();
  redis.checkRedisHealth.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a hung Redis call is cut at its bound", () => {
  it("an acquire on the request path answers lock-unavailable (503), never hangs", async () => {
    vi.spyOn(client, "set").mockImplementation(hang);
    expect(await after(lockConsulteeBooking("user-1"), CALL_BOUND_MS)).toEqual({
      error: "BookingLockUnavailableError",
    });
  });

  it("a release returns", async () => {
    const lock = await lockConsulteeBooking("user-1");
    vi.spyOn(client, "eval").mockImplementation(hang);
    expect(await after(unlockConsulteeBooking(lock), CALL_BOUND_MS)).toEqual({
      value: undefined,
    });
  });

  it("a renewal reads as a lost grant", async () => {
    const lock = await lockConsulteeBooking("user-1");
    vi.spyOn(client, "eval").mockImplementation(hang);
    expect(await after(extendLock(lock, 45_000), CALL_BOUND_MS)).toEqual({
      value: false,
    });
  });

  it("the slot batch's health probe answers lock-unavailable and takes no atom", async () => {
    redis.checkRedisHealth.mockImplementation(hang);
    const acquire = vi.spyOn(client, "eval");
    expect(await after(tryLockSlotBatch(WINDOW), CALL_BOUND_MS)).toEqual({
      error: "BookingLockUnavailableError",
    });
    expect(acquire).not.toHaveBeenCalled();
  });
});

describe("the lock tiers of one request share one deadline", () => {
  it("a contended first tier spends the budget, and the later tiers refuse without a Redis call", async () => {
    await client.set("request-cap:cp-1", "someone-else", { px: 600_000 });
    const startedAt = Date.now();
    const budget = requestLockBudget();

    expect(
      await after(
        lockRequestCap("cp-1", undefined, budget),
        REQUEST_LOCK_BUDGET_MS,
      ),
    ).toEqual({ error: "RequestCapBusyError" });
    expect(Date.now() - startedAt).toBeLessThanOrEqual(REQUEST_LOCK_BUDGET_MS);

    const set = vi.spyOn(client, "set");
    const evaluated = vi.spyOn(client, "eval");
    redis.checkRedisHealth.mockClear();
    expect(
      await after(lockConsulteeBooking("user-1", undefined, budget), 0),
    ).toEqual({ error: "ConsulteeBookingBusyError" });
    expect(await after(lockSlotBatch(WINDOW, undefined, budget), 0)).toEqual({
      error: "SlotLockError",
    });
    expect({
      sets: set.mock.calls.length,
      evals: evaluated.mock.calls.length,
      probes: redis.checkRedisHealth.mock.calls.length,
    }).toEqual({ sets: 0, evals: 0, probes: 0 });
  });

  it("a held slot atom is waited on only until the deadline", async () => {
    await tryLockSlotBatch(WINDOW, 600_000);
    const waiting = lockSlotBatch(WINDOW, undefined, {
      ...requestLockBudget(),
      deadlineAt: Date.now() + 300,
    });
    expect(await after(waiting, 300)).toEqual({ error: "SlotLockError" });
  });
});

describe("a call the request deadline cuts short is out of time, not an outage", () => {
  const closeDeadline = () => ({
    ...requestLockBudget(),
    deadlineAt: Date.now() + 100,
  });

  it("a slow health probe on a single-key tier answers the tier's busy", async () => {
    redis.checkRedisHealth.mockImplementation(hang);
    expect(
      await after(
        lockConsulteeBooking("user-1", undefined, closeDeadline()),
        100,
      ),
    ).toEqual({ error: "ConsulteeBookingBusyError" });
  });

  it("the slot batch sends no acquire once its probe has used the time left", async () => {
    redis.checkRedisHealth.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(true), 200)),
    );
    const acquire = vi.spyOn(client, "eval");
    expect(
      await after(lockSlotBatch(WINDOW, undefined, closeDeadline()), 100),
    ).toEqual({ error: "SlotLockError" });
    await vi.advanceTimersByTimeAsync(200);
    expect(acquire).not.toHaveBeenCalled();
  });

  it("a slot-batch acquire that hangs is cut at the deadline and answers busy", async () => {
    vi.spyOn(client, "eval").mockImplementation(hang);
    expect(
      await after(lockSlotBatch(WINDOW, undefined, closeDeadline()), 100),
    ).toEqual({ error: "SlotLockError" });
  });
});

it("a SET that lands after its acquire gave up is given back", async () => {
  const realSet = client.set.bind(client);
  vi.spyOn(client, "set").mockImplementation(
    (...args: Parameters<typeof realSet>) =>
      new Promise((resolve) =>
        setTimeout(() => resolve(realSet(...args)), CALL_BOUND_MS + 500),
      ),
  );
  expect(await after(lockConsulteeBooking("user-1"), CALL_BOUND_MS)).toEqual({
    error: "BookingLockUnavailableError",
  });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await client.get("consultee-booking:user-1")).toBeNull();
});

describe("a lifecycle door's tiers share the request deadline", () => {
  it("the event tier stops waiting at the deadline and never runs the door", async () => {
    await client.set("event-checkout:WEBINAR:w-1", "a-buyer", { px: 600_000 });
    const door = vi.fn(async () => "ran");
    const waiting = withEventCheckoutLock(
      { appointmentType: "WEBINAR", eventId: "w-1" },
      door,
      { ...requestLockBudget(), deadlineAt: Date.now() + 300 },
    );
    expect(await after(waiting, 300)).toEqual({
      error: "EventCheckoutBusyError",
    });
    expect(door).not.toHaveBeenCalled();
  });

  it("the appointment tier under an event tier waits only for what the event tier left", async () => {
    await client.set("event-checkout:WEBINAR:w-1", "a-buyer", { px: 600_000 });
    await client.set("appointment-lock:appt-1", "a-cancel", { px: 600_000 });
    const tiers = requestLockTiers();
    const startedAt = Date.now();
    // The event key frees late in the budget; the appointment key never does.
    setTimeout(() => void client.del("event-checkout:WEBINAR:w-1"), 5_000);
    const door = tiers.withEventCheckoutLock(
      { appointmentType: "WEBINAR", eventId: "w-1" },
      () => tiers.withAppointmentLock("appt-1", async () => "ran"),
    );
    expect(await after(door, REQUEST_LOCK_BUDGET_MS)).toEqual({
      error: "AppointmentBusyError",
    });
    expect(Date.now() - startedAt).toBeLessThanOrEqual(REQUEST_LOCK_BUDGET_MS);
  });

  it("a budgeted door's tiers stop at the door's own deadline when it is sooner than the 8 s", async () => {
    await client.set("appointment-lock:appt-1", "a-cancel", { px: 600_000 });
    const startedAt = Date.now();
    const tiers = requestLockTiers(startedAt + 2_000);
    const door = tiers.withEventCheckoutLock(null, () =>
      tiers.withAppointmentLock("appt-1", async () => "ran"),
    );
    expect(await after(door, 2_000)).toEqual({
      error: "AppointmentBusyError",
    });
    expect(Date.now() - startedAt).toBeLessThanOrEqual(2_000);
  });

  it("a deadline later than the 8 s never lengthens the lock wait", () => {
    const startedAt = Date.now();
    expect(requestLockBudget(startedAt + 60_000).deadlineAt).toBe(
      startedAt + REQUEST_LOCK_BUDGET_MS,
    );
    expect(requestLockBudget(startedAt + 3_000).deadlineAt).toBe(
      startedAt + 3_000,
    );
  });

  it.each([
    "app/api/appointments/[appointmentId]/cancel/route.ts",
    "app/api/appointments/[appointmentId]/reschedule/route.ts",
    "lib/booking/event-retime.ts",
    "lib/booking/class-move.ts",
  ])("%s takes its lock tiers from one shared deadline", (file) => {
    const source = readFileSync(join(__dirname, "..", "..", file), "utf8");
    expect(source).toMatch(/= requestLockTiers\(/);
    expect(source).not.toMatch(
      /import \{[^}]*\bwith(?:Appointment|EventCheckout)Lock\b[^}]*\} from "@\/utils\/appointmentlock"/,
    );
  });
});

it("the consultee key lives one attempt plus slack, not minutes", async () => {
  const lock = await lockConsulteeBooking("user-1");
  expect(lock.ttl).toBeLessThanOrEqual(60_000);
});
