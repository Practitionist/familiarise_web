/**
 * @vitest-environment node
 */

/**
 * The series re-time refuses before taking any lock: an off-grid or too-soon
 * start, a class that isn't published, nothing 24 hours away, or a count that
 * doesn't match the movable sessions.
 */
import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    class: { findUnique: vi.fn() },
    appointmentOccurrence: { findMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock("../../utils/appointmentlock", async () => {
  const tiers = {
    withEventCheckoutLock: vi.fn(),
    withAppointmentLock: vi.fn(),
  };
  return {
    ...(
      await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
        "../fixtures/lock-mocks.vt",
      )
    ).lockDoubles(),
    ...tiers,
    // The door reads its tiers at once, as the real one gives them.
    requestLockTiers: () => tiers,
  };
});
vi.mock("../../lib/booking/host-slot-batch", () => ({
  acceptedCohostProfileIds: vi.fn(async () => []),
  hostBatchEntries: vi.fn(() => []),
  lockHostBatchInTx: vi.fn(async () => undefined),
  lockPlanForMove: vi.fn(async () => undefined),
  withHostSlotBatch: vi.fn((_entries: unknown, run: () => unknown) => run()),
}));
vi.mock("../../lib/novu/service", () => ({
  notifyAppointmentRescheduled: vi.fn(),
}));

import prisma from "@/lib/prisma";
import { retimeClassSeries } from "@/lib/booking/class-retime";
import {
  withAppointmentLock,
  withEventCheckoutLock,
} from "@/utils/appointmentlock";
import type { HostedClass } from "@/lib/booking/class-sessions";

const db = prisma as unknown as {
  class: { findUnique: Mock };
  appointmentOccurrence: { findMany: Mock };
};

const hosted = {
  found: true,
  appointment: { id: "apt-1", organizationId: null },
  cls: {
    id: "class-1",
    classPlan: {
      id: "plan-1",
      title: "Spanish B1",
      expertProfileId: "profile-1",
      expertProfile: { user: { id: "host", name: "Priya" } },
    },
  },
} as unknown as HostedClass;

const HOUR = 3_600_000;
const onGrid = (hoursAhead: number) =>
  new Date(Math.ceil((Date.now() + hoursAhead * HOUR) / 1_800_000) * 1_800_000);

beforeEach(() => {
  vi.clearAllMocks();
  db.class.findUnique.mockResolvedValue({ status: "SCHEDULED" });
  db.appointmentOccurrence.findMany.mockResolvedValue([
    {
      id: "occ-1",
      startsAt: onGrid(72),
      endsAt: new Date(onGrid(72).getTime() + HOUR),
      expertProfileId: "profile-1",
    },
    {
      id: "occ-2",
      startsAt: onGrid(120),
      endsAt: new Date(onGrid(120).getTime() + HOUR),
      expertProfileId: "profile-1",
    },
  ]);
});

it("refuses a new time inside 24 hours", async () => {
  await expect(
    retimeClassSeries({
      hosted,
      starts: [onGrid(5), onGrid(200)],
      actorUserId: "host",
    }),
  ).rejects.toMatchObject({ code: "EVENT_TIME_INVALID" });
  expect(withEventCheckoutLock).not.toHaveBeenCalled();
});

it("refuses a count that doesn't match the movable sessions", async () => {
  await expect(
    retimeClassSeries({ hosted, starts: [onGrid(200)], actorUserId: "host" }),
  ).rejects.toMatchObject({
    code: "RETIME_NOT_ALLOWED",
    message: "Pick 2 new times, one for each session at least 24 hours away.",
  });
});

it("refuses overlapping new times", async () => {
  const start = onGrid(200);
  await expect(
    retimeClassSeries({
      hosted,
      starts: [start, new Date(start.getTime() + 30 * 60_000)],
      actorUserId: "host",
    }),
  ).rejects.toMatchObject({ code: "EVENT_TIME_INVALID" });
});

it("refuses two new times at the same instant with the overlap message", async () => {
  // What a client that skipped the scheduler's collision check would send.
  const start = onGrid(200);
  await expect(
    retimeClassSeries({
      hosted,
      starts: [start, new Date(start.getTime())],
      actorUserId: "host",
    }),
  ).rejects.toMatchObject({
    code: "EVENT_TIME_INVALID",
    message: "Two of the new times overlap. Space the sessions apart.",
  });
  expect(withEventCheckoutLock).not.toHaveBeenCalled();
});

it("refuses a class that isn't published", async () => {
  db.class.findUnique.mockResolvedValue({ status: "DRAFT" });
  await expect(
    retimeClassSeries({
      hosted,
      starts: [onGrid(200), onGrid(300)],
      actorUserId: "host",
    }),
  ).rejects.toMatchObject({ code: "RETIME_NOT_ALLOWED" });
});

it("points at cancel + make-up when nothing is 24 hours away", async () => {
  db.appointmentOccurrence.findMany.mockResolvedValue([]);
  await expect(
    retimeClassSeries({ hosted, starts: [onGrid(200)], actorUserId: "host" }),
  ).rejects.toMatchObject({ code: "RETIME_NOT_ALLOWED" });
});

it("refuses a move whose sessions changed after it read them, and writes nothing", async () => {
  // Another move committed first: the same rows now sit at different times.
  const tx = {
    class: {
      findUnique: vi.fn(async function () {
        return {
          status: "SCHEDULED",
          schedulingTimezone: "Asia/Kolkata",
        };
      }),
    },
    appointmentOccurrence: {
      findMany: vi.fn(async () => [
        {
          id: "occ-1",
          startsAt: onGrid(96),
          endsAt: new Date(onGrid(96).getTime() + HOUR),
        },
        {
          id: "occ-2",
          startsAt: onGrid(144),
          endsAt: new Date(onGrid(144).getTime() + HOUR),
        },
      ]),
      updateMany: vi.fn(),
    },
  };
  (withEventCheckoutLock as Mock).mockImplementation(
    (_scope: unknown, run: () => unknown) => run(),
  );
  (withAppointmentLock as Mock).mockImplementation(
    (_id: unknown, run: () => unknown) => run(),
  );
  (prisma.$transaction as Mock).mockImplementation(
    (run: (t: unknown) => unknown) => run(tx),
  );
  await expect(
    retimeClassSeries({
      hosted,
      starts: [onGrid(200), onGrid(300)],
      actorUserId: "host",
    }),
  ).rejects.toMatchObject({
    code: "RETIME_NOT_ALLOWED",
    message:
      "This class changed while you were moving it. Refresh and try again.",
  });
  expect(tx.appointmentOccurrence.updateMany).not.toHaveBeenCalled();
});
