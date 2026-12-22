/** @vitest-environment node */
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("../../lib/novu/stage-bell", () => ({
  stageBell: vi.fn(async () => null),
}));
vi.mock("../../lib/email/deliver", () => ({
  stage: vi.fn(async () => null),
}));
vi.mock("../../lib/data/public-cache", () => ({
  purgeReviewSurfaces: vi.fn(),
}));
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: vi.fn(),
}));
vi.mock("../../lib/support/case-access", () => ({
  canCorrespondOnCase: vi.fn(async () => true),
  caseCorrespondentIds: vi.fn(async () => []),
}));
vi.mock("../../lib/prisma", () => {
  const db = {
    supportCase: {
      findFirst: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      updateMany: vi.fn(),
    },
    supportCaseDecision: { findUnique: vi.fn() },
    moderationAction: { findUnique: vi.fn() },
    supportCaseSubject: { findFirst: vi.fn() },
    supportCaseEvent: { create: vi.fn() },
    supportFinancialRecommendation: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    payment: { findFirst: vi.fn() },
    $transaction: vi.fn(),
  };
  db.$transaction.mockImplementation((callback: (tx: typeof db) => unknown) =>
    callback(db),
  );
  return { __esModule: true, default: db };
});

import prisma from "../../lib/prisma";
import { refundBookingPayment } from "../../lib/payments/operations/booking-refund";
import {
  CaseActionError,
  performCaseAction,
} from "../../lib/support/case-actions";

const db = await vi.hoisted(async () => {
  const { default: prisma } = await import("../../lib/prisma");
  return vi.mocked(prisma, { shallow: false });
});
const updatedAt = new Date("2026-10-20T10:00:00Z");
const admin = { userId: "admin-2", role: "ADMIN" as const };
const supportCase = {
  id: "case-1",
  referenceNumber: "FAM-2026-000001",
  title: "Refund help",
  organizationId: null,
  ownershipScope: "PERSONAL",
  requesterUserId: "customer",
  submitterUserId: "customer",
  appointmentId: "appt-1",
  externalRequesterEmail: null,
  appealOfDecisionId: null,
  appealOfModerationActionId: null,
  deletedAt: null,
  updatedAt,
};
const review = (approve: boolean) => ({
  action: "REVIEW_REFUND" as const,
  clientActionId: "review-1",
  expectedUpdatedAt: updatedAt.toISOString(),
  recommendationId: "rec-1",
  approve,
  reason: "Checked the session record",
});

beforeEach(() => {
  vi.clearAllMocks();
  db.supportCase.findFirst.mockResolvedValue(supportCase as never);
  db.supportCase.findUniqueOrThrow.mockResolvedValue(supportCase as never);
  db.supportCase.updateMany.mockResolvedValue({ count: 1 });
  db.supportCaseSubject.findFirst.mockResolvedValue(null);
  db.payment.findFirst.mockResolvedValue({
    id: "pay-1",
    amountPaise: 500_000,
    paymentIntent: "pi_1",
    refunds: [],
    disputes: [],
  } as never);
});

it("refuses a refund review that loses the claim race to another reviewer", async () => {
  db.supportFinancialRecommendation.findFirst.mockResolvedValueOnce({
    id: "rec-1",
    caseId: "case-1",
    paymentId: "pay-1",
    amountPaise: BigInt(100_000),
    decidedAt: null,
    isApproved: null,
    refund: null,
  } as never);
  db.supportFinancialRecommendation.updateMany.mockResolvedValue({ count: 0 });

  const outcome = performCaseAction("case-1", admin, review(false));

  await expect(outcome).rejects.toBeInstanceOf(CaseActionError);
  await expect(outcome).rejects.toMatchObject({ code: "CONFLICT" });
  expect(db.supportFinancialRecommendation.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { id: "rec-1", decidedAt: null },
    }),
  );
  expect(refundBookingPayment).not.toHaveBeenCalled();
});

it("refuses the claim race loser whose serializable retry finds the approval already taken", async () => {
  // Under SERIALIZABLE the loser's CAS aborts with 40001; the retry then reads
  // the winner's approval, which must not route the loser into the refund retry.
  db.supportFinancialRecommendation.findFirst.mockResolvedValueOnce({
    id: "rec-1",
    caseId: "case-1",
    paymentId: "pay-1",
    amountPaise: BigInt(100_000),
    proposedById: "staff-1",
    decidedAt: updatedAt,
    decidedById: "admin-1",
    isApproved: true,
    voidedAt: null,
    refund: null,
  } as never);

  const outcome = performCaseAction("case-1", admin, {
    ...review(true),
    expectedRefundablePaise: 500_000,
  });

  await expect(outcome).rejects.toMatchObject({
    code: "CONFLICT",
    status: 409,
    message:
      "Someone else reviewed this recommendation first. Reload the case to see their decision.",
  });
  expect(db.supportFinancialRecommendation.updateMany).not.toHaveBeenCalled();
  expect(db.supportCaseEvent.create).not.toHaveBeenCalled();
  expect(refundBookingPayment).not.toHaveBeenCalled();
});

it("refuses an opposite decision on an already decided recommendation", async () => {
  db.supportFinancialRecommendation.findFirst.mockResolvedValueOnce({
    id: "rec-1",
    caseId: "case-1",
    decidedAt: updatedAt,
    isApproved: false,
  } as never);

  await expect(
    performCaseAction("case-1", admin, review(true)),
  ).rejects.toMatchObject({ code: "ALREADY_DECIDED" });
  expect(db.supportFinancialRecommendation.updateMany).not.toHaveBeenCalled();
  expect(refundBookingPayment).not.toHaveBeenCalled();
});

it("lets the operator who made the appealed decision review a refund on the appeal", async () => {
  db.supportCase.findFirst.mockResolvedValue({
    ...supportCase,
    appealOfDecisionId: "decision-1",
  } as never);
  db.supportCaseDecision.findUnique.mockResolvedValue({
    decidedById: "admin-2",
  } as never);
  db.supportFinancialRecommendation.findFirst.mockResolvedValueOnce({
    id: "rec-1",
    caseId: "case-1",
    paymentId: "pay-1",
    amountPaise: BigInt(100_000),
    decidedAt: null,
    isApproved: null,
    refund: null,
  } as never);
  db.supportFinancialRecommendation.updateMany.mockResolvedValue({ count: 1 });

  await expect(
    performCaseAction("case-1", admin, review(false)),
  ).resolves.toMatchObject({ isApproved: false, decidedById: "admin-2" });
});

it("refuses staff an admin-only money action", async () => {
  await expect(
    performCaseAction(
      "case-1",
      { userId: "staff-1", role: "STAFF" },
      {
        action: "VOID_RECOMMENDATION",
        clientActionId: "void-1",
        expectedUpdatedAt: updatedAt.toISOString(),
        recommendationId: "rec-1",
        reason: "Gateway refused the refund",
      },
    ),
  ).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
  expect(db.$transaction).not.toHaveBeenCalled();
});
