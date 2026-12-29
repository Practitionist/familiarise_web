/**
 * @vitest-environment node
 */

/**
 * PM-12 / PM-11 — Razorpay core refund + order-receipt correctness.
 *
 * PM-12: createRazorpayRefund / listRazorpayRefunds must target the CAPTURED
 *   payment on an order, not items[0] (which can be an earlier failed attempt).
 * PM-11: createRazorpayOrder receipts must not collide within the same ms —
 *   the uuid suffix keeps them unique.
 *
 * We mock the `razorpay` SDK constructor so the module-load client is a stub
 * whose orders/payments methods we drive per-test.
 *
 * Refund CREATION no longer goes through the SDK — it is a raw POST so the
 * `X-Refund-Idempotency` header can actually be sent (the SDK drops unknown
 * headers). So the PM-12 target assertion now reads the request URL. The
 * order/payment LOOKUP still uses the SDK.
 */

// The client is built at module load from these env vars — set BEFORE the
// razorpay import is resolved.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
process.env.RAZORPAY_KEY_ID = "rzp_test_key";
process.env.RAZORPAY_SECRET = "rzp_test_secret";

// Mocks live on a holder object so the hoisted vi.mock factory can reach them
// lazily (referencing top-level `const`s directly throws "before init").
const rzp = vi.hoisted(() => ({
  ordersFetchPayments: vi.fn(),
  ordersFetch: vi.fn(),
  ordersCreate: vi.fn(),
  paymentsRefund: vi.fn(),
  paymentsFetchMultipleRefund: vi.fn(),
  refundsFetch: vi.fn(),
}));

vi.mock("razorpay", () => {
  return {
    default: vi.fn().mockImplementation(function () {
      return {
        orders: {
          fetchPayments: (...a: unknown[]) => rzp.ordersFetchPayments(...a),
          fetch: (...a: unknown[]) => rzp.ordersFetch(...a),
          create: (...a: unknown[]) => rzp.ordersCreate(...a),
        },
        payments: {
          refund: (...a: unknown[]) => rzp.paymentsRefund(...a),
          fetchMultipleRefund: (...a: unknown[]) =>
            rzp.paymentsFetchMultipleRefund(...a),
        },
        refunds: { fetch: (...a: unknown[]) => rzp.refundsFetch(...a) },
      };
    }),
  };
});
vi.mock("../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../lib/observability/report")>(
    "../../lib/observability/report",
  )),
  reportSentryError: vi.fn(),
}));

import { PaymentGateway } from "@prisma/client";
import { reportSentryError } from "@/lib/observability/report";
import { isDefinitiveRefundRefusal } from "@/lib/payments/core/types";
import {
  createRazorpayRefund,
  getRazorpayRefund,
  listRazorpayRefunds,
  createRazorpayOrder,
  fetchRazorpayOrder,
  readRazorpayOrderHolding,
} from "@/lib/payments/core/razorpay";

const ordersFetchPayments = rzp.ordersFetchPayments;
const ordersFetch = rzp.ordersFetch;
const ordersCreate = rzp.ordersCreate;
const paymentsFetchMultipleRefund = rzp.paymentsFetchMultipleRefund;

const fetchMock = vi.fn();
global.fetch = fetchMock as unknown as typeof fetch;

/** Queue one successful create-refund HTTP response. */
function mockRefundResponse(body: Record<string, unknown>) {
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => body,
  });
}

/** The payment id the refund was actually POSTed against. */
function refundedPaymentId(call = 0): string {
  const url = fetchMock.mock.calls[call][0] as string;
  return url.match(/\/payments\/([^/]+)\/refund$/)?.[1] ?? "";
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("order holding capture evidence", () => {
  it.each([
    [0, "INR"],
    [-100, "INR"],
    [1.5, "INR"],
    [Number.MAX_SAFE_INTEGER + 1, "INR"],
    [Number.NaN, "INR"],
    [100, "USD"],
  ])("rejects a captured amount of %s %s", async (amount, currency) => {
    ordersFetchPayments.mockResolvedValue({
      count: 1,
      items: [{ id: "pay_invalid", status: "captured", amount, currency }],
    });

    await expect(readRazorpayOrderHolding("order_invalid")).rejects.toThrow(
      /Order order_invalid captured/,
    );
  });

  it("returns a positive whole-INR capture after a failed payment attempt", async () => {
    ordersFetchPayments.mockResolvedValue({
      count: 2,
      items: [
        { id: "pay_failed", status: "failed", amount: 0, currency: "INR" },
        {
          id: "pay_valid",
          status: "captured",
          amount: 100,
          currency: "INR",
          created_at: 1_774_981_200,
        },
      ],
    });

    await expect(readRazorpayOrderHolding("order_valid")).resolves.toEqual({
      kind: "captured",
      paymentId: "pay_valid",
      amountPaise: 100,
      startedAt: new Date("2026-03-31T18:20:00.000Z"),
    });
  });
});

describe("PM-12 — createRazorpayRefund targets the captured payment", () => {
  it("refunds items[1] (captured) when items[0] is a failed attempt", async () => {
    ordersFetchPayments.mockResolvedValue({
      count: 2,
      items: [
        { id: "pay_failed", status: "failed" },
        { id: "pay_captured", status: "captured" },
      ],
    });
    mockRefundResponse({
      id: "rfnd_1",
      amount: 5000,
      currency: "inr",
      status: "processed",
      notes: {},
    });

    await createRazorpayRefund({
      idempotencyKey: "clx3k2j9a0000abcd1234efgh",
      paymentIntentId: "order_1",
      amount: 5000,
      reason: "requested_by_customer",
    });

    // The refund must be created on the CAPTURED payment, never the failed one.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(refundedPaymentId()).toBe("pay_captured");
  });

  it("refuses NOT_CAPTURED when no payment is captured instead of refunding items[0] (#1584 P1-GW01b)", async () => {
    ordersFetchPayments.mockResolvedValue({
      count: 2,
      items: [
        { id: "pay_failed", status: "failed" },
        { id: "pay_only", status: "authorized" },
      ],
    });

    await expect(
      createRazorpayRefund({
        paymentIntentId: "order_2",
        amount: 1000,
        idempotencyKey: "clx3k2j9a0000abcd1234efgh",
      }),
    ).rejects.toMatchObject({ code: "NOT_CAPTURED" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("an order that holds a parked foreign capture beside the booking's own", () => {
  const usd = { id: "pay_usd", status: "captured", currency: "USD" };
  const inr = { id: "pay_inr", status: "captured", currency: "INR" };
  const refund = (capturedPaymentId?: string | null) =>
    createRazorpayRefund({
      paymentIntentId: "order_1",
      ...(capturedPaymentId === undefined ? {} : { capturedPaymentId }),
      amount: 5_000,
      idempotencyKey: "clx3k2j9a0000abcd1234efgh",
    });
  beforeEach(() => {
    mockRefundResponse({
      id: "rfnd_1",
      amount: 5_000,
      currency: "INR",
      status: "processed",
      notes: {},
    });
  });

  it("refunds the capture stored on the payment, without asking the order", async () => {
    ordersFetchPayments.mockResolvedValue({ count: 2, items: [usd, inr] });
    await refund("pay_inr");
    expect(refundedPaymentId()).toBe("pay_inr");
    expect(ordersFetchPayments).not.toHaveBeenCalled();
  });

  it.each([
    ["two captures", [usd, inr]],
    ["two INR captures", [inr, { ...inr, id: "pay_other" }]],
    ["only the foreign one", [usd]],
    [
      "a refunded capture and a later one",
      [inr, { ...inr, id: "pay_first", status: "refunded" }],
    ],
  ])(
    "without a stored capture, %s are never guessed between",
    async (_label, items) => {
      ordersFetchPayments.mockResolvedValue({ count: items.length, items });
      const refused = await refund(null).catch((error: unknown) => error);
      expect(refused).toMatchObject({ code: "CAPTURE_AMBIGUOUS" });
      expect(isDefinitiveRefundRefusal(refused)).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("has nothing left to refund on an order whose one capture went back whole", async () => {
    ordersFetchPayments.mockResolvedValue({
      count: 1,
      items: [{ ...inr, status: "refunded" }],
    });
    await expect(refund(null)).rejects.toMatchObject({ code: "NOT_CAPTURED" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { status: "failed" },
    // An authorisation Razorpay let go was never captured.
    { status: "refunded", captured: false },
  ])("falls back to the order's one capture beside %o", async (earlier) => {
    ordersFetchPayments.mockResolvedValue({
      count: 2,
      items: [{ ...inr, id: "pay_earlier", ...earlier }, inr],
    });
    await refund();
    expect(refundedPaymentId()).toBe("pay_inr");
  });

  it("reads as holding the INR capture, whichever came first", async () => {
    ordersFetchPayments.mockResolvedValue({
      count: 2,
      items: [
        { ...usd, amount: 9_00 },
        { ...inr, amount: 5_000 },
      ],
    });
    await expect(readRazorpayOrderHolding("order_1")).resolves.toMatchObject({
      kind: "captured",
      paymentId: "pay_inr",
      amountPaise: 5_000,
      foreign: [{ paymentId: "pay_usd", amount: 900, currency: "USD" }],
    });
  });
});

it("reads the capture asked for when the order holds it, and the first one otherwise", async () => {
  const inr = { status: "captured", currency: "INR", amount: 5_000 };
  ordersFetchPayments.mockResolvedValue({
    count: 2,
    items: [
      { ...inr, id: "pay_a" },
      { ...inr, id: "pay_b" },
    ],
  });
  await expect(
    readRazorpayOrderHolding("order_1", undefined, "pay_b"),
  ).resolves.toMatchObject({ kind: "captured", paymentId: "pay_b" });
  await expect(
    readRazorpayOrderHolding("order_1", undefined, "pay_elsewhere"),
  ).resolves.toMatchObject({ kind: "captured", paymentId: "pay_a" });
});

describe("PM-12 — listRazorpayRefunds resolves the captured payment id", () => {
  it("lists refunds for items[1] (captured), not items[0] (failed)", async () => {
    ordersFetchPayments.mockResolvedValue({
      count: 2,
      items: [
        { id: "pay_failed", status: "failed" },
        { id: "pay_captured", status: "captured" },
      ],
    });
    paymentsFetchMultipleRefund.mockResolvedValue({ items: [] });

    await listRazorpayRefunds("order_3");

    expect(paymentsFetchMultipleRefund).toHaveBeenCalledTimes(1);
    expect(paymentsFetchMultipleRefund.mock.calls[0][0]).toBe("pay_captured");
  });
});

describe("getRazorpayRefund leaves an id the gateway does not know to the reconciler's one report", () => {
  it.each([
    ["a 404", { statusCode: 404, error: { description: "not found" } }, false],
    [
      "a 400 naming the id",
      {
        statusCode: 400,
        error: {
          code: "BAD_REQUEST_ERROR",
          description: "The id provided does not exist",
          reason: "input_validation_failed",
        },
      },
      false,
    ],
    ["a 502", { statusCode: 502, error: { code: "GATEWAY_ERROR" } }, true],
  ])("%s", async (_label, gatewayError, reported) => {
    vi.mocked(reportSentryError, { deep: true }).mockClear();
    rzp.refundsFetch.mockRejectedValue(gatewayError);

    await expect(getRazorpayRefund("rfnd_1")).rejects.toBeDefined();

    expect(
      vi.mocked(reportSentryError, { deep: true }).mock.calls.length > 0,
    ).toBe(reported);
  });
});

describe("a refund answered in a currency other than its capture's is never handed on", () => {
  const answer = (currency: string) => ({
    id: "rfnd_1",
    amount: 1_000,
    currency,
    status: "processed",
    notes: {},
  });
  const create = (currency: string, expectedCurrency?: string) => {
    mockRefundResponse(answer(currency));
    return createRazorpayRefund({
      paymentIntentId: "pay_1",
      amount: 1_000,
      idempotencyKey: "clx3k2j9a0000abcd1234efgh",
      ...(expectedCurrency ? { expectedCurrency } : {}),
    });
  };

  it.each(["USD", "", "  "])("%j where INR is owed", async (currency) => {
    rzp.refundsFetch.mockResolvedValue(answer(currency));
    paymentsFetchMultipleRefund.mockResolvedValue({
      items: [answer("INR"), answer(currency)],
    });

    const refused = {
      name: "GatewayCurrencyError",
      message: expect.stringContaining("Unsupported currency code"),
    };
    await expect(getRazorpayRefund("rfnd_1")).rejects.toMatchObject(refused);
    await expect(listRazorpayRefunds("pay_1")).rejects.toMatchObject(refused);
    // The gateway did create it, so the refusal must not read as proof that it did not.
    const created = await create(currency).catch((e: unknown) => e);
    expect(created).toMatchObject(refused);
    expect(isDefinitiveRefundRefusal(created)).toBe(false);
  });

  it("a parked USD capture's refund is expected in USD", async () => {
    await expect(create("usd", "USD")).resolves.toMatchObject({
      currency: "USD",
      status: "SUCCEEDED",
    });
    await expect(create("INR", "USD")).rejects.toMatchObject({
      name: "GatewayCurrencyError",
    });
  });

  it("a padded inr answer, and one that omits the code, are INR", async () => {
    rzp.refundsFetch.mockResolvedValueOnce(answer(" inr "));
    await expect(getRazorpayRefund("rfnd_1")).resolves.toMatchObject({
      currency: "INR",
    });
    const { currency: _omitted, ...bare } = answer("INR");
    rzp.refundsFetch.mockResolvedValueOnce(bare);
    await expect(getRazorpayRefund("rfnd_1")).resolves.toMatchObject({
      currency: "INR",
    });
  });
});

it("an order minted, or a capture held, in another currency is refused", async () => {
  ordersCreate.mockResolvedValueOnce({
    id: "order_usd",
    amount: 1000,
    currency: "USD",
    status: "created",
  });
  await expect(
    createRazorpayOrder({
      amount: 1000,
      currency: "INR",
      metadata: {},
      paymentGateway: PaymentGateway.RAZORPAY,
    }),
  ).rejects.toBeDefined();

  const holds = (currency: string) =>
    ordersFetchPayments.mockResolvedValueOnce({
      count: 1,
      items: [{ id: "pay_1", status: "captured", amount: 1000, currency }],
    });
  holds("USD");
  await expect(readRazorpayOrderHolding("order_1")).rejects.toThrow(/USD/);
  holds(" inr ");
  await expect(readRazorpayOrderHolding("order_1")).resolves.toMatchObject({
    kind: "captured",
  });
});

describe("PM-11 — createRazorpayOrder receipts are unique within the same ms", () => {
  it("two orders created back-to-back get distinct receipts", async () => {
    ordersCreate.mockImplementation(async function (args: { receipt: string }) {
      return {
        id: `order_${args.receipt}`,
        amount: 1000,
        currency: "INR",
        status: "created",
      };
    });

    const params = {
      amount: 1000,
      currency: "INR",
      metadata: { appointmentId: "appt_1", appointmentType: "ONE_ON_ONE" },
      paymentGateway: PaymentGateway.RAZORPAY,
    };
    await createRazorpayOrder(params);
    await createRazorpayOrder(params);

    const r1 = ordersCreate.mock.calls[0][0].receipt as string;
    const r2 = ordersCreate.mock.calls[1][0].receipt as string;

    expect(r1).not.toBe(r2);
    // Shape: receipt_<ms>_<8-char uuid slice>
    expect(r1).toMatch(/^receipt_\d+_[0-9a-f]{8}$/);
  });
});

describe("caller-bounded Razorpay SDK reads and creates", () => {
  afterEach(() => vi.useRealTimers());

  it("honours the caller timeout for order fetch and payment holding reads", async () => {
    vi.useFakeTimers();
    ordersFetch.mockReturnValue(new Promise(() => undefined));
    ordersFetchPayments.mockReturnValue(new Promise(() => undefined));

    const orderRead = fetchRazorpayOrder("order_slow", 25).catch(
      (error: unknown) => error,
    );
    const holdingRead = readRazorpayOrderHolding("order_slow", 25).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(25);

    for (const failure of await Promise.all([orderRead, holdingRead])) {
      expect(failure).toEqual(
        expect.objectContaining({
          message: expect.stringMatching(/timed out after 25ms/),
        }),
      );
    }
  });

  it("honours the caller timeout for order creation", async () => {
    vi.useFakeTimers();
    ordersCreate.mockReturnValue(new Promise(() => undefined));
    const request = createRazorpayOrder(
      {
        amount: 1000,
        currency: "INR",
        metadata: { appointmentId: "appt_1", appointmentType: "ONE_ON_ONE" },
        paymentGateway: PaymentGateway.RAZORPAY,
      },
      25,
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(25);

    expect(await request).toMatchObject({ code: "UNKNOWN_ERROR" });
  });
});
