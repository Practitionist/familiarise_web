/**
 * The admin's class-wide cancel on real Postgres, through the real cancel route: an admin who is not on the
 * booking cancels it for everyone, each seat is paid what the dialog showed, and one audit row carries the
 * refunds. Closed money doors refuse it before anything is written.
 */
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { seedHost } from "../booking/harness";
import {
  CLASS_UNDER_WAY as SHAPE,
  seatClassBuyer,
  seedClassUnderWay,
} from "../booking/harness-class-series.vt";
import { previewedCancel } from "../booking/harness-cancel-quote";
import { opsAdmin } from "../booking/harness-edges.vt";
import {
  refundedPaise,
  refundOnRowsEachTest,
} from "../booking/harness-refunds.vt";
import { sessionUser } from "../booking/harness-session.vt";
import { readBookingOps } from "../../../lib/backoffice/booking-ops-read";
import { readClassSeries } from "../../../lib/backoffice/class-series-read";

vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await (
    await vi.importActual<typeof import("../booking/harness-session.vt")>(
      "../booking/harness-session.vt",
    )
  ).authAsSessionUser()),
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: opsAdmin.id, role: opsAdmin.role },
      session: { createdAt: new Date() },
    },
  }),
}));
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-session.vt")>(
      "../booking/harness-session.vt",
    )
  ).rateLimitOff(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
const mockMaintenance = vi.hoisted(() => ({ phase: "OFF" }));
vi.mock("../../../lib/maintenance-edge", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/maintenance-edge")>(
    "../../../lib/maintenance-edge",
  )),
  getMaintenanceState: async () => mockMaintenance,
}));

import { POST as cancelSeries } from "../../../app/api/admin/class-series/[classId]/cancel-series/route";

refundOnRowsEachTest();

const UNDELIVERED =
  (SHAPE.price / SHAPE.sessions) * (SHAPE.sessions - SHAPE.delivered);

const cancel = (classId: string) =>
  cancelSeries(
    new NextRequest("https://db-tier.invalid/api", {
      method: "POST",
      body: JSON.stringify({
        reason: "The host left the platform",
        confirm: "CANCEL",
      }),
    }),
    { params: Promise.resolve({ classId }) },
  );
const statusOf = async (classId: string) =>
  (await prisma.class.findUniqueOrThrow({ where: { id: classId } })).status;
const auditRows = (classId: string) =>
  prisma.opsActionLog.findMany({
    where: { action: "class.cancel-series", targetId: classId },
    select: { actorUserId: true, after: true },
  });
const offersCancel = async (cls: {
  classId: string;
  appointmentId: string;
}) => ({
  series: (await readClassSeries(cls.classId))?.cancellable,
  booking: (await readBookingOps(cls.appointmentId))?.cancellable,
});

beforeAll(async () => {
  const { userId } = await seedUser("ADMIN");
  Object.assign(opsAdmin, { id: userId });
  sessionUser.current = {
    id: userId,
    role: "ADMIN",
    twoFactorEnabled: true,
    expertProfileId: null,
    learnerProfileId: null,
    name: "Ops",
  };
  sessionUser.privileged = true;
});
beforeEach(() => {
  mockMaintenance.phase = "OFF";
});

it("an admin who is not on the booking cancels the series: every seat gets what the dialog showed, on one audit row", async () => {
  const cls = await seedClassUnderWay(await seedHost(), SHAPE);
  const seats = [
    await seatClassBuyer(cls, SHAPE),
    await seatClassBuyer(cls, SHAPE),
  ];
  expect(await offersCancel(cls)).toEqual({ series: true, booking: true });
  expect(await previewedCancel(cls.appointmentId)).toMatchObject({
    wholeEvent: true,
    attendeeCount: 2,
    estimatedRefundPaise: 2 * UNDELIVERED,
  });

  const res = await cancel(cls.classId);

  expect(await res.json()).toMatchObject({ success: true });
  expect(res.status).toBe(200);
  expect(await statusOf(cls.classId)).toBe("CANCELLED");
  for (const seat of seats)
    expect(await refundedPaise(seat.paymentId)).toBe(UNDELIVERED);
  expect(await auditRows(cls.classId)).toEqual([
    {
      actorUserId: opsAdmin.id,
      after: expect.objectContaining({
        status: "SUCCEEDED",
        appointmentId: cls.appointmentId,
        eventRefund: expect.objectContaining({
          committedPaise: 2 * UNDELIVERED,
        }),
      }),
    },
  ]);
  // Neither page offers the cancel again.
  expect(await offersCancel(cls)).toEqual({ series: false, booking: false });
});

it("closed money doors refuse the series cancel before anything is cancelled", async () => {
  mockMaintenance.phase = "DEGRADED";
  const cls = await seedClassUnderWay(await seedHost(), SHAPE);

  const res = await cancel(cls.classId);

  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ code: "MAINTENANCE" });
  expect(await statusOf(cls.classId)).toBe("SCHEDULED");
  expect(await auditRows(cls.classId)).toEqual([
    {
      actorUserId: opsAdmin.id,
      after: { status: "FAILED", code: "MAINTENANCE" },
    },
  ]);
});
