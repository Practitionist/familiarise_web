/**
 * A payment dispute freezes the plan it was raised on, on real Postgres: the
 * placed sessions go back to the plan once however often the webhook is
 * replayed, no door places a session meanwhile, a verdict in the platform's
 * favour moves the plan's end out once by the time it was paused, and one
 * against it ends the plan once. A live dispute recorded without a freeze is
 * frozen by the next redelivery or by the poll of stored disputes, unless its
 * verdict commits first. One first recorded as won disturbs nothing, and one
 * first recorded as lost ends the plan with everything placed on it.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedPaidSubscription,
} from "./harness";

jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/email", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);

/**
 * What the gateway answers the poll for the dispute under test. `decidedOnRead`
 * commits that dispute's verdict while the poll is still reading it.
 */
const mockGateway: {
  chargeId: string;
  status: string;
  decidedOnRead: { disputeId: string; commit: () => Promise<unknown> } | null;
} = { chargeId: "", status: "open", decidedOnRead: null };
jest.mock("../../../lib/payments/core/razorpay-disputes", () => ({
  ...jest.requireActual("../../../lib/payments/core/razorpay-disputes"),
  getRazorpayDispute: async (disputeId: string) => {
    if (mockGateway.decidedOnRead?.disputeId === disputeId) {
      await mockGateway.decidedOnRead.commit();
    }
    return {
      disputeId,
      status: mockGateway.status,
      evidence: {},
      isChargeRefundable: true,
      dueAt: undefined,
      paymentId: mockGateway.chargeId,
      amountDeductedPaise: null,
    };
  },
}));

import {
  handleDisputeCreated,
  handleDisputeUpdated,
} from "../../../app/api/webhooks/utils";
import { reconcileDisputes } from "../../../scripts/disputes/reconcile-disputes";
import { guardAllocationInTx } from "../../../lib/booking/allocation/guards";
import { DISPUTE_FREEZE_REASON } from "../../../lib/booking/released-sessions";
import { freezePlanForDispute } from "../../../lib/booking/dispute-freeze";
import {
  createEarningsFromPayment,
  resolvePaymentForEarnings,
} from "../../../lib/payments/payouts";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "../../../lib/payments/refundable-balance";
import { seedSeatBuyer } from "./harness-seats";
import { bookingIsFrozen } from "../../../lib/payments/dispute-guard";
import {
  recordDisputeDeductionTx,
  settleLostDispute,
} from "../../../app/api/webhooks/utils";
import { applyDisputeVerdictToBooking } from "../../../lib/booking/dispute-freeze";
import {
  readDisputesAwaitingFigure,
  readRefundNeedsHuman,
} from "../../../lib/backoffice/needs-human";
import { withSerializableRetry } from "../../../lib/db/serializable-retry";
import { Prisma } from "@prisma/client";
import { POST as recordDeductionDoor } from "../../../app/api/admin/disputes/[disputeId]/deduction/route";
import {
  driveRefundOwed,
  markerFromRow,
  REFUND_OWED_SELECT,
} from "../../../lib/payments/operations/refund-owed";
import { refundOnRows } from "./harness-refunds";

const PRICE = 400_000;
const DAY_MS = 24 * HOUR_MS;

/** An approved, paid plan with two confirmed sessions ahead, one held, and a charge id to dispute. */
async function seedRunningPlan() {
  const host = await seedHost();
  const learner = await seedConsultee();
  const plan = await seedPaidSubscription(host, learner, futureAt(-7, 9));
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { status: "APPROVED" },
  });
  const chargeId = `pay_dbtier_${randomUUID()}`;
  await prisma.payment.updateMany({
    where: { appointmentId: plan.appointmentId },
    data: { gatewayPaymentId: chargeId },
  });
  const session = (ordinal: number, startsAt: Date, held: boolean) =>
    prisma.appointmentOccurrence.create({
      data: {
        appointmentId: plan.appointmentId,
        ordinal,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR_MS),
        isTentative: false,
        expertProfileId: host.expertProfileId,
        completionStatus: held ? "COMPLETED" : "SCHEDULED",
        ...(held ? { completedAt: startsAt } : {}),
      },
    });
  await session(1, futureAt(-3, 10), true);
  await session(2, futureAt(3, 10), false);
  await session(3, futureAt(5, 10), false);
  return {
    ...plan,
    chargeId,
    hostUserId: host.userId,
    disputeId: `disp_dbtier_${randomUUID()}`,
  };
}

/** The booking's earnings and its `booking:<paymentId>` journal, written by the production earnings path. */
async function postBookingJournal(
  appointmentId: string,
  type: "MENTORSHIP" | "CLASS" = "MENTORSHIP",
) {
  const payment = await prisma.payment.findFirstOrThrow({
    where: { appointmentId },
    select: { id: true, createdAt: true },
  });
  const resolved = await resolvePaymentForEarnings({ id: payment.id }, type);
  if (!resolved) throw new Error("the seeded payment resolves no earnings");
  await createEarningsFromPayment({
    payment: resolved.paymentForEarnings,
    appointmentType: resolved.earningsAppointmentType,
    teamAt: payment.createdAt,
  });
  return payment.id;
}

/** The `payment.dispute.created` delivery; `deductedPaise` is the gateway's figure on a dispute that arrives decided. */
const openDispute = (
  plan: { disputeId: string; chargeId: string },
  status = "open",
  deductedPaise: number | null = null,
) =>
  handleDisputeCreated(
    plan.disputeId,
    plan.chargeId,
    PRICE,
    "INR",
    "fraud",
    status,
    null,
    true,
    { amountDeductedPaise: deductedPaise },
  );

/** A live dispute row as a writer with no freeze would have left it: recorded, nothing paused. */
async function recordUnfrozenDispute(plan: {
  appointmentId: string;
  disputeId: string;
}) {
  const payment = await prisma.payment.findFirstOrThrow({
    where: { appointmentId: plan.appointmentId },
    select: { id: true },
  });
  const dispute = await prisma.dispute.create({
    data: {
      paymentId: payment.id,
      amountPaise: BigInt(PRICE),
      reason: "fraud",
      status: "NEEDS_RESPONSE",
      disputeId: plan.disputeId,
      paymentGateway: "RAZORPAY",
      dueAt: new Date(Date.now() + HOUR_MS),
    },
    select: { id: true },
  });
  return { paymentId: payment.id, disputeRowId: dispute.id };
}

/** What the refund doors read as still refundable on the booking's payment. */
async function refundableOf(appointmentId: string): Promise<number> {
  const payment = await prisma.payment.findFirstOrThrow({
    where: { appointmentId },
    select: { amountPaise: true, ...REFUNDABLE_BALANCE_SELECT },
  });
  return refundableBalancePaise(payment.amountPaise, payment);
}

const pauseMarks = (appointmentId: string) =>
  prisma.bookingStatusHistory.count({
    where: { appointmentId, reason: "PAYMENT_DISPUTE_PAUSED" },
  });

const statusesOf = async (appointmentId: string) =>
  (
    await prisma.appointmentOccurrence.findMany({
      where: { appointmentId },
      orderBy: { ordinal: "asc" },
      select: { completionStatus: true },
    })
  ).map((row) => row.completionStatus);

const planEndOf = async (subscriptionId: string) =>
  (
    await prisma.mentorship.findUniqueOrThrow({
      where: { id: subscriptionId },
      select: { planEndsAt: true },
    })
  ).planEndsAt;

/** History rows of sessions the dispute returned to the plan. */
const freezeRows = (appointmentId: string) =>
  prisma.bookingStatusHistory.count({
    where: {
      appointmentId,
      entity: "OCCURRENCE",
      reason: DISPUTE_FREEZE_REASON,
    },
  });

it("releases the sessions placed ahead once, however often the webhook is replayed", async () => {
  const plan = await seedRunningPlan();

  await openDispute(plan);
  await openDispute(plan);

  expect(await statusesOf(plan.appointmentId)).toEqual([
    "COMPLETED",
    "CANCELLED",
    "CANCELLED",
  ]);
  // One history row per released session, not two, and one pause mark.
  expect(await freezeRows(plan.appointmentId)).toBe(2);
  expect(await pauseMarks(plan.appointmentId)).toBe(1);
  expect(
    await prisma.dispute.count({ where: { disputeId: plan.disputeId } }),
  ).toBe(1);
});

it("refuses the allocator while the dispute is open", async () => {
  const plan = await seedRunningPlan();
  await openDispute(plan);

  const refusal = await prisma
    .$transaction((tx) =>
      guardAllocationInTx(
        tx,
        "subscription",
        plan.mentorshipId,
        undefined,
        false,
      ),
    )
    .then(
      () => null,
      (error: { errorCode?: string }) => error.errorCode,
    );

  expect(refusal).toBe("DISPUTE_ACTIVE");
});

it("a verdict in the platform's favour moves the plan's end out once", async () => {
  const plan = await seedRunningPlan();
  const endBefore = await planEndOf(plan.mentorshipId);
  // The freeze was applied twenty days ago, on its own clock.
  const dispute = await recordUnfrozenDispute(plan);
  await prisma.$transaction((tx) =>
    freezePlanForDispute(tx, {
      ...dispute,
      now: new Date(Date.now() - 20 * DAY_MS),
    }),
  );
  expect(await pauseMarks(plan.appointmentId)).toBe(1);

  await handleDisputeUpdated(plan.disputeId, "won", null);
  const endAfter = await planEndOf(plan.mentorshipId);
  await handleDisputeUpdated(plan.disputeId, "won", null);

  const movedDays =
    ((endAfter?.getTime() ?? 0) - (endBefore?.getTime() ?? 0)) / DAY_MS;
  expect(movedDays).toBeGreaterThanOrEqual(20);
  expect(movedDays).toBeLessThan(20.01);
  expect((await planEndOf(plan.mentorshipId))?.getTime()).toBe(
    endAfter?.getTime(),
  );
});

it("a verdict against the platform ends the plan once", async () => {
  const plan = await seedRunningPlan();
  await openDispute(plan);
  const before = Date.now();

  await handleDisputeUpdated(plan.disputeId, "lost", null, null, PRICE);
  const endAfter = await planEndOf(plan.mentorshipId);
  await handleDisputeUpdated(plan.disputeId, "lost", null, null, PRICE);

  expect(endAfter?.getTime()).toBeGreaterThanOrEqual(before);
  expect(endAfter?.getTime()).toBeLessThanOrEqual(Date.now());
  expect((await planEndOf(plan.mentorshipId))?.getTime()).toBe(
    endAfter?.getTime(),
  );
});

it("a live dispute recorded without a freeze is frozen once by a redelivery, and a lost verdict then ends the plan", async () => {
  const plan = await seedRunningPlan();
  await recordUnfrozenDispute(plan);
  expect(await statusesOf(plan.appointmentId)).toEqual([
    "COMPLETED",
    "SCHEDULED",
    "SCHEDULED",
  ]);

  await openDispute(plan);
  await openDispute(plan);

  expect(await statusesOf(plan.appointmentId)).toEqual([
    "COMPLETED",
    "CANCELLED",
    "CANCELLED",
  ]);
  expect(await pauseMarks(plan.appointmentId)).toBe(1);

  const before = Date.now();
  await handleDisputeUpdated(plan.disputeId, "lost", null, null, PRICE);

  const endsAt = await planEndOf(plan.mentorshipId);
  expect(endsAt?.getTime()).toBeGreaterThanOrEqual(before);
  expect(endsAt?.getTime()).toBeLessThanOrEqual(Date.now());
});

it("the poll of stored disputes applies the freeze to a live dispute that was never frozen", async () => {
  const plan = await seedRunningPlan();
  await recordUnfrozenDispute(plan);
  mockGateway.chargeId = plan.chargeId;
  mockGateway.status = "open";

  await reconcileDisputes();
  await reconcileDisputes();

  expect(await statusesOf(plan.appointmentId)).toEqual([
    "COMPLETED",
    "CANCELLED",
    "CANCELLED",
  ]);
  expect(await pauseMarks(plan.appointmentId)).toBe(1);
});

it("the poll reads a dispute as open and its verdict commits before the freeze: the plan is not paused", async () => {
  const plan = await seedRunningPlan();
  await recordUnfrozenDispute(plan);
  const endBefore = await planEndOf(plan.mentorshipId);
  mockGateway.chargeId = plan.chargeId;
  mockGateway.status = "open";
  mockGateway.decidedOnRead = {
    disputeId: plan.disputeId,
    commit: () => handleDisputeUpdated(plan.disputeId, "won", null),
  };

  try {
    await reconcileDisputes();
  } finally {
    mockGateway.decidedOnRead = null;
  }

  const stored = await prisma.dispute.findUniqueOrThrow({
    where: { disputeId: plan.disputeId },
    select: { status: true },
  });
  expect(stored.status).toBe("WON");
  expect(await statusesOf(plan.appointmentId)).toEqual([
    "COMPLETED",
    "SCHEDULED",
    "SCHEDULED",
  ]);
  expect(await pauseMarks(plan.appointmentId)).toBe(0);
  expect((await planEndOf(plan.mentorshipId))?.getTime()).toBe(
    endBefore?.getTime(),
  );
});

it("a dispute first recorded as lost in part ends a plan that was never paused: the deduction is stored, its sessions ahead and its open reschedule end once, with no pause, and a replay changes nothing", async () => {
  const plan = await seedRunningPlan();
  await postBookingJournal(plan.appointmentId);
  // A whole-plan reschedule is open, so the plan waits in PENDING.
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { status: "PENDING" },
  });
  const proposal = await prisma.rescheduleRequest.create({
    data: {
      appointmentId: plan.appointmentId,
      initiatorRole: "EXPERT",
      initiatedById: plan.hostUserId,
      status: "PENDING_REVIEW",
      originStatus: "APPROVED",
      releasedOccurrenceIds: [],
      expiresAt: new Date(Date.now() + DAY_MS),
      openForAppointmentId: plan.appointmentId,
    },
    select: { id: true },
  });
  const before = Date.now();

  // The bank took 1,000 of the 4,000 rupees disputed.
  await openDispute(plan, "lost", 100_000);
  const endAfter = await planEndOf(plan.mentorshipId);
  await openDispute(plan, "lost", 100_000);

  const recorded = await prisma.dispute.findUniqueOrThrow({
    where: { disputeId: plan.disputeId },
    select: { status: true, deductedAmountPaise: true },
  });
  expect(recorded.status).toBe("LOST");
  expect(recorded.deductedAmountPaise).toBe(100_000);
  expect(await refundableOf(plan.appointmentId)).toBe(PRICE - 100_000);
  expect(await statusesOf(plan.appointmentId)).toEqual([
    "COMPLETED",
    "CANCELLED",
    "CANCELLED",
  ]);
  // One history row per session returned, not two.
  expect(await freezeRows(plan.appointmentId)).toBe(2);
  const closed = await prisma.rescheduleRequest.findUniqueOrThrow({
    where: { id: proposal.id },
    select: { status: true, openForAppointmentId: true },
  });
  expect(closed.status).toBe("EXPIRED");
  expect(closed.openForAppointmentId).toBeNull();
  expect(await pauseMarks(plan.appointmentId)).toBe(0);
  expect(endAfter?.getTime()).toBeGreaterThanOrEqual(before);
  expect(endAfter?.getTime()).toBeLessThanOrEqual(Date.now());
  expect((await planEndOf(plan.mentorshipId))?.getTime()).toBe(
    endAfter?.getTime(),
  );
  expect(
    await prisma.dispute.count({ where: { disputeId: plan.disputeId } }),
  ).toBe(1);
});

const SEAT_PRICE = 800_000;

/** A class of eight sessions at 8,000 rupees a seat, two already held, with one paid seat and its booking journal; `sold` is the seat's stored list. */
async function seedDisputableSeat(sold = [1, 2, 3, 4, 5, 6, 7, 8]) {
  const host = await seedHost();
  const now = Date.now();
  const classPlan = await prisma.classPlan.create({
    data: {
      title: `Database tier class ${randomUUID().slice(0, 8)}`,
      pricePaise: BigInt(SEAT_PRICE),
      totalSessions: 8,
      expertProfileId: host.expertProfileId,
    },
  });
  const cls = await prisma.class.create({
    data: { classPlanId: classPlan.id, status: "SCHEDULED" },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "CLASS", classId: cls.id },
  });
  for (let i = 0; i < 8; i += 1) {
    const startsAt = new Date(now + (i < 2 ? i - 10 : i + 2) * DAY_MS);
    await prisma.appointmentOccurrence.create({
      data: {
        appointmentId: appointment.id,
        ordinal: i + 1,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR_MS),
        isTentative: false,
        expertProfileId: host.expertProfileId,
        completionStatus: i < 2 ? "COMPLETED" : "SCHEDULED",
      },
    });
  }
  const buyer = await seedSeatBuyer();
  const boughtAt = new Date(now - 20 * DAY_MS);
  const chargeId = `pay_dbtier_${randomUUID()}`;
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(SEAT_PRICE),
      originalAmountPaise: BigInt(SEAT_PRICE),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      gatewayPaymentId: chargeId,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      appointmentId: appointment.id,
      isMockPayment: true,
      createdAt: boughtAt,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(SEAT_PRICE) }] },
    },
    select: { id: true },
  });
  await prisma.appointmentParticipant.createMany({
    data: [
      {
        appointmentId: appointment.id,
        userId: host.userId,
        role: "EXPERT",
        status: "CONFIRMED",
      },
      {
        appointmentId: appointment.id,
        userId: buyer.userId,
        role: "LEARNER",
        status: "CONFIRMED",
        paymentId: payment.id,
        sessionsPurchased: 8,
        sessionsSold: sold,
        createdAt: boughtAt,
      },
    ],
  });
  await postBookingJournal(appointment.id, "CLASS");
  return {
    appointmentId: appointment.id,
    paymentId: payment.id,
    buyerUserId: buyer.userId,
    chargeId,
    disputeId: `disp_dbtier_${randomUUID()}`,
  };
}

it("a dispute first recorded as lost in part on a class seat: 3,000 of the 8,000 rupees taken with 2 of 8 sessions held leaves 3,000 owed, the seat ends once, and a replay changes nothing", async () => {
  const seat = await seedDisputableSeat();
  const lostInPart = () =>
    handleDisputeCreated(
      seat.disputeId,
      seat.chargeId,
      SEAT_PRICE,
      "INR",
      "fraud",
      "lost",
      null,
      true,
      { amountDeductedPaise: 300_000 },
    );

  await lostInPart();
  await lostInPart();

  const dispute = await prisma.dispute.findUniqueOrThrow({
    where: { disputeId: seat.disputeId },
    select: { id: true, status: true, deductedAmountPaise: true },
  });
  expect(dispute.status).toBe("LOST");
  expect(dispute.deductedAmountPaise).toBe(300_000);
  const held = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: seat.appointmentId, userId: seat.buyerUserId },
    select: { status: true },
  });
  expect(["HELD", "CONFIRMED", "ATTENDED"]).not.toContain(held.status);
  // Six sessions not held are 6,000 rupees; the bank already returned 3,000 of them.
  const owed = await prisma.payment.findUniqueOrThrow({
    where: { id: seat.paymentId },
    select: { refundOwedKey: true, refundOwedPaise: true },
  });
  expect(owed.refundOwedKey).toBe(
    `dispute-lost:${dispute.id}:pay:${seat.paymentId}`,
  );
  expect(owed.refundOwedPaise).toBe(300_000);
  expect(
    await prisma.dispute.count({ where: { disputeId: seat.disputeId } }),
  ).toBe(1);

  const marker = markerFromRow(
    await prisma.payment.findUniqueOrThrow({
      where: { id: seat.paymentId },
      select: REFUND_OWED_SELECT,
    }),
  );
  if (!marker) throw new Error("the seat owes nothing");
  jest
    .requireMock<{
      refundBookingPayment: jest.Mock;
    }>("../../../lib/payments/operations/booking-refund")
    .refundBookingPayment.mockImplementationOnce(refundOnRows);
  expect(await driveRefundOwed(marker)).toMatchObject({ kind: "refunded" });
  const refunds = await prisma.refund.findMany({
    where: { paymentId: seat.paymentId },
    select: { amountPaise: true },
  });
  expect(refunds.map((r) => Number(r.amountPaise))).toEqual([300_000]);
});

it("a dispute first recorded as lost on a class seat that stores no list is refused whole: the seat stays and nothing is owed", async () => {
  const seat = await seedDisputableSeat([]);

  await expect(
    handleDisputeCreated(
      seat.disputeId,
      seat.chargeId,
      SEAT_PRICE,
      "INR",
      "fraud",
      "lost",
      null,
      true,
      { amountDeductedPaise: 300_000 },
    ),
  ).rejects.toMatchObject({ code: "SEAT_SESSIONS_UNKNOWN" });

  const held = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: seat.appointmentId, userId: seat.buyerUserId },
    select: { status: true },
  });
  expect(held.status).toBe("CONFIRMED");
  const owed = await prisma.payment.findUniqueOrThrow({
    where: { id: seat.paymentId },
    select: { refundOwedKey: true },
  });
  expect(owed.refundOwedKey).toBeNull();
});

it("a dispute first recorded as won leaves the plan as it was: sessions, end date and no pause", async () => {
  const plan = await seedRunningPlan();
  const endBefore = await planEndOf(plan.mentorshipId);

  await openDispute(plan, "won");

  expect(await refundableOf(plan.appointmentId)).toBe(PRICE);
  expect(await statusesOf(plan.appointmentId)).toEqual([
    "COMPLETED",
    "SCHEDULED",
    "SCHEDULED",
  ]);
  expect(await pauseMarks(plan.appointmentId)).toBe(0);
  expect((await planEndOf(plan.mentorshipId))?.getTime()).toBe(
    endBefore?.getTime(),
  );
});

describe("a verdict against the platform with no deducted figure: a 4,000-rupee plan, 3,000 taken", () => {
  const TAKEN = 300_000;

  /** What the books, the earning and the plan say about the dispute, read from the rows. */
  async function booked(plan: Awaited<ReturnType<typeof seedRunningPlan>>) {
    const payment = await prisma.payment.findFirstOrThrow({
      where: { appointmentId: plan.appointmentId },
      select: { id: true },
    });
    const journals = await prisma.ledgerTransaction.findMany({
      where: { idempotencyKey: `chargeback:${plan.disputeId}` },
      select: {
        entries: {
          select: {
            direction: true,
            amountPaise: true,
            account: { select: { kind: true } },
          },
        },
      },
    });
    const earnings = await prisma.expertEarnings.findMany({
      where: { paymentId: payment.id },
      orderBy: { cycleOrdinal: "asc" },
      select: {
        status: true,
        expertSharePaise: true,
        refundedSharePaise: true,
      },
    });
    const dispute = await prisma.dispute.findUniqueOrThrow({
      where: { disputeId: plan.disputeId },
      select: { id: true },
    });
    const creditNotes = await prisma.consumerCreditNote.findMany({
      where: { disputeId: dispute.id },
      select: { totalPaise: true },
    });
    return {
      journals: journals.map((j) =>
        j.entries
          .filter(
            (e) =>
              e.account.kind === "GATEWAY_CLEARING" && e.direction === "CREDIT",
          )
          .reduce((sum, e) => sum + Number(e.amountPaise), 0),
      ),
      // Plain values, so two reads compare without comparing database rows.
      earnings: earnings.map((e) => ({
        status: e.status,
        share: Number(e.expertSharePaise),
        reversed: Number(e.refundedSharePaise),
      })),
      creditNotes: creditNotes.map((c) => Number(c.totalPaise)),
      refundable: await refundableOf(plan.appointmentId),
      frozen: await bookingIsFrozen(prisma, {
        appointmentId: plan.appointmentId,
      }),
      planEnd: (await planEndOf(plan.mentorshipId))?.getTime(),
    };
  }

  it.each([["lost"], ["closed"]])(
    "%s with no figure books nothing and keeps the plan frozen; 3,000 delivered twice is settled once on 3,000",
    async (status) => {
      const plan = await seedRunningPlan();
      await postBookingJournal(plan.appointmentId);
      await openDispute(plan);
      const endBefore = await planEndOf(plan.mentorshipId);

      await handleDisputeUpdated(plan.disputeId, status, null, null, null);

      const waiting = await booked(plan);
      expect(waiting.journals).toEqual([]);
      expect(waiting.creditNotes).toEqual([]);
      expect(waiting.earnings.map((e) => e.status)).toEqual(
        waiting.earnings.map(() => "HELD"),
      );
      expect(waiting.refundable).toBe(0);
      expect(waiting.frozen).toBe(true);
      expect(waiting.planEnd).toBe(endBefore?.getTime());

      const before = Date.now();
      await handleDisputeUpdated(plan.disputeId, status, null, null, TAKEN);
      const settled = await booked(plan);
      await handleDisputeUpdated(plan.disputeId, status, null, null, TAKEN);

      expect(await booked(plan)).toEqual(settled);
      expect(settled.journals).toEqual([TAKEN]);
      expect(settled.creditNotes.every((c) => c === TAKEN)).toBe(true);
      expect(settled.creditNotes.length).toBeLessThanOrEqual(1);
      // The tranches bear the per-row proportion in total; which rows bear it is the refund order.
      const total = (
        pick: (e: { share: number; reversed: number }) => number,
      ) => settled.earnings.reduce((sum, e) => sum + pick(e), 0);
      expect(total((e) => e.reversed)).toBe(
        total((e) => Math.floor((e.share * TAKEN) / PRICE)),
      );
      expect(settled.refundable).toBe(PRICE - TAKEN);
      expect(settled.frozen).toBe(false);
      expect(settled.planEnd).toBeGreaterThanOrEqual(before);
      expect(settled.planEnd).toBeLessThanOrEqual(Date.now());
    },
  );

  /**
   * A loss as the runtime before the figure column settled it: the status
   * written with no figure and no decision stamp, then the loss booked on
   * `settledPaise` and the plan ended, in one transaction.
   */
  async function settledByOldRuntime(
    plan: Awaited<ReturnType<typeof seedRunningPlan>>,
    settledPaise: number,
  ) {
    await openDispute(plan);
    const row = await prisma.dispute.findUniqueOrThrow({
      where: { disputeId: plan.disputeId },
      select: { id: true, paymentId: true, amountPaise: true },
    });
    await prisma.$transaction(async (tx) => {
      await tx.dispute.updateMany({
        where: { id: row.id, status: "NEEDS_RESPONSE" },
        data: { status: "LOST" },
      });
      await settleLostDispute(
        tx,
        {
          id: row.id,
          disputeId: plan.disputeId,
          amountPaise: Number(row.amountPaise),
          paymentId: row.paymentId,
          payment: { amountPaise: PRICE },
        },
        settledPaise,
      );
      await applyDisputeVerdictToBooking(tx, {
        paymentId: row.paymentId,
        disputeRowId: row.id,
        settledAs: "lost",
        now: new Date(),
      });
    });
    // The shares were paid out since, so a second settlement could still reverse them.
    await prisma.expertEarnings.updateMany({
      where: { paymentId: row.paymentId },
      data: { status: "PAID" },
    });
    return row;
  }

  const findings = async (disputeRowId: string) =>
    (await readRefundNeedsHuman()).filter(
      (item) => item.id === `dispute-figure-mismatch:${disputeRowId}`,
    );

  it("a partial loss the old runtime settled is not settled again when a replay brings its figure", async () => {
    const plan = await seedRunningPlan();
    await postBookingJournal(plan.appointmentId);
    const row = await settledByOldRuntime(plan, TAKEN);
    const before = await booked(plan);

    await handleDisputeUpdated(plan.disputeId, "lost", null, null, TAKEN);

    const after = await booked(plan);
    expect(after.earnings).toEqual(before.earnings);
    expect(after.journals).toEqual([TAKEN]);
    expect(after.creditNotes).toEqual(before.creditNotes);
    expect(after.planEnd).toBe(before.planEnd);
    const stored = await prisma.dispute.findUniqueOrThrow({
      where: { id: row.id },
      select: { deductedAmountPaise: true, decidedAt: true },
    });
    expect(stored.deductedAmountPaise).toBe(TAKEN);
    expect(stored.decidedAt).not.toBeNull();
    expect(await findings(row.id)).toHaveLength(0);
  });

  it("a loss the old runtime booked in full that the bank says took 3,000 changes no money and raises one finding with both numbers", async () => {
    const plan = await seedRunningPlan();
    await postBookingJournal(plan.appointmentId);
    const row = await settledByOldRuntime(plan, PRICE);
    const before = await booked(plan);

    await handleDisputeUpdated(plan.disputeId, "lost", null, null, TAKEN);
    await handleDisputeUpdated(plan.disputeId, "lost", null, null, TAKEN);

    const after = await booked(plan);
    expect(after.earnings).toEqual(before.earnings);
    expect(after.journals).toEqual([PRICE]);
    expect(after.creditNotes).toEqual(before.creditNotes);
    const found = await findings(row.id);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain("₹4,000.00");
    expect(found[0].message).toContain("₹3,000.00");
  });

  it("a plan with no refund owed whose dispute closed with no figure is listed at day 8, and recording the figure ends the plan and clears the row", async () => {
    const plan = await seedRunningPlan();
    await postBookingJournal(plan.appointmentId);
    await openDispute(plan);
    await handleDisputeUpdated(plan.disputeId, "closed", null, null, null);
    const row = await prisma.dispute.findUniqueOrThrow({
      where: { disputeId: plan.disputeId },
      select: { id: true },
    });
    const listed = async () =>
      (
        await readDisputesAwaitingFigure(new Date(Date.now() + 8 * DAY_MS))
      ).filter((item) => item.disputeRowId === row.id);

    const items = await listed();
    expect(items).toHaveLength(1);
    expect(items[0].message).toContain("the booking stays frozen");
    expect(
      (await readRefundNeedsHuman()).filter((i) => i.id === items[0].id),
    ).toHaveLength(0);

    const before = Date.now();
    await withSerializableRetry(() =>
      prisma.$transaction((tx) => recordDisputeDeductionTx(tx, row.id, TAKEN), {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      }),
    );

    expect(await listed()).toHaveLength(0);
    const settled = await booked(plan);
    expect(settled.journals).toEqual([TAKEN]);
    expect(settled.frozen).toBe(false);
    expect(settled.planEnd).toBeGreaterThanOrEqual(before);
  });

  it("a second admin's approved proposal replayed after the gateway's figure won is declined, and the dispute is settled once", async () => {
    const plan = await seedRunningPlan();
    await postBookingJournal(plan.appointmentId);
    await openDispute(plan);
    await handleDisputeUpdated(plan.disputeId, "lost", null, null, null);
    const row = await prisma.dispute.findUniqueOrThrow({
      where: { disputeId: plan.disputeId },
      select: { id: true },
    });
    const requestBody = {
      deductedAmountPaise: TAKEN,
      evidence: "Razorpay dashboard, dispute page: deducted ₹3,000",
      reason: "Figure missing from the gateway's events",
    };
    const proposal = await prisma.opsActionProposal.create({
      data: {
        action: "dispute.record-deduction",
        surface: "/api/admin/disputes/[disputeId]/deduction",
        targetKind: "Dispute",
        targetId: row.id,
        amountPaise: BigInt(PRICE),
        requestBody,
        routeParams: { disputeId: row.id },
        reason: requestBody.reason,
        status: "APPROVED",
        expiresAt: new Date(Date.now() + DAY_MS),
      },
    });

    // The gateway's update wins first.
    await handleDisputeUpdated(plan.disputeId, "lost", null, null, TAKEN);
    const replay = recordDeductionDoor.executeApproved({
      proposal: {
        id: proposal.id,
        action: proposal.action,
        requestBody: proposal.requestBody,
        routeParams: proposal.routeParams,
        proposedById: null,
        amountPaise: proposal.amountPaise,
      },
      actor: { userId: plan.hostUserId, role: "ADMIN" },
    });

    await expect(replay).rejects.toMatchObject({
      code: "FIGURE_ALREADY_RECORDED",
    });
    const after = await prisma.opsActionProposal.findUniqueOrThrow({
      where: { id: proposal.id },
      select: { status: true, executedOpsActionLogId: true },
    });
    expect(after.status).toBe("APPROVED");
    expect(after.executedOpsActionLogId).toBeNull();
    const settled = await booked(plan);
    expect(settled.journals).toEqual([TAKEN]);
    expect(settled.refundable).toBe(PRICE - TAKEN);
  });

  it("the operator's door racing a webhook replay of the figure settles once", async () => {
    const plan = await seedRunningPlan();
    await postBookingJournal(plan.appointmentId);
    await openDispute(plan);
    await handleDisputeUpdated(plan.disputeId, "lost", null, null, null);
    const row = await prisma.dispute.findUniqueOrThrow({
      where: { disputeId: plan.disputeId },
      select: { id: true },
    });

    const outcomes = await Promise.allSettled([
      withSerializableRetry(() =>
        prisma.$transaction(
          (tx) => recordDisputeDeductionTx(tx, row.id, TAKEN),
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      ),
      handleDisputeUpdated(plan.disputeId, "lost", null, null, TAKEN),
    ]);

    // The webhook never refuses; the door either settled or was refused as recorded meanwhile.
    expect(outcomes[1].status).toBe("fulfilled");
    const door = outcomes[0];
    expect(
      door.status === "fulfilled" ||
        (door.reason as { code?: string }).code === "FIGURE_ALREADY_RECORDED",
    ).toBe(true);
    const settled = await booked(plan);
    expect(settled.journals).toEqual([TAKEN]);
    expect(settled.refundable).toBe(PRICE - TAKEN);
  });
});
