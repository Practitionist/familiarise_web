/**
 * The staff refund limits on session decisions, on real Postgres through the real doors: a STAFF member's outcome,
 * confirmation or class-session cancel is refused above ₹5,000 on one payment or ₹30,000 in 24 hours with nothing
 * written, and counts once at what the jobs later send. ADMIN is not limited.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { OccurrenceOutcome } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { opsAdmin } from "../booking/harness-edges";
import {
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "../booking/harness";
import {
  seatClassBuyer,
  seedClassUnderWay,
} from "../booking/harness-class-series";
import { seedLivePlan } from "../booking/harness-plan-sessions";
import {
  refundedPaise,
  refundOnRows,
  refundOnRowsEachTest,
} from "../booking/harness-refunds";
import { spendReferralCredit } from "../booking/harness-seat-leave";
import { seedHeldSeat, seedWebinar } from "../booking/harness-seats";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { decideWithinStaffLimit } from "../../../lib/backoffice/session-refund-limit";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { OpsRefusal } from "../../../lib/backoffice/ops-refusal-error";
import { BookingLockUnavailableError } from "../../../utils/appointmentlock";
import {
  rollingRefundPaise,
  staffRefundRoomPaise,
} from "../../../lib/support/money-policy";

vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).opsAdminAuthMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
/** Runs once between a door's pricing and its decision. */
const between = vi.hoisted((): { run?: () => Promise<unknown> } => ({}));
vi.mock("../../../lib/backoffice/staff-refund-reservation", async () => {
  const real = await vi.importActual<
    typeof import("../../../lib/backoffice/staff-refund-reservation")
  >("../../../lib/backoffice/staff-refund-reservation");
  return {
    ...real,
    reserveStaffRefund: async (
      ...args: Parameters<typeof real.reserveStaffRefund>
    ) => {
      const reserved = await real.reserveStaffRefund(...args);
      const { run } = between;
      between.run = undefined;
      await run?.();
      return reserved;
    },
  };
});

import { POST as setOutcomeDoor } from "../../../app/api/admin/sessions/[occurrenceId]/outcome/route";
import { POST as confirmDoor } from "../../../app/api/admin/sessions/[occurrenceId]/confirm/route";
import { GET as previewDoor } from "../../../app/api/admin/sessions/[occurrenceId]/refund/route";
import { POST as cancelSessionDoor } from "../../../app/api/admin/class-series/[classId]/cancel-session/route";

refundOnRowsEachTest();

const DAY_MS = 24 * HOUR_MS;
const LIMIT = 500_000;
const ROLLING = 3_000_000;

const request = (body?: object) =>
  new NextRequest("https://db-tier.invalid/api", {
    method: body ? "POST" : "GET",
    ...(body
      ? { body: JSON.stringify({ reason: "Checked with both sides", ...body }) }
      : {}),
  });
const answerOf = async (response: Response) => ({
  status: response.status,
  body: (await response.json()) as Record<string, unknown>,
});
const at = (occurrenceId: string) => ({
  params: Promise.resolve({ occurrenceId }),
});
const setOutcome = async (id: string, outcome: OccurrenceOutcome) =>
  answerOf(
    await setOutcomeDoor(request({ outcome, confirm: "REFUND" }), at(id)),
  );
const confirm = async (id: string, outcome: OccurrenceOutcome) =>
  answerOf(await confirmDoor(request({ outcome, confirm: "REFUND" }), at(id)));
const cancelSession = async (classId: string, occurrenceId: string) =>
  answerOf(
    await cancelSessionDoor(request({ occurrenceId, confirm: "CANCEL" }), {
      params: Promise.resolve({ classId }),
    }),
  );
const preview = async (id: string, decision: string) =>
  answerOf(
    await previewDoor(
      new NextRequest(`https://db-tier.invalid/api?decision=${decision}`),
      at(id),
    ),
  );

/** A fresh staff member per test, so no test reads another's rolling total. */
beforeEach(async () => {
  Object.assign(opsAdmin, {
    id: (await seedUser("STAFF")).userId,
    role: "STAFF",
  });
});
const asAdmin = async () =>
  Object.assign(opsAdmin, {
    id: (await seedUser("ADMIN")).userId,
    role: "ADMIN",
  });

const counted = () => rollingRefundPaise(prisma, opsAdmin.id, new Date());

/** An earlier support refund of this staff member, as its door logs it. */
const supportRefunded = (movedPaise: number) =>
  prisma.opsActionLog.create({
    data: {
      actorUserId: opsAdmin.id,
      actorRole: "STAFF",
      surface: "supportRefunds.executeBounded",
      action: "support.refund.review",
      targetKind: "SupportFinancialRecommendation",
      targetId: randomUUID(),
      reason: "earlier refund",
      after: { status: "SUCCEEDED", movedPaise },
    },
  });

/** A paid consultation whose one session ended yesterday. */
async function endedConsultation(amount: number) {
  const endsAt = new Date(Date.now() - DAY_MS);
  const booking = await seedOneToOne(
    "consultation",
    await seedHost(),
    await seedLearner(),
    { startsAt: new Date(endsAt.getTime() - HOUR_MS), endsAt },
    {
      status: "APPROVED",
      isTentative: false,
      completionStatus: "COMPLETED",
      payment: { status: "SUCCEEDED", expiresAt: null, amount },
    },
  );
  const paymentId = booking.payment!.id;
  // Bought before the session, so the 14-day job counts the seat as having held it.
  await prisma.payment.update({
    where: { id: paymentId },
    data: { createdAt: new Date(endsAt.getTime() - 3 * DAY_MS) },
  });
  return { ...booking, paymentId };
}

/** Eight sessions, two delivered; each seat paid `price`. */
async function classOf(price: number, seats: number) {
  const shape = { price, sessions: 8, delivered: 2 };
  const cls = await seedClassUnderWay(await seedHost(), shape);
  const paymentIds: string[] = [];
  for (let i = 0; i < seats; i += 1) {
    paymentIds.push((await seatClassBuyer(cls, shape)).paymentId);
  }
  return { ...cls, paymentIds };
}

/** Everything a decision could write about the booking, a strike's event row and every notice row included. */
const rowsOf = async (appointmentId: string): Promise<unknown> => {
  const appointment = await prisma.appointment.findUniqueOrThrow({
    where: { id: appointmentId },
    relationLoadStrategy: "join",
    include: {
      occurrences: { orderBy: { ordinal: "asc" } },
      participants: { orderBy: { id: "asc" } },
      payments: { orderBy: { id: "asc" }, include: { refunds: true } },
      consultation: true,
      mentorship: true,
      class: true,
    },
  });
  const written = {
    history: await prisma.bookingStatusHistory.count(),
    events: await prisma.systemEvent.count(),
    bells: await prisma.notificationOutbox.count(),
    emails: await prisma.emailOutbox.count(),
  };
  // Money columns are read through getters, which only serialising makes comparable.
  return JSON.parse(JSON.stringify({ appointment, written }));
};

const reservedRows = () =>
  prisma.opsActionLog.findMany({
    where: { actorUserId: opsAdmin.id },
    orderBy: { createdAt: "asc" },
    select: { action: true, after: true },
  });

/** Moves a void or a host cancel past its 14 days and runs the job on it. */
async function settleAfterWindow(occurrenceId: string) {
  const before = new Date(Date.now() - 15 * DAY_MS);
  const row = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: occurrenceId },
  });
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: {
      ...(row.voidedAt ? { voidedAt: before } : {}),
      ...(row.outcomeConfirmedAt ? { outcomeConfirmedAt: before } : {}),
      ...(row.hostCancelledAt ? { hostCancelledAt: before } : {}),
    },
  });
  return settleCancelledSessionForOne(occurrenceId);
}

describe("expert absent on a consultation, refunded at once", () => {
  it("passes at the limit, is sent, and holds the amount against the staff member's 24 hours", async () => {
    const booking = await endedConsultation(LIMIT);
    expect(await preview(booking.occurrenceId, "HOST_ABSENT")).toEqual({
      status: 200,
      body: { refundPaise: LIMIT, refusal: null, currency: "INR" },
    });

    expect((await setOutcome(booking.occurrenceId, "HOST_ABSENT")).status).toBe(
      200,
    );

    expect(await refundedPaise(booking.paymentId)).toBe(LIMIT);
    expect(await reservedRows()).toEqual([
      {
        action: "session.set-outcome",
        after: expect.objectContaining({
          status: "SUCCEEDED",
          reservedPaise: LIMIT,
        }),
      },
    ]);
    expect(await staffRefundRoomPaise(prisma, opsAdmin.id, new Date())).toBe(
      ROLLING - LIMIT,
    );
  });

  it("is refused one paisa above the limit with every row unchanged, and an admin may decide it", async () => {
    const booking = await endedConsultation(LIMIT + 1);
    const before = await rowsOf(booking.appointmentId);

    const refused = await setOutcome(booking.occurrenceId, "HOST_ABSENT");

    expect(refused).toMatchObject({
      status: 403,
      body: {
        code: "ADMIN_REQUIRED",
        error: expect.stringContaining("An admin can decide it"),
      },
    });
    expect(
      (await preview(booking.occurrenceId, "HOST_ABSENT")).body.refusal,
    ).toBe(refused.body.error);
    expect(await rowsOf(booking.appointmentId)).toEqual(before);
    expect(await counted()).toBe(0);

    await asAdmin();
    expect(
      (await preview(booking.occurrenceId, "HOST_ABSENT")).body.refusal,
    ).toBeNull();
    expect((await setOutcome(booking.occurrenceId, "HOST_ABSENT")).status).toBe(
      200,
    );
    expect(await refundedPaise(booking.paymentId)).toBe(LIMIT + 1);
  });

  it("counts what was already refunded on the payment", async () => {
    const booking = await endedConsultation(LIMIT + 1);
    await refundOnRows({ paymentId: booking.paymentId, amountPaise: 200_000 });

    expect(
      (await setOutcome(booking.occurrenceId, "HOST_ABSENT")).body.code,
    ).toBe("ADMIN_REQUIRED");
    expect(await refundedPaise(booking.paymentId)).toBe(200_000);
  });

  it("counts earlier support refunds and earlier outcomes toward ₹30,000 in 24 hours", async () => {
    await supportRefunded(2_300_000);
    const first = await endedConsultation(400_000);
    expect((await setOutcome(first.occurrenceId, "HOST_ABSENT")).status).toBe(
      200,
    );
    const second = await endedConsultation(300_001);
    const before = await rowsOf(second.appointmentId);

    expect(await setOutcome(second.occurrenceId, "HOST_ABSENT")).toMatchObject({
      status: 403,
      body: { code: "STAFF_DAILY_LIMIT" },
    });
    expect(await rowsOf(second.appointmentId)).toEqual(before);

    const third = await endedConsultation(300_000);
    expect((await setOutcome(third.occurrenceId, "HOST_ABSENT")).status).toBe(
      200,
    );
    expect(await counted()).toBe(ROLLING);
  });

  it("counts referral credit at the credit it gives back", async () => {
    const booking = await endedConsultation(0);
    await prisma.payment.update({
      where: { id: booking.paymentId },
      data: { paymentIntent: `free_dbtier_${randomUUID()}` },
    });
    const { userId } = await prisma.payment.findUniqueOrThrow({
      where: { id: booking.paymentId },
    });
    await spendReferralCredit(userId, booking.paymentId, LIMIT + 1);

    expect(
      (await setOutcome(booking.occurrenceId, "HOST_ABSENT")).body.code,
    ).toBe("ADMIN_REQUIRED");
  });

  it("lets only one of two decisions sent together through when both do not fit", async () => {
    await supportRefunded(ROLLING - 400_000);
    const bookings = [
      await endedConsultation(400_000),
      await endedConsultation(400_000),
    ];

    const answers = await Promise.all(
      bookings.map((b) => setOutcome(b.occurrenceId, "HOST_ABSENT")),
    );

    expect(answers.map((a) => a.status).sort()).toEqual([
      200,
      expect.any(Number),
    ]);
    expect(["STAFF_REFUND_IN_PROGRESS", "STAFF_DAILY_LIMIT"]).toContain(
      answers.find((a) => a.status !== 200)?.body.code,
    );
    const sent = await Promise.all(
      bookings.map((b) => refundedPaise(b.paymentId)),
    );
    expect(sent[0] + sent[1]).toBe(400_000);
    expect(await counted()).toBe(ROLLING);
  });

  it("a decision repeated or changed on one session counts once", async () => {
    await supportRefunded(ROLLING - 400_000);
    const booking = await endedConsultation(400_000);
    expect((await setOutcome(booking.occurrenceId, "CUT_SHORT")).status).toBe(
      200,
    );
    expect(await refundedPaise(booking.paymentId)).toBe(0);
    expect(await counted()).toBe(ROLLING);

    for (const outcome of ["HOST_ABSENT", "HOST_ABSENT"] as const) {
      expect((await setOutcome(booking.occurrenceId, outcome)).status).toBe(
        200,
      );
    }
    expect(await refundedPaise(booking.paymentId)).toBe(400_000);
    expect(await counted()).toBe(ROLLING);
  });

  it("a refusal decided inside the door gives the reservation back", async () => {
    // A session still ahead is not decided yet, so the door refuses it after pricing.
    const booking = await endedConsultation(400_000);
    await prisma.appointmentOccurrence.update({
      where: { id: booking.occurrenceId },
      data: { completionStatus: "SCHEDULED" },
    });
    expect(await setOutcome(booking.occurrenceId, "HOST_ABSENT")).toMatchObject(
      { status: 409, body: { code: "SESSION_NOT_DECIDED" } },
    );
    expect(await counted()).toBe(0);
    // The lock is free again.
    const next = await endedConsultation(400_000);
    expect((await setOutcome(next.occurrenceId, "HOST_ABSENT")).status).toBe(
      200,
    );
  });

  it("a failure whose outcome is unknown keeps the member's lock and the reservation; a refusal frees both", async () => {
    const { occurrenceId } = await endedConsultation(400_000);
    const intents: object[] = [];
    const decide = (error: Error) =>
      decideWithinStaffLimit(
        {
          actor: { userId: opsAdmin.id, role: "STAFF" },
          recordIntent: async (detail) => {
            intents.push(detail);
          },
        },
        { occurrenceId, decision: "HOST_ABSENT" },
        () => Promise.reject(error),
      ).catch((thrown: unknown) => thrown);

    expect(
      await decide(new OpsRefusal("SESSION_MOVED", "moved")),
    ).toMatchObject({
      code: "SESSION_MOVED",
      auditAfter: { reservedPaise: 0 },
    });
    expect(
      await decide(new BookingLockUnavailableError("outcome")),
    ).toMatchObject({
      code: "BOOKING_LOCK_UNAVAILABLE",
      httpStatus: 503,
      auditAfter: { reservedPaise: 0 },
    });
    const lost = new Error("connection lost");
    expect(await decide(lost)).toBe(lost);
    expect(await decide(lost)).toMatchObject({
      code: "STAFF_REFUND_IN_PROGRESS",
    });
    expect(intents).toEqual([
      { reservedPaise: 400_000 },
      { reservedPaise: 400_000 },
      { reservedPaise: 400_000 },
    ]);
  });

  it("an outcome that refunds nobody is not limited, whatever was paid", async () => {
    await supportRefunded(ROLLING);
    const booking = await endedConsultation(9_000_000);
    expect(
      (await setOutcome(booking.occurrenceId, "LEARNER_ABSENT")).status,
    ).toBe(200);
  });
});

describe("a void whose refund a later job sends", () => {
  it("a consultation cut short counts the whole booking when decided, and the 14-day job sends that once", async () => {
    const over = await endedConsultation(LIMIT + 1);
    expect((await setOutcome(over.occurrenceId, "CUT_SHORT")).body.code).toBe(
      "ADMIN_REQUIRED",
    );
    const booking = await endedConsultation(LIMIT);
    expect((await setOutcome(booking.occurrenceId, "CUT_SHORT")).status).toBe(
      200,
    );
    expect(await counted()).toBe(LIMIT);

    expect((await settleAfterWindow(booking.occurrenceId)).refunded).toBe(1);

    expect(await refundedPaise(booking.paymentId)).toBe(LIMIT);
    expect(await counted()).toBe(LIMIT);
  });

  it("a class session counts every seat's share, exactly what the job then sends", async () => {
    const cls = await classOf(800_005, 3);
    const [held] = cls.occurrenceIds;

    expect((await setOutcome(held, "PLATFORM_OUTAGE")).status).toBe(200);

    const reserved = await counted();
    expect(reserved).toBe(300_000);
    await settleAfterWindow(held);
    const sent = await Promise.all(cls.paymentIds.map(refundedPaise));
    expect(sent.reduce((a, b) => a + b, 0)).toBe(reserved);
    expect(await counted()).toBe(reserved);
  });

  it("a class session is refused for one seat above ₹5,000, or all of them above ₹30,000", async () => {
    const dear = await classOf(8 * (LIMIT + 1), 1);
    expect(
      (await setOutcome(dear.occurrenceIds[0], "CUT_SHORT")).body.code,
    ).toBe("ADMIN_REQUIRED");
    const full = await classOf(8 * LIMIT, 7);
    const before = await rowsOf(full.appointmentId);
    expect(
      (await setOutcome(full.occurrenceIds[0], "CUT_SHORT")).body.code,
    ).toBe("STAFF_DAILY_LIMIT");
    expect(await rowsOf(full.appointmentId)).toEqual(before);
  });

  it("a class outage counts the share of a seat that left after the session", async () => {
    const cls = await classOf(8 * LIMIT, 1);
    const seat = await prisma.appointmentParticipant.findFirstOrThrow({
      where: { paymentId: cls.paymentIds[0] },
    });
    await prisma.appointmentParticipant.update({
      where: { id: seat.id },
      data: { status: "CANCELLED" },
    });
    await prisma.bookingStatusHistory.create({
      data: {
        entity: "SEAT",
        entityId: seat.id,
        appointmentId: cls.appointmentId,
        fromStatus: "CONFIRMED",
        toStatus: "CANCELLED",
        reason: "self_leave",
      },
    });
    const events = await prisma.systemEvent.count();
    expect(
      (await preview(cls.occurrenceIds[0], "PLATFORM_OUTAGE")).body,
    ).toEqual({ refundPaise: LIMIT, refusal: null, currency: "INR" });
    expect(await prisma.systemEvent.count()).toBe(events);

    expect(
      (await setOutcome(cls.occurrenceIds[0], "PLATFORM_OUTAGE")).status,
    ).toBe(200);
    const { refundOwedPaise } = await prisma.payment.findUniqueOrThrow({
      where: { id: cls.paymentIds[0] },
    });
    expect(Number(refundOwedPaise)).toBe(LIMIT);
    expect(await counted()).toBe(LIMIT);
  });

  it("a webinar counts each paid seat in full", async () => {
    const webinar = await seedWebinar({
      capacity: 5,
      price: LIMIT + 1,
      startsAt: new Date(Date.now() - 5 * HOUR_MS),
    });
    await seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
      pricePaise: LIMIT + 1,
    });
    const session = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId: webinar.appointmentId },
    });
    await prisma.appointmentOccurrence.update({
      where: { id: session.id },
      data: { completionStatus: "COMPLETED" },
    });
    const boughtAt = new Date(Date.now() - 3 * DAY_MS);
    const seats = { appointmentId: webinar.appointmentId };
    await prisma.appointmentParticipant.updateMany({
      where: seats,
      data: { createdAt: boughtAt },
    });
    await prisma.payment.updateMany({
      where: seats,
      data: { createdAt: boughtAt },
    });
    expect((await setOutcome(session.id, "HOST_ABSENT")).body.code).toBe(
      "ADMIN_REQUIRED",
    );
  });

  it("a plan's session counts its share, though the plan refunds it only at its end", async () => {
    const past = (days: number) => new Date(Date.now() - days * DAY_MS);
    const planAt = async (price: number) => {
      const plan = await seedLivePlan([past(9), past(2)], price);
      await prisma.appointmentOccurrence.updateMany({
        where: { appointmentId: plan.appointmentId },
        data: { completionStatus: "COMPLETED" },
      });
      return plan;
    };
    const dear = await planAt(2 * (LIMIT + 1));
    const before = await rowsOf(dear.appointmentId);
    expect(
      (await setOutcome(dear.occurrenceIds[1], "HOST_ABSENT")).body.code,
    ).toBe("ADMIN_REQUIRED");
    expect(await rowsOf(dear.appointmentId)).toEqual(before);

    const plan = await planAt(600_000);
    expect(
      (await setOutcome(plan.occurrenceIds[1], "HOST_ABSENT")).status,
    ).toBe(200);
    expect(await refundedPaise(plan.paymentId)).toBe(0);
    expect(await counted()).toBe(300_000);
    // The first session's share is still due back, so the second takes the payment to ₹6,000.
    expect(
      (await setOutcome(plan.occurrenceIds[0], "HOST_ABSENT")).body.code,
    ).toBe("ADMIN_REQUIRED");
  });
});

describe("confirming a verdict", () => {
  const park = (id: string, completionStatus: "UNVERIFIED" | "VOIDED") =>
    prisma.appointmentOccurrence.update({
      where: { id },
      data: {
        completionStatus,
        outcome: "HOST_ABSENT",
        outcomeAt: new Date(),
        outcomeConfirmedAt: null,
        ...(completionStatus === "VOIDED" ? { voidedAt: new Date() } : {}),
      },
    });

  it("a consultation's proposed absence: refused above the limit with no row at all, else refunded and counted", async () => {
    const over = await endedConsultation(LIMIT + 1);
    await park(over.occurrenceId, "UNVERIFIED");
    const before = await rowsOf(over.appointmentId);
    expect((await confirm(over.occurrenceId, "HOST_ABSENT")).body.code).toBe(
      "ADMIN_REQUIRED",
    );
    expect(await rowsOf(over.appointmentId)).toEqual(before);
    expect(await reservedRows()).toEqual([]);

    const booking = await endedConsultation(LIMIT);
    await park(booking.occurrenceId, "UNVERIFIED");
    expect((await confirm(booking.occurrenceId, "HOST_ABSENT")).status).toBe(
      200,
    );
    expect(await reservedRows()).toEqual([
      {
        action: "session.confirm-outcome",
        after: expect.objectContaining({ reservedPaise: LIMIT }),
      },
    ]);
    await vi.waitFor(async () =>
      expect(await refundedPaise(booking.paymentId)).toBe(LIMIT),
    );
  });

  it("a class void starts its seats' refunds, so it is held to the limits too", async () => {
    const full = await classOf(8 * LIMIT, 7);
    await park(full.occurrenceIds[0], "VOIDED");
    expect(
      (await confirm(full.occurrenceIds[0], "HOST_ABSENT")).body.code,
    ).toBe("STAFF_DAILY_LIMIT");
    const cls = await classOf(8 * LIMIT, 2);
    await park(cls.occurrenceIds[0], "VOIDED");
    expect((await confirm(cls.occurrenceIds[0], "HOST_ABSENT")).status).toBe(
      200,
    );
    expect(await counted()).toBe(2 * LIMIT);
    // Confirmed, its refund is already decided: changing its reason adds nothing.
    expect((await setOutcome(cls.occurrenceIds[0], "CUT_SHORT")).status).toBe(
      200,
    );
    expect(await counted()).toBe(2 * LIMIT);
  });

  it("a learner absence refunds nobody", async () => {
    await supportRefunded(ROLLING);
    const booking = await endedConsultation(9_000_000);
    await prisma.appointmentOccurrence.update({
      where: { id: booking.occurrenceId },
      data: { outcome: "LEARNER_ABSENT", outcomeAt: new Date() },
    });
    expect((await confirm(booking.occurrenceId, "LEARNER_ABSENT")).status).toBe(
      200,
    );
  });
});

describe("cancelling one class session", () => {
  it("counts each seat's share, and sessions already due back on the payment count toward its ₹5,000", async () => {
    const cls = await classOf(8 * 200_000, 1);
    const [, , third, fourth, fifth] = cls.occurrenceIds;
    expect((await preview(third, "CANCEL_SESSION")).body).toEqual({
      refundPaise: 200_000,
      refusal: null,
      currency: "INR",
    });
    for (const id of [third, fourth]) {
      expect((await cancelSession(cls.classId, id)).status).toBe(200);
    }
    expect(await counted()).toBe(400_000);

    const before = await rowsOf(cls.appointmentId);
    const refused = await cancelSession(cls.classId, fifth);
    expect(refused).toMatchObject({
      status: 403,
      body: { code: "ADMIN_REQUIRED" },
    });
    expect(await rowsOf(cls.appointmentId)).toEqual(before);

    await settleAfterWindow(third);
    expect(await refundedPaise(cls.paymentIds[0])).toBe(200_000);
    expect(await counted()).toBe(400_000);

    await asAdmin();
    expect((await cancelSession(cls.classId, fifth)).status).toBe(200);
  });

  it("is refused above ₹30,000 across the seats", async () => {
    const cls = await classOf(8 * LIMIT, 7);
    expect(
      (await cancelSession(cls.classId, cls.occurrenceIds[2])).body.code,
    ).toBe("STAFF_DAILY_LIMIT");
  });
});

describe("the money changes between the limit and the decision", () => {
  const CHANGED = {
    status: 409,
    body: { code: "DECISION_PRICE_CHANGED" },
  } as const;

  it("an outcome priced at nothing would refund above the limit: refused, and nothing is reserved", async () => {
    const cls = await classOf(8 * (LIMIT + 1), 1);
    const [held] = cls.occurrenceIds;
    const { userId } = await seedUser("ADMIN");
    const rule = (outcome: OccurrenceOutcome) =>
      overturnSessionOutcome({
        occurrenceId: held,
        outcome,
        actorUserId: userId,
      });
    await rule("CUT_SHORT");
    let before: unknown;
    between.run = async () => {
      await rule("HELD");
      before = await rowsOf(cls.appointmentId);
    };

    expect(await setOutcome(held, "CUT_SHORT")).toMatchObject(CHANGED);

    expect(await rowsOf(cls.appointmentId)).toEqual(before);
    expect(await counted()).toBe(0);
    expect((await setOutcome(held, "CUT_SHORT")).body.code).toBe(
      "ADMIN_REQUIRED",
    );
  });

  it("another learner joins the class: the cancel of one session is refused, and passes once priced with both", async () => {
    const shape = { price: 8 * 200_000, sessions: 8, delivered: 2 };
    const cls = await classOf(shape.price, 1);
    const third = cls.occurrenceIds[2];
    let before: unknown;
    between.run = async () => {
      await seatClassBuyer(cls, shape);
      before = await rowsOf(cls.appointmentId);
    };

    expect(await cancelSession(cls.classId, third)).toMatchObject(CHANGED);

    expect(await rowsOf(cls.appointmentId)).toEqual(before);
    expect(await counted()).toBe(0);
    expect((await cancelSession(cls.classId, third)).status).toBe(200);
    expect(await counted()).toBe(400_000);
  });
});
