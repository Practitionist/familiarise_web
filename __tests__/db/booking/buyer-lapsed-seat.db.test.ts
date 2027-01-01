/**
 * A dual-role buyer (an expert who also books as a client) is walled out of a
 * time only by seats that still hold it: a lapsed seat hold (its payment
 * PENDING past its deadline) never blocks their own next booking.
 */
import { describe, expect, it, vi } from "vitest";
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
import prisma from "../../../lib/prisma";
import { seedLearner, seedDualRole, seedHost, seedOneToOne } from "./harness";
import { seedWebinar } from "./harness-seats";
import { learnerClashRefusal } from "../../../lib/payments/checkout/occupancy-validate";
import { randomUUID } from "node:crypto";
import { ScheduleValidationService } from "../../../utils/scheduling-engine/ScheduleValidationService";
import { confirmExistingAppointment } from "../../../lib/payments/webhooks/handlers";
import { findAvailableSlots } from "../../../lib/booking/allocation/search/find-available-slots";
import { SlotShortageError } from "../../../utils/scheduling-engine/errors";

async function dualRoleSeatOn(expiresAt: Date) {
  const webinar = await seedWebinar({ capacity: 5 });
  const buyer = await seedDualRole();
  const price = BigInt(50_000);
  const payment = await prisma.payment.create({
    data: {
      amountPaise: price,
      originalAmountPaise: price,
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "PENDING",
      userId: buyer.userId,
      appointmentId: webinar.appointmentId,
      isMockPayment: true,
      expiresAt,
      legs: { create: [{ source: "CARD", amountPaise: price }] },
    },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId: buyer.userId,
      role: "LEARNER",
      status: "HELD",
      paymentId: payment.id,
    },
  });
  return { webinar, buyer };
}

const overlaps = (userId: string, window: { startsAt: Date; endsAt: Date }) =>
  prisma.$transaction(
    async (tx) =>
      (await learnerClashRefusal(tx, {
        userId,
        windows: [window],
        selfHoldAppointmentIds: [],
      })) === "BUSY",
  );

it("a lapsed seat hold does not wall a dual-role buyer out of the same time", async () => {
  const { webinar, buyer } = await dualRoleSeatOn(
    new Date(Date.now() - 60_000),
  );
  expect(await overlaps(buyer.userId, webinar)).toBe(false);
});

it("a live seat hold still does", async () => {
  const { webinar, buyer } = await dualRoleSeatOn(
    new Date(Date.now() + 10 * 60_000),
  );
  expect(await overlaps(buyer.userId, webinar)).toBe(true);
});

// ---------------------------------------------------------------------------
// The production validator and the capture recheck use the same seat
// liveness: a HELD seat whose own payment lapsed (EXPIRED, FAILED, PENDING
// past due) holds no time; a live hold and a CONFIRMED seat (even with an old
// payment deadline) do.
// ---------------------------------------------------------------------------

type SeatShape = {
  status: "HELD" | "CONFIRMED";
  paymentStatus: "PENDING" | "EXPIRED" | "FAILED" | "SUCCEEDED";
  expiresAt: Date;
};

const PAST = () => new Date(Date.now() - 60 * 60_000);
const FUTURE = () => new Date(Date.now() + 10 * 60_000);

const SEATS: Array<[string, () => SeatShape, boolean]> = [
  [
    "an EXPIRED-payment hold",
    () => ({ status: "HELD", paymentStatus: "EXPIRED", expiresAt: PAST() }),
    false,
  ],
  [
    "a FAILED-payment hold",
    () => ({ status: "HELD", paymentStatus: "FAILED", expiresAt: FUTURE() }),
    false,
  ],
  [
    "a past-due PENDING hold",
    () => ({ status: "HELD", paymentStatus: "PENDING", expiresAt: PAST() }),
    false,
  ],
  [
    "a live PENDING hold",
    () => ({ status: "HELD", paymentStatus: "PENDING", expiresAt: FUTURE() }),
    true,
  ],
  [
    "a CONFIRMED seat with an old deadline",
    () => ({
      status: "CONFIRMED",
      paymentStatus: "SUCCEEDED",
      expiresAt: PAST(),
    }),
    true,
  ],
];

/** A learner holding a seat of `shape` on a webinar at the webinar's time. */
async function learnerWithSeat(shape: SeatShape) {
  const webinar = await seedWebinar({ capacity: 5 });
  const learner = await seedLearner();
  const price = BigInt(50_000);
  const payment = await prisma.payment.create({
    data: {
      amountPaise: price,
      originalAmountPaise: price,
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: shape.paymentStatus,
      userId: learner.userId,
      appointmentId: webinar.appointmentId,
      isMockPayment: true,
      expiresAt: shape.expiresAt,
      legs: { create: [{ source: "CARD", amountPaise: price }] },
    },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId: learner.userId,
      role: "LEARNER",
      status: shape.status,
      paymentId: payment.id,
    },
  });
  return { webinar, learner };
}

describe("seat liveness in the production validator", () => {
  it.each(SEATS)(
    "%s: held against the learner's time only while it is live",
    async (_label, shape, blocks) => {
      const { webinar, learner } = await learnerWithSeat(shape());
      const expert = await seedHost();
      const slots = [
        webinar.startsAt,
        new Date(webinar.startsAt.getTime() + 30 * 60_000),
      ];
      const result = await new ScheduleValidationService(
        prisma,
      ).checkSlotAvailability(
        slots,
        expert.userId,
        expert.expertProfileId,
        learner.userId,
      );
      expect(result.isValid).toBe(!blocks);
    },
  );
});

describe("seat liveness in the capture recheck", () => {
  it.each(SEATS)(
    "%s: blocks the learner's 1:1 capture only while it is live",
    async (_label, shape, blocks) => {
      const { webinar, learner } = await learnerWithSeat(shape());
      const expert = await seedHost();
      const booking = await seedOneToOne(
        "consultation",
        expert,
        learner,
        { startsAt: webinar.startsAt, endsAt: webinar.endsAt },
        {
          status: "APPROVED_PENDING_PAYMENT",
          bookingSource: "REQUEST_SUBMITTED",
          isTentative: true,
        },
      );
      const outcome = await prisma.$transaction((tx) =>
        confirmExistingAppointment(tx, booking.appointmentId, learner.userId),
      );
      expect(outcome.doubleBookingBlocked === true).toBe(blocks);
    },
  );
});

// ---------------------------------------------------------------------------
// The allocator's search reads the same seat liveness as the validator, on
// both arms: the learner's own seats and the expert's seats as a client.
// ---------------------------------------------------------------------------

/** One hour of custom availability exactly over the webinar's time. */
const availableOnlyAt = (
  userId: string,
  window: { startsAt: Date; endsAt: Date },
) => ({
  userId,
  scheduleType: "CUSTOM" as const,
  availabilityWindowsWeekly: [],
  availabilityWindowsCustom: [{ id: randomUUID(), ...window }],
  hasCustomRows: true,
});

const search = (
  expert: { userId: string; expertProfileId: string },
  window: { startsAt: Date; endsAt: Date },
  learnerUserId: string,
) =>
  findAvailableSlots(
    prisma,
    availableOnlyAt(expert.userId, window),
    1,
    1,
    "consultation",
    { durationInHours: 1 },
    [],
    [],
    learnerUserId,
    expert.expertProfileId,
  ).then(
    (starts) => starts.map((s) => s.getTime()),
    (error: unknown) =>
      error instanceof SlotShortageError ? ("shortage" as const) : error,
  );

describe("seat liveness in the allocator search", () => {
  it.each(SEATS)(
    "%s: keeps the learner's time off the search only while it is live",
    async (_label, shape, blocks) => {
      const { webinar, learner } = await learnerWithSeat(shape());
      const expert = await seedHost();
      const found = await search(expert, webinar, learner.userId);
      expect(found).toEqual(blocks ? "shortage" : [webinar.startsAt.getTime()]);
    },
  );

  it.each([
    ["a lapsed", new Date(Date.now() - 60_000), false],
    ["a live", new Date(Date.now() + 10 * 60_000), true],
  ] as const)(
    "%s seat the expert holds as a client elsewhere is busy only while it is live",
    async (_label, expiresAt, blocks) => {
      const { webinar, buyer: expert } = await dualRoleSeatOn(expiresAt);
      const learner = await seedLearner();
      const found = await search(expert, webinar, learner.userId);
      expect(found).toEqual(blocks ? "shortage" : [webinar.startsAt.getTime()]);
    },
  );
});

// ---------------------------------------------------------------------------
// A learner who is an expert too is busy with what they host and co-host, so the
// search leaves that time out instead of picking it and being refused.
// ---------------------------------------------------------------------------

describe("the learner's own hosted time in the allocator search", () => {
  /** A webinar the learner hosts, or co-hosts for someone else, and the learner. */
  async function learnerOnStage(as: "host" | "co-host" | "invited") {
    const learner = await seedDualRole();
    const host = as === "host" ? learner : await seedHost();
    const webinar = await seedWebinar({ capacity: 5, host });
    // Not every event carries a seat row for its host, so the plan decides.
    await prisma.appointmentParticipant.deleteMany({
      where: { appointmentId: webinar.appointmentId },
    });
    if (as !== "host") {
      const { webinarPlanId } = await prisma.webinar.findFirstOrThrow({
        where: { appointment: { id: webinar.appointmentId } },
        select: { webinarPlanId: true },
      });
      const invitation = await prisma.collaborator.create({
        data: {
          expertProfileId: learner.expertProfileId,
          collaboratorType: "WEBINAR",
          webinarPlanId,
          role: "CO_HOST",
          tier: "PRESENTER",
          revenueShareBps: 1000,
        },
      });
      if (as === "co-host") {
        await prisma.collaborator.update({
          where: { id: invitation.id },
          data: { status: "ACCEPTED" },
        });
      }
    }
    return { learner, webinar };
  }

  it.each([
    ["host", true],
    ["co-host", true],
    ["invited", false],
  ] as const)("a webinar the learner %ss", async (as, busy) => {
    const { learner, webinar } = await learnerOnStage(as);
    const expert = await seedHost();
    const nextHour = new Date(webinar.endsAt.getTime() + 60 * 60_000);
    const found = await search(
      expert,
      { startsAt: webinar.startsAt, endsAt: nextHour },
      learner.userId,
    );
    expect(found).toEqual([
      (busy ? webinar.endsAt : webinar.startsAt).getTime(),
    ]);
  });
});
