/**
 * One seat's payment dispute does not block cancelling a class, on real
 * Postgres. Every undisputed seat is refunded from its ledger, the disputed
 * seat's owed refund is stamped in the cancel's commit and waits, and the
 * dispute's outcome settles it: won, the retry sweep refunds the stamped
 * share; lost, the sweep clears the marker with nothing more refunded; closed
 * with no figure, the marker waits whole until the figure nets it, and a
 * person is asked after seven days.
 */
import "./harness-cancel-route";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";
import {
  hostCancels,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";
import {
  refundedPaise,
  refundOnRows,
  refundOnRowsEachTest,
} from "./harness-refunds";

import { retryAutoRefunds } from "../../../scripts/payments/retry-auto-refunds";
import { handleDisputeUpdated } from "../../../app/api/webhooks/utils";
import {
  readDisputesAwaitingFigure,
  readOwedAlreadyHeld,
} from "../../../lib/backoffice/needs-human";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { cancelFutureEngagementsForUser } from "../../../lib/moderation/cancel-user-engagements";
import {
  leaveEventSeat,
  quoteSeatLeave,
} from "../../../lib/booking/seat-leave";
import { incidentRefundKey } from "../../../lib/booking/incident-keys";
import { occurrenceRefundKey } from "../../../lib/booking/class-sessions";
import { OWED_ALREADY_HELD_PREFIX } from "../../../lib/payments/payouts/earnings-holds";
import {
  driveRefundOwed,
  markerFromRow,
  failRefund,
  REFUND_OWED_SELECT,
  settleOwedByHand,
  stampOwedOrHeld,
  stampRefundOwed,
} from "../../../lib/payments/operations/refund-owed";
import { disputeLostRefundKey } from "../../../lib/booking/dispute-freeze";
import { releasedSeatOwedTx } from "../../../lib/payments/operations/event-refunds";
import {
  hasDisputeShareToStamp,
  stampDisputeSharesAfterIncidents,
} from "../../../lib/payments/operations/dispute-share-follow-up";
import {
  owedBalancePaise,
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "../../../lib/payments/refundable-balance";

/** 8 sessions for ₹8,000 a seat (₹1,000 a session), 3 already delivered. */
const SHAPE = { price: 800_000, sessions: 8, delivered: 3 };
const UNDELIVERED = (SHAPE.price / SHAPE.sessions) * 5;

refundOnRowsEachTest();

const openDispute = (paymentId: string, price = SHAPE.price) =>
  prisma.dispute.create({
    data: {
      paymentId,
      amountPaise: BigInt(price),
      reason: "fraud",
      status: "NEEDS_RESPONSE",
      disputeId: `disp_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });

const markerOf = (paymentId: string) =>
  prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      refundOwedKey: true,
      refundOwedPaise: true,
      refundOwedAttempts: true,
      refundOwedNextAt: true,
    },
  });

/** The sweep's grace has passed for this payment's marker. */
const pastGrace = (paymentId: string) =>
  prisma.payment.update({
    where: { id: paymentId },
    data: { refundOwedAt: new Date(Date.now() - 20 * 60_000) },
  });

/** Refund rows on the payment, as amounts. */
const refundsOf = async (paymentId: string) =>
  (
    await prisma.refund.findMany({
      where: { paymentId },
      select: { amountPaise: true },
    })
  ).map((r) => Number(r.amountPaise));

/** Refund rows on the payment that moved or are moving money, as [key, amount], ordered by key. */
const keyedRefundsOf = async (paymentId: string) =>
  (
    await prisma.refund.findMany({
      where: { paymentId, status: { in: ["SUCCEEDED", "PENDING"] } },
      orderBy: { dedupeKey: "asc" },
      select: { dedupeKey: true, amountPaise: true },
    })
  ).map((r) => [r.dedupeKey, Number(r.amountPaise)]);

/** A class under way with one clear seat and one disputed seat, cancelled by its host. */
async function cancelWithDisputedSeat(shape = SHAPE) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, shape);
  const clear = await seatClassBuyer(cls, shape);
  const disputed = await seatClassBuyer(cls, shape);
  const dispute = await openDispute(disputed.paymentId, shape.price);

  const res = await hostCancels(host, cls.appointmentId);

  return { cls, clear, disputed, dispute, res };
}

describe("a class cancel with one seat under a payment dispute", () => {
  it("cancels for every seat, refunds the clear seat, and leaves the disputed seat's refund owed and waiting", async () => {
    const { cls, clear, disputed, res } = await cancelWithDisputedSeat();

    expect(res.status).toBe(200);
    const row = await prisma.class.findUniqueOrThrow({
      where: { id: cls.classId },
      select: { status: true },
    });
    expect(row.status).toBe("CANCELLED");
    expect(await refundedPaise(clear.paymentId)).toBe(UNDELIVERED);
    expect(await refundedPaise(disputed.paymentId)).toBe(0);
    expect(await markerOf(disputed.paymentId)).toMatchObject({
      refundOwedKey: `event-cancel:${cls.classId}:pay:${disputed.paymentId}`,
      refundOwedPaise: UNDELIVERED,
      refundOwedAttempts: 0,
    });

    // While the dispute is open the sweep leaves the marker alone and spends no attempt.
    await pastGrace(disputed.paymentId);
    await retryAutoRefunds({ limit: 50 });
    expect(await refundedPaise(disputed.paymentId)).toBe(0);
    expect((await markerOf(disputed.paymentId)).refundOwedAttempts).toBe(0);
  });

  it("dispute won: the sweep refunds the seat its stamped share and clears the marker", async () => {
    const { cls, disputed, dispute } = await cancelWithDisputedSeat();
    await prisma.dispute.update({
      where: { id: dispute.id },
      data: { status: "WON" },
    });
    await pastGrace(disputed.paymentId);

    await retryAutoRefunds({ limit: 50 });

    expect(await refundedPaise(disputed.paymentId)).toBe(UNDELIVERED);
    const refunds = await prisma.refund.findMany({
      where: { paymentId: disputed.paymentId },
      select: { dedupeKey: true },
    });
    expect(refunds).toMatchObject([
      { dedupeKey: `event-cancel:${cls.classId}:pay:${disputed.paymentId}` },
    ]);
    expect((await markerOf(disputed.paymentId)).refundOwedKey).toBeNull();
  });

  it("dispute lost: the bank already returned the money, so the sweep clears the marker and refunds nothing", async () => {
    const { disputed, dispute } = await cancelWithDisputedSeat();
    await prisma.dispute.update({
      where: { id: dispute.id },
      data: { status: "LOST", deductedAmountPaise: SHAPE.price },
    });
    await pastGrace(disputed.paymentId);

    await retryAutoRefunds({ limit: 50 });

    expect(await refundedPaise(disputed.paymentId)).toBe(0);
    expect(await markerOf(disputed.paymentId)).toMatchObject({
      refundOwedKey: null,
      refundOwedPaise: null,
      refundOwedAttempts: 0,
    });
  });

  it.each([
    [
      "with the whole payment deducted: nothing more is paid and the marker clears",
      SHAPE.price,
      0,
    ],
    [
      "with nothing taken, recorded as 0: the stamped refund goes out",
      0,
      UNDELIVERED,
    ],
  ])("dispute closed %s", async (_label, deductedAmountPaise, refunded) => {
    const { disputed, dispute } = await cancelWithDisputedSeat();
    await prisma.dispute.update({
      where: { id: dispute.id },
      data: { status: "CLOSED", deductedAmountPaise },
    });
    await pastGrace(disputed.paymentId);

    await retryAutoRefunds({ limit: 50 });

    expect(await refundedPaise(disputed.paymentId)).toBe(refunded);
    expect((await markerOf(disputed.paymentId)).refundOwedKey).toBeNull();
  });
});

describe("a dispute that closes with no figure: an 8,000-rupee seat, 2 of 8 delivered, 6,000 owed by the cancel", () => {
  const OWNER = { price: 800_000, sessions: 8, delivered: 2 };
  const OWED = 600_000;
  const DAY_MS = 86_400_000;

  /** The cancel's marker, then the gateway's close with no figure through the webhook handler. */
  async function closedWithoutFigure() {
    const { cls, disputed, dispute } = await cancelWithDisputedSeat(OWNER);
    await handleDisputeUpdated(dispute.disputeId, "closed", null, null, null);
    await pastGrace(disputed.paymentId);
    return {
      key: `event-cancel:${cls.classId}:pay:${disputed.paymentId}`,
      paymentId: disputed.paymentId,
      disputeId: dispute.disputeId,
    };
  }

  it("the marker survives the close whole: the sweep pays nothing, spends no attempt and rests it", async () => {
    const seat = await closedWithoutFigure();
    const before = Date.now();

    await retryAutoRefunds({ limit: 50 });
    await retryAutoRefunds({ limit: 50 });

    expect(await refundedPaise(seat.paymentId)).toBe(0);
    const marker = await markerOf(seat.paymentId);
    expect(marker).toMatchObject({
      refundOwedKey: seat.key,
      refundOwedPaise: OWED,
      refundOwedAttempts: 0,
    });
    expect(marker.refundOwedNextAt?.getTime()).toBeGreaterThan(before);
  });

  it("the figure arrives as 3,000: the 3,000 left is refunded exactly once, however often the close is replayed", async () => {
    const seat = await closedWithoutFigure();
    await retryAutoRefunds({ limit: 50 });

    await handleDisputeUpdated(seat.disputeId, "closed", null, null, 300_000);
    await handleDisputeUpdated(seat.disputeId, "closed", null, null, 300_000);
    expect(await markerOf(seat.paymentId)).toMatchObject({
      refundOwedKey: seat.key,
      refundOwedPaise: 300_000,
      refundOwedNextAt: null,
    });
    await retryAutoRefunds({ limit: 50 });
    await retryAutoRefunds({ limit: 50 });

    const refunds = await prisma.refund.findMany({
      where: { paymentId: seat.paymentId },
      select: { dedupeKey: true, amountPaise: true },
    });
    expect(refunds).toHaveLength(1);
    expect(refunds[0].dedupeKey).toBe(seat.key);
    expect(Number(refunds[0].amountPaise)).toBe(300_000);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
  });

  it("an operator's note at day 6 does not restart the count: the row appears at day 7 from the close", async () => {
    const seat = await closedWithoutFigure();
    // The close was six days ago; the note is written now, at day 6.
    await prisma.dispute.updateMany({
      where: { disputeId: seat.disputeId },
      data: {
        decidedAt: new Date(Date.now() - 6 * DAY_MS),
        internalNotes: "Asked the gateway for the deducted amount",
      },
    });
    const rowsAt = async (days: number) =>
      (
        await readDisputesAwaitingFigure(new Date(Date.now() + days * DAY_MS))
      ).filter((row) => row.paymentId === seat.paymentId);

    expect(await rowsAt(0)).toHaveLength(0);
    expect(await rowsAt(1.01)).toHaveLength(1);
  });

  it("no figure by day 7: one row for a person, raised once, and the marker is still held", async () => {
    const seat = await closedWithoutFigure();
    await retryAutoRefunds({ limit: 50 });
    const rowsAt = async (days: number) =>
      (
        await readDisputesAwaitingFigure(new Date(Date.now() + days * DAY_MS))
      ).filter((row) => row.paymentId === seat.paymentId);

    expect(await rowsAt(6)).toHaveLength(0);
    const first = await rowsAt(8);
    await retryAutoRefunds({ limit: 50 });
    const again = await rowsAt(8);

    expect(first).toHaveLength(1);
    expect(again).toHaveLength(1);
    expect(again[0].id).toBe(first[0].id);
    expect(first[0].message).toContain("no figure has arrived in 7 days");
    expect(await markerOf(seat.paymentId)).toMatchObject({
      refundOwedKey: seat.key,
      refundOwedPaise: OWED,
    });
    expect(await refundedPaise(seat.paymentId)).toBe(0);
  });
});

describe("a figure-less close that commits while the owed refund is being driven: 8,000-rupee seat, 6,000 owed", () => {
  const OWNER = { price: 800_000, sessions: 8, delivered: 2 };
  const OWED = 600_000;
  const door = jest.requireMock(
    "../../../lib/payments/operations/booking-refund",
  ) as { refundBookingPayment: jest.Mock };

  /**
   * The drive's refund door: the gateway's figure-less close commits first, so
   * the door reads no headroom and refuses; `figurePaise` then arrives on its
   * own connection before the refusal reaches the driver.
   */
  function closeDuringDrive(disputeId: string, figurePaise: number | null) {
    door.refundBookingPayment.mockImplementationOnce(
      async (args: Parameters<typeof refundOnRows>[0]) => {
        await handleDisputeUpdated(disputeId, "closed", null, null, null);
        try {
          return await refundOnRows(args);
        } finally {
          if (figurePaise !== null) {
            await handleDisputeUpdated(
              disputeId,
              "closed",
              null,
              null,
              figurePaise,
            );
          }
        }
      },
    );
  }

  const drive = async (paymentId: string) => {
    const row = await prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: REFUND_OWED_SELECT,
    });
    const marker = markerFromRow(row);
    if (!marker) throw new Error("the seat owes nothing");
    return driveRefundOwed(marker);
  };

  /** A seat the class cancel released, owing 6,000, with its dispute still live. */
  async function releasedSeat() {
    const { disputed, dispute } = await cancelWithDisputedSeat(OWNER);
    await pastGrace(disputed.paymentId);
    return { paymentId: disputed.paymentId, disputeId: dispute.disputeId };
  }

  /** A seat still held, owing 6,000 for one session's refund, with its dispute still live. */
  async function retainedSeat() {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, OWNER);
    const seat = await seatClassBuyer(cls, OWNER);
    const dispute = await openDispute(seat.paymentId, OWNER.price);
    await prisma.payment.update({
      where: { id: seat.paymentId },
      data: {
        refundOwedKey: `occ:retained:pay:${seat.paymentId}`,
        refundOwedPaise: OWED,
        refundOwedReason: "session refund",
        refundOwedAt: new Date(Date.now() - 20 * 60_000),
      },
    });
    return { paymentId: seat.paymentId, disputeId: dispute.disputeId };
  }

  // The refund already owed comes off by the bank's 3,000 whether the seat
  // was released before or the figure's verdict ends it.
  const SEATS = [
    ["a released seat", releasedSeat, 300_000],
    ["a retained seat", retainedSeat, 300_000],
  ] as const;

  it("a confirmed seat already owing 6,000 that loses 3,000: one 3,000 refund, one release, the deduction applied once under a replayed verdict", async () => {
    const seat = await retainedSeat();

    await handleDisputeUpdated(seat.disputeId, "lost", null, null, 300_000);
    await handleDisputeUpdated(seat.disputeId, "lost", null, null, 300_000);
    expect((await markerOf(seat.paymentId)).refundOwedPaise).toBe(300_000);
    await retryAutoRefunds({ limit: 50 });
    await retryAutoRefunds({ limit: 50 });

    expect(await refundsOf(seat.paymentId)).toEqual([300_000]);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
    // The session refund already owed is part of the seat's undelivered share: nothing more is raised for a person.
    expect(
      await prisma.systemEvent.count({
        where: {
          correlationId: {
            startsWith: `${OWED_ALREADY_HELD_PREFIX}${seat.paymentId}:`,
          },
        },
      }),
    ).toBe(0);
    const participant = await prisma.appointmentParticipant.findFirstOrThrow({
      where: { paymentId: seat.paymentId },
      select: { id: true, status: true },
    });
    expect(participant.status).toBe("CANCELLED");
    expect(
      await prisma.bookingStatusHistory.count({
        where: {
          entity: "SEAT",
          entityId: participant.id,
          reason: "payment_dispute_lost",
        },
      }),
    ).toBe(1);
  });

  it.each(SEATS)(
    "%s: the 3,000 figure lands before the drive's clear, and exactly one refund follows",
    async (_label, seed, refunded) => {
      const seat = await seed();
      closeDuringDrive(seat.disputeId, 300_000);

      await drive(seat.paymentId);
      await retryAutoRefunds({ limit: 50 });
      await retryAutoRefunds({ limit: 50 });

      expect(await refundsOf(seat.paymentId)).toEqual([refunded]);
      expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
    },
  );

  it.each(SEATS)(
    "%s: the figure is still unknown when the door refuses, so the 6,000 waits whole until 3,000 arrives",
    async (_label, seed, refunded) => {
      const seat = await seed();
      closeDuringDrive(seat.disputeId, null);

      await drive(seat.paymentId);
      await retryAutoRefunds({ limit: 50 });
      expect(await refundsOf(seat.paymentId)).toEqual([]);
      expect((await markerOf(seat.paymentId)).refundOwedPaise).toBe(OWED);

      await handleDisputeUpdated(seat.disputeId, "closed", null, null, 300_000);
      await retryAutoRefunds({ limit: 50 });
      await retryAutoRefunds({ limit: 50 });

      expect(await refundsOf(seat.paymentId)).toEqual([refunded]);
      expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
    },
  );
});

describe("a verdict with no figure, then the seat ends: an 8,000-rupee seat, 2 of 8 delivered, 3,000 taken", () => {
  const OWNER = { price: 800_000, sessions: 8, delivered: 2 };
  const TAKEN = 300_000;
  const STATUSES = [["lost"], ["closed"]] as const;

  /** A class with one paid seat under a dispute. */
  async function disputedSeat() {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, OWNER);
    const seat = await seatClassBuyer(cls, OWNER);
    const dispute = await openDispute(seat.paymentId, OWNER.price);
    return { host, cls, seat, disputeId: dispute.disputeId };
  }

  /** The figure delivered twice, then two sweeps past the grace. */
  async function figureArrives(
    status: string,
    disputeId: string,
    paymentId: string,
  ) {
    await handleDisputeUpdated(disputeId, status, null, null, TAKEN);
    await handleDisputeUpdated(disputeId, status, null, null, TAKEN);
    await pastGrace(paymentId);
    await retryAutoRefunds({ limit: 50 });
    await retryAutoRefunds({ limit: 50 });
  }

  it.each(STATUSES)(
    "%s, then the host cancels the class: the 6,000 waits whole and 3,000 is refunded once",
    async (status) => {
      const { host, cls, seat, disputeId } = await disputedSeat();
      await handleDisputeUpdated(disputeId, status, null, null, null);

      expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);
      expect((await markerOf(seat.paymentId)).refundOwedPaise).toBe(600_000);

      await figureArrives(status, disputeId, seat.paymentId);

      expect(await refundsOf(seat.paymentId)).toEqual([600_000 - TAKEN]);
      expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
    },
  );

  it.each(STATUSES)(
    "%s, then the learner leaves: the leave's refund waits whole and comes off by 3,000 once",
    async (status) => {
      const { cls, seat, disputeId } = await disputedSeat();
      const quote = await quoteSeatLeave("class", cls.classId, seat.userId);
      if (!quote.seated) throw new Error("the learner holds no seat");
      expect(quote.estimatedRefundPaise).toBeGreaterThan(TAKEN);
      await handleDisputeUpdated(disputeId, status, null, null, null);

      await leaveEventSeat({
        kind: "class",
        eventId: cls.classId,
        userId: seat.userId,
        actorUserId: seat.userId,
        isSelfLeave: true,
      });
      expect((await markerOf(seat.paymentId)).refundOwedPaise).toBe(
        quote.estimatedRefundPaise,
      );

      await figureArrives(status, disputeId, seat.paymentId);

      expect(await refundsOf(seat.paymentId)).toEqual([
        quote.estimatedRefundPaise - TAKEN,
      ]);
      expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
    },
  );
});

describe("a lost verdict on a live seat that already owes another refund: an 8,000-rupee seat, 2 of 8 delivered", () => {
  const OWNER = { price: 800_000, sessions: 8, delivered: 2 };
  const TAKEN = 300_000;
  const INCIDENT_OWED = 200_000;

  /** A live seat under a dispute, owing 2,000 (or `incidentPaise`) under an incident's key for its voided delivered sessions. */
  async function seatOwingIncident(incidentPaise = INCIDENT_OWED) {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, OWNER);
    const seat = await seatClassBuyer(cls, OWNER);
    const dispute = await openDispute(seat.paymentId, OWNER.price);
    const incidentKey = incidentRefundKey(
      "inc-dbtier",
      cls.occurrenceIds[0],
      seat.userId,
    );
    await prisma.payment.update({
      where: { id: seat.paymentId },
      data: {
        refundOwedKey: incidentKey,
        refundOwedPaise: incidentPaise,
        refundOwedReason: "platform incident: delivered sessions voided",
        refundOwedAt: new Date(Date.now() - 20 * 60_000),
      },
    });
    return {
      host,
      cls,
      paymentId: seat.paymentId,
      disputeId: dispute.disputeId,
      incidentKey,
      disputeKey: disputeLostRefundKey(dispute.id, seat.paymentId),
    };
  }

  /** Every sweep a settled payment needs: the first owed refund, then the one recorded behind it. */
  const sweepUntilSettled = async (paymentId: string) => {
    for (let i = 0; i < 3; i += 1) {
      await pastGrace(paymentId);
      await retryAutoRefunds({ limit: 50 });
    }
  };

  /** Moves a seat's session `daysAgo` into the past, voids it as an outage a day later, and settles it twice. */
  const voidAndSettle = async (occurrenceId: string, daysAgo: number) => {
    const startsAt = new Date(Date.now() - daysAgo * 86_400_000);
    const voidedAt = new Date(startsAt.getTime() + 86_400_000);
    await prisma.appointmentOccurrence.update({
      where: { id: occurrenceId },
      data: {
        startsAt,
        endsAt: new Date(startsAt.getTime() + 60 * 60_000),
        completionStatus: "VOIDED",
        outcome: "PLATFORM_OUTAGE",
        outcomeAt: voidedAt,
        voidedAt,
      },
    });
    await settleCancelledSessionForOne(occurrenceId);
    await settleCancelledSessionForOne(occurrenceId);
  };

  /** Voids a seat's session as an outage and leaves its unit owed through the session's key, as a refund that could not be driven yet leaves it. */
  const voidOwed = async (
    occurrenceId: string,
    paymentId: string,
    daysAgo = 16,
  ) => {
    const startsAt = new Date(Date.now() - daysAgo * 86_400_000);
    const voidedAt = new Date(startsAt.getTime() + 86_400_000);
    await prisma.appointmentOccurrence.update({
      where: { id: occurrenceId },
      data: {
        startsAt,
        endsAt: new Date(startsAt.getTime() + 60 * 60_000),
        completionStatus: "VOIDED",
        outcome: "PLATFORM_OUTAGE",
        outcomeAt: voidedAt,
        voidedAt,
      },
    });
    await prisma.$transaction((tx) =>
      stampOwedOrHeld(tx, {
        paymentId,
        amountPaise: 100_000,
        key: occurrenceRefundKey(occurrenceId, paymentId),
        reason: "session voided by a platform outage",
      }),
    );
  };

  /** The hand-refund presets the needs-human list offers on the payment. */
  const offeredOn = async (paymentId: string) =>
    (await readOwedAlreadyHeld())
      .filter((row) => row.paymentId === paymentId && row.amountPaise !== null)
      .map((row) => row.amountPaise);

  /** The operator's refund door: a hand refund within the balance that settles any owed marker first, in one transaction. */
  const operatorRefunds = (paymentId: string, handPaise: number) =>
    prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findUniqueOrThrow({
        where: { id: paymentId },
        select: { amount: true, ...REFUNDABLE_BALANCE_SELECT },
      });
      const balance = refundableBalancePaise(Number(payment.amount), payment);
      if (handPaise > balance) throw new Error("more than the balance");
      const settled = await settleOwedByHand(tx, paymentId, {
        kind: "amount",
        handPaise,
        refundableBeforePaise: balance,
      });
      await tx.refund.create({
        data: {
          paymentId,
          amountPaise: BigInt(handPaise),
          status: "SUCCEEDED",
          cascadedAt: new Date(),
          refundId: `rfnd_hand_${randomUUID()}`,
          dedupeKey: `admin-refund:ops:${paymentId}:${randomUUID()}`,
          paymentGateway: "RAZORPAY",
          metadata: settled ? { settledOwed: settled } : {},
        },
      });
    });

  /** The gateway retries every keyed refund, any verdict is redelivered, the sweep runs again, and an operator issues every preset offered. */
  const retryEverything = async (paymentId: string, disputeId?: string) => {
    const sent = await prisma.refund.findMany({
      where: { paymentId, dedupeKey: { not: null } },
      select: { dedupeKey: true, amountPaise: true },
    });
    for (const r of sent) {
      await refundOnRows({
        paymentId,
        amountPaise: Number(r.amountPaise),
        dedupeKey: r.dedupeKey ?? undefined,
      });
    }
    if (disputeId) {
      await handleDisputeUpdated(disputeId, "lost", null, null, TAKEN);
    }
    await sweepUntilSettled(paymentId);
    for (const preset of await offeredOn(paymentId)) {
      if (preset) await operatorRefunds(paymentId, preset);
    }
  };

  /** The host's unpaid earning on the payment, so a held top-up places its hold. */
  const hostEarning = (
    host: { consultantProfileId: string },
    paymentId: string,
  ) =>
    prisma.consultantEarnings.create({
      data: {
        consultantProfileId: host.consultantProfileId,
        paymentId,
        grossAmount: BigInt(OWNER.price),
        platformFeePaise: BigInt(160_000),
        consultantSharePaise: BigInt(640_000),
        cycleOrdinal: 0,
        status: "PENDING",
        holdUntil: null,
      },
    });

  const activeHoldCount = (sourceRef: string) =>
    prisma.earningsHold.count({ where: { sourceRef, releasedAt: null } });

  /** A moderation ban on the seat's learner, through the real door; the ban reads the profile ids off the user row. */
  const banSeatHolder = async (paymentId: string) => {
    const { userId } = await prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { userId: true },
    });
    const consultant = await prisma.consultantProfile.findFirst({
      where: { userId },
      select: { id: true },
    });
    const consultee = await prisma.consulteeProfile.findFirst({
      where: { userId },
      select: { id: true },
    });
    await prisma.user.update({
      where: { id: userId },
      data: {
        consultantProfileId: consultant?.id ?? null,
        consulteeProfileId: consultee?.id ?? null,
      },
    });
    const admin = await seedHost();
    return cancelFutureEngagementsForUser(userId, {
      initiatedByUserId: admin.userId,
    });
  };

  it("2,000 owed for the incident, 6,000 undelivered, 3,000 taken: 2,000 under the incident's key and 3,000 under the dispute's, however often the verdict is replayed", async () => {
    const seat = await seatOwingIncident();

    await handleDisputeUpdated(seat.disputeId, "lost", null, null, TAKEN);
    await handleDisputeUpdated(seat.disputeId, "lost", null, null, TAKEN);
    expect(await markerOf(seat.paymentId)).toMatchObject({
      refundOwedKey: seat.incidentKey,
      refundOwedPaise: INCIDENT_OWED,
    });
    // The person's row names the automatic refund and offers no hand refund that would merge the two.
    const rows = (await readOwedAlreadyHeld()).filter(
      (row) => row.paymentId === seat.paymentId,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].amountPaise).toBeNull();
    expect(rows[0].message).toContain("refunded automatically");
    await sweepUntilSettled(seat.paymentId);
    await handleDisputeUpdated(seat.disputeId, "lost", null, null, TAKEN);
    await sweepUntilSettled(seat.paymentId);

    expect(await keyedRefundsOf(seat.paymentId)).toEqual([
      [seat.disputeKey, 600_000 - TAKEN],
      [seat.incidentKey, INCIDENT_OWED],
    ]);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
  });

  it("the dispute's 3,000 is driven first, then the incident's 2,000 is stamped and driven: each under its own key, and the verdict's replay adds nothing", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, OWNER);
    const seat = await seatClassBuyer(cls, OWNER);
    const dispute = await openDispute(seat.paymentId, OWNER.price);
    const disputeKey = disputeLostRefundKey(dispute.id, seat.paymentId);
    const incidentKey = incidentRefundKey(
      "inc-dbtier",
      cls.occurrenceIds[0],
      seat.userId,
    );

    await handleDisputeUpdated(dispute.disputeId, "lost", null, null, TAKEN);
    await sweepUntilSettled(seat.paymentId);
    expect(await keyedRefundsOf(seat.paymentId)).toEqual([
      [disputeKey, 600_000 - TAKEN],
    ]);
    // The incident's unit is sized as its door sizes it, on what the dispute's refund left.
    const left = await prisma.payment.findUniqueOrThrow({
      where: { id: seat.paymentId },
      select: { amount: true, ...REFUNDABLE_BALANCE_SELECT },
    });
    const room = owedBalancePaise(Number(left.amount), left);
    expect(room).toBe(INCIDENT_OWED);
    await prisma.$transaction((tx) =>
      stampRefundOwed(tx, {
        paymentId: seat.paymentId,
        amountPaise: Math.min(INCIDENT_OWED, room),
        key: incidentKey,
        reason: "platform incident: delivered sessions voided",
      }),
    );
    await handleDisputeUpdated(dispute.disputeId, "lost", null, null, TAKEN);
    await sweepUntilSettled(seat.paymentId);

    expect(await keyedRefundsOf(seat.paymentId)).toEqual([
      [disputeKey, 600_000 - TAKEN],
      [incidentKey, INCIDENT_OWED],
    ]);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
  });

  it("7,000 taken, more than the 6,000 undelivered: no dispute refund, and the incident's refund is the 1,000 the bank left", async () => {
    const seat = await seatOwingIncident();

    await handleDisputeUpdated(seat.disputeId, "lost", null, null, 700_000);
    await handleDisputeUpdated(seat.disputeId, "lost", null, null, 700_000);
    expect(await markerOf(seat.paymentId)).toMatchObject({
      refundOwedKey: seat.incidentKey,
      refundOwedPaise: INCIDENT_OWED,
    });
    await sweepUntilSettled(seat.paymentId);

    expect(await keyedRefundsOf(seat.paymentId)).toEqual([
      [seat.incidentKey, 100_000],
    ]);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
    expect(
      await prisma.systemEvent.count({
        where: {
          correlationId: {
            startsWith: `${OWED_ALREADY_HELD_PREFIX}${seat.paymentId}:`,
          },
        },
      }),
    ).toBe(0);
  });

  it("closed with 0 taken: the seat is kept, the incident's 2,000 is refunded under its key and nothing under the dispute's", async () => {
    const seat = await seatOwingIncident();

    await handleDisputeUpdated(seat.disputeId, "closed", null, null, 0);
    await handleDisputeUpdated(seat.disputeId, "closed", null, null, 0);
    await sweepUntilSettled(seat.paymentId);

    expect(await keyedRefundsOf(seat.paymentId)).toEqual([
      [seat.incidentKey, INCIDENT_OWED],
    ]);
    const participant = await prisma.appointmentParticipant.findFirstOrThrow({
      where: { paymentId: seat.paymentId },
      select: { status: true },
    });
    expect(participant.status).not.toBe("CANCELLED");
  });

  it("an operator's hand refund of the incident fails at the gateway and is given back under its restored key: still 2,000 for the incident and 3,000 under the dispute's key", async () => {
    const seat = await seatOwingIncident();
    await handleDisputeUpdated(seat.disputeId, "lost", null, null, TAKEN);

    // The operator's refund door: the hand refund settles the incident's marker in its own transaction.
    const hand = await prisma.$transaction(async (tx) => {
      const settled = await settleOwedByHand(tx, seat.paymentId, {
        kind: "amount",
        handPaise: INCIDENT_OWED,
        refundableBeforePaise: 800_000 - TAKEN,
      });
      return tx.refund.create({
        data: {
          paymentId: seat.paymentId,
          amountPaise: BigInt(INCIDENT_OWED),
          status: "PENDING",
          refundId: `rfnd_hand_${randomUUID()}`,
          dedupeKey: `admin-refund:ops:${seat.paymentId}:${randomUUID()}`,
          paymentGateway: "RAZORPAY",
          metadata: { settledOwed: settled },
        },
      });
    });
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
    await failRefund(hand.id, (tx) =>
      tx.refund.updateMany({
        where: { id: hand.id, status: "PENDING" },
        data: { status: "FAILED", failedAt: new Date() },
      }),
    );
    const restoredKey = `${seat.incidentKey}:restored:${hand.id}`;
    expect(await markerOf(seat.paymentId)).toMatchObject({
      refundOwedKey: restoredKey,
      refundOwedPaise: INCIDENT_OWED,
    });
    // The restored marker's grace has passed.
    await prisma.payment.update({
      where: { id: seat.paymentId },
      data: { refundOwedNextAt: null },
    });
    await sweepUntilSettled(seat.paymentId);

    expect(await keyedRefundsOf(seat.paymentId)).toEqual([
      [seat.disputeKey, 600_000 - TAKEN],
      [restoredKey, INCIDENT_OWED],
    ]);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
  });

  it("a voided session's unit held behind the incident while the figure was awaited: the dispute's share includes it, so it is settled there with its hold released, and the learner ends with 7,000", async () => {
    // One delivered session voided by the incident, so 1,000 stays refundable at the end.
    const seat = await seatOwingIncident(100_000);
    await hostEarning(seat.host, seat.paymentId);
    await handleDisputeUpdated(seat.disputeId, "lost", null, null, null);
    const voided = seat.cls.occurrenceIds[OWNER.delivered];
    await voidAndSettle(voided, 16);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBe(
      seat.incidentKey,
    );
    const heldRef = `${OWED_ALREADY_HELD_PREFIX}${seat.paymentId}:${occurrenceRefundKey(voided, seat.paymentId)}`;
    expect(await activeHoldCount(heldRef)).toBe(1);

    await handleDisputeUpdated(seat.disputeId, "lost", null, null, TAKEN);
    expect(await activeHoldCount(heldRef)).toBe(0);
    await sweepUntilSettled(seat.paymentId);

    expect(await keyedRefundsOf(seat.paymentId)).toEqual([
      [seat.disputeKey, 600_000 - TAKEN],
      [seat.incidentKey, 100_000],
    ]);
    const shareRows = (await readOwedAlreadyHeld()).filter(
      (row) =>
        row.paymentId === seat.paymentId &&
        row.message.includes("refunded automatically"),
    );
    expect(shareRows).toEqual([]);
    // The voided session is one of the 6,000 undelivered inside the dispute's 3,000: no second refund is offered for it.
    expect(await offeredOn(seat.paymentId)).toEqual([]);
    await retryEverything(seat.paymentId, seat.disputeId);
    expect(await keyedRefundsOf(seat.paymentId)).toEqual([
      [seat.disputeKey, 600_000 - TAKEN],
      [seat.incidentKey, 100_000],
    ]);
    // 4,000 from us and 3,000 from the bank: 7,000 back, 1,000 kept for the one delivered session the incident left.
    expect((await refundedPaise(seat.paymentId)) + TAKEN).toBe(700_000);
  });

  it("a ban releases the seat while the figure is awaited, with a voided session's unit held behind the incident: the unit is settled inside the ban's share, the figure comes off that share once, and the learner ends with 7,000", async () => {
    // One delivered session voided by the incident, so 1,000 stays refundable at the end.
    const seat = await seatOwingIncident(100_000);
    await hostEarning(seat.host, seat.paymentId);
    await handleDisputeUpdated(seat.disputeId, "lost", null, null, null);
    await voidAndSettle(seat.cls.occurrenceIds[OWNER.delivered], 16);

    // The ban's share is the 6,000 undelivered, the voided session included, recorded behind the incident's marker.
    const summary = await banSeatHolder(seat.paymentId);
    expect(summary.failures).toEqual([]);
    expect(summary.attendeeRemovals).toBe(1);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBe(
      seat.incidentKey,
    );
    // Nothing can be refunded by hand before the bank's figure.
    expect(await offeredOn(seat.paymentId)).toEqual([]);

    await handleDisputeUpdated(seat.disputeId, "lost", null, null, TAKEN);
    await sweepUntilSettled(seat.paymentId);

    // The incident is refunded on its own; the share is offered once, net of the bank's 3,000, and nothing for the session.
    expect(await keyedRefundsOf(seat.paymentId)).toEqual([
      [seat.incidentKey, 100_000],
    ]);
    expect(await offeredOn(seat.paymentId)).toEqual([600_000 - TAKEN]);

    // The gateway's retries, the redelivered verdict, the sweep and the operator's door, twice over.
    await retryEverything(seat.paymentId, seat.disputeId);
    expect(await offeredOn(seat.paymentId)).toEqual([]);
    await retryEverything(seat.paymentId, seat.disputeId);

    expect((await refundsOf(seat.paymentId)).sort((a, b) => a - b)).toEqual([
      100_000,
      600_000 - TAKEN,
    ]);
    // 4,000 from us and 3,000 from the bank: 7,000 back, 1,000 kept for the one delivered session the incident left.
    expect((await refundedPaise(seat.paymentId)) + TAKEN).toBe(700_000);
  });

  it("a ban releases the seat while the dispute is still open, with a voided session's unit held behind the incident: the bank's figure comes off the ban's share once, and the learner ends with 7,000", async () => {
    // One delivered session voided by the incident, so 1,000 stays refundable at the end.
    const seat = await seatOwingIncident(100_000);
    await hostEarning(seat.host, seat.paymentId);
    const voided = seat.cls.occurrenceIds[OWNER.delivered];
    await voidOwed(voided, seat.paymentId);
    const heldRef = `${OWED_ALREADY_HELD_PREFIX}${seat.paymentId}:${occurrenceRefundKey(voided, seat.paymentId)}`;
    expect(await activeHoldCount(heldRef)).toBe(1);

    const summary = await banSeatHolder(seat.paymentId);
    expect(summary.failures).toEqual([]);
    expect(summary.attendeeRemovals).toBe(1);

    await handleDisputeUpdated(seat.disputeId, "lost", null, null, TAKEN);
    await sweepUntilSettled(seat.paymentId);

    expect(await keyedRefundsOf(seat.paymentId)).toEqual([
      [seat.incidentKey, 100_000],
    ]);
    // The ban's share less the bank's 3,000, and nothing for the session, which the share counts.
    expect(await offeredOn(seat.paymentId)).toEqual([600_000 - TAKEN]);
    await retryEverything(seat.paymentId, seat.disputeId);
    expect(await offeredOn(seat.paymentId)).toEqual([]);
    await retryEverything(seat.paymentId, seat.disputeId);

    expect((await refundsOf(seat.paymentId)).sort((a, b) => a - b)).toEqual([
      100_000,
      600_000 - TAKEN,
    ]);
    // 4,000 from us and 3,000 from the bank: 7,000 back, 1,000 kept for the one delivered session the incident left.
    expect((await refundedPaise(seat.paymentId)) + TAKEN).toBe(700_000);
  });

  it("no dispute: a voided session's 1,000 is owed and waiting when a ban releases the seat: 1,000 under the session's key and 5,000 for the ban's share, 6,000 in all", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, OWNER);
    const seat = await seatClassBuyer(cls, OWNER);
    await hostEarning(host, seat.paymentId);
    const voided = cls.occurrenceIds[OWNER.delivered];
    await voidOwed(voided, seat.paymentId);
    const sessionKey = occurrenceRefundKey(voided, seat.paymentId);
    expect(await markerOf(seat.paymentId)).toMatchObject({
      refundOwedKey: sessionKey,
      refundOwedPaise: 100_000,
    });

    const summary = await banSeatHolder(seat.paymentId);
    expect(summary.failures).toEqual([]);
    expect(summary.attendeeRemovals).toBe(1);
    await sweepUntilSettled(seat.paymentId);

    expect(await keyedRefundsOf(seat.paymentId)).toEqual([
      [sessionKey, 100_000],
    ]);
    // The 6,000 undelivered counts the voided session, which its own key already returns.
    expect(await offeredOn(seat.paymentId)).toEqual([500_000]);
    await retryEverything(seat.paymentId);
    expect(await offeredOn(seat.paymentId)).toEqual([]);
    await retryEverything(seat.paymentId);

    expect((await refundsOf(seat.paymentId)).sort((a, b) => a - b)).toEqual([
      100_000, 500_000,
    ]);
    // 6,000 back for the six undelivered sessions, 2,000 kept for the two delivered.
    expect(await refundedPaise(seat.paymentId)).toBe(600_000);
  });

  it("no dispute: the session's 1,000 is paid by a hand refund that settled its marker before the ban: the ban's share is 5,000, 6,000 in all", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, OWNER);
    const seat = await seatClassBuyer(cls, OWNER);
    await hostEarning(host, seat.paymentId);
    await voidOwed(cls.occurrenceIds[OWNER.delivered], seat.paymentId);
    await operatorRefunds(seat.paymentId, 100_000);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();

    const summary = await banSeatHolder(seat.paymentId);
    expect(summary.failures).toEqual([]);
    await retryEverything(seat.paymentId);
    await retryEverything(seat.paymentId);

    expect((await refundsOf(seat.paymentId)).sort((a, b) => a - b)).toEqual([
      100_000, 500_000,
    ]);
  });

  it("no dispute: the sweep drives a voided session's owed 1,000 while a released seat's share is being read: the session counts once, the share is 5,000", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, OWNER);
    const seat = await seatClassBuyer(cls, OWNER);
    const voided = cls.occurrenceIds[OWNER.delivered];
    await voidOwed(voided, seat.paymentId);
    await pastGrace(seat.paymentId);
    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: seat.paymentId },
      select: {
        id: true,
        amount: true,
        paymentIntent: true,
        createdAt: true,
        ...REFUNDABLE_BALANCE_SELECT,
      },
    });
    let atMarker!: () => void;
    const markerRead = new Promise<void>((resolve) => (atMarker = resolve));
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => (resume = resolve));

    // The share's own transaction, paused just before it reads the payment's owed marker.
    const share = prisma.$transaction(
      (tx) => {
        let paused = false;
        const payments = new Proxy(tx.payment, {
          get(target, name) {
            const real = Reflect.get(target, name);
            if (name !== "findUnique" || typeof real !== "function")
              return real;
            return async (args: { select?: { refundOwedKey?: boolean } }) => {
              if (!paused && args.select?.refundOwedKey) {
                paused = true;
                atMarker();
                await resumed;
              }
              return real.call(target, args);
            };
          },
        });
        const pausing = new Proxy(tx, {
          get(target, name) {
            if (name === "payment") return payments;
            const real = Reflect.get(target, name);
            return typeof real === "function" ? real.bind(target) : real;
          },
        });
        return releasedSeatOwedTx(pausing, {
          appointmentId: cls.appointmentId,
          userId: seat.userId,
          payment,
          releasedAt: new Date(),
          cause: "moderation",
        });
      },
      { timeout: 30_000 },
    );
    await markerRead;
    const sweep = retryAutoRefunds({ limit: 50 });
    await Promise.race([
      sweep,
      new Promise((resolve) => setTimeout(resolve, 3_000)),
    ]);
    resume();

    await expect(share).resolves.toEqual({ amountPaise: 500_000 });
    await sweep;
    expect(await keyedRefundsOf(seat.paymentId)).toEqual([
      [occurrenceRefundKey(voided, seat.paymentId), 100_000],
    ]);
  });

  it("no dispute: two voided sessions' 2,000, one owed and one held behind it, paid by the operator's offered hand refund before the ban: the ban's share is 4,000, 6,000 in all", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, OWNER);
    const seat = await seatClassBuyer(cls, OWNER);
    await hostEarning(host, seat.paymentId);
    await voidOwed(cls.occurrenceIds[OWNER.delivered], seat.paymentId);
    await voidOwed(cls.occurrenceIds[OWNER.delivered + 1], seat.paymentId, 15);
    expect(await offeredOn(seat.paymentId)).toEqual([200_000]);
    await operatorRefunds(seat.paymentId, 200_000);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
    expect(await offeredOn(seat.paymentId)).toEqual([]);

    const summary = await banSeatHolder(seat.paymentId);
    expect(summary.failures).toEqual([]);
    await retryEverything(seat.paymentId);
    await retryEverything(seat.paymentId);

    expect((await refundsOf(seat.paymentId)).sort((a, b) => a - b)).toEqual([
      200_000, 400_000,
    ]);
    expect(await refundedPaise(seat.paymentId)).toBe(600_000);
  });

  it("no dispute: the session's 1,000 is settled by a hand refund that fails and is given back under its restored key before the ban: still 1,000 for the session and 5,000 for the ban's share", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, OWNER);
    const seat = await seatClassBuyer(cls, OWNER);
    await hostEarning(host, seat.paymentId);
    const voided = cls.occurrenceIds[OWNER.delivered];
    await voidOwed(voided, seat.paymentId);
    const hand = await prisma.$transaction(async (tx) => {
      const settled = await settleOwedByHand(tx, seat.paymentId, {
        kind: "amount",
        handPaise: 100_000,
        refundableBeforePaise: OWNER.price,
      });
      return tx.refund.create({
        data: {
          paymentId: seat.paymentId,
          amountPaise: BigInt(100_000),
          status: "PENDING",
          refundId: `rfnd_hand_${randomUUID()}`,
          dedupeKey: `admin-refund:ops:${seat.paymentId}:${randomUUID()}`,
          paymentGateway: "RAZORPAY",
          metadata: { settledOwed: settled },
        },
      });
    });
    await failRefund(hand.id, (tx) =>
      tx.refund.updateMany({
        where: { id: hand.id, status: "PENDING" },
        data: { status: "FAILED", failedAt: new Date() },
      }),
    );
    const restoredKey = `${occurrenceRefundKey(voided, seat.paymentId)}:restored:${hand.id}`;
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBe(restoredKey);
    await prisma.payment.update({
      where: { id: seat.paymentId },
      data: { refundOwedNextAt: null },
    });

    const summary = await banSeatHolder(seat.paymentId);
    expect(summary.failures).toEqual([]);
    await sweepUntilSettled(seat.paymentId);

    expect(await keyedRefundsOf(seat.paymentId)).toEqual([
      [restoredKey, 100_000],
    ]);
    expect(await offeredOn(seat.paymentId)).toEqual([500_000]);
    await retryEverything(seat.paymentId);
    await retryEverything(seat.paymentId);
    expect(await refundedPaise(seat.paymentId)).toBe(600_000);
  });

  it("the session voided after the figure ended the seat: no refund or top-up for it, and the learner still ends with 7,000", async () => {
    const seat = await seatOwingIncident(100_000);
    await handleDisputeUpdated(seat.disputeId, "lost", null, null, TAKEN);
    await voidAndSettle(seat.cls.occurrenceIds[OWNER.delivered], 16);
    await sweepUntilSettled(seat.paymentId);

    expect(await keyedRefundsOf(seat.paymentId)).toEqual([
      [seat.disputeKey, 600_000 - TAKEN],
      [seat.incidentKey, 100_000],
    ]);
    expect(await offeredOn(seat.paymentId)).toEqual([]);
    await retryEverything(seat.paymentId, seat.disputeId);
    expect((await refundedPaise(seat.paymentId)) + TAKEN).toBe(700_000);
  });

  it("a voided session's unit held behind another session's owed unit, which the figure nets away: the share is stamped, the held unit is settled inside it and its hold released in the verdict's transaction", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, OWNER);
    const seat = await seatClassBuyer(cls, OWNER);
    await hostEarning(host, seat.paymentId);
    const dispute = await openDispute(seat.paymentId, OWNER.price);
    const disputeKey = disputeLostRefundKey(dispute.id, seat.paymentId);
    await handleDisputeUpdated(dispute.disputeId, "lost", null, null, null);
    await voidAndSettle(cls.occurrenceIds[OWNER.delivered], 16);
    const heldUnit = cls.occurrenceIds[OWNER.delivered + 1];
    await voidAndSettle(heldUnit, 18);
    const heldRef = `${OWED_ALREADY_HELD_PREFIX}${seat.paymentId}:${occurrenceRefundKey(heldUnit, seat.paymentId)}`;
    expect(await activeHoldCount(heldRef)).toBe(1);

    await handleDisputeUpdated(dispute.disputeId, "lost", null, null, TAKEN);

    // The 6,000 undelivered counts both voided sessions; the bank's 3,000 comes off it once.
    expect(await markerOf(seat.paymentId)).toMatchObject({
      refundOwedKey: disputeKey,
      refundOwedPaise: 600_000 - TAKEN,
    });
    expect(await offeredOn(seat.paymentId)).toEqual([]);
    expect(await activeHoldCount(heldRef)).toBe(0);
    await sweepUntilSettled(seat.paymentId);
    await retryEverything(seat.paymentId, dispute.disputeId);

    expect(await keyedRefundsOf(seat.paymentId)).toEqual([
      [disputeKey, 600_000 - TAKEN],
    ]);
    // 3,000 from us and 3,000 from the bank: 6,000 back, 2,000 kept for the two delivered sessions.
    expect((await refundedPaise(seat.paymentId)) + TAKEN).toBe(600_000);
  });

  /** Drives the payment's owed marker once, outside the sweep. */
  const driveMarker = async (paymentId: string) => {
    const row = await prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: REFUND_OWED_SELECT,
    });
    const marker = markerFromRow(row);
    if (!marker) throw new Error("the payment owes nothing");
    return driveRefundOwed(marker);
  };

  it("the share already paid by a refund outside it: the sweep has no follow-up work and stamps nothing", async () => {
    const seat = await seatOwingIncident();
    await handleDisputeUpdated(seat.disputeId, "lost", null, null, TAKEN);
    await prisma.refund.create({
      data: {
        paymentId: seat.paymentId,
        amountPaise: BigInt(600_000 - TAKEN),
        status: "SUCCEEDED",
        refundId: `rfnd_hand_${randomUUID()}`,
        dedupeKey: `admin-refund:ops:${seat.paymentId}:${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });
    await driveMarker(seat.paymentId);

    expect(await hasDisputeShareToStamp(prisma, new Date())).toBe(false);
    await sweepUntilSettled(seat.paymentId);
    expect(
      (await keyedRefundsOf(seat.paymentId)).map(([key]) => key),
    ).not.toContain(seat.disputeKey);
  });

  it("the follow-up stops at the run's deadline, and a share recorded beyond its window is offered to a person by hand", async () => {
    const seat = await seatOwingIncident();
    // The host's unpaid earning, so the top-up's hold keeps its row listed at any age.
    await prisma.consultantEarnings.create({
      data: {
        consultantProfileId: seat.host.consultantProfileId,
        paymentId: seat.paymentId,
        grossAmount: BigInt(OWNER.price),
        platformFeePaise: BigInt(160_000),
        consultantSharePaise: BigInt(640_000),
        cycleOrdinal: 0,
        status: "PENDING",
        holdUntil: null,
      },
    });
    await handleDisputeUpdated(seat.disputeId, "lost", null, null, TAKEN);
    await driveMarker(seat.paymentId);

    expect(await stampDisputeSharesAfterIncidents(new Date(), () => true)).toBe(
      0,
    );
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();

    const recorded = `${OWED_ALREADY_HELD_PREFIX}${seat.paymentId}:${seat.disputeKey}`;
    await prisma.systemEvent.updateMany({
      where: { correlationId: recorded },
      data: { createdAt: new Date(Date.now() - 181 * 86_400_000) },
    });
    expect(
      await stampDisputeSharesAfterIncidents(new Date(), () => false),
    ).toBe(0);
    const row = (await readOwedAlreadyHeld()).find(
      (r) => r.holdRef === recorded,
    );
    expect(row?.amountPaise).toBe(600_000 - TAKEN);
    expect(row?.message).not.toContain("refunded automatically");
  });

  it("the incident's 2,000 already paid, 6,000 undelivered, 3,000 taken: 3,000 more is refunded once, the same 5,000 in all", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, OWNER);
    const seat = await seatClassBuyer(cls, OWNER);
    await prisma.payment.update({
      where: { id: seat.paymentId },
      data: {
        refundOwedKey: incidentRefundKey(
          "inc-dbtier",
          cls.occurrenceIds[0],
          seat.userId,
        ),
        refundOwedPaise: 200_000,
        refundOwedReason: "platform incident: delivered sessions voided",
        refundOwedAt: new Date(Date.now() - 20 * 60_000),
      },
    });
    await retryAutoRefunds({ limit: 50 });
    expect(await refundsOf(seat.paymentId)).toEqual([200_000]);
    const dispute = await openDispute(seat.paymentId, OWNER.price);

    await handleDisputeUpdated(dispute.disputeId, "lost", null, null, TAKEN);
    await handleDisputeUpdated(dispute.disputeId, "lost", null, null, TAKEN);
    await pastGrace(seat.paymentId);
    await retryAutoRefunds({ limit: 50 });
    await retryAutoRefunds({ limit: 50 });

    expect((await refundsOf(seat.paymentId)).sort((a, b) => a - b)).toEqual([
      200_000, 300_000,
    ]);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
  });
});

describe("a class session voided while the payment's dispute waits for its figure: an 8,000-rupee seat, 2 of 8 delivered, 1,000 a session", () => {
  const OWNER = { price: 800_000, sessions: 8, delivered: 2 };
  const DAY_MS = 86_400_000;

  /** The dispute decided `status` with no figure, then the seat's third session voided by an outage and settled. */
  async function voidedWhileWaiting(status: string) {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, OWNER);
    const seat = await seatClassBuyer(cls, OWNER);
    const dispute = await openDispute(seat.paymentId, OWNER.price);
    await handleDisputeUpdated(dispute.disputeId, status, null, null, null);
    const startsAt = new Date(Date.now() - 16 * DAY_MS);
    const voidedAt = new Date(Date.now() - 15 * DAY_MS);
    const occurrenceId = cls.occurrenceIds[OWNER.delivered];
    await prisma.appointmentOccurrence.update({
      where: { id: occurrenceId },
      data: {
        startsAt,
        endsAt: new Date(startsAt.getTime() + 60 * 60_000),
        completionStatus: "VOIDED",
        outcome: "PLATFORM_OUTAGE",
        outcomeAt: voidedAt,
        voidedAt,
      },
    });
    await settleCancelledSessionForOne(occurrenceId);
    await settleCancelledSessionForOne(occurrenceId);
    return { paymentId: seat.paymentId, disputeId: dispute.disputeId };
  }

  const sweepTwice = async (paymentId: string) => {
    await pastGrace(paymentId);
    await retryAutoRefunds({ limit: 50 });
    await retryAutoRefunds({ limit: 50 });
  };

  it("closed, then the figure is recorded as 0: the session's 1,000 waited whole and is refunded once", async () => {
    const seat = await voidedWhileWaiting("closed");
    expect((await markerOf(seat.paymentId)).refundOwedPaise).toBe(100_000);

    await handleDisputeUpdated(seat.disputeId, "closed", null, null, 0);
    await handleDisputeUpdated(seat.disputeId, "closed", null, null, 0);
    await sweepTwice(seat.paymentId);

    expect(await refundsOf(seat.paymentId)).toEqual([100_000]);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
  });

  it("lost, then the figure is 3,000: the learner ends with the 3,000 left of the 6,000 undelivered, once", async () => {
    const seat = await voidedWhileWaiting("lost");

    await handleDisputeUpdated(seat.disputeId, "lost", null, null, 300_000);
    await handleDisputeUpdated(seat.disputeId, "lost", null, null, 300_000);
    await sweepTwice(seat.paymentId);

    expect(await refundedPaise(seat.paymentId)).toBe(300_000);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
  });
});
