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
      dueBy: undefined,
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

const PRICE = 400_000;
const DAY_MS = 24 * HOUR_MS;

/** An approved, paid plan with two confirmed sessions ahead, one held, and a charge id to dispute. */
async function seedRunningPlan() {
  const host = await seedHost();
  const learner = await seedConsultee();
  const plan = await seedPaidSubscription(host, learner, futureAt(-7, 9));
  await prisma.subscription.update({
    where: { id: plan.subscriptionId },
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
        consultantProfileId: host.consultantProfileId,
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

/** The plan's earnings and its `booking:<paymentId>` journal, written by the production earnings path. */
async function postBookingJournal(appointmentId: string) {
  const payment = await prisma.payment.findFirstOrThrow({
    where: { appointmentId },
    select: { id: true, createdAt: true },
  });
  const resolved = await resolvePaymentForEarnings(
    { id: payment.id },
    "SUBSCRIPTION",
  );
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
      dueBy: new Date(Date.now() + HOUR_MS),
    },
    select: { id: true },
  });
  return { paymentId: payment.id, disputeRowId: dispute.id };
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
    await prisma.subscription.findUniqueOrThrow({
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
        plan.subscriptionId,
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
  const endBefore = await planEndOf(plan.subscriptionId);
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
  const endAfter = await planEndOf(plan.subscriptionId);
  await handleDisputeUpdated(plan.disputeId, "won", null);

  const movedDays =
    ((endAfter?.getTime() ?? 0) - (endBefore?.getTime() ?? 0)) / DAY_MS;
  expect(movedDays).toBeGreaterThanOrEqual(20);
  expect(movedDays).toBeLessThan(20.01);
  expect((await planEndOf(plan.subscriptionId))?.getTime()).toBe(
    endAfter?.getTime(),
  );
});

it("a verdict against the platform ends the plan once", async () => {
  const plan = await seedRunningPlan();
  await openDispute(plan);
  const before = Date.now();

  await handleDisputeUpdated(plan.disputeId, "lost", null, null, PRICE);
  const endAfter = await planEndOf(plan.subscriptionId);
  await handleDisputeUpdated(plan.disputeId, "lost", null, null, PRICE);

  expect(endAfter?.getTime()).toBeGreaterThanOrEqual(before);
  expect(endAfter?.getTime()).toBeLessThanOrEqual(Date.now());
  expect((await planEndOf(plan.subscriptionId))?.getTime()).toBe(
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

  const endsAt = await planEndOf(plan.subscriptionId);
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
  const endBefore = await planEndOf(plan.subscriptionId);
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
  expect((await planEndOf(plan.subscriptionId))?.getTime()).toBe(
    endBefore?.getTime(),
  );
});

it("a dispute first recorded as lost ends a plan that was never paused: its sessions ahead and its open reschedule end once, with no pause, and a replay changes nothing", async () => {
  const plan = await seedRunningPlan();
  await postBookingJournal(plan.appointmentId);
  // A whole-plan reschedule is open, so the plan waits in PENDING.
  await prisma.subscription.update({
    where: { id: plan.subscriptionId },
    data: { status: "PENDING" },
  });
  const proposal = await prisma.rescheduleRequest.create({
    data: {
      appointmentId: plan.appointmentId,
      initiatorRole: "CONSULTANT",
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

  await openDispute(plan, "lost", PRICE);
  const endAfter = await planEndOf(plan.subscriptionId);
  await openDispute(plan, "lost", PRICE);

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
  expect((await planEndOf(plan.subscriptionId))?.getTime()).toBe(
    endAfter?.getTime(),
  );
  expect(
    await prisma.dispute.count({ where: { disputeId: plan.disputeId } }),
  ).toBe(1);
});

it("a dispute first recorded as won leaves the plan as it was: sessions, end date and no pause", async () => {
  const plan = await seedRunningPlan();
  const endBefore = await planEndOf(plan.subscriptionId);

  await openDispute(plan, "won");

  expect(await statusesOf(plan.appointmentId)).toEqual([
    "COMPLETED",
    "SCHEDULED",
    "SCHEDULED",
  ]);
  expect(await pauseMarks(plan.appointmentId)).toBe(0);
  expect((await planEndOf(plan.subscriptionId))?.getTime()).toBe(
    endBefore?.getTime(),
  );
});
