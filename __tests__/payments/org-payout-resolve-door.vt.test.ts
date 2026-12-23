/**
 * @vitest-environment node
 */

/**
 * The organisation door for a payout parked for reconciliation: an
 * administrator settles it as not paid, or as paid under a gateway payout id,
 * with a reason and one OpsActionLog row; refusals are states, not faults.
 */

import { beforeEach, expect, it, vi } from "vitest";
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
const resolveParked = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      status: "PROCESSING",
      amountPaise: 4_000_000,
    };
  }),
);
vi.mock("../../lib/payments/payouts", () => {
  class Coded extends Error {
    constructor(
      readonly code: string,
      message = code,
    ) {
      super(message);
    }
  }
  class PayoutNotParkedError extends Coded {
    constructor() {
      super("PAYOUT_NOT_PARKED");
    }
  }
  class GatewayPayoutAlreadyBoundError extends Coded {
    constructor() {
      super("GATEWAY_PAYOUT_ALREADY_BOUND");
    }
  }
  class ParkedPayoutGatewayCheckError extends Coded {}
  return {
    resolveParkedOrgPayout: (...a: unknown[]) => resolveParked(...a),
    PayoutNotParkedError,
    GatewayPayoutAlreadyBoundError,
    ParkedPayoutGatewayCheckError,
  };
});
const create = vi.hoisted(() =>
  vi.fn(async function (_a: unknown) {
    return { id: "row" };
  }),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { opsActionLog: { create: (a: unknown) => create(a) } },
}));

import { NextRequest } from "next/server";
import { POST } from "../../app/api/admin/org-payouts/[id]/resolve/route";
import {
  GatewayPayoutAlreadyBoundError,
  ParkedPayoutGatewayCheckError,
  PayoutNotParkedError,
} from "../../lib/payments/payouts";

const post = (body: unknown) =>
  POST(
    new NextRequest("https://x.test/api/admin/org-payouts/op_1/resolve", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: "op_1" } as never) },
  );

beforeEach(() => vi.clearAllMocks());

it("paid: binds the gateway payout id the operator gives and logs orgPayout.resolve-paid once", async () => {
  const res = await post({
    outcome: "paid",
    gatewayPayoutId: "pout_Nabc123XYZ",
    reason: "RazorpayX statement shows this transfer",
  });

  expect(res.status).toBe(200);
  expect(resolveParked).toHaveBeenCalledWith("op_1", {
    outcome: "PAID",
    gatewayPayoutId: "pout_Nabc123XYZ",
    reason: "RazorpayX statement shows this transfer",
  });
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0]).toMatchObject({
    data: {
      action: "orgPayout.resolve-paid",
      targetId: "op_1",
      actorRole: "ADMIN",
    },
  });
});

it("not paid: fails and releases through the service and logs orgPayout.resolve-not-paid", async () => {
  resolveParked.mockResolvedValueOnce({
    status: "FAILED",
    amountPaise: 4_000_000,
  });

  const res = await post({
    outcome: "not-paid",
    reason: "no debit under this reference",
  });

  expect(res.status).toBe(200);
  expect(resolveParked).toHaveBeenCalledWith("op_1", {
    outcome: "NOT_PAID",
    reason: "no debit under this reference",
  });
  expect(create.mock.calls[0][0]).toMatchObject({
    data: { action: "orgPayout.resolve-not-paid", targetId: "op_1" },
  });
});

it.each([
  ["no gateway payout id", { outcome: "paid" }],
  [
    "an id that is not a RazorpayX payout id",
    { outcome: "paid", gatewayPayoutId: "op_1" },
  ],
  ["no reason", { outcome: "not-paid", reason: "" }],
  ["an unknown outcome", { outcome: "maybe" }],
])("refuses %s before touching the payout", async (_label, body) => {
  const res = await post({ reason: "checked the statement", ...body });

  expect(res.status).toBe(400);
  expect(resolveParked).not.toHaveBeenCalled();
});

it.each<[string, () => Error, number, string]>([
  [
    "a payout that is not parked",
    () => new PayoutNotParkedError(),
    409,
    "PAYOUT_NOT_PARKED",
  ],
  [
    "a gateway id already bound to another payout",
    () => new GatewayPayoutAlreadyBoundError(),
    409,
    "GATEWAY_PAYOUT_ALREADY_BOUND",
  ],
  [
    "a gateway id the gateway does not know",
    () =>
      new ParkedPayoutGatewayCheckError(
        "GATEWAY_PAYOUT_UNKNOWN",
        "RazorpayX does not know this payout id",
      ),
    409,
    "GATEWAY_PAYOUT_UNKNOWN",
  ],
])(
  "answers %s as a refusal, and logs it",
  async (_label, error, status, code) => {
    resolveParked.mockRejectedValueOnce(error());

    const res = await post({
      outcome: "paid",
      gatewayPayoutId: "pout_Nabc123XYZ",
      reason: "statement shows the transfer",
    });

    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ code });
    expect(create).toHaveBeenCalledTimes(1);
  },
);
