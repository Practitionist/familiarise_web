/**
 * @vitest-environment node
 */

/**
 * The parked-capture refund door asks for the typed REFUND on a capture of ₹10,000 or
 * more, and on any capture in another currency, before any audit row or gateway call.
 */

import { beforeEach, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("../fixtures/ops-door-mocks.vt")>(
      "../fixtures/ops-door-mocks.vt",
    )
  ).adminSurfaceModule(),
);
vi.mock("../../lib/backoffice/money-limit", async () =>
  (
    await vi.importActual<typeof import("../fixtures/ops-door-mocks.vt")>(
      "../fixtures/ops-door-mocks.vt",
    )
  ).moneyBudgetModule(),
);
let mockCapture = vi.hoisted(() => ({
  amountMinor: BigInt(1_200_000),
  currency: "INR",
}));
const create = vi.hoisted(() =>
  vi.fn(async function (_a: unknown) {
    return { id: "row" };
  }),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    parkedCapture: { findUnique: async () => mockCapture },
    opsActionLog: { create: (a: unknown) => create(a) },
  },
}));
const refundToSource = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      captureStatus: "REFUND_REQUESTED",
    };
  }),
);
vi.mock("../../lib/payments/operations/parked-capture-refund", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/operations/parked-capture-refund")
  >("../../lib/payments/operations/parked-capture-refund")),
  refundParkedCaptureToSource: (...a: unknown[]) => refundToSource(...a),
}));

import { NextRequest } from "next/server";
import { POST } from "../../app/api/admin/refunds/parked-capture/route";

const refund = (extra: Record<string, unknown> = {}) =>
  POST(
    new NextRequest("https://x.test/api/admin/refunds/parked-capture", {
      method: "POST",
      body: JSON.stringify({
        gatewayPaymentId: "pay_Parked1",
        reason: "No booking behind this capture",
        ...extra,
      }),
    }),
    { params: Promise.resolve({}) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockCapture = { amountMinor: BigInt(1_200_000), currency: "INR" };
});

it.each([
  ["₹12,000", BigInt(1_200_000), "INR"],
  ["a capture in another currency", BigInt(5_000), "USD"],
])(
  "refuses %s without the typed REFUND, and sends it with the word",
  async (_label, amountMinor, currency) => {
    mockCapture = { amountMinor, currency };
    const refused = await refund();
    expect(refused.status).toBe(400);
    expect((await refused.json()).code).toBe("CONFIRM_WORD_REQUIRED");
    expect(refundToSource).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect((await refund({ confirm: "REFUND" })).status).toBe(200);
    expect(refundToSource).toHaveBeenCalledTimes(1);
  },
);

it("needs no word below ₹10,000", async () => {
  mockCapture = { amountMinor: BigInt(999_999), currency: "INR" };
  expect((await refund()).status).toBe(200);
});
