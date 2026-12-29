/**
 * A door whose refund another door's owed refund already holds (first writer
 * wins) adds no marker; on real Postgres it records one needs-human event and
 * holds the payment's unpaid earnings, expert and host organisation, under
 * an OPERATOR hold keyed on that event, in the door's own transaction. A replay
 * adds neither a second event nor a second hold. The payment stays on the
 * needs-human list, with the amount to refund by hand, until it is paid and an
 * operator releases that top-up's own hold (another top-up's hold on the same
 * earnings stays); a payment with nothing left to hold leaves the list once
 * another refund lands on it.
 */
import { describe, expect, it, vi, type Mock } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedLearner, seedHost } from "./harness";

vi.mock("../../../lib/payments/payouts/earnings-holds", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/payouts/earnings-holds")
  >("../../../lib/payments/payouts/earnings-holds");
  return { ...actual, placeHoldPerEarning: vi.fn(actual.placeHoldPerEarning) };
});

import {
  stampOwedOrHeld,
  type RefundOwedMarker,
} from "../../../lib/payments/operations/refund-owed";
import { OWED_ALREADY_HELD_PREFIX } from "../../../lib/payments/operations/top-up-record";
import {
  releaseTopUpHold,
  settleTopUpsIntoSeatSharesTx,
} from "../../../lib/backoffice/top-up-hold";
import { DISPUTE_LOST_KEY_PREFIX } from "../../../lib/booking/class-series";
import { pruneSystemEvents } from "../../../lib/observability/system-event-retention";
import { handleDisputeUpdated } from "../../../app/api/webhooks/utils";
import { readOwedAlreadyHeld } from "../../../lib/backoffice/needs-human";
import { releaseHeldEarnings } from "../../../lib/payments/payouts/earnings-hold-ops";

const PRICE = 100_000;

/** A paid class seat whose payment owes another door's ₹10, with its earnings unpaid or paid. */
async function seedHeldPayment(
  earnings: "PENDING" | "PAID",
  opts: { heldPaise?: number | null } = {},
) {
  const host = await seedHost();
  const buyer = await seedLearner();
  // The first door's marker; the key is unique across payments.
  const heldKey = `occ:${randomUUID()}:pay:held`;
  const org = await prisma.organization.create({
    data: { name: "Host org", slug: `db-tier-${randomUUID()}` },
  });
  const plan = await prisma.classPlan.create({
    data: {
      title: `Database tier class ${randomUUID().slice(0, 8)}`,
      pricePaise: BigInt(PRICE),
      totalSessions: 4,
      expertProfileId: host.expertProfileId,
    },
  });
  const cls = await prisma.class.create({
    data: { classPlanId: plan.id, status: "SCHEDULED" },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "CLASS", classId: cls.id },
  });
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(PRICE),
      originalAmountPaise: BigInt(PRICE),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      appointmentId: appointment.id,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(PRICE) }] },
      refundOwedKey: heldKey,
      refundOwedPaise:
        opts.heldPaise === null ? null : BigInt(opts.heldPaise ?? 1_000),
      refundOwedReason: "an earlier refund",
      refundOwedAt: new Date(),
    },
  });
  const expertEarning = await prisma.expertEarnings.create({
    data: {
      expertProfileId: host.expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(PRICE),
      platformFeePaise: BigInt(20_000),
      expertSharePaise: BigInt(70_000),
      cycleOrdinal: 0,
      status: earnings,
      holdUntilAt: null,
    },
  });
  const orgEarning = await prisma.organizationEarnings.create({
    data: {
      organizationId: org.id,
      paymentId: payment.id,
      grossAmountPaise: BigInt(PRICE),
      platformFeePaise: BigInt(20_000),
      orgSharePaise: BigInt(10_000),
      expertSharePaise: BigInt(70_000),
      status: earnings,
      holdUntilAt: null,
    },
  });
  return {
    heldKey,
    paymentId: payment.id,
    expertEarningId: expertEarning.id,
    orgEarningId: orgEarning.id,
    adminUserId: host.userId,
  };
}

type Seeded = Awaited<ReturnType<typeof seedHeldPayment>>;

/** A SUCCEEDED refund on the payment, as an operator door or the holding drive writes it. */
async function handRefund(
  paymentId: string,
  amountPaise: number,
  dedupeKey = `ops:${randomUUID()}`,
  createdAt = new Date(),
) {
  await prisma.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(amountPaise),
      status: "SUCCEEDED",
      refundId: `rfnd_dbtier_${randomUUID()}`,
      dedupeKey,
      paymentGateway: "RAZORPAY",
      createdAt,
    },
  });
}

/** The holding marker's own refund goes out and clears it, as a successful drive does. */
async function settleHolding(s: { paymentId: string; heldKey: string }) {
  await handRefund(s.paymentId, 1_000, s.heldKey);
  await prisma.payment.update({
    where: { id: s.paymentId },
    data: { refundOwedKey: null, refundOwedPaise: null },
  });
}

const release = (correlationId: string, actorUserId: string) =>
  prisma.$transaction((tx) => releaseTopUpHold(tx, correlationId, actorUserId));

const activeHolds = (sourceRef: string) =>
  prisma.earningsHold.count({ where: { sourceRef, releasedAt: null } });

async function statusOf(s: Seeded) {
  const expert = await prisma.expertEarnings.findUniqueOrThrow({
    where: { id: s.expertEarningId },
    select: { status: true },
  });
  const org = await prisma.organizationEarnings.findUniqueOrThrow({
    where: { id: s.orgEarningId },
    select: { status: true },
  });
  return { expert: expert.status, org: org.status };
}

const losingMarker = (s: Seeded): RefundOwedMarker => ({
  paymentId: s.paymentId,
  amountPaise: 25_000,
  key: `expert-no-show:${s.paymentId}`,
  reason: "the expert did not join",
});

const lose = (s: Seeded) =>
  prisma.$transaction((tx) => stampOwedOrHeld(tx, losingMarker(s)));

const correlationOf = (s: Seeded) =>
  `${OWED_ALREADY_HELD_PREFIX}${s.paymentId}:${losingMarker(s).key}`;

const listed = async (s: Seeded) =>
  (await readOwedAlreadyHeld()).filter((i) => i.paymentId === s.paymentId);

describe("a door whose refund another door's owed refund holds", () => {
  it("holds the payment's earnings until an operator releases them, listed with the amount to refund by hand", async () => {
    const s = await seedHeldPayment("PENDING");

    const held = await lose(s);
    expect(held).toMatchObject({ heldKey: s.heldKey, heldPaise: 1_000 });
    await lose(s);

    // The first door's marker stays; this door added none.
    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: s.paymentId },
      select: { refundOwedKey: true },
    });
    expect(payment.refundOwedKey).toBe(s.heldKey);

    const events = await prisma.systemEvent.findMany({
      where: { correlationId: correlationOf(s) },
    });
    expect(events).toHaveLength(1);
    const holds = await prisma.earningsHold.findMany({
      where: { sourceRef: correlationOf(s) },
      select: {
        reason: true,
        releasedAt: true,
        expertEarningsId: true,
        organizationEarningsId: true,
      },
    });
    expect(holds).toHaveLength(2);
    expect(holds.every((h) => h.reason === "OPERATOR")).toBe(true);
    expect(holds.every((h) => h.releasedAt === null)).toBe(true);
    const expert = await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: s.expertEarningId },
      select: { status: true },
    });
    const org = await prisma.organizationEarnings.findUniqueOrThrow({
      where: { id: s.orgEarningId },
      select: { status: true },
    });
    expect(expert.status).toBe("HELD");
    expect(org.status).toBe("HELD");

    expect(await listed(s)).toEqual([
      expect.objectContaining({
        kind: "owed-already-held",
        // The ₹250 top-up plus the ₹10 older refund a hand refund settles first.
        amountPaise: 26_000,
        message: `Payment ${s.paymentId} (${s.heldKey}): Another refund is still owed on this payment; refund the remaining ₹250.00 by hand, then release the hold. The older refund of ₹10.00 is still owed and a hand refund settles it first, so refund ₹260.00 in total.`,
      }),
    ]);

    // The Earnings tab's release leaves a top-up's hold alone while it is owed.
    await expect(
      prisma.$transaction((tx) =>
        releaseHeldEarnings(
          tx,
          s.expertEarningId,
          "released for another reason",
          s.adminUserId,
        ),
      ),
    ).rejects.toMatchObject({ code: "EARNING_HELD_FOR_TOP_UP" });
    expect(await activeHolds(correlationOf(s))).toBe(2);
    await expect(
      release(correlationOf(s), s.adminUserId),
    ).rejects.toMatchObject({ code: "TOP_UP_UNPAID" });

    // The older refund goes out and clears its marker, then the hand top-up
    // settles the money; the row then offers its own hold's release.
    await settleHolding(s);
    await handRefund(s.paymentId, 25_000);
    expect(await listed(s)).toEqual([
      expect.objectContaining({
        amountPaise: null,
        releasable: true,
        message: `Payment ${s.paymentId} (${s.heldKey}): the top-up is settled; release its hold.`,
      }),
    ]);
    await release(correlationOf(s), s.adminUserId);
    expect(await listed(s)).toEqual([]);
    expect(await statusOf(s)).toEqual({
      expert: "PENDING",
      org: "PENDING",
    });
  });

  it("releasing one paid top-up's hold leaves another top-up's hold on the same earnings", async () => {
    const s = await seedHeldPayment("PENDING");
    const a = losingMarker(s);
    const b = { ...a, key: `rejection:${s.paymentId}`, amountPaise: 15_000 };
    await prisma.$transaction((tx) => stampOwedOrHeld(tx, a));
    await prisma.$transaction((tx) => stampOwedOrHeld(tx, b));
    const refA = correlationOf(s);
    const refB = `${OWED_ALREADY_HELD_PREFIX}${s.paymentId}:${b.key}`;
    expect(await activeHolds(refA)).toBe(2);
    expect(await activeHolds(refB)).toBe(2);

    // The older refund clears; a hand refund pays A (oldest first); B is still owed.
    await settleHolding(s);
    await handRefund(s.paymentId, 25_000);
    await expect(release(refA, s.adminUserId)).rejects.toMatchObject({
      code: "OTHER_TOP_UP_UNPAID",
    });

    // B is paid too: A's release takes only A's hold, and the earnings stay HELD under B's.
    await handRefund(s.paymentId, 15_000);
    await release(refA, s.adminUserId);
    expect(await activeHolds(refA)).toBe(0);
    expect(await activeHolds(refB)).toBe(2);
    expect(await statusOf(s)).toEqual({ expert: "HELD", org: "HELD" });

    await release(refB, s.adminUserId);
    expect(await statusOf(s)).toEqual({
      expert: "PENDING",
      org: "PENDING",
    });
  });

  it("with nothing left to hold, stays listed until a refund other than the holding marker's covers it", async () => {
    const s = await seedHeldPayment("PAID");
    await lose(s);
    expect(
      await prisma.earningsHold.count({
        where: { sourceRef: correlationOf(s) },
      }),
    ).toBe(0);
    expect(await listed(s)).toEqual([
      expect.objectContaining({
        message: `Payment ${s.paymentId} (${s.heldKey}): Another refund is still owed on this payment; refund the remaining ₹250.00 by hand. The older refund of ₹10.00 is still owed and a hand refund settles it first, so refund ₹260.00 in total.`,
      }),
    ]);

    // The first door's own refund does not answer it; a hand refund does.
    await settleHolding(s);
    expect(await listed(s)).toHaveLength(1);
    await handRefund(s.paymentId, 25_000);
    expect(await listed(s)).toEqual([]);
  });

  it("a hand refund that settles the still-stamped holding refund first leaves the row open", async () => {
    const s = await seedHeldPayment("PAID", { heldPaise: 30_000 });
    await prisma.$transaction((tx) =>
      stampOwedOrHeld(tx, { ...losingMarker(s), amountPaise: 20_000 }),
    );
    // The operator's ₹200 hand refund settles ₹200 of the stuck ₹300 marker, as settleOwedByHand does.
    await prisma.refund.create({
      data: {
        paymentId: s.paymentId,
        amountPaise: BigInt(20_000),
        status: "SUCCEEDED",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        dedupeKey: `ops:${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        metadata: {
          settledOwed: {
            key: s.heldKey,
            reason: "an earlier refund",
            owedPaise: 30_000,
            settledPaise: 20_000,
            stillOwedPaise: 10_000,
            note: "Settled ₹200.00 of the owed ₹300.00",
          },
        },
      },
    });
    await prisma.payment.update({
      where: { id: s.paymentId },
      data: { refundOwedPaise: BigInt(10_000) },
    });
    expect(await listed(s)).toEqual([
      expect.objectContaining({ amountPaise: 30_000 }),
    ]);
  });

  it("closes once the payment has nothing left to refund", async () => {
    const s = await seedHeldPayment("PAID");
    await lose(s);
    expect(await listed(s)).toHaveLength(1);
    // A refund dated before the event is no top-up, but it leaves nothing to refund.
    await handRefund(
      s.paymentId,
      PRICE,
      `earlier:${randomUUID()}`,
      new Date(Date.now() - 3_600_000),
    );
    expect(await listed(s)).toEqual([]);
  });

  it("a full-balance holding marker already covers the door: no event and no hold", async () => {
    const s = await seedHeldPayment("PENDING", { heldPaise: null });
    expect(await lose(s)).toMatchObject({ heldPaise: null });
    expect(
      await prisma.systemEvent.count({
        where: { correlationId: correlationOf(s) },
      }),
    ).toBe(0);
    expect(
      await prisma.earningsHold.count({
        where: { sourceRef: correlationOf(s) },
      }),
    ).toBe(0);
  });

  it("a holding refund still in flight at the gateway is not counted twice: the door records and holds", async () => {
    const s = await seedHeldPayment("PENDING", { heldPaise: 70_000 });
    await prisma.refund.create({
      data: {
        paymentId: s.paymentId,
        amountPaise: BigInt(70_000),
        status: "PENDING",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        dedupeKey: s.heldKey,
        paymentGateway: "RAZORPAY",
      },
    });
    await lose(s);
    const event = await prisma.systemEvent.findFirstOrThrow({
      where: { correlationId: correlationOf(s) },
      select: { context: true },
    });
    expect(event.context).toMatchObject({ owedPaise: 25_000 });
    expect(
      await prisma.earningsHold.count({
        where: { sourceRef: correlationOf(s) },
      }),
    ).toBe(2);
  });

  it("a hold that races rolls the door back: no earning is left HELD without an active hold", async () => {
    const s = await seedHeldPayment("PENDING");
    const place = (await import("../../../lib/payments/payouts/earnings-holds"))
      .placeHoldPerEarning as Mock;
    const actual = (await vi.importActual<
      typeof import("../../../lib/payments/payouts/earnings-holds")
    >(
      "../../../lib/payments/payouts/earnings-holds",
    )) as typeof import("../../../lib/payments/payouts/earnings-holds");
    // The expert rail holds its row; the org rail's row keeps moving.
    place
      .mockImplementationOnce(actual.placeHoldPerEarning)
      .mockImplementationOnce(
        async (
          _db: unknown,
          side: "org",
          holds: ReadonlyMap<string, unknown>,
        ) => {
          throw new actual.EarningsHoldRaceError(side, [...holds.keys()]);
        },
      );

    await expect(lose(s)).rejects.toMatchObject({
      code: "PAYMENT_BUSY",
      httpStatus: 409,
    });

    const expert = await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: s.expertEarningId },
      select: { status: true, preHoldStatus: true },
    });
    expect(expert).toEqual({ status: "PENDING", preHoldStatus: null });
    expect(
      await prisma.earningsHold.count({
        where: { sourceRef: correlationOf(s) },
      }),
    ).toBe(0);
    expect(
      await prisma.systemEvent.count({
        where: { correlationId: correlationOf(s) },
      }),
    ).toBe(0);
  });

  /** The bank's dispute on the payment, open or already decided. */
  const seedDispute = (
    paymentId: string,
    over: { status?: "NEEDS_RESPONSE" | "LOST"; deducted?: number } = {},
  ) =>
    prisma.dispute.create({
      data: {
        paymentId,
        disputeId: `disp_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        amountPaise: BigInt(PRICE),
        reason: "goods_not_received",
        status: over.status ?? "NEEDS_RESPONSE",
        ...(over.deducted === undefined
          ? {}
          : {
              deductedAmountPaise: BigInt(over.deducted),
              decidedAt: new Date(),
            }),
      },
    });

  it("releases the hold of an earning the bank reversed in full, and leaves the earning refunded", async () => {
    const s = await seedHeldPayment("PENDING");
    await lose(s);
    await settleHolding(s);
    await seedDispute(s.paymentId, { status: "LOST", deducted: PRICE - 1_000 });
    await prisma.expertEarnings.update({
      where: { id: s.expertEarningId },
      data: { status: "REFUNDED", refundedSharePaise: BigInt(70_000) },
    });
    await prisma.organizationEarnings.update({
      where: { id: s.orgEarningId },
      data: { status: "REFUNDED", refundedAmountPaise: BigInt(10_000) },
    });
    expect(await activeHolds(correlationOf(s))).toBe(2);

    await release(correlationOf(s), s.adminUserId);

    expect(await activeHolds(correlationOf(s))).toBe(0);
    expect(await statusOf(s)).toEqual({ expert: "REFUNDED", org: "REFUNDED" });
    expect(await listed(s)).toEqual([]);
  });

  it("keeps what an active hold is released by past the 400-day purge, and lets it go after", async () => {
    const s = await seedHeldPayment("PENDING");
    await lose(s);
    const settledRef = `top-up-settled:${correlationOf(s)}`;
    const nettedRef = `top-up-netted:${correlationOf(s)}:${randomUUID()}`;
    const old = new Date(Date.now() - 500 * 86_400_000);
    for (const correlationId of [settledRef, settledRef, nettedRef]) {
      await prisma.systemEvent.create({
        data: {
          category: "PAYMENT",
          severity: "INFO",
          message: "part of the top-up settled",
          context: {},
          correlationId,
        },
      });
    }
    const refs = [correlationOf(s), settledRef, nettedRef];
    const kept = () =>
      prisma.systemEvent.count({ where: { correlationId: { in: refs } } });
    await prisma.systemEvent.updateMany({
      where: { correlationId: { in: refs } },
      data: { createdAt: old },
    });
    const purge = async () => {
      for (let run = 0; run < 50; run += 1) {
        if (!(await pruneSystemEvents({ limit: 500 })).hasMore) return;
      }
    };
    await purge();
    expect(await kept()).toBe(4);

    await prisma.earningsHold.updateMany({
      where: { sourceRef: correlationOf(s) },
      data: { releasedAt: new Date() },
    });
    await purge();
    expect(await kept()).toBe(0);
  });

  it("a hold whose release an open dispute refused is released by the verdict", async () => {
    const s = await seedHeldPayment("PENDING");
    await lose(s);
    await settleHolding(s);
    const { disputeId } = await seedDispute(s.paymentId);
    // The seat's own refund takes the whole top-up in while the bank is deciding.
    await prisma.$transaction((tx) =>
      settleTopUpsIntoSeatSharesTx(tx, [
        {
          paymentId: s.paymentId,
          cause: "banned",
          includes: (held) => held.map((h) => h.unpaidPaise),
        },
      ]),
    );
    expect(await activeHolds(correlationOf(s))).toBe(2);

    await handleDisputeUpdated(disputeId, "won", null, null, 0);

    expect(await activeHolds(correlationOf(s))).toBe(0);
    expect(await statusOf(s)).toEqual({ expert: "PENDING", org: "PENDING" });
  });

  it("the release door completes the paid top-up of a dispute's own share", async () => {
    const s = await seedHeldPayment("PENDING");
    const lost = await seedDispute(s.paymentId, {
      status: "LOST",
      deducted: 40_000,
    });
    const key = `${DISPUTE_LOST_KEY_PREFIX}${lost.id}:pay:${s.paymentId}`;
    const ref = `${OWED_ALREADY_HELD_PREFIX}${s.paymentId}:${key}`;
    await prisma.$transaction((tx) =>
      stampOwedOrHeld(tx, { ...losingMarker(s), key }),
    );
    await settleHolding(s);
    await handRefund(s.paymentId, 25_000, key);
    expect(await listed(s)).toEqual([
      expect.objectContaining({ holdRef: ref, releasable: true }),
    ]);
    await release(ref, s.adminUserId);
    expect(await listed(s)).toEqual([]);
    expect(await statusOf(s)).toEqual({ expert: "PENDING", org: "PENDING" });
  });
});
