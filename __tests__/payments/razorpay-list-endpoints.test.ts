/**
 * @vitest-environment node
 */

/**
 * The two account-wide list reads the discovery passes page through. The SDK
 * is mocked at its constructor, so these pin the request each wrapper sends
 * and the entity it accepts; neither is a statement about the live gateway.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
process.env.RAZORPAY_KEY_ID = "rzp_test_key";
process.env.RAZORPAY_SECRET = "rzp_test_secret";

const rzp = vi.hoisted(() => ({
  refundsFetch: vi.fn(),
  refundsAll: vi.fn(),
  disputesAll: vi.fn(),
}));

vi.mock("razorpay", () => {
  return {
    default: vi.fn().mockImplementation(function () {
      return {
        refunds: {
          all: (...a: unknown[]) => rzp.refundsAll(...a),
          fetch: (...a: unknown[]) => rzp.refundsFetch(...a),
        },
        disputes: { all: (...a: unknown[]) => rzp.disputesAll(...a) },
      };
    }),
  };
});

import {
  fetchRazorpayRefundEntity,
  getRazorpayCircuitStatus,
  listRazorpayRefundsCreatedBetween,
  resetRazorpayCircuitBreakerForTesting,
} from "@/lib/payments/core/razorpay";
import { listRazorpayDisputes } from "@/lib/payments/core/razorpay-disputes";

const listedRefund = {
  id: "rfnd_1",
  entity: "refund",
  payment_id: "pay_1",
  amount: 50_000,
  currency: "INR",
  status: "processed",
  notes: { reservationId: "res_1" },
  created_at: 1_700_000_100,
};

const listedDispute = {
  id: "disp_1",
  entity: "dispute",
  payment_id: "pay_1",
  amount: 50_000,
  currency: "INR",
  amount_deducted: 50_000,
  reason_code: "chargeback",
  respond_by: 1_700_600_000,
  status: "lost",
  phase: "chargeback",
  created_at: 1_700_000_000,
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each([
  {
    list: "refunds",
    sdk: rzp.refundsAll,
    item: listedRefund,
    read: () => listRazorpayRefundsCreatedBetween({ from: 1, to: 2 }, 100, 0),
  },
  {
    list: "disputes",
    sdk: rzp.disputesAll,
    item: listedDispute,
    read: () => listRazorpayDisputes(100, 0),
  },
])("a rate-limited $list list", ({ sdk, item, read }) => {
  const limited = {
    statusCode: 429,
    error: { code: "BAD_REQUEST_ERROR", description: "Too many requests" },
  };
  /** The breaker loads lazily, so the first call lands after a real import. */
  const waitOutTheLimit = async () => {
    await vi.waitFor(() => expect(sdk).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(4_000);
  };
  beforeEach(() => {
    resetRazorpayCircuitBreakerForTesting();
    vi.useFakeTimers();
    sdk.mockReset();
  });

  it("waits the limit out twice and answers", async () => {
    sdk
      .mockRejectedValueOnce(limited)
      .mockRejectedValueOnce(limited)
      .mockResolvedValueOnce({ items: [item] });

    const page = read();
    await waitOutTheLimit();

    await expect(page).resolves.toHaveLength(1);
    expect(sdk).toHaveBeenCalledTimes(3);
    expect((await getRazorpayCircuitStatus()).totalRequests).toBe(1);
  });

  it("starts no further try once the call's time is spent", async () => {
    sdk.mockImplementation(
      () =>
        new Promise((_, reject) => setTimeout(() => reject(limited), 29_900)),
    );

    const refused = expect(read()).rejects.toThrow("Too many requests");
    await vi.waitFor(() => expect(sdk).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(40_000);

    await refused;
    expect(sdk).toHaveBeenCalledTimes(1);
  });

  it("gives up after the second wait, naming the limit", async () => {
    sdk.mockRejectedValue(limited);

    const refused = expect(read()).rejects.toThrow("Too many requests");
    await waitOutTheLimit();

    await refused;
    expect(sdk).toHaveBeenCalledTimes(3);
  });

  it("does not repeat any other refusal", async () => {
    sdk.mockRejectedValue({
      statusCode: 500,
      error: { code: "SERVER_ERROR", description: "down" },
    });

    await expect(read()).rejects.toThrow("down");
    expect(sdk).toHaveBeenCalledTimes(1);
  });
});

describe("listRazorpayRefundsCreatedBetween", () => {
  it("asks for one page of the window and returns the listed refunds", async () => {
    rzp.refundsAll.mockResolvedValue({
      entity: "collection",
      count: 1,
      items: [listedRefund],
    });

    const page = await listRazorpayRefundsCreatedBetween(
      { from: 1_700_000_000, to: 1_700_003_600 },
      100,
      200,
    );

    expect(rzp.refundsAll).toHaveBeenCalledWith({
      from: 1_700_000_000,
      to: 1_700_003_600,
      count: 100,
      skip: 200,
    });
    expect(page).toEqual([
      {
        id: "rfnd_1",
        payment_id: "pay_1",
        amount: 50_000,
        currency: "INR",
        status: "processed",
        notes: { reservationId: "res_1" },
        created_at: 1_700_000_100,
      },
    ]);
  });

  it("rejects a page holding an item without a payment id", async () => {
    rzp.refundsAll.mockResolvedValue({
      items: [{ ...listedRefund, payment_id: undefined }],
    });

    await expect(
      listRazorpayRefundsCreatedBetween({ from: 1, to: 2 }, 100, 0),
    ).rejects.toThrow();
  });

  it("turns the SDK's plain error object into an Error that names the answer", async () => {
    rzp.refundsAll.mockRejectedValue({
      statusCode: 400,
      error: { code: "BAD_REQUEST_ERROR", description: "from is invalid" },
    });

    await expect(
      listRazorpayRefundsCreatedBetween({ from: 1, to: 2 }, 100, 0),
    ).rejects.toThrow("from is invalid");
  });

  it("gives up on a list call that never answers", async () => {
    vi.useFakeTimers();
    rzp.refundsAll.mockReturnValue(new Promise(() => undefined));

    const outcome = listRazorpayRefundsCreatedBetween(
      { from: 1, to: 2 },
      100,
      0,
    ).then(
      () => "answered",
      (error: unknown) => (error instanceof Error ? error.message : "other"),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await outcome).toMatch(/refunds\.all timed out/);
  });
});

describe("fetchRazorpayRefundEntity", () => {
  it("reads one refund by id and returns it in the listed shape", async () => {
    rzp.refundsFetch.mockResolvedValue({ ...listedRefund, status: "pending" });

    const refund = await fetchRazorpayRefundEntity("rfnd_1");

    expect(rzp.refundsFetch).toHaveBeenCalledWith("rfnd_1");
    expect(refund).toEqual({
      id: "rfnd_1",
      payment_id: "pay_1",
      amount: 50_000,
      currency: "INR",
      status: "pending",
      notes: { reservationId: "res_1" },
      created_at: 1_700_000_100,
    });
  });

  it("rejects an answer without a payment id, and names the gateway's refusal", async () => {
    rzp.refundsFetch.mockResolvedValueOnce({
      ...listedRefund,
      payment_id: undefined,
    });
    await expect(fetchRazorpayRefundEntity("rfnd_1")).rejects.toThrow();

    rzp.refundsFetch.mockRejectedValueOnce({
      statusCode: 400,
      error: { code: "BAD_REQUEST_ERROR", description: "The id is invalid" },
    });
    await expect(fetchRazorpayRefundEntity("rfnd_1")).rejects.toThrow(
      "The id is invalid",
    );
  });
});

describe("listRazorpayDisputes", () => {
  it("pages by count and skip only and returns status, phase, deduction and payment id", async () => {
    rzp.disputesAll.mockResolvedValue({
      entity: "collection",
      count: 1,
      items: [listedDispute],
    });

    const page = await listRazorpayDisputes(100, 300);

    expect(rzp.disputesAll).toHaveBeenCalledWith({ count: 100, skip: 300 });
    expect(page).toEqual([
      {
        id: "disp_1",
        payment_id: "pay_1",
        amount: 50_000,
        currency: "INR",
        amount_deducted: 50_000,
        reason_code: "chargeback",
        respond_by: 1_700_600_000,
        status: "lost",
        phase: "chargeback",
      },
    ]);
  });

  it("reads a page with no items key as an empty list", async () => {
    rzp.disputesAll.mockResolvedValue({
      entity: "collection",
      has_more: false,
    });
    await expect(listRazorpayDisputes(100, 0)).resolves.toEqual([]);

    rzp.disputesAll.mockResolvedValue({
      entity: "collection",
      count: 0,
      items: [],
    });
    await expect(listRazorpayDisputes(100, 0)).resolves.toEqual([]);
  });

  it.each([
    ["items is null", { entity: "collection", items: null }],
    ["items is an object", { entity: "collection", items: {} }],
    ["items is a string", { entity: "collection", items: "none" }],
    ["the entity is not a collection", { entity: "dispute", items: [] }],
    ["the body is not an object", null],
  ])("still rejects a malformed page: %s", async (_name, body) => {
    rzp.disputesAll.mockResolvedValue(body);
    await expect(listRazorpayDisputes(100, 0)).rejects.toThrow();
  });

  it("rejects a page holding an item without a status", async () => {
    rzp.disputesAll.mockResolvedValue({
      items: [{ ...listedDispute, status: undefined }],
    });

    await expect(listRazorpayDisputes(100, 0)).rejects.toThrow();
  });

  it("turns the SDK's plain error object into an Error that names the answer", async () => {
    rzp.disputesAll.mockRejectedValue({
      statusCode: 401,
      error: {
        code: "BAD_REQUEST_ERROR",
        description: "Authentication failed",
      },
    });

    await expect(listRazorpayDisputes(100, 0)).rejects.toThrow(
      "Authentication failed",
    );
  });
});
