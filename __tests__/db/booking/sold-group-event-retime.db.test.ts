/**
 * Sold group events on the database: a class with a live buyer seat refuses a
 * re-plan inside the allocator's transaction (the host's own participant row
 * never counts as a sale), and the series re-time moves every session at least
 * 24 hours away in place, keeps nearer ones, opens the free leave and records
 * no miss.
 */
import { describe, expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { futureAt, seedHost } from "./harness";
import {
  CLASS_UNDER_WAY,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";

vi.mock("../../../lib/novu/service", () => {
  const noop = vi.fn(async () => []);
  return new Proxy(
    {},
    {
      // Vitest refuses a read of an export the mock does not have.
      has: (_target, prop) => prop !== "then",
      // Not a thenable, so the factory result stays the module.
      get: (_target, prop) =>
        prop === "then" ? undefined : prop === "__esModule" ? true : noop,
    },
  );
});

vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-session")>(
      "./harness-session",
    )
  ).authAsSessionUser(),
);
vi.mock("../../../lib/time/viewer-zone-server", () => ({
  getViewerZone: async () => ({ zone: "Asia/Kolkata", own: true }),
}));
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-session")>(
      "./harness-session",
    )
  ).rateLimitOff(),
);

import { NextRequest } from "next/server";
import { POST as retimeSeries } from "../../../app/api/appointments/[appointmentId]/retime-series/route";
import { sessionUser } from "./harness-session";
import { assertGroupEventUnsoldInTx } from "../../../lib/booking/allocation/guards";
import { readHostedClass } from "../../../lib/booking/class-sessions";
import { retimeClassSeries } from "../../../lib/booking/class-retime";
import { moveClassSessions } from "../../../lib/booking/class-session-move";
import { notifyAppointmentRescheduled } from "../../../lib/novu/service";
import { AllocationConflictError } from "../../../utils/scheduling-engine/errors";

describe("sold group events", () => {
  it("lets an unsold class (host row only) be re-planned and refuses one with a buyer", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, CLASS_UNDER_WAY);
    await expect(
      prisma.$transaction((tx) =>
        assertGroupEventUnsoldInTx(tx, "class", cls.classId),
      ),
    ).resolves.toBeUndefined();

    await seatClassBuyer(cls, CLASS_UNDER_WAY);
    const refusal = prisma.$transaction((tx) =>
      assertGroupEventUnsoldInTx(tx, "class", cls.classId),
    );
    await expect(refusal).rejects.toBeInstanceOf(AllocationConflictError);
    await expect(refusal).rejects.toMatchObject({ errorCode: "USE_RETIME" });
  });

  it("moves every session 24 h or more away in place and opens the free leave", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, CLASS_UNDER_WAY);
    await seatClassBuyer(cls, CLASS_UNDER_WAY);
    const hosted = await readHostedClass(cls.appointmentId);
    if (!hosted.found) throw new Error("class not seeded");

    const before = await prisma.appointmentOccurrence.findMany({
      where: {
        appointmentId: cls.appointmentId,
        completionStatus: "SCHEDULED",
      },
      orderBy: { startsAt: "asc" },
    });
    // Seven upcoming sessions, two days out and later: all are movable.
    const starts = before.map((_, i) => futureAt(5 + i * 2, 7));
    const result = await retimeClassSeries({
      hosted,
      starts,
      actorUserId: host.userId,
    });
    expect(result.moved).toBe(before.length);

    const after = await prisma.appointmentOccurrence.findMany({
      where: {
        appointmentId: cls.appointmentId,
        completionStatus: "SCHEDULED",
      },
      orderBy: { startsAt: "asc" },
    });
    expect(after.map((o) => o.id)).toEqual(before.map((o) => o.id));
    expect(after.map((o) => o.startsAt)).toEqual(starts);
    expect(after.every((o) => o.movedAt !== null && !o.isTentative)).toBe(true);
    expect(after.map((o) => o.ordinal)).toEqual(before.map((o) => o.ordinal));

    const event = await prisma.class.findUniqueOrThrow({
      where: { id: cls.classId },
      select: { retimeDeadlineAt: true },
    });
    expect(event.retimeDeadlineAt).not.toBeNull();
    // A move is not a cancel: nothing is marked host-cancelled.
    const cancelled = await prisma.appointmentOccurrence.count({
      where: {
        appointmentId: cls.appointmentId,
        hostCancelledAt: { not: null },
      },
    });
    expect(cancelled).toBe(0);
  });

  it("a request that stopped after its commit frees its key; the retry answers as it would have and leaves a later move alone, and a new key moves again", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, CLASS_UNDER_WAY);
    await seatClassBuyer(cls, CLASS_UNDER_WAY);
    sessionUser.current = {
      id: host.userId,
      role: "EXPERT",
      expertProfileId: host.expertProfileId,
    };
    const upcoming = await prisma.appointmentOccurrence.count({
      where: {
        appointmentId: cls.appointmentId,
        completionStatus: "SCHEDULED",
      },
    });
    const starts = Array.from({ length: upcoming }, (_, i) =>
      futureAt(5 + i * 2, 7).toISOString(),
    );
    const key = `retime-${cls.classId}`;
    const send = async (withKey = key) => {
      const answer = await retimeSeries(
        new NextRequest("http://localhost/api/retime-series", {
          method: "POST",
          headers: { "Idempotency-Key": withKey },
          body: JSON.stringify({ starts }),
        }),
        { params: Promise.resolve({ appointmentId: cls.appointmentId }) },
      );
      if (!answer) throw new Error("the route answered nothing");
      return answer;
    };
    const stored = async () => ({
      sessions: await prisma.appointmentOccurrence.findMany({
        where: { appointmentId: cls.appointmentId },
        orderBy: { id: "asc" },
        select: { id: true, startsAt: true, movedAt: true },
      }),
      history: await prisma.bookingStatusHistory.count({
        where: { appointmentId: cls.appointmentId },
      }),
      event: await prisma.class.findUniqueOrThrow({
        where: { id: cls.classId },
        select: { retimeDeadlineAt: true },
      }),
    });
    const first = await send();
    expect(first.status).toBe(200);
    // Since then the host moved one session on its own.
    const hosted = await readHostedClass(cls.appointmentId);
    if (!hosted.found) throw new Error("class not seeded");
    const [alone] = await prisma.appointmentOccurrence.findMany({
      where: {
        appointmentId: cls.appointmentId,
        startsAt: new Date(starts[0]),
      },
    });
    const kept = futureAt(6, 11);
    await moveClassSessions({
      hosted,
      moves: [{ occurrenceId: alone.id, startsAt: kept }],
      actorUserId: host.userId,
    });
    const once = await stored();
    vi.mocked(notifyAppointmentRescheduled).mockClear();
    // The process died before it stored its answer, and the lease has run out.
    await prisma.idempotencyRecord.updateMany({
      where: { key },
      data: {
        completedAt: null,
        responseStatus: null,
        lockedUntilAt: new Date(Date.now() - 1_000),
      },
    });
    const retry = await send();
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(await first.json());
    expect(await stored()).toEqual(once);
    expect(notifyAppointmentRescheduled).not.toHaveBeenCalled();

    // A new key is a new request, and this is the series' second move.
    expect((await send(`${key}-again`)).status).toBe(200);
    expect(
      (await stored()).sessions.find((s) => s.id === alone.id)?.startsAt,
    ).toEqual(new Date(starts[0]));
  });

  it.each([
    ["every week on one day", [0, 7, 14, 21, 28, 35, 42], true],
    ["one date of it on another day", [0, 7, 15, 21, 28, 35, 42], true],
    ["no weekly rhythm", [0, 8, 16, 24, 32, 40, 48], false],
  ])(
    "after a series moves to %s, its old days are promised no more",
    async (_to, days, keepsDay) => {
      const host = await seedHost();
      const cls = await seedClassUnderWay(host, CLASS_UNDER_WAY);
      await seatClassBuyer(cls, CLASS_UNDER_WAY);
      const hosted = await readHostedClass(cls.appointmentId);
      if (!hosted.found) throw new Error("class not seeded");
      const movable = await prisma.appointmentOccurrence.count({
        where: {
          appointmentId: cls.appointmentId,
          completionStatus: "SCHEDULED",
        },
      });
      const first = futureAt(5, 7);
      await prisma.class.update({
        where: { id: cls.classId },
        data: {
          schedulingTimezone: "UTC",
          promisedTimes: [((first.getUTCDay() + 1) % 7) * 1440 + 420],
        },
      });
      await retimeClassSeries({
        hosted,
        starts: days.slice(0, movable).map((day) => futureAt(5 + day, 7)),
        actorUserId: host.userId,
      });
      expect(
        await prisma.class.findUniqueOrThrow({
          where: { id: cls.classId },
          select: { promisedTimes: true },
        }),
      ).toEqual({
        promisedTimes: keepsDay ? [first.getUTCDay() * 1440 + 420] : [],
      });
    },
  );

  it("refuses the wrong number of new times without moving anything", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, CLASS_UNDER_WAY);
    const hosted = await readHostedClass(cls.appointmentId);
    if (!hosted.found) throw new Error("class not seeded");
    await expect(
      retimeClassSeries({
        hosted,
        starts: [futureAt(5, 7)],
        actorUserId: host.userId,
      }),
    ).rejects.toMatchObject({ code: "RETIME_NOT_ALLOWED" });
    const moved = await prisma.appointmentOccurrence.count({
      where: { appointmentId: cls.appointmentId, movedAt: { not: null } },
    });
    expect(moved).toBe(0);
  });
});
