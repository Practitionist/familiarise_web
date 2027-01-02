/**
 * A class saved in parts keeps what it saved, and a booking keeps its row:
 *  - a second save of the sessions still to place adds to the first save's
 *    sessions, whose ids and times do not change, and the class is numbered
 *    in date order;
 *  - auto-schedule after a partial save adds around the saved sessions;
 *  - a save of the whole plan re-plans on the same booking row, and a double
 *    submit of it replays;
 *  - a count that is neither is refused, and a class with a live seat refuses
 *    the add, with nothing written;
 *  - an unpaid request answered by hand with a different time keeps its row
 *    and its held seats; a free one is confirmed, seats included;
 *  - a draft's saved sessions hold the host's time: a mentorship's
 *    auto-schedule places around them, and the grid a reschedule picks from
 *    reads them as booked.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  overlappingOccupyingPairs,
  seedLearner,
  seedHost,
  seedOneToOne,
  seedPaidMentorship,
  type SeededHost,
} from "./harness";
import { halfHourStarts, publishEveryHour, publishOnly } from "./harness-host";
import { seedSeatBuyer } from "./harness-seats";

vi.mock("../../../lib/novu", () => {
  const noop = vi.fn(async () => []);
  return new Proxy(
    {},
    {
      has: (_target, prop) => prop !== "then",
      get: (_target, prop) =>
        prop === "then" ? undefined : prop === "__esModule" ? true : noop,
    },
  );
});

// The grid is read as the public reads it: nobody is signed in.
vi.mock("../../../lib/auth-server", () => ({
  __esModule: true,
  getSession: async () => null,
}));

import { GET as readGrid } from "../../../app/api/scheduling/availability-with-allocation/[expertId]/route";
import { allocate } from "../../../lib/booking/allocation";
import type { AllocationRequest } from "../../../utils/scheduling-engine/types";
import { keptByReplan } from "../../../lib/booking/kept-by-replan";
import { byCodeUnit } from "../../../lib/scheduling/code-unit-order";

const PLAN_SESSIONS = 6;

/** A draft class of six one-hour sessions with nothing placed and no booking row yet. */
async function seedDraftClass(host: SeededHost) {
  const plan = await prisma.classPlan.create({
    data: {
      title: `Database tier class ${randomUUID().slice(0, 8)}`,
      pricePaise: BigInt(60_000),
      totalSessions: PLAN_SESSIONS,
      sessionsPerWeek: 3,
      expertProfileId: host.expertProfileId,
    },
  });
  const cls = await prisma.class.create({
    data: { classPlanId: plan.id, status: "DRAFT", schedulingTimezone: "UTC" },
  });
  return cls.id;
}

/** The atoms of one-hour sessions at 10:00 UTC on each of `days` ahead. */
const sessionsOn = (days: number[], hourUtc = 10) =>
  days.flatMap((day) => halfHourStarts(futureAt(day, hourUtc)));

/** The host's own save from the grid: hand-picked times, outside-hours waived. */
function save(
  classId: string,
  slots: string[],
  flags: Partial<
    Pick<
      AllocationRequest,
      "allowPartial" | "idempotencyKey" | "topUp" | "mode" | "weeklyPattern"
    >
  > = {},
) {
  return allocate({
    eventType: "class",
    eventId: classId,
    mode: "manual",
    slots,
    override: true,
    ...flags,
  });
}

/** Every session row of the class, in ordinal order, as the database holds it. */
async function sessionsOf(classId: string) {
  const rows = await prisma.appointmentOccurrence.findMany({
    where: { appointment: { classId } },
    orderBy: [{ ordinal: "asc" }, { startsAt: "asc" }],
    select: {
      id: true,
      appointmentId: true,
      ordinal: true,
      startsAt: true,
      endsAt: true,
      isTentative: true,
      completionStatus: true,
      deletedAt: true,
    },
  });
  return rows.map((row) => ({
    ...row,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
  }));
}

async function bookingIdsOf(classId: string) {
  const rows = await prisma.appointment.findMany({
    where: { classId },
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

/** A draft class with its first four sessions saved, and what that save wrote. */
async function classWithFourSaved() {
  const host = await seedHost();
  const classId = await seedDraftClass(host);
  const first = await save(classId, sessionsOn([3, 4, 5, 6]), {
    allowPartial: true,
  });
  expect(first).toMatchObject({
    success: true,
    partial: true,
    placedSessions: 4,
    requiredSessions: PLAN_SESSIONS,
    unplacedSessions: 2,
  });
  const saved = await sessionsOf(classId);
  expect(saved).toHaveLength(4);
  const [bookingId] = await bookingIdsOf(classId);
  return { host, classId, saved, bookingId };
}

describe("a class saved in parts", () => {
  it("a second save adds: the first save's booking, sessions, ordinals and times are unchanged", async () => {
    const { host, classId, saved, bookingId } = await classWithFourSaved();

    const second = await save(classId, sessionsOn([7, 8]));

    expect(second).toMatchObject({ success: true });
    expect(second.partial).toBeUndefined();
    expect(await bookingIdsOf(classId)).toEqual([bookingId]);
    const after = await sessionsOf(classId);
    expect(after).toHaveLength(PLAN_SESSIONS);
    // The search may place the rest before the saved ones, which then take later numbers.
    const timeOf = new Map(after.map((row) => [row.id, row.startsAt]));
    expect(saved.map((row) => timeOf.get(row.id))).toEqual(
      saved.map((row) => row.startsAt),
    );
    expect(after.map((row) => row.ordinal)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(after.map((row) => row.startsAt)).toEqual(
      after.map((row) => row.startsAt).sort(byCodeUnit),
    );
    expect(after.slice(4).map((row) => row.startsAt)).toEqual([
      futureAt(7, 10).toISOString(),
      futureAt(8, 10).toISOString(),
    ]);
    expect(
      after.every(
        (row) =>
          row.appointmentId === bookingId &&
          !row.isTentative &&
          row.completionStatus === "SCHEDULED" &&
          row.deletedAt === null,
      ),
    ).toBe(true);
    expect(await overlappingOccupyingPairs(host.expertProfileId)).toBe(0);
  });

  it("sessions added between saved ones are numbered in date order, and every session keeps its id", async () => {
    const host = await seedHost();
    const classId = await seedDraftClass(host);
    // The first save holds days 3 and 24 as sessions 1 and 2.
    await save(classId, sessionsOn([3, 24]), { allowPartial: true });
    const saved = await sessionsOf(classId);
    expect(saved.map((row) => row.ordinal)).toEqual([1, 2]);

    const added = await save(classId, sessionsOn([10, 17]), {
      allowPartial: true,
    });

    expect(added).toMatchObject({ success: true, placedSessions: 4 });
    const after = await sessionsOf(classId);
    expect(after.map((row) => [row.ordinal, row.startsAt])).toEqual([
      [1, futureAt(3, 10).toISOString()],
      [2, futureAt(10, 10).toISOString()],
      [3, futureAt(17, 10).toISOString()],
      [4, futureAt(24, 10).toISOString()],
    ]);
    expect(after[0].id).toBe(saved[0].id);
    expect(after[3].id).toBe(saved[1].id);
    // What the allocator answered carries the numbers it wrote.
    expect(
      [...(added.appointments?.[0].occurrences ?? [])]
        .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())
        .map((row) => row.ordinal),
    ).toEqual([1, 2, 3, 4]);
  });

  it("a shorter second save asks first and, allowed, still adds", async () => {
    const { classId, saved, bookingId } = await classWithFourSaved();

    const refused = await save(classId, sessionsOn([7]));
    expect(refused).toMatchObject({
      success: false,
      errorCode: "SLOT_SHORTAGE",
      placeableSessions: 1,
      requiredSessions: 2,
    });
    expect(await sessionsOf(classId)).toEqual(saved);

    const added = await save(classId, sessionsOn([7]), { allowPartial: true });
    expect(added).toMatchObject({
      success: true,
      partial: true,
      placedSessions: 5,
      requiredSessions: PLAN_SESSIONS,
      unplacedSessions: 1,
    });
    const after = await sessionsOf(classId);
    expect(after.slice(0, 4)).toEqual(saved);
    expect(after).toHaveLength(5);
    expect(await bookingIdsOf(classId)).toEqual([bookingId]);
  });

  it("auto-schedule after a partial save places the rest around the saved sessions", async () => {
    const { host, classId, saved, bookingId } = await classWithFourSaved();
    await publishEveryHour(host);

    const result = await allocate({
      eventType: "class",
      eventId: classId,
      mode: "auto",
    });

    expect(result).toMatchObject({ success: true });
    expect(await bookingIdsOf(classId)).toEqual([bookingId]);
    const after = await sessionsOf(classId);
    expect(after).toHaveLength(PLAN_SESSIONS);
    // The search may place the rest before the saved ones, which then take later numbers.
    const timeOf = new Map(after.map((row) => [row.id, row.startsAt]));
    expect(saved.map((row) => timeOf.get(row.id))).toEqual(
      saved.map((row) => row.startsAt),
    );
    expect(after.map((row) => row.ordinal)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(after.map((row) => row.startsAt)).toEqual(
      after.map((row) => row.startsAt).sort(byCodeUnit),
    );
    expect(await overlappingOccupyingPairs(host.expertProfileId)).toBe(0);

    const again = await allocate({
      eventType: "class",
      eventId: classId,
      mode: "auto",
    });
    expect(again).toMatchObject({
      success: true,
      noChange: true,
      unplacedSessions: 0,
    });
    expect(await sessionsOf(classId)).toEqual(after);
  });

  it("a count that is neither what is missing nor the whole plan writes nothing", async () => {
    const { classId, saved } = await classWithFourSaved();

    const refused = await save(classId, sessionsOn([7, 8, 9]), {
      allowPartial: true,
    });

    expect(refused).toMatchObject({
      success: false,
      errorCode: "VALIDATION_ERROR",
      error:
        "This class has 4 of its 6 sessions scheduled. Pick up to 2 more to add to them, or pick all 6 to plan the class again.",
    });
    expect(await sessionsOf(classId)).toEqual(saved);
  });

  it("the add sent again with its own key answers the save and places nothing more", async () => {
    const { classId } = await classWithFourSaved();
    const missing = sessionsOn([7, 8]);
    const key = `add-${randomUUID()}`;

    const added = await save(classId, missing, { idempotencyKey: key });
    expect(added).toMatchObject({ success: true });
    const whole = await sessionsOf(classId);
    expect(whole).toHaveLength(PLAN_SESSIONS);

    const again = await save(classId, missing, { idempotencyKey: key });
    expect(again).toMatchObject({ success: true });
    expect(await sessionsOf(classId)).toEqual(whole);
  });

  it.each([
    ["by hand", {}],
    ["by hand as a top-up", { topUp: true }],
    ["by auto-schedule as a top-up", { topUp: true, mode: "auto" as const }],
  ])(
    "a class with a live seat refuses an add %s and keeps its sessions",
    async (_how, flags) => {
      const { host, classId, saved, bookingId } = await classWithFourSaved();
      await publishEveryHour(host);
      const buyer = await seedSeatBuyer();
      await prisma.appointmentParticipant.create({
        data: {
          appointmentId: bookingId,
          userId: buyer.userId,
          role: "LEARNER",
          status: "CONFIRMED",
        },
      });

      const refused = await save(classId, sessionsOn([7, 8]), flags);

      expect(refused).toMatchObject({
        success: false,
        errorCode: "USE_RETIME",
      });
      expect(await sessionsOf(classId)).toEqual(saved);
    },
  );
});

describe("the weekly times an unsold class promises", () => {
  const minuteOf = (days: number) =>
    futureAt(days, 10).getUTCDay() * 1440 + 600;
  const promised = async (classId: string) =>
    (
      await prisma.class.findUniqueOrThrow({
        where: { id: classId },
        select: { promisedTimes: true },
      })
    ).promisedTimes;
  const inOrder = (times: number[]) => [...times].sort((a, b) => a - b);

  const patternOn = (days: number[]) =>
    days.map((day) => ({
      weekday: futureAt(day, 10).getUTCDay(),
      startMinutes: 600,
    }));

  it("are the days of its sessions when they are saved one by one", async () => {
    const classId = await seedDraftClass(await seedHost());
    expect(
      await save(classId, sessionsOn([3, 5, 7]), { allowPartial: true }),
    ).toMatchObject({ success: true });
    expect(await promised(classId)).toEqual(inOrder([3, 5, 7].map(minuteOf)));
  });

  it("are the pattern's own when one date was moved, without a day no session falls on", async () => {
    const classId = await seedDraftClass(await seedHost());
    // Nothing is promised yet, and the moved date gives the sessions four weekdays, one more than they meet a week.
    expect(
      await save(classId, sessionsOn([3, 5, 7, 10, 13, 14]), {
        weeklyPattern: patternOn([3, 5, 7, 8]),
      }),
    ).toMatchObject({ success: true });
    expect(await promised(classId)).toEqual(inOrder([3, 5, 7].map(minuteOf)));
  });

  it("are none when its days follow no week", async () => {
    const classId = await seedDraftClass(await seedHost());
    await prisma.class.update({
      where: { id: classId },
      data: { promisedTimes: [minuteOf(3)] },
    });
    expect(await save(classId, sessionsOn([3, 4, 5, 6, 7, 8]))).toMatchObject({
      success: true,
    });
    expect(await promised(classId)).toEqual([]);
  });
});

describe("a re-plan keeps the booking row", () => {
  it("the whole plan saved again replaces the sessions on the same booking, and a double submit replays", async () => {
    const { host, classId, saved, bookingId } = await classWithFourSaved();
    const wholePlan = sessionsOn([3, 4, 5, 6, 7, 8], 14);
    const key = `replan-${randomUUID()}`;

    const replanned = await save(classId, wholePlan, { idempotencyKey: key });

    expect(replanned).toMatchObject({ success: true });
    expect(await bookingIdsOf(classId)).toEqual([bookingId]);
    const after = await sessionsOf(classId);
    expect(after).toHaveLength(PLAN_SESSIONS);
    expect(after.map((row) => row.ordinal)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(after.every((row) => row.appointmentId === bookingId)).toBe(true);
    const savedIds = new Set(saved.map((row) => row.id));
    expect(after.some((row) => savedIds.has(row.id))).toBe(false);
    expect(after[0].startsAt).toBe(futureAt(3, 14).toISOString());
    expect(await overlappingOccupyingPairs(host.expertProfileId)).toBe(0);

    const replayed = await save(classId, wholePlan, { idempotencyKey: key });
    expect(replayed).toMatchObject({ success: true });
    expect(await sessionsOf(classId)).toEqual(after);
  });

  it("a series with one date moved and one skipped for a later one is judged date by date, like any other list", async () => {
    const host = await seedHost();
    const classId = await seedDraftClass(host);
    await save(classId, sessionsOn([3, 4, 5, 6, 7, 8]));
    const before = await sessionsOf(classId);

    // Day 6 is skipped for day 9, and day 7 moves to the afternoon.
    const changed = [
      ...sessionsOn([3, 4, 5]),
      ...sessionsOn([7], 15),
      ...sessionsOn([8, 9]),
    ];
    const { schedulingPeriodEndsAt } = await prisma.class.findUniqueOrThrow({
      where: { id: classId },
      select: { schedulingPeriodEndsAt: true },
    });
    const daysPastTheEnd =
      Math.ceil(
        ((schedulingPeriodEndsAt?.getTime() ?? 0) - Date.now()) /
          (24 * HOUR_MS),
      ) + 2;
    const tooLate = [...changed.slice(0, -2), ...sessionsOn([daysPastTheEnd])];
    expect(await save(classId, tooLate)).toMatchObject({ success: false });
    expect(await sessionsOf(classId)).toEqual(before);

    expect(await save(classId, changed)).toMatchObject({ success: true });
    expect((await sessionsOf(classId)).map((row) => row.startsAt)).toEqual(
      changed.filter((_, i) => i % 2 === 0),
    );
  });

  it("a class under way is planned again by the count the grid asks for, and keeps the session given and the one within a day", async () => {
    const host = await seedHost();
    const classId = await seedDraftClass(host);
    await save(classId, sessionsOn([3, 4, 5, 6, 7, 8]));
    const [given, tonight] = await sessionsOf(classId);
    const halfHour = Math.ceil(Date.now() / (HOUR_MS / 2)) * (HOUR_MS / 2);
    for (const [row, startMs] of [
      [given, halfHour - 48 * HOUR_MS],
      [tonight, halfHour + 10 * HOUR_MS],
    ] as const) {
      await prisma.appointmentOccurrence.update({
        where: { id: row.id },
        data: {
          startsAt: new Date(startMs),
          endsAt: new Date(startMs + HOUR_MS),
        },
      });
    }

    const kept = keptByReplan(await sessionsOf(classId), new Date());
    expect(kept.map((row) => row.id)).toEqual([given.id, tonight.id]);
    const days = [10, 11, 12, 13, 14];
    // One more, the count that leaves tonight's session out, is refused.
    expect(
      await save(classId, sessionsOn(days.slice(0, PLAN_SESSIONS - 1))),
    ).toMatchObject({ success: false, errorCode: "VALIDATION_ERROR" });

    const planned = await save(
      classId,
      sessionsOn(days.slice(0, PLAN_SESSIONS - kept.length)),
    );

    expect(planned).toMatchObject({ success: true });
    const after = await sessionsOf(classId);
    expect(after).toHaveLength(PLAN_SESSIONS);
    expect(after.map((row) => row.id)).toEqual(
      expect.arrayContaining([given.id, tonight.id]),
    );
  });

  it("a free request answered by hand is confirmed on its own booking row, and the seats it held are confirmed with it", async () => {
    const host = await seedHost();
    const learner = await seedLearner();
    const requested = futureAt(5, 9);
    const request = await seedOneToOne(
      "consultation",
      host,
      learner,
      { startsAt: requested, endsAt: new Date(requested.getTime() + HOUR_MS) },
      {
        status: "PENDING",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
      },
    );
    const consultationId = request.consultationId;
    if (!consultationId) throw new Error("seed made no consultation");
    // Nothing to pay: the approval confirms the booking outright.
    await prisma.consultationPlan.update({
      where: { id: request.planId },
      data: { pricePaise: BigInt(0) },
    });
    const seatsBefore = await prisma.appointmentParticipant.findMany({
      where: { appointmentId: request.appointmentId },
      orderBy: { role: "asc" },
      select: { id: true, status: true },
    });
    expect(seatsBefore.map((seat) => seat.status)).toEqual(["HELD", "HELD"]);
    const answered = futureAt(6, 15);

    const result = await allocate({
      eventType: "consultation",
      eventId: consultationId,
      mode: "manual",
      slots: halfHourStarts(answered),
      override: true,
    });

    expect(result).toMatchObject({ success: true, outcome: "approved" });
    expect(
      await prisma.appointment.findMany({
        where: { consultationId },
        select: { id: true },
      }),
    ).toEqual([{ id: request.appointmentId }]);
    expect(
      await prisma.appointmentParticipant.findMany({
        where: { appointmentId: request.appointmentId },
        orderBy: { role: "asc" },
        select: { id: true, status: true },
      }),
    ).toEqual(
      seatsBefore.map((seat) => ({ id: seat.id, status: "CONFIRMED" })),
    );
    expect(
      await prisma.appointmentOccurrence.findMany({
        where: { appointmentId: request.appointmentId },
        select: { startsAt: true, isTentative: true },
      }),
    ).toEqual([{ startsAt: answered, isTentative: false }]);
  });

  it("an unpaid request answered by hand with a different time keeps its booking row and its seats", async () => {
    const host = await seedHost();
    const learner = await seedLearner();
    const requested = futureAt(5, 9);
    const request = await seedOneToOne(
      "consultation",
      host,
      learner,
      { startsAt: requested, endsAt: new Date(requested.getTime() + HOUR_MS) },
      {
        status: "PENDING",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
      },
    );
    const consultationId = request.consultationId;
    if (!consultationId) throw new Error("seed made no consultation");
    const seatsBefore = await prisma.appointmentParticipant.findMany({
      where: { appointmentId: request.appointmentId },
      orderBy: { role: "asc" },
      select: { id: true, userId: true, role: true, status: true },
    });
    const answered = futureAt(6, 15);

    const result = await allocate({
      eventType: "consultation",
      eventId: consultationId,
      mode: "manual",
      slots: halfHourStarts(answered),
      override: true,
    });

    expect(result).toMatchObject({
      success: true,
      outcome: "awaiting_payment",
    });
    const bookings = await prisma.appointment.findMany({
      where: { consultationId },
      select: { id: true, deletedAt: true },
    });
    expect(bookings).toEqual([{ id: request.appointmentId, deletedAt: null }]);
    const sessions = await prisma.appointmentOccurrence.findMany({
      where: { appointmentId: request.appointmentId },
      select: { id: true, ordinal: true, startsAt: true, isTentative: true },
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      ordinal: 1,
      startsAt: answered,
      isTentative: true,
    });
    expect(sessions[0].id).not.toBe(request.occurrenceId);
    expect(
      await prisma.appointmentParticipant.findMany({
        where: { appointmentId: request.appointmentId },
        orderBy: { role: "asc" },
        select: { id: true, userId: true, role: true, status: true },
      }),
    ).toEqual(seatsBefore);
    expect(
      await prisma.consultation.findUniqueOrThrow({
        where: { id: consultationId },
        select: { status: true },
      }),
    ).toEqual({ status: "APPROVED_PENDING_PAYMENT" });
  });
});

describe("a draft class's saved sessions hold the host's time", () => {
  /** A draft class of `host` with one session saved at 09:00 UTC three days ahead. */
  async function draftWithOneSaved(host: SeededHost) {
    const classId = await seedDraftClass(host);
    const held = futureAt(3, 9);
    expect(
      await save(classId, halfHourStarts(held), { allowPartial: true }),
    ).toMatchObject({ success: true, placedSessions: 1 });
    return { held, nextHour: new Date(held.getTime() + HOUR_MS) };
  }

  it("auto-schedule for a mentorship places around the draft's session, never on it", async () => {
    const host = await seedHost();
    const { held, nextHour } = await draftWithOneSaved(host);
    // The draft's hour and the hour after it are all the host publishes.
    await publishOnly(host, {
      startsAt: held,
      endsAt: new Date(nextHour.getTime() + HOUR_MS),
    });
    const sub = await seedPaidMentorship(
      host,
      await seedLearner(),
      futureAt(3, 0),
      { sessionsPerWeek: 1, totalSessions: 4 },
    );

    const result = await allocate({
      eventType: "mentorship",
      eventId: sub.mentorshipId,
      mode: "auto",
      allowPartial: true,
    });

    expect(result).toMatchObject({ success: true });
    const placed = await prisma.appointmentOccurrence.findMany({
      where: { appointmentId: sub.appointmentId, deletedAt: null },
      select: { startsAt: true },
    });
    expect(placed.map((row) => row.startsAt.toISOString())).toEqual([
      nextHour.toISOString(),
    ]);
    expect(await overlappingOccupyingPairs(host.expertProfileId)).toBe(0);
  });

  it("the grid a reschedule picks from reads the draft's session as booked, with no sign of a draft", async () => {
    const host = await seedHost();
    await publishEveryHour(host);
    const { held, nextHour } = await draftWithOneSaved(host);
    const query = new URLSearchParams({
      startDateInUtc: futureAt(3, 0).toISOString(),
      endDateInUtc: futureAt(4, 0).toISOString(),
      timezone: "UTC",
      purpose: "reschedule",
    });

    const res = await readGrid(
      new NextRequest(
        `https://x.test/api/scheduling/availability-with-allocation/${host.expertProfileId}?${query}`,
      ),
      { params: Promise.resolve({ expertId: host.expertProfileId }) },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Record<string, { startsAt: string; bookingStatus: string }[]>;
    };
    const statusAt = new Map(
      Object.values(body.data)
        .flat()
        .map((cell) => [cell.startsAt, cell.bookingStatus]),
    );
    expect(halfHourStarts(held).map((start) => statusAt.get(start))).toEqual([
      "fully-booked",
      "fully-booked",
    ]);
    expect(statusAt.get(nextHour.toISOString())).toBe("available");
    expect(JSON.stringify(body).toLowerCase()).not.toContain("draft");
  });
});
