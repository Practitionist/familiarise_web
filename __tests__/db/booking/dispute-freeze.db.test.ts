/**
 * A payment dispute freezes the plan it was raised on, on real Postgres: the
 * placed sessions go back to the plan once however often the webhook is
 * replayed, no door places a session meanwhile, a verdict in the platform's
 * favour moves the plan's end out once, and one against it ends the plan once.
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

import {
  handleDisputeCreated,
  handleDisputeUpdated,
} from "../../../app/api/webhooks/utils";
import { guardAllocationInTx } from "../../../lib/booking/allocation/guards";
import { DISPUTE_FREEZE_REASON } from "../../../lib/booking/released-sessions";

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
  return { ...plan, chargeId, disputeId: `disp_dbtier_${randomUUID()}` };
}

const openDispute = (plan: { disputeId: string; chargeId: string }) =>
  handleDisputeCreated(
    plan.disputeId,
    plan.chargeId,
    PRICE,
    "INR",
    "fraud",
    "open",
    null,
    true,
  );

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

const freezeRows = (appointmentId: string) =>
  prisma.bookingStatusHistory.count({
    where: { appointmentId, reason: DISPUTE_FREEZE_REASON },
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
  // One history row per released session, not two.
  expect(await freezeRows(plan.appointmentId)).toBe(2);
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
  await openDispute(plan);
  // The dispute stood open for twenty days.
  await prisma.dispute.update({
    where: { disputeId: plan.disputeId },
    data: { createdAt: new Date(Date.now() - 20 * DAY_MS) },
  });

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
