/**
 * @vitest-environment node
 *
 * The refund of a share left to a person asks for REFUND at the typed-confirm line on the
 * server, before any audit row, as every other refund door does.
 */
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: "op-1", role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
}));
const mockAudit = vi.hoisted(() =>
  vi.fn(async function () {
    return { id: "log-1" };
  }),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { opsActionLog: { create: () => mockAudit() } },
}));
vi.mock("../../lib/backoffice/money-limit", () => ({
  assertMoneyOpsBudget: vi.fn(async () => undefined),
}));
let mockReplay = vi.hoisted(() => false);
vi.mock("../../lib/backoffice/refund-eligibility", () => ({
  assertRefundDoorOpen: async () => mockReplay,
}));
vi.mock("../../lib/backoffice/refund-doors", () => ({
  refundInFlightOr: vi.fn(),
}));
vi.mock("../../lib/backoffice/unrecorded-share", () => ({
  readUnrecordedShareRow: async () => ({
    id: "0193b2c4-0000-7000-8000-0000000000aa",
    paymentId: "pay-1",
    sharePaise: 5_000_000,
    refundKey: "seat-share:row:pay:pay-1",
  }),
  assertShareRefundFits: async () => undefined,
}));
const mockRefund = vi.hoisted(() =>
  vi.fn(async function () {
    return { amountRefundedPaise: 1_000_000 };
  }),
);
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: () => mockRefund(),
}));
vi.mock("../../lib/payments/operations/refund", () => ({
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
  vi.clearAllMocks();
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
