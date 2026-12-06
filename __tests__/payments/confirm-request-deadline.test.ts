/**
 * @jest-environment node
 */

// Both confirm routes answer within 18 s: each gateway read waits at most 8 s
// of what is left, and a sync pipeline still running at 18 s finishes after
// the "confirming" answer as the same single run.

const afterTasks: Array<() => unknown> = [];
jest.mock("next/server", () => ({
  ...jest.requireActual("next/server"),
  after: (task: () => unknown) => afterTasks.push(task),
}));
jest.mock("../../lib/api/after-safe", () => ({
  scheduleAfter: (task: () => unknown) => {
    afterTasks.push(task);
    return Promise.resolve();
  },
}));

const routeCapturedPayment = jest.fn();
jest.mock("../../app/api/webhooks/razorpay-dispatch", () => ({
  routeCapturedPayment: (...a: unknown[]) => routeCapturedPayment(...a),
}));

const paymentsFetch = jest.fn();
const ordersFetch = jest.fn();
const ordersFetchPayments = jest.fn();
/** The wait each gateway read was given. */
const gatewayWaits: Array<[string, number | undefined]> = [];
jest.mock("../../lib/payments/core/razorpay", () => ({
  getRazorpayClient: () => ({
    payments: { fetch: (...a: unknown[]) => paymentsFetch(...a) },
    orders: {
      fetch: (...a: unknown[]) => ordersFetch(...a),
      fetchPayments: (...a: unknown[]) => ordersFetchPayments(...a),
    },
  }),
  withRazorpaySdkTimeout: (op: string, call: () => unknown, ms?: number) => {
    gatewayWaits.push([op, ms]);
    return call();
  },
}));

/** How long sign-in takes on this request. */
const authTakes = { ms: 0 };
jest.mock("../../lib/auth-session-lookup", () => ({
  lookupSession: async () => {
    jest.setSystemTime(Date.now() + authTakes.ms);
    return { kind: "found", session: { user: { id: "user_1" } } };
  },
}));
jest.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: jest.fn(async () => null),
  checkoutLimiter: {},
}));
jest.mock("../../lib/enterprise/system-events", () => ({
  __esModule: true,
  recordSystemEventSafe: jest.fn(async () => undefined),
}));
const findUnique = jest.fn();
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { payment: { findUnique: (...a: unknown[]) => findUnique(...a) } },
}));
jest.mock("@sentry/nextjs", () => ({
  ...jest.requireActual("@sentry/nextjs"),
  captureException: jest.fn(),
}));

import crypto from "crypto";
import { NextRequest } from "next/server";
import { POST as verifySignature } from "@/app/api/checkout/verify-signature/route";
import { GET as verify } from "@/app/api/checkout/verify/route";
import {
  confirmDeadline,
  confirmGatewayTimeout,
  settledBy,
} from "@/lib/payments/checkout/request-deadline";
import { CaptureLockBusyError } from "@/lib/payments/webhooks/capture-lock";

const T0 = Date.UTC(2026, 11, 3, 9);
const ORDER_ID = "order_ABC123";
const PAY_ID = "pay_XYZ789";

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(T0);
  jest.clearAllMocks();
  afterTasks.length = 0;
  gatewayWaits.length = 0;
  authTakes.ms = 0;
  process.env.RAZORPAY_SECRET = "test_secret";
  findUnique.mockResolvedValue({
    id: "p1",
    userId: "user_1",
    paymentIntent: ORDER_ID,
    paymentStatus: "PENDING",
    appointment: null,
  });
});
afterEach(() => jest.useRealTimers());

/** Moves the request clock to `ms` after route entry. */
const at = (ms: number) => jest.setSystemTime(T0 + ms);

describe("the confirm budget", () => {
  it.each([
    [2_000, 8_000],
    [12_000, 6_000],
    [17_000, 1_000],
  ])("a gateway read started at %i ms waits %i ms", (now, wait) => {
    const deadline = confirmDeadline(T0);
    at(now);
    expect(confirmGatewayTimeout(deadline)).toBe(wait);
  });

  it("a gateway read with under 1 s left is not started", () => {
    const deadline = confirmDeadline(T0);
    at(17_001);
    expect(confirmGatewayTimeout(deadline)).toBeNull();
  });

  it("work still running at 18 s is left running and the caller stops waiting", async () => {
    const deadline = confirmDeadline(T0);
    let settledAt: number | null = null;
    void settledBy(new Promise(() => {}), deadline).then(
      (inTime) => (settledAt = inTime ? -1 : Date.now() - T0),
    );
    await jest.advanceTimersByTimeAsync(20_000);
    expect(settledAt).toBe(18_000);
  });
});

function signedRequest(): NextRequest {
  const signature = crypto
    .createHmac("sha256", "test_secret")
    .update(`${ORDER_ID}|${PAY_ID}`)
    .digest("hex");
  return new NextRequest("https://x.test/api/checkout/verify-signature", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      razorpay_order_id: ORDER_ID,
      razorpay_payment_id: PAY_ID,
      razorpay_signature: signature,
    }),
  });
}

describe("verify-signature", () => {
  it("gives the payment read 8 s", async () => {
    paymentsFetch.mockResolvedValue({
      id: PAY_ID,
      order_id: ORDER_ID,
      amount: 250_000,
      currency: "INR",
      status: "captured",
      created_at: 1_764_000_000,
      notes: {},
    });

    await verifySignature(signedRequest());

    expect(gatewayWaits).toEqual([["payments.fetch", 8_000]]);
  });

  it("with under 1 s left answers confirming without asking the gateway", async () => {
    authTakes.ms = 17_500;

    const res = await verifySignature(signedRequest());

    expect(paymentsFetch).not.toHaveBeenCalled();
    expect(await res.json()).toMatchObject({
      verified: true,
      pendingConfirmation: true,
    });
    expect(afterTasks).toHaveLength(0);
  });
});

describe("verify ?sync=true", () => {
  const syncRequest = () =>
    new NextRequest(
      `https://x.test/api/checkout/verify?payment_intent=${ORDER_ID}&sync=true`,
    );
  const answersAfter = <T>(ms: number, value: T) =>
    new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
  /** The order read answers paid after `orderMs`, its payment read after `paymentsMs`. */
  function paidOrder(orderMs: number, paymentsMs: number) {
    ordersFetch.mockImplementation(() =>
      answersAfter(orderMs, { status: "paid", notes: {} }),
    );
    ordersFetchPayments.mockImplementation(() =>
      answersAfter(paymentsMs, {
        items: [
          {
            id: PAY_ID,
            status: "captured",
            amount: 250_000,
            notes: { appointmentType: "CONSULTATION" },
            created_at: 1_764_000_000,
          },
        ],
      }),
    );
  }

  it("gives each gateway read at most 8 s of what is left", async () => {
    authTakes.ms = 6_000;
    paidOrder(6_000, 1_000);
    routeCapturedPayment.mockResolvedValue(undefined);

    const answer = verify(syncRequest());
    await jest.advanceTimersByTimeAsync(10_000);
    await answer;

    expect(gatewayWaits).toEqual([
      ["orders.fetch", 8_000],
      ["orders.fetchPayments", 6_000],
    ]);
  });

  it("a pipeline still running at 18 s answers confirming then, and finishes after the answer as the same run", async () => {
    paidOrder(3_000, 4_000);
    let finish!: () => void;
    routeCapturedPayment.mockReturnValue(
      new Promise<void>((resolve) => (finish = resolve)),
    );

    let answeredAt: number | null = null;
    const answer = verify(syncRequest()).then((res) => {
      answeredAt = Date.now() - T0;
      return res;
    });
    await jest.advanceTimersByTimeAsync(30_000);
    const res = await answer;

    expect(answeredAt).toBe(18_000);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ status: "PENDING" });
    expect(afterTasks).toHaveLength(1);

    const rest = afterTasks[0]();
    finish();
    await expect(rest).resolves.toBeUndefined();
    expect(routeCapturedPayment).toHaveBeenCalledTimes(1);
  });

  it("the run finished after the answer reports a failure, but not another door holding the capture", async () => {
    paidOrder(3_000, 4_000);
    let fail!: (error: Error) => void;
    routeCapturedPayment.mockImplementation(
      () => new Promise((_r, reject) => (fail = reject)),
    );

    const first = verify(syncRequest());
    await jest.advanceTimersByTimeAsync(30_000);
    await first;
    const failed = afterTasks[0]();
    fail(new Error("pipeline down"));
    await expect(failed).rejects.toThrow("pipeline down");

    at(0);
    const second = verify(syncRequest());
    await jest.advanceTimersByTimeAsync(30_000);
    await second;
    const deferred = afterTasks[1]();
    fail(new CaptureLockBusyError(ORDER_ID));
    await expect(deferred).resolves.toBeUndefined();
  });

  it("a paid order whose payment read leaves under 1 s does not start the pipeline", async () => {
    authTakes.ms = 9_500;
    paidOrder(7_600, 0);

    const answer = verify(syncRequest());
    await jest.advanceTimersByTimeAsync(20_000);
    const res = await answer;

    expect(gatewayWaits).toEqual([["orders.fetch", 8_000]]);
    expect(routeCapturedPayment).not.toHaveBeenCalled();
    expect(res.status).toBe(400);
  });
});
