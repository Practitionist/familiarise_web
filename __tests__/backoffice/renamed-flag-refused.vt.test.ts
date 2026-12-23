/**
 * @vitest-environment node
 */

/**
 * A money request naming a renamed flag by its old key is refused with 400,
 * so it never runs with the flag dropped.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockTransaction = vi.hoisted(() => vi.fn());
const mockPerformCaseAction = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: { $transaction: (...a: unknown[]) => mockTransaction(...a) },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  }),
  requireApiAuth: async () => ({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  }),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("@/lib/support/case-doors", () => ({
  releaseSupportHoldDoor: undefined,
  applySupportHoldDoor: undefined,
  voidSupportRecommendationDoor: undefined,
}));
vi.mock("@/lib/support/refund-door", () => ({
  reviewSupportRefundDoor: undefined,
}));
vi.mock("@/lib/support/case-actions", async () => ({
  ...(await vi.importActual<typeof import("@/lib/support/case-actions")>(
    "@/lib/support/case-actions",
  )),
  performCaseAction: (...a: unknown[]) => mockPerformCaseAction(...a),
}));

import { PATCH as patchReferrals } from "@/app/api/admin/referrals/config/route";
import { POST as recordTdsFiling } from "@/app/api/admin/tds/route";
import { POST as supportAction } from "@/app/api/support/cases/[caseId]/actions/route";

const request = (body: unknown) =>
  new NextRequest("https://example.test/api", {
    method: "POST",
    body: JSON.stringify(body),
  });

beforeEach(() => {
  mockTransaction.mockReset().mockResolvedValue({ response: {} });
  mockPerformCaseAction.mockReset().mockResolvedValue({});
});

it("a support refund naming releaseSeat recommends nothing", async () => {
  const res = await supportAction(
    request({
      action: "RECOMMEND_REFUND",
      clientActionId: "a-1",
      expectedUpdatedAt: "2026-12-01T00:00:00.000Z",
      paymentId: "pay-1",
      amountPaise: 50_000,
      reason: "The expert did not attend",
      releaseSeat: true,
    }),
    { params: Promise.resolve({ caseId: "case-1" }) },
  );
  expect(res.status).toBe(400);
  expect(mockPerformCaseAction).not.toHaveBeenCalled();
});

it("a TDS filing naming reportedInForm26Q marks nothing filed", async () => {
  const res = await recordTdsFiling(
    request({
      financialYear: "2026-27",
      quarter: 2,
      filingDate: "2026-12-01",
      ackNumber: "ACK-1",
      reason: "Pending until TRACES confirms",
      reportedInForm26Q: false,
    }),
    { params: Promise.resolve({}) },
  );
  expect(res.status).toBe(400);
  expect(mockTransaction).not.toHaveBeenCalled();
});

it("a referral pause naming paused saves nothing", async () => {
  const res = await patchReferrals(
    request({
      expectedVersion: 3,
      monthlyBudgetPaise: 5_000_000,
      reason: "Pausing after an abuse report",
      paused: true,
    }),
    { params: Promise.resolve({}) },
  );
  expect(res.status).toBe(400);
  expect(mockTransaction).not.toHaveBeenCalled();
});
