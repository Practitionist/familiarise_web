/**
 * @vitest-environment node
 */

/**
 * The editor sends a webinar's effective capacity on every save: an override
 * equal to the plan's default is stored as null, only a real raise stages the
 * seat-opened notices, and a shrink below the enrolled seats is refused.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
const mockTx = {
  chatChannelDirtyMark: { createMany: vi.fn() },
  webinarPlan: { update: vi.fn() },
  webinar: { update: vi.fn(), findUnique: vi.fn() },
  appointment: { findUnique: vi.fn() },
};

const transaction = vi.hoisted(() => vi.fn());

// The purge helpers revalidate the programs tag, which needs a Next request scope.
vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (...args: unknown[]) => transaction(...args),
    webinarPlan: { findUnique: vi.fn() },
    webinar: { findFirst: vi.fn() },
  },
}));

vi.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: vi.fn().mockResolvedValue({ user: { id: "user-1" } }),
}));

vi.mock(
  "../../utils/contentValidation",
  async () =>
    await vi.importActual<typeof import("../fixtures/content-validation-stub")>(
      "../fixtures/content-validation-stub",
    ),
);

vi.mock("../../lib/topics", () => ({
  __esModule: true,
  findOrCreateTopics: vi.fn().mockResolvedValue(["topic-1"]),
  transformNestedPlanTopics: vi.fn((row: unknown) => row),
}));

vi.mock("../../lib/booking/event-waitlist", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/event-waitlist")>(
    "../../lib/booking/event-waitlist",
  )),
  stageSeatOpenedNotices: vi.fn(async function () {
    return { pages: [], emails: [] };
  }),
  finishSeatOpenedNotices: vi.fn(async () => undefined),
}));

import prisma from "@/lib/prisma";
import { stageSeatOpenedNotices } from "@/lib/booking/event-waitlist";
import { PATCH } from "@/app/api/bookings/webinars/crud-with-plan/route";
import { freezeDateAt } from "../fixtures/frozen-date";

const base = prisma as unknown as Record<string, Record<string, Mock>>;

const PLAN = {
  id: "plan-1",
  expertProfileId: "cp-1",
  expertProfile: { id: "cp-1", userId: "user-1" },
  durationInHours: 1,
  maxParticipants: 10,
  topics: [],
  webinars: [],
};

function webinar(maxParticipants: number | null) {
  return {
    id: "web-1",
    status: "SCHEDULED",
    maxParticipants,
    appointment: { id: "appt-1", occurrences: [] },
  };
}

const seated = Array.from({ length: 5 }, (_, i) => ({ userId: `u-${i}` }));

function patch(maxParticipants?: number) {
  return PATCH({
    json: async () => ({
      id: "plan-1",
      webinarId: "web-1",
      title: "Renamed",
      ...(maxParticipants === undefined ? {} : { maxParticipants }),
    }),
  } as unknown as Parameters<typeof PATCH>[0]);
}

function given(override: number | null) {
  const row = webinar(override);
  base.webinar.findFirst.mockResolvedValue(row);
  mockTx.webinar.update.mockResolvedValue(row);
  mockTx.webinar.findUnique.mockResolvedValue(row);
}

const writtenCapacity = () =>
  mockTx.webinar.update.mock.calls.map(
    ([args]: { data: { maxParticipants?: number | null } }[]) =>
      args.data.maxParticipants,
  );

beforeEach(() => {
  vi.clearAllMocks();
  transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
    callback(mockTx),
  );
  base.webinarPlan.findUnique.mockResolvedValue(PLAN);
  mockTx.webinarPlan.update.mockResolvedValue(PLAN);
  mockTx.appointment.findUnique.mockResolvedValue({
    id: "appt-1",
    participants: seated,
  });
});

it("a title-only save leaves an unset override unset and stages nothing", async () => {
  given(null);
  expect((await patch(10)).status).toBe(200);
  expect(writtenCapacity()).toEqual([]);
  expect(stageSeatOpenedNotices).not.toHaveBeenCalled();
});

it("a save without a capacity changes none and stages nothing, whatever the editor loaded", async () => {
  given(null);
  expect((await patch()).status).toBe(200);
  expect(writtenCapacity()).toEqual([]);
  expect(mockTx.appointment.findUnique).not.toHaveBeenCalled();
  expect(stageSeatOpenedNotices).not.toHaveBeenCalled();
});

it("a raise above the enrolled seats writes the override and stages notices as of its write", async () => {
  given(null);
  const writtenAt = new Date("2030-01-01T10:00:30.000Z");
  freezeDateAt("2030-01-01T09:59:30.000Z");
  mockTx.webinar.update.mockImplementation(async () => {
    vi.setSystemTime(writtenAt);
    return webinar(null);
  });
  expect((await patch(12)).status).toBe(200);
  expect(writtenCapacity()).toEqual([12]);
  expect(stageSeatOpenedNotices).toHaveBeenCalledWith(
    mockTx,
    "appt-1",
    writtenAt,
  );
  vi.useRealTimers();
});

it("a value equal to the plan's default clears the override", async () => {
  given(12);
  expect((await patch(10)).status).toBe(200);
  expect(writtenCapacity()).toEqual([null]);
  expect(stageSeatOpenedNotices).not.toHaveBeenCalled();
});

it("a capacity below the enrolled seats is refused", async () => {
  given(null);
  expect((await patch(4)).status).toBe(400);
  expect(mockTx.webinar.update).not.toHaveBeenCalled();
});
