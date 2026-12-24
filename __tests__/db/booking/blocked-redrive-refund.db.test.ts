/**
 * The orphan sweeps on real Postgres: a captured one-to-one booking the
 * double-booking guard refuses ends as it does at capture. Its hold is
 * released and its payment marked once for `retry-auto-refunds`.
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

/** A captured consultation still tentative; with `taken`, the host is confirmed elsewhere at its time. */
async function orphan(taken = true) {
  const host = await seedHost();
  const startsAt = futureAt(day++, 10);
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

const released = {
  payment: { description: MARKER },
  occurrence: { completionStatus: "CANCELLED" },
  consultation: { status: "EXPIRED" },
  ledger: [{ kind: "UNAPPLIED_RECEIPT" }],
};

describe("a re-driven confirmation the double-booking guard refuses", () => {
  it("releases the hold, owes the full amount once, and the refund sweep pays it", async () => {
    const held = await orphan();

    await redrive();
    const first = await read(held);
    expect(first).toMatchObject(released);
    expect(first.occurrence.deletedAt).not.toBeNull();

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
    [
      "already refunded",
      (paymentId: string) => refundOnRows({ paymentId }),
      null,
    ],
    [
      "partly refunded",
      (paymentId: string) => refundOnRows({ paymentId, amountPaise: 40_000 }),
      null,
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
      null,
    ],
  ])("marks nothing on a payment %s", async (_name, given, description) => {
    const held = await orphan();
    await given(held.paymentId);

    await redrive();

    expect(await read(held)).toMatchObject({
      payment: { description },
      occurrence: { isTentative: true, deletedAt: null },
      consultation: { status: "PENDING" },
      ledger: [],
    });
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
