/**
 * REVIEW_REFUND on real Postgres: concurrent claims through performCaseAction, a STAFF
 * approval through the refund door, whose reservation the rolling limit counts once, and a
 * retry whose refund failed after the precheck still needs the typed REFUND.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import {
  CaseActionError,
  performCaseAction,
  type CaseActor,
} from "../../../lib/support/case-actions";
import {
  caseVersion,
  lockRecommendationRow,
  raceBehindLock,
  rowId,
  seedCase,
  seedUser,
  settledValues,
} from "../seed";
import { failOnQueuedPgQueries } from "../pg-queue-guard";
import { opsAdmin } from "../booking/harness-edges";
import { assertMoneyOpsBudget } from "../../../lib/backoffice/money-limit";

jest.mock("../../../lib/auth-helpers", () =>
  jest.requireActual("../booking/harness-edges").opsAdminAuthMock(),
);
jest.mock("../../../lib/backoffice/money-limit", () =>
  jest.requireActual("../booking/harness-edges").moneyBudgetMock(),
);
jest.mock("../../../lib/backoffice/maintenance-gate", () =>
  jest.requireActual("../booking/harness-edges").moneyDoorsOpenMock(),
);
// The staff refund lock lives in Redis, which the database tier does not run.
jest.mock("../../../lib/redis", () => ({
  ...jest.requireActual("../../../lib/redis"),
  acquireLock: async () => "token",
  releaseLock: async () => undefined,
}));

import { reviewSupportRefundDoor } from "../../../lib/support/refund-door";
import { rollingRefundPaise } from "../../../lib/support/money-policy";

failOnQueuedPgQueries();

const PAYMENT_PAISE = 100_000;

/** A captured payment, a case on it, and a staff recommendation awaiting review. */
async function pendingRecommendation(
  paymentPaise = PAYMENT_PAISE,
  remedyPaise = 40_000,
) {
  const customer = await seedUser();
  const proposer = await seedUser("STAFF");
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(paymentPaise),
      originalAmountPaise: BigInt(paymentPaise),
      paymentMethod: "CARD",
      paymentIntent: `order_db_${randomUUID()}`,
      clientIdempotencyKey: randomUUID(),
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: customer.userId,
      // The payment-legs trigger needs the funding legs to sum to the amount.
      legs: { create: { source: "CARD", amountPaise: BigInt(paymentPaise) } },
    },
  });
  const supportCase = await seedCase(customer.userId, {
    category: "PAYMENT_ISSUE",
    subjects: [
      { subjectType: "PAYMENT", subjectId: payment.id, isPrimary: true },
    ],
  });
  const recommendation = await performCaseAction(supportCase.id, proposer, {
    action: "RECOMMEND_REFUND",
    clientActionId: randomUUID(),
    expectedUpdatedAt: await caseVersion(supportCase.id),
    paymentId: payment.id,
    amountPaise: remedyPaise,
    reason: "The session dropped halfway",
    releasesSeat: false,
  });
  return {
    caseId: supportCase.id,
    recommendationId: rowId(recommendation),
    paymentId: payment.id,
  };
}

function review(
  caseId: string,
  recommendationId: string,
  actor: CaseActor,
  approve: boolean,
) {
  return async () =>
    performCaseAction(caseId, actor, {
      action: "REVIEW_REFUND",
      clientActionId: randomUUID(),
      expectedUpdatedAt: await caseVersion(caseId),
      recommendationId,
      approve,
      reason: approve ? "Checked the session log" : "The session ran in full",
      ...(approve ? { expectedRefundablePaise: PAYMENT_PAISE } : {}),
    });
}

async function decidedEvents(caseId: string, recommendationId: string) {
  return prisma.supportCaseEvent.findMany({
    where: {
      caseId,
      kind: "RECOMMENDATION_DECIDED",
      toValue: recommendationId,
    },
  });
}

describe("concurrent refund reviews", () => {
  it("lets one approval claim the recommendation and refuses the other", async () => {
    const { caseId, recommendationId } = await pendingRecommendation();
    const [first, second] = [await seedUser("ADMIN"), await seedUser("ADMIN")];

    const { fulfilled, rejected } = settledValues(
      await raceBehindLock(lockRecommendationRow(recommendationId), [
        review(caseId, recommendationId, first, true),
        review(caseId, recommendationId, second, true),
      ]),
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toBeInstanceOf(CaseActionError);
    expect(["CONFLICT", "ALREADY_DECIDED"]).toContain(
      (rejected[0] as CaseActionError).code,
    );
    const stored =
      await prisma.supportFinancialRecommendation.findUniqueOrThrow({
        where: { id: recommendationId },
      });
    expect(stored.isApproved).toBe(true);
    expect([first.userId, second.userId]).toContain(stored.decidedById);
    expect(
      (await decidedEvents(caseId, recommendationId)).map(
        (event) => event.note,
      ),
    ).toEqual(["APPROVED"]);
    expect(refundBookingPayment).toHaveBeenCalledTimes(1);
  });

  it("refuses the losing side when an approval and a decline race", async () => {
    const { caseId, recommendationId } = await pendingRecommendation();
    const [approver, decliner] = [
      await seedUser("ADMIN"),
      await seedUser("ADMIN"),
    ];

    const { fulfilled, rejected } = settledValues(
      await raceBehindLock(lockRecommendationRow(recommendationId), [
        review(caseId, recommendationId, approver, true),
        review(caseId, recommendationId, decliner, false),
      ]),
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ code: "ALREADY_DECIDED" });
    const stored =
      await prisma.supportFinancialRecommendation.findUniqueOrThrow({
        where: { id: recommendationId },
      });
    const approvedWon = stored.decidedById === approver.userId;
    expect(stored.isApproved).toBe(approvedWon);
    expect(
      (await decidedEvents(caseId, recommendationId)).map(
        (event) => event.note,
      ),
    ).toEqual([approvedWon ? "APPROVED" : "DECLINED"]);
    expect(refundBookingPayment).toHaveBeenCalledTimes(approvedWon ? 1 : 0);
  });
});

describe("a STAFF approval through the refund door", () => {
  it("counts its own reservation once, so a refund that fits the rolling room is sent", async () => {
    const { caseId, recommendationId } = await pendingRecommendation();
    const reviewer = await seedUser("STAFF");
    Object.assign(opsAdmin, { id: reviewer.userId, role: "STAFF" });
    // ₹29,500 already today: the ₹400 remedy fits the ₹30,000 room once, not twice.
    await prisma.opsActionLog.create({
      data: {
        actorUserId: reviewer.userId,
        actorRole: "STAFF",
        surface: "supportRefunds.executeBounded",
        action: "support.refund.review",
        targetKind: "SupportFinancialRecommendation",
        targetId: randomUUID(),
        reason: "An earlier remedy",
        after: { status: "SUCCEEDED", movedPaise: 2_950_000 },
      },
    });

    const response = await reviewSupportRefundDoor(
      new NextRequest("https://db-tier.invalid/api", {
        method: "POST",
        body: JSON.stringify({
          action: "REVIEW_REFUND",
          clientActionId: randomUUID(),
          expectedUpdatedAt: await caseVersion(caseId),
          recommendationId,
          approve: true,
          reason: "Checked the session log",
          expectedRefundablePaise: PAYMENT_PAISE,
        }),
      }),
      { params: Promise.resolve({ caseId }) },
    );

    expect(response.status).toBe(200);
    const { opsActionId } = (await response.json()) as { opsActionId: string };
    const row = await prisma.opsActionLog.findUniqueOrThrow({
      where: { id: opsActionId },
    });
    expect(row.after).toMatchObject({
      status: "SUCCEEDED",
      movedPaise: 40_000,
      reservedPaise: 0,
    });
    expect(refundBookingPayment).toHaveBeenCalledTimes(1);
    expect(await rollingRefundPaise(prisma, reviewer.userId, new Date())).toBe(
      2_990_000,
    );
  });
});

describe("a retry whose refund failed after the precheck priced it", () => {
  it("still needs the typed REFUND where the execution claims the retry, and sends nothing without it", async () => {
    const { caseId, recommendationId, paymentId } = await pendingRecommendation(
      2_000_000,
      1_500_000,
    );
    const admin = await seedUser("ADMIN");
    Object.assign(opsAdmin, { id: admin.userId, role: "ADMIN" });
    // An earlier approval whose ₹15,000 refund is still PENDING: the precheck prices a no-op.
    const refund = await prisma.refund.create({
      data: {
        paymentId,
        amountPaise: BigInt(1_500_000),
        status: "PENDING",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });
    await prisma.supportFinancialRecommendation.update({
      where: { id: recommendationId },
      data: {
        decidedAt: new Date(),
        decidedById: admin.userId,
        isApproved: true,
        decisionReason: "Checked the session log",
        refundId: refund.id,
      },
    });
    // Between the precheck and the run's claim, the gateway answers FAILED.
    jest.mocked(assertMoneyOpsBudget).mockImplementationOnce(async () => {
      await prisma.refund.update({
        where: { id: refund.id },
        data: { status: "FAILED" },
      });
    });
    jest.mocked(refundBookingPayment).mockClear();

    const response = await reviewSupportRefundDoor(
      new NextRequest("https://db-tier.invalid/api", {
        method: "POST",
        body: JSON.stringify({
          action: "REVIEW_REFUND",
          clientActionId: randomUUID(),
          expectedUpdatedAt: await caseVersion(caseId),
          recommendationId,
          approve: true,
          reason: "Retry the refund",
          expectedRefundablePaise: 2_000_000,
        }),
      }),
      { params: Promise.resolve({ caseId }) },
    );

    expect(response.status).toBe(400);
    expect(((await response.json()) as { code: string }).code).toBe(
      "CONFIRM_WORD_REQUIRED",
    );
    expect(refundBookingPayment).not.toHaveBeenCalled();
  });
});
