/**
 * @vitest-environment node
 */

/**
 * POST /api/admin/refunds is an ops door: it needs an Idempotency-Key header
 * (the refund's dedupe key) and a typed reason, and every refund failure
 * answers with its typed code rather than an empty 500.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const refundPayment = vi.hoisted(() => vi.fn());

// The error classes live in the factory so the route and refusalResponse
// compare identical constructors without booting the real money graph.
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn().mockResolvedValue(null),
  moneyOpsLimiter: { limit: vi.fn() },
}));
vi.mock("../../lib/payments/operations/refund", () => {
  class RefundValidationError extends Error {
    constructor(
      message: string,
      public code: string,
      public detail?: Record<string, unknown>,
    ) {
      super(message);
      this.name = "RefundValidationError";
    }
  }
  class RefundGatewayError extends Error {
    constructor(
      message: string,
      public code: string,
    ) {
      super(message);
      this.name = "RefundGatewayError";
    }
  }
  class RefundKeyReusedError extends RefundValidationError {
    readonly httpStatus = 422;
  }
  return {
    refundPayment: (...args: unknown[]) => refundPayment(...args),
    RefundValidationError,
    RefundGatewayError,
    RefundKeyReusedError,
  };
});
/** Today's refundable balance: the default card payment's whole ₹2,500. */
const mockRefundable = vi.hoisted(() =>
  vi.fn(async (_paymentId: string) => 250_000),
);
vi.mock("../../lib/backoffice/refund-doors", async () => ({
  ...(await vi.importActual<typeof import("../../lib/backoffice/refund-doors")>(
    "../../lib/backoffice/refund-doors",
  )),
  refundInFlightOr: async (err: unknown) => {
    throw err;
  },
  refundablePaymentPaise: (paymentId: string) => mockRefundable(paymentId),
}));
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: (...args: unknown[]) => refundPayment(...args),
}));

const refundWholeEventPayments = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/operations/event-refunds", () => ({
  classSeriesLedgers: async () => new Map(),
  quoteWholeEventRefunds: async () => ({ owedPaise: 0 }),
  refundWholeEventPayments: (...args: unknown[]) =>
    refundWholeEventPayments(...args),
}));

vi.mock("../../lib/auth-helpers", () => {
  const auth = async () => ({
    session: {
      user: { id: "admin_1", role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  });
  return { requireBackofficeSurface: auth };
});

const reportSentryError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...args: unknown[]) => reportSentryError(...args),
  reportSentryMessage: vi.fn(),
}));

const opsLog = vi.hoisted(() =>
  vi.fn(async function (_a: unknown) {
    return { id: "ops_1" };
  }),
);
/** The payment the door's real eligibility reads: a refundable card payment unless a test says otherwise. */
const doorPayment = vi.hoisted(() =>
  vi.fn(async function (_a: unknown) {
    return {
      paymentStatus: "SUCCEEDED",
      paymentIntent: "order_card_1",
      amountPaise: 250_000,
      originalAmountPaise: 250_000,
      refunds: [],
      disputes: [],
      creditUsages: [],
    };
  }),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    opsActionLog: { create: (a: unknown) => opsLog(a) },
    refund: { findUnique: async () => null },
    payment: { findUnique: (a: unknown) => doorPayment(a) },
  },
}));

import { NextRequest } from "next/server";
import { POST } from "../../app/api/admin/refunds/route";
import { refundDoorRefusal } from "../../lib/backoffice/refund-eligibility";

const { RefundValidationError, RefundGatewayError } = await vi.hoisted(
  async () =>
    (await import("../../lib/payments/operations/refund")) as unknown as {
      RefundValidationError: new (
        m: string,
        c: string,
        detail?: Record<string, unknown>,
      ) => Error;
      RefundGatewayError: new (m: string, c: string) => Error;
    },
);

const KEY = "admin-refund-key-0001";
const ROUTE = { params: Promise.resolve({}) };

function refundRequest(body: unknown, key: string | null = KEY) {
  return new NextRequest("https://x.test/api/admin/refunds", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

const SINGLE = { paymentId: "pay_row_1", reason: "customer asked" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("the door's own guards", () => {
  it("refuses a request without an Idempotency-Key before any refund", async () => {
    const res = await POST(refundRequest(SINGLE, null), ROUTE);

    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("IDEMPOTENCY_KEY_REQUIRED");
    expect(refundPayment).not.toHaveBeenCalled();
  });

  it("derives the refund's dedupe key from the header", async () => {
    refundPayment.mockResolvedValue({ refundId: "rfnd_1" });

    await POST(refundRequest(SINGLE), ROUTE);

    expect(refundPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        dedupeKey: `admin-refund:admin_1:pay_row_1:${KEY}`,
      }),
    );
    expect(opsLog).toHaveBeenCalledTimes(1);
  });

  it("leaves the seat decision to the rail, with or without an amount", async () => {
    refundPayment.mockResolvedValue({ refundId: "rfnd_1" });

    await POST(refundRequest({ ...SINGLE, amountPaise: 10_000 }), ROUTE);
    await POST(
      refundRequest(
        { ...SINGLE, paymentId: "pay_row_2" },
        "admin-refund-key-0002",
      ),
      ROUTE,
    );

    for (const call of [1, 2]) {
      expect(refundPayment).toHaveBeenNthCalledWith(
        call,
        expect.objectContaining({ keepSeatIfPartial: true }),
      );
      expect(refundPayment.mock.calls[call - 1][0]).not.toHaveProperty(
        "keepSeat",
      );
    }
  });

  it("a replay answers the first refund; the same key on another payment does not collide", async () => {
    refundPayment.mockResolvedValue({ refundId: "rfnd_1" });

    const first = await POST(refundRequest(SINGLE), ROUTE);
    const replay = await POST(refundRequest(SINGLE), ROUTE);
    await POST(refundRequest({ ...SINGLE, paymentId: "pay_row_2" }), ROUTE);

    expect((await first.json()).result.refundId).toBe("rfnd_1");
    expect((await replay.json()).result.refundId).toBe("rfnd_1");
    const keys = refundPayment.mock.calls.map(
      ([input]) => (input as { dedupeKey: string }).dedupeKey,
    );
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("refuses a price-free seat before the writer, with the issue door's code", async () => {
    doorPayment.mockResolvedValueOnce({
      paymentStatus: "SUCCEEDED",
      paymentIntent: "free_seat_1",
      amountPaise: 0,
      originalAmountPaise: 0,
      refunds: [],
      disputes: [],
      creditUsages: [],
    });

    const res = await POST(refundRequest(SINGLE), ROUTE);

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("PRICE_FREE_PAYMENT");
    expect(refundPayment).not.toHaveBeenCalled();
  });

  it("lets a 100% discount booking through as a ₹0 refund the writer ends", async () => {
    refundPayment.mockResolvedValue({ refundId: "rfnd_1" });
    const discounted = {
      paymentStatus: "SUCCEEDED",
      paymentIntent: "free_discount_1",
      amountPaise: 0,
      originalAmountPaise: 250_000,
      refunds: [],
      disputes: [],
      creditUsages: [],
    };
    mockRefundable.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    // Read by the eligibility check when pricing and when running, then by the ₹0 rail check.
    doorPayment
      .mockResolvedValueOnce(discounted)
      .mockResolvedValueOnce(discounted)
      .mockResolvedValueOnce(discounted);

    const res = await POST(refundRequest(SINGLE), ROUTE);

    expect(res.status).toBe(200);
    expect(refundPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "pay_row_1",
        amountPaise: undefined,
      }),
    );
  });

  it("rejects a reason shorter than five characters", async () => {
    const res = await POST(
      refundRequest({ paymentId: "pay_row_1", reason: "ok" }),
      ROUTE,
    );

    expect(res.status).toBe(400);
    expect(refundPayment).not.toHaveBeenCalled();
  });

  it("rejects a payload naming more than one target", async () => {
    const res = await POST(
      refundRequest({ paymentId: "p1", classId: "c1", reason: "both of them" }),
      ROUTE,
    );

    expect(res.status).toBe(400);
    expect(refundPayment).not.toHaveBeenCalled();
  });
});

describe("a thrown refund answers with its typed code", () => {
  it("maps RefundValidationError to 409 with its code and copy", async () => {
    refundPayment.mockRejectedValue(
      new RefundValidationError(
        "Payment pay_row_1 has an open dispute (UNDER_REVIEW); resolve it before refunding",
        "REFUND_BLOCKED_BY_DISPUTE",
      ),
    );

    const res = await POST(refundRequest(SINGLE), ROUTE);
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("REFUND_BLOCKED_BY_DISPUTE");
    expect(body.error).toContain("open dispute");
  });

  it("keeps ids out of the copy and answers them as detail", async () => {
    refundPayment.mockRejectedValue(
      new RefundValidationError(
        "This payment was not made with credits. Refund an amount instead.",
        "NOT_CREDIT_FUNDED",
        { paymentId: "pay_row_1" },
      ),
    );

    const res = await POST(refundRequest(SINGLE), ROUTE);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      code: "NOT_CREDIT_FUNDED",
      error:
        "This payment was not made with credits. Refund an amount instead.",
      paymentId: "pay_row_1",
    });
  });

  it("maps RefundGatewayError to 502", async () => {
    refundPayment.mockRejectedValue(
      new RefundGatewayError("Razorpay refund failed", "GATEWAY_REFUND_FAILED"),
    );

    const res = await POST(refundRequest(SINGLE), ROUTE);

    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe("GATEWAY_REFUND_FAILED");
  });

  it("answers an unexpected error with a JSON body, and reports it", async () => {
    refundPayment.mockRejectedValue(new Error("connection terminated"));

    const res = await POST(refundRequest(SINGLE), ROUTE);
    const text = await res.text();

    expect(res.status).toBe(500);
    expect(JSON.parse(text).code).toBe("FAILED");
    expect(reportSentryError).toHaveBeenCalledTimes(1);
  });
});

describe("the success paths", () => {
  it("returns the single-payment result", async () => {
    refundPayment.mockResolvedValue({
      refundId: "rfnd_1",
      amountPaise: 250000,
    });

    const res = await POST(refundRequest(SINGLE), ROUTE);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      kind: "payment",
      result: { refundId: "rfnd_1", amountPaise: 250000 },
    });
  });

  it("answers 200 with alreadyRefunded when the event was already refunded", async () => {
    refundWholeEventPayments.mockResolvedValue({
      refundsIssued: 0,
      refundedPaise: 0,
      childRefundIds: [],
      failures: [],
      skippedAlreadyRefunded: 2,
      alreadyRefunded: true,
    });

    const res = await POST(
      refundRequest({
        classId: "class_1",
        reason: "cancelled again",
        confirm: "REFUND",
      }),
      ROUTE,
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      kind: "class",
      alreadyRefunded: true,
      refunded: 0,
    });
  });
});

describe("the whole-event refund's audit row", () => {
  it("records the money the refunds moved, for the large-action digest", async () => {
    refundWholeEventPayments.mockResolvedValue({
      refundsIssued: 2,
      refundedPaise: 1_500_000,
      childRefundIds: ["r1", "r2"],
      failures: [],
      skippedAlreadyRefunded: 0,
      alreadyRefunded: false,
    });

    const res = await POST(
      refundRequest({
        classId: "class_1",
        reason: "class cancelled",
        confirm: "REFUND",
      }),
      ROUTE,
    );

    expect(res.status).toBe(200);
    expect(opsLog).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "refund.event",
          after: expect.objectContaining({ refundedPaise: 1_500_000 }),
        }),
      }),
    );
  });
});

describe("a whole-event refund a held refund marker refuses", () => {
  it("answers 409 with the operator copy naming the seat payment and the next step", async () => {
    const { Refusal } = await vi.importActual<
      typeof import("@/lib/errors/refusal")
    >("@/lib/errors/refusal");
    refundWholeEventPayments.mockRejectedValue(
      new Refusal({
        code: "REFUND_NEEDS_SUPPORT",
        httpStatus: 409,
        userMessage: "host copy",
        context: {
          paymentId: "pay_seat_1",
          heldKey: "occ:occ-1:pay:pay_seat_1",
          subject: "class",
        },
      }),
    );

    const res = await POST(
      refundRequest({
        classId: "cls_1",
        reason: "class cancelled",
        confirm: "REFUND",
      }),
      ROUTE,
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "REFUND_NEEDS_SUPPORT",
      error:
        "Seat payment pay_seat_1 has a refund still owed from another action (occ:occ-1:pay:pay_seat_1); settle it from Refunds → Needs human, then run this again.",
    });
  });
});

describe("the credits rail's door rule", () => {
  const credit = (over: Record<string, unknown>) => ({
    paymentStatus: "SUCCEEDED" as const,
    paymentIntent: "free_1",
    amountPaise: 0,
    originalAmountPaise: 50_000,
    refunds: [] as { amountPaise: number; status: string }[],
    disputes: [],
    creditUsages: [] as { amountPaise: number }[],
    ...over,
  });

  it("opens a 100% discount once, and refuses only a spent credit that all came back", () => {
    expect(refundDoorRefusal(credit({}))).toBeNull();
    expect(
      refundDoorRefusal(
        credit({ refunds: [{ amountPaise: 0, status: "SUCCEEDED" }] }),
      ),
    ).toEqual({
      code: "ALREADY_FULLY_REFUNDED",
      message: "This booking was already ended, so nothing is left to refund.",
    });
    expect(
      refundDoorRefusal(credit({ creditUsages: [{ amountPaise: 50_000 }] })),
    ).toBeNull();
    expect(
      refundDoorRefusal(credit({ creditUsages: [{ amountPaise: 0 }] })),
    ).toEqual({
      code: "ALREADY_FULLY_REFUNDED",
      message: "The credits behind this booking were already returned.",
    });
    expect(refundDoorRefusal(credit({ originalAmountPaise: 0 }))).toMatchObject(
      {
        code: "PRICE_FREE_PAYMENT",
      },
    );
  });
});
