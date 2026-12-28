/**
 * Re-timing a published webinar on the database: the session moves in place
 * and is stamped as moved, the free-leave deadline opens, an attendee busy at
 * the new time is flagged without blocking the move, a host busy then refuses
 * it, and the attendee's leave in that window refunds in full.
 */
import { describe, expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import {
  HOUR_MS,
  futureAt,
  seedLearner,
  seedHost,
  seedOneToOne,
} from "./harness";
import { seedHeldSeat, seedWebinar } from "./harness-seats";
import { seedWaiter } from "./harness-waiters";

vi.mock("../../../lib/novu/service", () => {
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

import { notifyAppointmentRescheduled } from "../../../lib/novu/service";
import { retimeWebinar } from "../../../lib/booking/event-retime";
import { BookingRuleError } from "../../../lib/booking/booking-rule-error";
import { inRetimeFreeLeave } from "../../../lib/booking/retime-leave";
import { quoteSeatLeave } from "../../../lib/booking/seat-leave";

describe("webinar re-time", () => {
  it("moves the session in place, flags a busy attendee and opens the free leave", async () => {
    const webinar = await seedWebinar({
      capacity: 20,
      startsAt: futureAt(6, 9),
    });
    const { buyer } = await seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
    });
    const newStart = futureAt(9, 14);
    // The attendee already has a 1:1 with another expert at the new time.
    const other = await seedHost();
    const profile = await prisma.learnerProfile.findUniqueOrThrow({
      where: { userId: buyer.userId },
      select: { id: true },
    });
    await seedOneToOne(
      "consultation",
      other,
      { userId: buyer.userId, learnerProfileId: profile.id },
      { startsAt: newStart, endsAt: new Date(newStart.getTime() + HOUR_MS) },
      {
        status: "APPROVED",
        isTentative: false,
        payment: { status: "SUCCEEDED", expiresAt: null },
      },
    );

    const before = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId: webinar.appointmentId },
    });
    const waiting = await seedWaiter(webinar.host.expertProfileId, before);
    const result = await retimeWebinar({
      appointmentId: webinar.appointmentId,
      startsAt: newStart,
      actorUserId: webinar.host.userId,
    });
    expect(result.attendeesWithClash).toBe(1);
    // The old time is free again, so a learner waiting on it hears.
    expect(await waiting()).toBe("NOTIFIED");

    const after = await prisma.appointmentOccurrence.findMany({
      where: { appointmentId: webinar.appointmentId },
    });
    expect(after).toHaveLength(1);
    expect(after[0].id).toBe(before.id);
    expect(after[0].startsAt).toEqual(newStart);
    expect(after[0].endsAt).toEqual(new Date(newStart.getTime() + HOUR_MS));
    expect(after[0].movedAt).not.toBeNull();
    const event = await prisma.webinar.findUniqueOrThrow({
      where: { id: webinar.webinarId },
      select: { retimeDeadlineAt: true },
    });
    expect(event.retimeDeadlineAt).toEqual(result.retimeDeadlineAt);
    expect(result.retimeDeadlineAt.getTime()).toBeLessThanOrEqual(
      newStart.getTime(),
    );

    // The busy attendee's notice is flagged and names the free-leave deadline,
    // staged in the move's transaction.
    expect(notifyAppointmentRescheduled).toHaveBeenCalledWith(
      [buyer.userId],
      expect.objectContaining({
        outcome: "MOVED",
        clash: true,
        leaveBy: result.retimeDeadlineAt.toISOString(),
      }),
      expect.objectContaining({ deferAttempt: true, tx: expect.anything() }),
    );

    // A seat bought before the move is inside the free leave.
    await prisma.$transaction(async (tx) => {
      expect(
        await inRetimeFreeLeave(
          tx,
          "webinar",
          webinar.webinarId,
          new Date(Date.now() - HOUR_MS),
          new Date(),
        ),
      ).toBe(true);
    });
  });

  it("tells only the learners whose whole window the move freed", async () => {
    const webinar = await seedWebinar({
      capacity: 20,
      startsAt: futureAt(6, 9),
    });
    const host = webinar.host.expertProfileId;
    const before = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId: webinar.appointmentId },
    });
    const newStart = new Date(before.startsAt.getTime() + HOUR_MS / 2);
    const wholeHour = await seedWaiter(host, before);
    const firstHalf = await seedWaiter(host, {
      startsAt: before.startsAt,
      endsAt: newStart,
    });
    await retimeWebinar({
      appointmentId: webinar.appointmentId,
      startsAt: newStart,
      actorUserId: webinar.host.userId,
    });
    expect(await firstHalf()).toBe("NOTIFIED");
    expect(await wholeHour()).toBe("WAITING");
  });

  it("re-times a 200-seat webinar inside its transaction deadline", async () => {
    const webinar = await seedWebinar({
      capacity: 250,
      startsAt: futureAt(6, 9),
    });
    const seats = [];
    for (let i = 0; i < 200; i += 1) {
      seats.push(
        await seedHeldSeat(webinar, { status: "SUCCEEDED", expiresAt: null }),
      );
    }
    const newStart = futureAt(9, 16);
    const busy = seats[17].buyer;
    const profile = await prisma.learnerProfile.findUniqueOrThrow({
      where: { userId: busy.userId },
      select: { id: true },
    });
    await seedOneToOne(
      "consultation",
      await seedHost(),
      { userId: busy.userId, learnerProfileId: profile.id },
      { startsAt: newStart, endsAt: new Date(newStart.getTime() + HOUR_MS) },
      {
        status: "APPROVED",
        isTentative: false,
        payment: { status: "SUCCEEDED", expiresAt: null },
      },
    );
    vi.mocked(notifyAppointmentRescheduled, { deep: true }).mockClear();

    const result = await retimeWebinar({
      appointmentId: webinar.appointmentId,
      startsAt: newStart,
      actorUserId: webinar.host.userId,
    });

    expect(result.attendeesWithClash).toBe(1);
    const notified = vi
      .mocked(notifyAppointmentRescheduled, { deep: true })
      .mock.calls.map(([userIds, payload]) => ({
        count: userIds.length,
        clash: payload.outcome === "MOVED" ? payload.clash : undefined,
      }));
    expect(notified).toEqual(
      expect.arrayContaining([
        { count: 1, clash: true },
        { count: 199, clash: false },
      ]),
    );
  }, 120_000);

  it("frees the leave until retimeDeadlineAt, then the refund window applies again", async () => {
    const webinar = await seedWebinar({
      capacity: 20,
      startsAt: futureAt(3, 9),
    });
    // The whole run sits inside the plan's refund window.
    await prisma.webinarPlan.update({
      where: { id: webinar.planId },
      data: { refundWindowHours: 400 },
    });
    const { buyer } = await seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
    });
    const moved = await retimeWebinar({
      appointmentId: webinar.appointmentId,
      startsAt: futureAt(5, 10),
      actorUserId: webinar.host.userId,
    });

    // Checkout began before the move and captured after it: the seat row is
    // newer than the move, the order is not.
    const late = await seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
    });
    await prisma.payment.update({
      where: { id: late.payment.id },
      data: { createdAt: new Date(Date.now() - 2 * HOUR_MS) },
    });

    for (const userId of [buyer.userId, late.buyer.userId]) {
      expect(
        await quoteSeatLeave("webinar", webinar.webinarId, userId),
      ).toMatchObject({ seated: true, refused: false });
    }

    await prisma.webinar.update({
      where: { id: webinar.webinarId },
      data: { retimeDeadlineAt: new Date(Date.now() - 60_000) },
    });
    expect(moved.retimeDeadlineAt.getTime()).toBeGreaterThan(Date.now());
    expect(
      await quoteSeatLeave("webinar", webinar.webinarId, buyer.userId),
    ).toMatchObject({ seated: true, refused: true });
  });

  it("refuses a time the host is already booked for, and leaves the session where it was", async () => {
    const webinar = await seedWebinar({
      capacity: 20,
      startsAt: futureAt(6, 9),
    });
    const clash = futureAt(10, 11);
    const client = await seedLearner();
    await seedOneToOne(
      "consultation",
      webinar.host,
      client,
      { startsAt: clash, endsAt: new Date(clash.getTime() + HOUR_MS) },
      {
        status: "APPROVED",
        isTentative: false,
        payment: { status: "SUCCEEDED", expiresAt: null },
      },
    );
    await expect(
      retimeWebinar({
        appointmentId: webinar.appointmentId,
        startsAt: clash,
        actorUserId: webinar.host.userId,
      }),
    ).rejects.toBeInstanceOf(BookingRuleError);
    const row = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId: webinar.appointmentId },
    });
    expect(row.startsAt).toEqual(webinar.startsAt);
    expect(row.movedAt).toBeNull();
  });

  it("refuses a move inside 24 hours of the new time", async () => {
    const webinar = await seedWebinar({
      capacity: 20,
      startsAt: futureAt(6, 9),
    });
    const soon = new Date(
      Math.ceil((Date.now() + 3 * HOUR_MS) / HOUR_MS) * HOUR_MS,
    );
    await expect(
      retimeWebinar({
        appointmentId: webinar.appointmentId,
        startsAt: soon,
        actorUserId: webinar.host.userId,
      }),
    ).rejects.toMatchObject({ code: "RETIME_TOO_SOON" });
  });
});
