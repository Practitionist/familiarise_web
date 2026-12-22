/**
 * @jest-environment node
 */

/**
 * The parked-capture refund door asks for the typed REFUND on a capture of ₹10,000 or
 * more, and on any capture in another currency, before any audit row or gateway call.
 */

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../../lib/auth-helpers", () =>
  jest.requireActual("../fixtures/ops-door-mocks").adminSurfaceModule(),
);
jest.mock("../../lib/backoffice/money-limit", () =>
  jest.requireActual("../fixtures/ops-door-mocks").moneyBudgetModule(),
);
let mockCapture = { amountMinor: BigInt(1_200_000), currency: "INR" };
const create = jest.fn(async (_a: unknown) => ({ id: "row" }));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    parkedCapture: { findUnique: async () => mockCapture },
    opsActionLog: { create: (a: unknown) => create(a) },
  },
}));
const refundToSource = jest.fn(async (..._a: unknown[]) => ({
  captureStatus: "REFUND_REQUESTED",
}));
jest.mock("../../lib/payments/operations/parked-capture-refund", () => ({
  ...jest.requireActual("../../lib/payments/operations/parked-capture-refund"),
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
  jest.clearAllMocks();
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
