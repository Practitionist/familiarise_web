/**
 * @jest-environment node
 *
 * The refund of a share left to a person asks for REFUND at the typed-confirm line on the
 * server, before any audit row, as every other refund door does.
 */
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: "op-1", role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
}));
const mockAudit = jest.fn(async () => ({ id: "log-1" }));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { opsActionLog: { create: () => mockAudit() } },
}));
jest.mock("../../lib/backoffice/money-limit", () => ({
  assertMoneyOpsBudget: jest.fn(async () => undefined),
}));
let mockReplay = false;
jest.mock("../../lib/backoffice/refund-eligibility", () => ({
  assertRefundDoorOpen: async () => mockReplay,
}));
jest.mock("../../lib/backoffice/refund-doors", () => ({
  refundablePaymentPaise: async () => 5_000_000,
  refundInFlightOr: jest.fn(),
}));
jest.mock("../../lib/backoffice/unrecorded-share", () => ({
  readUnrecordedShareRow: async () => ({
    id: "0193b2c4-0000-7000-8000-0000000000aa",
    paymentId: "pay-1",
    sharePaise: 5_000_000,
    refundKey: "seat-share:row:pay:pay-1",
  }),
  assertNotClosedNothingOwed: async () => undefined,
  assertNoOwedRefund: async () => undefined,
  shareRefundCapPaise: () => 5_000_000,
}));
const mockRefund = jest.fn(async () => ({ amountRefundedPaise: 1_000_000 }));
jest.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: () => mockRefund(),
}));
jest.mock("../../lib/payments/operations/refund", () => ({
  RefundReplayExpiredError: class extends Error {},
}));

import { NextRequest } from "next/server";
import { POST } from "../../app/api/admin/refunds/unrecorded-share/route";

const send = (body: Record<string, unknown>) =>
  POST(
    new NextRequest("http://localhost/api/admin/refunds/unrecorded-share", {
      method: "POST",
      body: JSON.stringify({
        rowId: "0193b2c4-0000-7000-8000-0000000000aa",
        paymentId: "pay-1",
        reason: "the learner was owed the rest",
        ...body,
      }),
    }),
    { params: Promise.resolve({}) },
  );

beforeEach(() => {
  jest.clearAllMocks();
  mockReplay = false;
});

it("refuses ₹10,000 without the word, before any audit row or refund", async () => {
  const res = await send({ amountPaise: 1_000_000 });
  expect(res.status).toBe(400);
  expect((await res.json()).code).toBe("CONFIRM_WORD_REQUIRED");
  expect(mockAudit).not.toHaveBeenCalled();
  expect(mockRefund).not.toHaveBeenCalled();
});

it.each([
  [
    "₹10,000 with the word",
    { amountPaise: 1_000_000, confirm: "REFUND" },
    false,
  ],
  ["less than ₹10,000 without it", { amountPaise: 999_900 }, false],
  [
    "a replay, which sends nothing new, without it",
    { amountPaise: 1_000_000 },
    true,
  ],
])("lets %s through", async (_case, body, replay) => {
  mockReplay = replay;
  expect((await send(body)).status).toBe(200);
  expect(mockRefund).toHaveBeenCalledTimes(1);
});
