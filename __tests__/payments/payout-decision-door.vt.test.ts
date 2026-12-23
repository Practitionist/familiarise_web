/**
 * @vitest-environment node
 */

/**
 * #1771 K-4 — approving a payout needs a reason like rejecting one does, and
 * a decision writes one OpsActionLog row naming the decision. The same door
 * settles a payout parked for reconciliation: not paid, or paid under a
 * gateway payout id.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: vi.fn(async function () {
    return {
      session: {
        user: { id: "admin_1", role: "ADMIN" },
        session: { createdAt: new Date() },
      },
    };
  }),
}));
const approvePayout = vi.hoisted(() => vi.fn(async () => {}));
const resolveParked = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      status: "PROCESSING",
      amountPaise: 900000,
    };
  }),
);
vi.mock("../../lib/payments/payouts", () => {
  class PayoutNotParkedError extends Error {
    readonly code = "PAYOUT_NOT_PARKED" as const;
  }
  class GatewayPayoutAlreadyBoundError extends Error {
    readonly code = "GATEWAY_PAYOUT_ALREADY_BOUND" as const;
  }
  class ParkedPayoutGatewayCheckError extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    approvePayout: (...a: unknown[]) => approvePayout(...(a as [])),
    resolveParkedConsultantPayout: (...a: unknown[]) => resolveParked(...a),
    PayoutNotParkedError,
    GatewayPayoutAlreadyBoundError,
    ParkedPayoutGatewayCheckError,
    rejectPayout: vi.fn(),
    getPayoutById: vi.fn(),
  };
});
const create = vi.hoisted(() =>
  vi.fn(async function (_a: unknown) {
    return { id: "row" };
  }),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertPayout: {
      findUnique: vi.fn(async function () {
        return {
          status: "PENDING",
          isInstant: true,
          amountPaise: 900000,
        };
      }),
    },
    opsActionLog: { create: (a: unknown) => create(a) },
  },
}));

import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { POST } from "../../app/api/admin/payouts/[id]/route";
import { payoutListWhere } from "../../lib/api/operators/payouts";
import { PayoutExpertPausedError } from "../../lib/payments/payouts/payout-controls";
import {
  ParkedPayoutGatewayCheckError,
  PayoutNotParkedError,
} from "../../lib/payments/payouts";

const post = (body: unknown) =>
  POST(
    new NextRequest("https://x.test/api/admin/payouts/po_1", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: "po_1" } as never) },
  );

beforeEach(() => vi.clearAllMocks());

it("refuses an approval without a reason before touching the payout", async () => {
  const res = await post({ action: "approve" });
  expect(res.status).toBe(400);
  expect(approvePayout).not.toHaveBeenCalled();
});

it("answers 409 EXPERT_PAYOUTS_PAUSED when the payout's expert is paused", async () => {
  approvePayout.mockRejectedValueOnce(new PayoutExpertPausedError("cp_1"));
  const res = await post({ action: "approve", reason: "verified bank proof" });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    code: "EXPERT_PAYOUTS_PAUSED",
    error:
      "This expert's payouts are paused. Resume them before approving a payout.",
  });
});

it("refuses an approval of ₹10,000 or more without the typed word before any audit row, and takes it with the word", async () => {
  const large = { status: "PENDING", isInstant: false, amountPaise: 1_250_000 };
  vi.mocked(prisma.expertPayout.findUnique, { deep: true })
    .mockResolvedValueOnce(large as never)
    .mockResolvedValueOnce(large as never)
    .mockResolvedValueOnce(large as never);
  const refused = await post({ action: "approve", reason: "Bank verified" });
  expect(refused.status).toBe(400);
  expect((await refused.json()).code).toBe("CONFIRM_WORD_REQUIRED");
  expect(approvePayout).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  const res = await post({
    action: "approve",
    reason: "Bank verified",
    confirm: "APPROVE",
  });
  expect(res.status).toBe(200);
  expect(approvePayout).toHaveBeenCalledTimes(1);
});

it("approves with a reason and logs payout.approve once", async () => {
  const res = await post({ action: "approve", reason: "verified bank proof" });
  expect(res.status).toBe(200);
  expect(approvePayout).toHaveBeenCalledWith("po_1", "admin_1");
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0]).toMatchObject({
    data: { action: "payout.approve", targetId: "po_1", actorRole: "ADMIN" },
  });
});

describe("settling a payout parked for reconciliation", () => {
  it("binds the gateway payout id the operator gives and logs payout.resolve-paid once", async () => {
    const res = await post({
      action: "resolve-paid",
      gatewayPayoutId: "pout_Nabc123XYZ",
      reason: "RazorpayX statement shows this transfer",
    });

    expect(res.status).toBe(200);
    expect(resolveParked).toHaveBeenCalledWith("po_1", {
      outcome: "PAID",
      gatewayPayoutId: "pout_Nabc123XYZ",
      reason: "RazorpayX statement shows this transfer",
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({
      data: { action: "payout.resolve-paid", targetId: "po_1" },
    });
  });

  it.each([
    ["no gateway payout id", { action: "resolve-paid" }],
    [
      "an id that is not a RazorpayX payout id",
      { action: "resolve-paid", gatewayPayoutId: "po_1" },
    ],
    ["no reason", { action: "resolve-not-paid", reason: "" }],
  ])("refuses %s before touching the payout", async (_label, body) => {
    const res = await post({ reason: "checked the statement", ...body });

    expect(res.status).toBe(400);
    expect(resolveParked).not.toHaveBeenCalled();
  });

  it("fails and releases on not-paid, and answers 409 when the payout is not parked", async () => {
    const ok = await post({
      action: "resolve-not-paid",
      reason: "no debit under this reference",
    });
    expect(ok.status).toBe(200);
    expect(resolveParked).toHaveBeenLastCalledWith("po_1", {
      outcome: "NOT_PAID",
      reason: "no debit under this reference",
    });

    resolveParked.mockRejectedValueOnce(new PayoutNotParkedError("not parked"));
    const refused = await post({
      action: "resolve-not-paid",
      reason: "no debit under this reference",
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "PAYOUT_NOT_PARKED" });
    expect(approvePayout).not.toHaveBeenCalled();
  });
});

it.each([
  "GATEWAY_KNOWS_PAYOUT",
  "GATEWAY_PAYOUT_UNKNOWN",
  "GATEWAY_UNREADABLE",
] as const)(
  "answers 409 %s when the gateway check refuses the resolution, and logs the refusal",
  async (code) => {
    resolveParked.mockRejectedValueOnce(
      new ParkedPayoutGatewayCheckError(code, "refused by the gateway check"),
    );

    const res = await post({
      action: "resolve-not-paid",
      reason: "no debit under this reference",
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code });
    expect(create).toHaveBeenCalledTimes(1);
  },
);

it("the operator list can show only the payouts parked for reconciliation", () => {
  expect(payoutListWhere({ needsReconciliation: true })).toEqual({
    AND: [{ status: "PROCESSING", needsReconciliationAt: { not: null } }],
  });
});

it("the parked filter narrows a chosen status or group and never replaces it", () => {
  const parked = { status: "PROCESSING", needsReconciliationAt: { not: null } };
  // Paid payouts that are parked: no row is both, so the list is empty, not the parked set.
  expect(payoutListWhere({ group: "paid", needsReconciliation: true })).toEqual(
    { status: "COMPLETED", AND: [parked] },
  );
  expect(
    payoutListWhere({ status: "FAILED", needsReconciliation: true }),
  ).toEqual({ status: "FAILED", AND: [parked] });
});
