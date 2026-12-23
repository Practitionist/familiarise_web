/**
 * @vitest-environment node
 */

/**
 * The dev mock webhook settles a payout through one body for both outcomes:
 * it stamps a provider id when the payout has none, then hands the real payout
 * webhook handler COMPLETED or FAILED, and answers the sentence of its event.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
const mockFindFirst = vi.hoisted(() => vi.fn());
const mockUpdate = vi.hoisted(() => vi.fn());
const mockHandlePayoutWebhook = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    expertPayout: {
      findFirst: (...a: unknown[]) => mockFindFirst(...a),
      update: (...a: unknown[]) => mockUpdate(...a),
    },
  },
}));
vi.mock("@/lib/payments/webhooks/handlers", () => ({
  handlePaymentSuccess: vi.fn(),
}));
vi.mock("@/lib/payments/payouts/payout-service", () => ({
  handlePayoutWebhook: (...a: unknown[]) => mockHandlePayoutWebhook(...a),
}));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/dev/mock-webhook/route";

const setNodeEnv = (value: string) => {
  (process.env as Record<string, string | undefined>).NODE_ENV = value;
};
const originalNodeEnv = process.env.NODE_ENV;
beforeEach(() => {
  vi.clearAllMocks();
  setNodeEnv("development");
});
afterAll(() => setNodeEnv(originalNodeEnv ?? "test"));

const post = async (body: Record<string, unknown>) => {
  const res = await POST(
    new NextRequest("http://localhost/api/dev/mock-webhook", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: await res.json() };
};

describe("POST /api/dev/mock-webhook — refunds", () => {
  it("has no refund event: a refund goes through the real refund doors", async () => {
    const { status, json } = await post({
      event: "refund.created",
      paymentId: "pay-1",
    });
    expect(status).toBe(400);
    expect(json.message).toBe(
      "Unsupported event: refund.created. Supported: payment.captured, order.paid, payout.processed, payout.rejected",
    );
  });
});

describe("POST /api/dev/mock-webhook — payout events", () => {
  it("answers 400 when the payout id is missing, for either outcome", async () => {
    for (const event of ["payout.processed", "payout.rejected"]) {
      expect(await post({ event })).toEqual({
        status: 400,
        json: { success: false, event, message: "payoutId is required" },
      });
    }
    expect(mockHandlePayoutWebhook).not.toHaveBeenCalled();
  });

  it("answers 400 when no payout matches", async () => {
    mockFindFirst.mockResolvedValue(null);

    expect(await post({ event: "payout.processed", payoutId: "po-1" })).toEqual(
      {
        status: 400,
        json: {
          success: false,
          event: "payout.processed",
          message: "Payout not found",
        },
      },
    );
    expect(mockHandlePayoutWebhook).not.toHaveBeenCalled();
  });

  it("completes a payout that already has a provider id without touching the row", async () => {
    mockFindFirst.mockResolvedValue({ id: "po-1", providerPayoutId: "pout_9" });

    const out = await post({ event: "payout.processed", payoutId: "po-1" });

    expect(out).toEqual({
      status: 200,
      json: {
        success: true,
        event: "payout.processed",
        message: "Payout marked as completed and earnings marked as paid",
        data: { payoutId: "po-1" },
      },
    });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockHandlePayoutWebhook).toHaveBeenCalledWith(
      "RAZORPAY",
      "pout_9",
      "COMPLETED",
      undefined,
    );
  });

  it("stamps a mock provider id on a payout without one, then fails it with the mock reason", async () => {
    mockFindFirst.mockResolvedValue({ id: "po-2", providerPayoutId: null });

    const out = await post({ event: "payout.rejected", payoutId: "po-2" });

    expect(out.json).toMatchObject({
      success: true,
      event: "payout.rejected",
      message: "Payout marked as failed",
      data: { payoutId: "po-2" },
    });
    const stamped = mockUpdate.mock.calls[0][0].data.providerPayoutId;
    expect(stamped).toMatch(/^mock_pout_\d+$/);
    expect(mockHandlePayoutWebhook).toHaveBeenCalledWith(
      "RAZORPAY",
      stamped,
      "FAILED",
      "Mock rejection for testing",
    );
  });
});
