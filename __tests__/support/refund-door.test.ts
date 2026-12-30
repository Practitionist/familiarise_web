/**
 * @vitest-environment node
 */

/**
 * The case refund review door: one operator's call within the money policy,
 * refused before any audit row when the review cannot run, whatever the
 * number of ADMIN rows.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));
vi.mock("../../lib/auth/step-up", async () => {
  const { NextResponse } =
    await vi.importActual<typeof import("next/server")>("next/server");
  return {
    requireFreshSession: () =>
      mockState.stale
        ? NextResponse.json(
            { error: "Confirm it is you", code: "REAUTH_REQUIRED" },
            { status: 403 },
          )
        : null,
  };
});

let mockViewer = vi.hoisted(() => "admin_a");
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: { user: { id: mockViewer, role: mockState.role } },
  }),
  requireBackofficeSurface: async (surface: BackofficeSurface) =>
    (
      await vi.importActual<
        typeof import("../../lib/auth/backoffice-permissions")
      >("../../lib/auth/backoffice-permissions")
    ).hasBackofficePermission(mockState.role, surface)
      ? { session: { user: { id: mockViewer, role: mockState.role } } }
      : {
          error: (
            await vi.importActual<typeof import("next/server")>("next/server")
          ).NextResponse.json({ code: "FORBIDDEN" }, { status: 403 }),
        },
}));
vi.mock("../../lib/backoffice/maintenance-gate", () => ({
  assertMoneyDoorsOpen: vi.fn(),
}));
vi.mock("../../lib/support/case-doors", () => ({
  releaseSupportHoldDoor: undefined,
  applySupportHoldDoor: undefined,
  voidSupportRecommendationDoor: undefined,
}));

vi.mock("../../lib/backoffice/money-limit", () => ({
  assertMoneyOpsBudget: vi.fn(),
}));

const mockState: {
  role: "ADMIN" | "STAFF";
  stale: boolean;
  caseExists: boolean;
  recommendationCaseId: string;
  recommendationAmount: number;
} = vi.hoisted(() => ({
  role: "ADMIN",
  stale: false,
  caseExists: true,
  recommendationCaseId: "case_1",
  recommendationAmount: 5_000_000,
}));
const mockRefundReviews = vi.hoisted(() => vi.fn());
const mockScopeReads = vi.hoisted(() => vi.fn());
const mockAuditRows = vi.hoisted(() => vi.fn());

vi.mock("../../lib/support/case-actions", async () => {
  const { CaseRefundReviewSchema } = await vi.importActual<
    typeof import("../../schemas/support-refund-review")
  >("../../schemas/support-refund-review");
  class CaseActionError extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly status = 409,
    ) {
      super(message);
    }
  }
  const { OpsRefusal } = await vi.importActual<
    typeof import("../../lib/backoffice/ops-refusal-error")
  >("../../lib/backoffice/ops-refusal-error");
  return {
    CaseActionError,
    CaseActionRequestSchema: CaseRefundReviewSchema,
    readCaseResolution: vi.fn(),
    // Wiring double: the real checks and staff limits are pinned in
    // __tests__/support/case-money-hardening.test.ts.
    assertCaseRefundReviewable: async (
      _tx: unknown,
      caseId: string,
      actor: { role: string },
      body: { approve: boolean },
    ) => {
      if (caseId !== mockState.recommendationCaseId)
        throw new CaseActionError(
          "NOT_FOUND",
          "Recommendation not found.",
          404,
        );
      const nothing = { paise: 0, memberPaise: 0 };
      if (!body.approve) return nothing;
      if (actor.role === "STAFF" && mockState.recommendationAmount > 500_000)
        throw new OpsRefusal("ADMIN_REQUIRED", "Needs an admin.", 403);
      return nothing;
    },
    performCaseAction: async (...args: unknown[]) => {
      mockRefundReviews(...args);
      return { ok: true };
    },
  };
});

vi.mock("../../lib/prisma", () => {
  const db = {
    // Two ADMIN rows: no door may behave differently because of the count.
    user: { count: async () => 2 },
    supportCase: {
      findFirst: async ({ where }: { where: { id: string } }) => {
        mockScopeReads(where);
        return mockState.caseExists && where.id === "case_1"
          ? {
              id: "case_1",
              ownershipScope: "PERSONAL",
              submitterUserId: "customer",
              requesterUserId: "customer",
              organizationId: null,
              appealOfDecisionId: null,
              appealOfModerationActionId: null,
            }
          : null;
      },
    },
    supportFinancialRecommendation: {
      findFirst: async () => ({
        payment: { id: "pay_1", appointmentId: "appt_1" },
      }),
    },
    opsActionLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        mockAuditRows(data);
        return { id: "log" };
      },
    },
    $transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  };
  return { __esModule: true, default: db };
});

import { NextRequest } from "next/server";
import type { BackofficeSurface } from "../../lib/auth/backoffice-permissions";
import { POST as supportRefund } from "../../app/api/support/cases/[caseId]/actions/route";
import { assertMoneyOpsBudget } from "../../lib/backoffice/money-limit";
import { OpsRefusal } from "../../lib/backoffice/ops-refusal-error";

const reviewSupportRefund = (body: Record<string, unknown> = {}) =>
  supportRefund(
    new NextRequest("https://x.test/api/support/cases/case_1/actions", {
      method: "POST",
      body: JSON.stringify({
        action: "REVIEW_REFUND",
        recommendationId: "rec_1",
        approve: true,
        reason: "The session was not delivered",
        clientActionId: "review_1",
        expectedUpdatedAt: "2026-10-20T12:00:00.000Z",
        expectedRefundablePaise: 5_000_000,
        ...body,
      }),
    }),
    { params: Promise.resolve({ caseId: "case_1" }) },
  );

beforeEach(() => {
  mockState.role = "ADMIN";
  mockState.stale = false;
  mockState.caseExists = true;
  mockState.recommendationCaseId = "case_1";
  mockState.recommendationAmount = 5_000_000;
  mockViewer = "admin_a";
  mockRefundReviews.mockReset();
  mockScopeReads.mockClear();
  mockAuditRows.mockClear();
  vi.mocked(assertMoneyOpsBudget, { deep: true }).mockReset();
  vi.mocked(assertMoneyOpsBudget, { deep: true }).mockResolvedValue(undefined);
});

describe("case refund review shares the admin money policy", () => {
  it("executes a ₹50,000 approval at once with two ADMIN rows, and audits it", async () => {
    const response = await reviewSupportRefund();
    expect(response.status).toBe(200);
    expect(mockRefundReviews).toHaveBeenCalledWith(
      "case_1",
      { userId: "admin_a", role: "ADMIN" },
      expect.objectContaining({
        action: "REVIEW_REFUND",
        recommendationId: "rec_1",
        expectedRefundablePaise: 5_000_000,
      }),
    );
    expect(assertMoneyOpsBudget).toHaveBeenCalledWith("admin_a");
    expect(mockAuditRows).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "support.refund.review",
        targetId: "rec_1",
        after: expect.objectContaining({ caseId: "case_1", approved: true }),
      }),
    );
  });

  it("rejects a high-value recommendation directly and audits the review", async () => {
    const response = await reviewSupportRefund({ approve: false });
    expect(response.status).toBe(200);
    expect(mockRefundReviews).toHaveBeenCalledWith(
      "case_1",
      { userId: "admin_a", role: "ADMIN" },
      expect.objectContaining({ approve: false }),
    );
    expect(mockAuditRows).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "support.refund.review",
        after: expect.objectContaining({ approved: false }),
      }),
    );
  });

  it.each(["missing-case", "other-case-recommendation"])(
    "refuses %s before any audit row or execution",
    async (scenario) => {
      if (scenario === "missing-case") mockState.caseExists = false;
      if (scenario === "other-case-recommendation")
        mockState.recommendationCaseId = "case_other";
      const response = await reviewSupportRefund();
      expect(response.status).toBe(404);
      expect(mockAuditRows).not.toHaveBeenCalled();
      expect(mockRefundReviews).not.toHaveBeenCalled();
    },
  );

  it("lets staff execute within the limit, and refuses above it before any audit row", async () => {
    mockState.role = "STAFF";
    mockViewer = "staff_a";
    mockState.recommendationAmount = 400_000;
    expect((await reviewSupportRefund()).status).toBe(200);
    mockAuditRows.mockClear();
    mockState.recommendationAmount = 5_000_000;
    const refused = await reviewSupportRefund();
    expect(refused.status).toBe(403);
    expect((await refused.json()).code).toBe("ADMIN_REQUIRED");
    expect(mockAuditRows).not.toHaveBeenCalled();
    expect(mockRefundReviews).toHaveBeenCalledTimes(1);
  });

  it("refuses an approval without the previewed refundable balance", async () => {
    const response = await reviewSupportRefund({
      expectedRefundablePaise: undefined,
    });
    expect(response.status).toBe(400);
    expect(mockRefundReviews).not.toHaveBeenCalled();
  });

  it.each(["stale-session", "short-reason"])(
    "refuses %s before case reads or execution",
    async (scenario) => {
      if (scenario === "stale-session") mockState.stale = true;
      const response = await reviewSupportRefund(
        scenario === "short-reason" ? { reason: "ok" } : {},
      );
      expect(response.status).toBe(scenario === "short-reason" ? 400 : 403);
      expect(mockScopeReads).not.toHaveBeenCalled();
      expect(mockRefundReviews).not.toHaveBeenCalled();
    },
  );

  it("applies the shared execution budget before a refund can run", async () => {
    mockState.recommendationAmount = 1000;
    vi.mocked(assertMoneyOpsBudget, { deep: true }).mockRejectedValueOnce(
      new OpsRefusal("RATE_LIMITED", "Wait and try again.", 429),
    );
    const response = await reviewSupportRefund();
    expect(response.status).toBe(429);
    expect(mockRefundReviews).not.toHaveBeenCalled();
  });
});
