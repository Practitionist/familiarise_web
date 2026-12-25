/**
 * The orphan sweeps on real Postgres: a captured booking the confirmation
 * refuses ends as it does at capture. Its payment is marked once for
 * `retry-auto-refunds` and a one-to-one hold is released. A payment refunded or
 * disputed is never booked.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
  type SeededHost,
} from "./harness";
import { publishEveryHour, seedPaidTrialHold } from "./harness-host";
import { seedHeldSeat, seedWebinar } from "./harness-seats";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series";
import {
  refundedPaise,
  refundOnRows,
  refundOnRowsEachTest,
} from "./harness-refunds";

vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/email", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).chatRevocationMock(),
);
vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).cronLockPassThroughMock(),
);

import {
  reconcileOrphanedConfirmations,
  reconcileOrphanedPayments,
} from "../../../scripts/payments/reconcile-orphaned-confirmations";
import { retryAutoRefunds } from "../../../scripts/payments/retry-auto-refunds";

refundOnRowsEachTest();

const PRICE_PAISE = 100_000;
const MARKER =
  "Auto-refund pending: double-booking blocked at confirmation. Booking NOT confirmed.";
let day = 20;

const minutesFrom = (at: Date, minutes: number) =>
  new Date(at.getTime() + minutes * 60_000);

/** A captured consultation still tentative; with `taken`, the host is confirmed elsewhere at its time. */
async function orphan(taken = true, startsAt = futureAt(day++, 10)) {
  const host = await seedHost();
  const window = { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) };
  if (taken) await seedRival(host, window);
  const hold = await seedOneToOne(
    "consultation",
    host,
    await seedLearner(),
    window,
    {
      status: "PENDING",
      isTentative: true,
      payment: { status: "SUCCEEDED" },
    },
  );
  return { ...hold, host, window, paymentId: hold.payment!.id };
}

const seedRival = async (
  host: SeededHost,
  window: { startsAt: Date; endsAt: Date },
) =>
  seedOneToOne("consultation", host, await seedLearner(), window, {
    status: "APPROVED",
    isTentative: false,
  });

async function read(held: Awaited<ReturnType<typeof orphan>>) {
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: held.paymentId },
    select: { description: true, updatedAt: true },
  });
  const occurrence = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: held.occurrenceId },
    select: { isTentative: true, deletedAt: true, completionStatus: true },
  });
  const consultation = await prisma.consultation.findUniqueOrThrow({
    where: { id: held.consultationId! },
    select: { status: true },
  });
  const ledger = await prisma.ledgerTransaction.findMany({
    where: { paymentId: held.paymentId },
    select: { kind: true },
  });
  return { payment, occurrence, consultation, ledger };
}

const redrive = () => reconcileOrphanedConfirmations({ graceMinutes: -1 });

const givenBack = (description: unknown, status = "EXPIRED") => ({
  payment: { description },
  occurrence: { completionStatus: "CANCELLED", deletedAt: expect.any(Date) },
  consultation: { status },
  ledger: [{ kind: "UNAPPLIED_RECEIPT" }],
});
const released = givenBack(MARKER);
const untouched = {
  payment: { description: null },
  occurrence: { isTentative: true, deletedAt: null },
};

/** Drains what other cases left bookable, so the next run's `confirmed` is its own. */
async function redriveAlone<T>(seed: () => Promise<T>) {
  await redrive();
  const seeded = await seed();
  return { seeded, run: await redrive() };
}

/** A captured trial whose held time is still tentative. */
async function orphanTrial(host: SeededHost) {
  await publishEveryHour(host);
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Re-drive trial plan",
      pricePaise: BigInt(400_000),
      expertProfileId: host.expertProfileId,
      trialEnabled: true,
      trialDurationMinutes: 30,
      trialPricePaise: BigInt(20_000),
    },
  });
  const held = await seedPaidTrialHold(host, plan.id, futureAt(day, 0));
  await prisma.payment.update({
    where: { id: held.payment.id },
    data: { paymentStatus: "SUCCEEDED" },
  });
  return held;
}

const readTrial = (trialId: string) =>
  prisma.trial.findUniqueOrThrow({
    where: { id: trialId },
    select: {
      status: true,
      appointment: {
        select: {
          occurrences: { select: { deletedAt: true } },
          payments: { select: { description: true } },
        },
      },
    },
  });

describe("a re-driven confirmation the double-booking guard refuses", () => {
  it("releases the hold, owes the full amount once, and the refund sweep pays it", async () => {
    const held = await orphan();

    await redrive();
    const first = await read(held);
    expect(first).toMatchObject(released);

    await redrive();
    expect(await read(held)).toEqual(first);

    // Past the webhook's grace.
    await prisma.payment.update({
      where: { id: held.paymentId },
      data: { updatedAt: new Date(Date.now() - HOUR_MS) },
    });
    await retryAutoRefunds({ limit: 50 });

    expect(await refundedPaise(held.paymentId)).toBe(PRICE_PAISE);
    expect((await read(held)).payment.description).toMatch(/^Auto-refunded:/);
  });

  it("ends the same way when the orphaned-payment healer links the payment", async () => {
    const held = await orphan();
    await prisma.payment.update({
      where: { id: held.paymentId },
      data: {
        appointmentId: null,
        createdAt: new Date(Date.now() - 2 * HOUR_MS),
      },
    });

    const result = await reconcileOrphanedPayments();

    expect(await read(held)).toMatchObject(released);
    expect(result.refused).toBeGreaterThanOrEqual(1);
  });

  it.each([
    ["before", -30],
    ["after", 5],
  ])(
    "refunds a one-to-one paid %s its session started, as capture does",
    async (_name, paidMinutes) => {
      const startsAt = minutesFrom(new Date(), -10);
      const { seeded, run } = await redriveAlone(async () => {
        const held = await orphan(false, startsAt);
        await prisma.payment.update({
          where: { id: held.paymentId },
          data: { capturedAt: minutesFrom(startsAt, paidMinutes) },
        });
        return held;
      });

      expect(run.confirmed).toBe(0);
      expect(await read(seeded)).toMatchObject(
        givenBack(expect.stringContaining("after the session started")),
      );
    },
  );

  it("releases and refunds a hold whose request was cancelled, unconfirmed", async () => {
    const { seeded, run } = await redriveAlone(async () => {
      const held = await orphan(false);
      await prisma.consultation.update({
        where: { id: held.consultationId! },
        data: { status: "CANCELLED" },
      });
      return held;
    });

    expect(run.confirmed).toBe(0);
    expect(await read(seeded)).toMatchObject(
      givenBack(
        expect.stringContaining("after the booking was cancelled"),
        "CANCELLED",
      ),
    );
    expect(
      await prisma.appointmentParticipant.count({
        where: {
          appointmentId: seeded.appointmentId,
          status: "CONFIRMED",
        },
      }),
    ).toBe(0);
  });

  it("refunds a payment whose trial has already ended", async () => {
    const held = await orphanTrial(await seedHost());
    await prisma.trial.update({
      where: { id: held.trial.id },
      data: { status: "CANCELLED" },
    });

    await redrive();

    expect((await readTrial(held.trial.id)).appointment).toMatchObject({
      occurrences: [{ deletedAt: expect.any(Date) }],
      payments: [
        { description: expect.stringContaining("on a CANCELLED trial") },
      ],
    });
  });

  it("ends the same way when only the database refuses the overlap", async () => {
    const held = await orphan(false);
    // With no live seat on the rival, only the exclusion constraint sees it.
    await seedOneToOne(
      "consultation",
      held.host,
      await seedLearner(),
      held.window,
      {
        status: "APPROVED",
        isTentative: false,
        participantStatus: "CANCELLED",
      },
    );

    await redrive();
    const first = await read(held);
    expect(first).toMatchObject(
      givenBack(expect.stringContaining("occurrence_no_confirmed_overlap")),
    );

    await redrive();
    expect(await read(held)).toEqual(first);
  });

  it("cancels a trial only the database refuses", async () => {
    const host = await seedHost();
    const held = await orphanTrial(host);
    await seedOneToOne(
      "consultation",
      host,
      await seedLearner(),
      {
        startsAt: held.startsAt,
        endsAt: new Date(held.startsAt.getTime() + HOUR_MS),
      },
      {
        status: "APPROVED",
        isTentative: false,
        participantStatus: "CANCELLED",
      },
    );

    await redrive();

    expect(await readTrial(held.trial.id)).toMatchObject({
      status: "CANCELLED",
      appointment: {
        occurrences: [{ deletedAt: expect.any(Date) }],
        payments: [
          {
            description: expect.stringContaining(
              "occurrence_no_confirmed_overlap",
            ),
          },
        ],
      },
    });
  });

  it.each([
    ["already refunded", (paymentId: string) => refundOnRows({ paymentId })],
    [
      "partly refunded",
      (paymentId: string) => refundOnRows({ paymentId, amountPaise: 40_000 }),
    ],
    [
      "under dispute",
      (paymentId: string) =>
        prisma.dispute.create({
          data: {
            paymentId,
            amountPaise: BigInt(PRICE_PAISE),
            reason: "database tier",
            status: "NEEDS_RESPONSE",
            disputeId: `disp_dbtier_${randomUUID()}`,
            paymentGateway: "RAZORPAY",
          },
        }),
    ],
  ])("never books or marks a payment %s", async (_name, given) => {
    const held = await orphan(false);
    await given(held.paymentId);

    await redrive();

    expect(await read(held)).toMatchObject({
      ...untouched,
      consultation: { status: "PENDING" },
      ledger: [],
    });
  });

  it("does not link a partly refunded payment to a booking", async () => {
    const held = await orphan(false);
    await refundOnRows({ paymentId: held.paymentId, amountPaise: 40_000 });
    await prisma.payment.update({
      where: { id: held.paymentId },
      data: {
        appointmentId: null,
        createdAt: new Date(Date.now() - 2 * HOUR_MS),
      },
    });

    await reconcileOrphanedPayments();

    expect(
      await prisma.payment.findUniqueOrThrow({
        where: { id: held.paymentId },
        select: { appointmentId: true },
      }),
    ).toEqual({ appointmentId: null });
    expect(await read(held)).toMatchObject(untouched);
  });

  it("keeps a booking with a confirmed session whose further hold is taken", async () => {
    const held = await orphan();
    await prisma.appointmentOccurrence.create({
      data: {
        appointmentId: held.appointmentId,
        ordinal: 2,
        startsAt: new Date(held.window.startsAt.getTime() + 2 * HOUR_MS),
        endsAt: new Date(held.window.endsAt.getTime() + 2 * HOUR_MS),
        isTentative: false,
        expertProfileId: held.host.expertProfileId,
      },
    });

    await redrive();

    expect(await read(held)).toMatchObject({
      payment: { description: null },
      occurrence: { isTentative: true, deletedAt: null },
      ledger: [],
    });
  });

  it("marks nothing on a payment already journalled as a sale", async () => {
    const held = await orphan();
    await prisma.ledgerTransaction.create({
      data: {
        kind: "BOOKING",
        paymentId: held.paymentId,
        idempotencyKey: `booking:${held.paymentId}`,
      },
    });

    await redrive();

    expect(await read(held)).toMatchObject({
      payment: { description: null },
      occurrence: { isTentative: true, deletedAt: null },
    });
  });

  it("still books a payment whose time is free", async () => {
    const held = await orphan(false);

    await redrive();

    expect(await read(held)).toMatchObject({
      payment: { description: null },
      occurrence: { isTentative: false, deletedAt: null },
      consultation: { status: "APPROVED" },
    });
  });
});

describe("a re-driven group seat paid for after its hold lapsed", () => {
  /** A captured, unconfirmed webinar seat whose session began ten minutes ago and is still tentative. */
  async function orphanSeat(paidMinutesFromStart: number) {
    const startsAt = minutesFrom(new Date(), -10);
    const webinar = await seedWebinar({ capacity: 5, startsAt });
    await prisma.appointmentOccurrence.updateMany({
      where: { appointmentId: webinar.appointmentId },
      data: { isTentative: true },
    });
    const { buyer, payment } = await seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: minutesFrom(startsAt, -40),
    });
    await prisma.payment.update({
      where: { id: payment.id },
      data: { capturedAt: minutesFrom(startsAt, paidMinutesFromStart) },
    });
    await prisma.appointmentParticipant.updateMany({
      where: { paymentId: payment.id },
      data: { status: "HELD" },
    });
    const state = async () => ({
      seat: await prisma.appointmentParticipant.findFirstOrThrow({
        where: {
          appointmentId: webinar.appointmentId,
          userId: buyer.userId,
        },
        select: { status: true },
      }),
      payment: await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
        select: { description: true },
      }),
      sessions: await prisma.appointmentOccurrence.count({
        where: { appointmentId: webinar.appointmentId, deletedAt: null },
      }),
    });
    return state;
  }

  it("keeps the seat of a buyer who paid before the start", async () => {
    const state = await orphanSeat(-30);

    await redrive();

    expect(await state()).toEqual({
      seat: { status: "CONFIRMED" },
      payment: { description: null },
      sessions: 1,
    });
  });

  it("releases and refunds the seat of a buyer who paid after it", async () => {
    const state = await orphanSeat(5);

    await redrive();

    expect(await state()).toEqual({
      seat: { status: "CANCELLED" },
      payment: {
        description: expect.stringContaining("after the seat was released"),
      },
      sessions: 1,
    });
  });

  it("owes a late class buyer the sessions that had started before the payment", async () => {
    const shape = { price: 10_000, sessions: 10, delivered: 3 };
    const cls = await seedClassUnderWay(await seedHost(), shape);
    await prisma.classPlan.updateMany({
      where: { classes: { some: { id: cls.classId } } },
      data: { lateJoinUntilSession: 10 },
    });
    const { paymentId } = await seatClassBuyer(cls, shape, { unpaid: true });
    await prisma.payment.update({
      where: { id: paymentId },
      data: {
        paymentStatus: "SUCCEEDED",
        capturedAt: minutesFrom(new Date(), -60),
        expiresAt: minutesFrom(new Date(), -120),
      },
    });
    await prisma.appointmentOccurrence.update({
      where: { id: cls.occurrenceIds[9] },
      data: { isTentative: true },
    });

    await redrive();

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { refundOwedPaise: true, description: true },
    });
    expect(payment).toMatchObject({
      refundOwedPaise: 1_000,
      description: null,
    });
  });
});
