/**
 * Auto-schedule of a class that finds too few times, on real rows: it names the
 * date it could not fill, and every time it offers for it is one the save takes.
 */
import { expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost, seedLearner, seedOneToOne } from "./harness";
import { halfHourStarts } from "./harness-host";

vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);

import { allocate } from "../../../lib/booking/allocation";

const DAY_MS = 24 * HOUR_MS;
/** 00:00 UTC of a Monday at least three days ahead. */
const MONDAY = (() => {
  const day = new Date(Date.now() + 3 * DAY_MS);
  day.setUTCHours(0, 0, 0, 0);
  while (day.getUTCDay() !== 1) day.setUTCDate(day.getUTCDate() + 1);
  return day.getTime();
})();
const at = (week: number, weekday: number, hour: number) =>
  new Date(MONDAY + (week * 7 + weekday - 1) * DAY_MS + hour * HOUR_MS);
const iso = (week: number, weekday: number, hour: number) =>
  at(week, weekday, hour).toISOString();

it("names the week it could not fill and offers times the save then takes", async () => {
  const host = await seedHost();
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { verificationStatus: "VERIFIED", scheduleType: "CUSTOM" },
  });
  // An hour every Monday evening, and the Wednesday and Friday of the weeks that already hold a session.
  const open: [number, number][] = [
    [0, 1],
    [1, 1],
    [2, 1],
    [3, 1],
    [1, 3],
    [1, 5],
    [3, 3],
  ];
  await prisma.availabilityWindowCustom.createMany({
    data: open.map(([week, weekday]) => ({
      expertProfileId: host.expertProfileId,
      startsAt: at(week, weekday, 18),
      endsAt: at(week, weekday, 19),
    })),
  });
  await seedOneToOne(
    "consultation",
    host,
    await seedLearner(),
    { startsAt: at(2, 1, 18), endsAt: at(2, 1, 19) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  const plan = await prisma.classPlan.create({
    data: {
      title: "Short search class",
      pricePaise: BigInt(60_000),
      totalSessions: 4,
      sessionsPerWeek: 1,
      expertProfileId: host.expertProfileId,
    },
  });
  const { id: eventId } = await prisma.class.create({
    data: {
      classPlanId: plan.id,
      status: "DRAFT",
      schedulingTimezone: "UTC",
      schedulingPeriodStartsAt: new Date(MONDAY),
      schedulingPeriodEndsAt: new Date(MONDAY + 28 * DAY_MS),
    },
  });

  const short = await allocate({ eventType: "class", eventId, mode: "auto" });

  const placed = [iso(0, 1, 18), iso(1, 1, 18), iso(3, 1, 18)];
  expect(short).toMatchObject({
    success: false,
    errorCode: "SLOT_SHORTAGE",
    placeableSessions: 3,
    requiredSessions: 4,
    shortPlan: {
      placedStarts: placed,
      missingDates: [
        {
          startsAt: iso(2, 1, 18),
          reason: "taken",
          free: [iso(1, 3, 18), iso(1, 5, 18), iso(3, 3, 18)],
        },
      ],
    },
  });

  const saveWith = (start: string, checkOnly: boolean) =>
    allocate({
      eventType: "class",
      eventId,
      mode: "manual",
      slots: [...placed, start].flatMap((each) =>
        halfHourStarts(new Date(each)),
      ),
      checkOnly,
    });
  const free = short.shortPlan?.missingDates[0].free ?? [];
  for (const start of free) {
    expect(await saveWith(start, true)).toMatchObject({ success: true });
  }
  expect(await saveWith(free[0], false)).toMatchObject({ success: true });
  expect(
    await prisma.appointmentOccurrence.count({
      where: { appointment: { classId: eventId }, deletedAt: null },
    }),
  ).toBe(4);
});
