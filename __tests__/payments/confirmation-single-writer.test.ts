/**
 * @vitest-environment node
 */

/**
 * ADR 21 — payment confirmation has exactly one writer.
 *
 * The bug these pin: /api/checkout/verify-signature used to flip
 * Payment.paymentStatus to SUCCEEDED with a bare updateMany. The client's
 * return from the Razorpay modal normally beats the webhook, so when it won,
 * the later payment.captured event hit handlePaymentSuccess's
 * already-SUCCEEDED early-return and skipped the entire pipeline — no
 * appointment, no earnings, no booking:<paymentId> journal entry, no GST, and
 * no capture-amount parity check (which sits below that early-return). Money
 * taken, never journalled.
 *
 * Both race orderings are asserted, because a fix that only works when the
 * webhook arrives second is not a fix.
 */

// The route dispatches the pipeline from `after()` so Phase 2's outbound work
// (email, Stream channel provisioning) does not sit inside a request under
// Netlify's ~10s function ceiling — the same posture the webhook route has
// always had. A unit test has no Next request lifecycle, so capture the callbacks and
// run them on demand.
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const afterCallbacks: Array<() => unknown> = vi.hoisted(() => []);
vi.mock("next/server", async () => {
  const actual =
    await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    after: (cb: () => unknown) => {
      afterCallbacks.push(cb);
    },
  };
});

async function flushAfter() {
  for (const cb of afterCallbacks.splice(0)) await cb();
}

const routeCapturedPayment = vi.hoisted(() => vi.fn());
vi.mock("../../app/api/webhooks/razorpay-dispatch", () => ({
  routeCapturedPayment: (...args: unknown[]) => routeCapturedPayment(...args),
}));

const paymentsFetch = vi.hoisted(() => vi.fn());
const ordersFetch = vi.hoisted(() => vi.fn());
const ordersFetchPayments = vi.hoisted(() => vi.fn());
const withRazorpaySdkTimeout = vi.hoisted(() =>
  vi.fn((_op: string, call: () => unknown) => call()),
);
vi.mock("../../lib/payments/core/razorpay", () => ({
  razorpayClient: {
    payments: { fetch: (...a: unknown[]) => paymentsFetch(...a) },
  },
  getRazorpayClient: () => ({
    payments: { fetch: (...a: unknown[]) => paymentsFetch(...a) },
    orders: {
      fetch: (...a: unknown[]) => ordersFetch(...a),
      fetchPayments: (...a: unknown[]) => ordersFetchPayments(...a),
    },
  }),
  withRazorpaySdkTimeout: (op: string, call: () => unknown) =>
    withRazorpaySdkTimeout(op, call),
}));

// #1584 P1-AZ01 — both doors read force-fresh through requireApiAuth now;
// the lookup is mocked one level down so the ban check itself is exercised.
const lookupSession = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-session-lookup", () => ({
  lookupSession: () => lookupSession(),
}));

// #1353 — the route now applies checkoutLimiter per user. In the shared CI
// process the mock-redis store accumulates hits across suites, so these
// success-path POSTs would start answering 429. Boundary-mock it: rate limiting
// is infrastructure, not the single-writer contract under test here.
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn().mockResolvedValue(null),
  checkoutLimiter: { limit: vi.fn() },
}));

// #1353 — the route records a client-confirmation audit event. It is
// fire-and-forget and best-effort in production; here it would reach the real
// prisma module, which this suite stubs to a handful of models.
const recordSystemEvent = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);
vi.mock("../../lib/enterprise/system-events", () => {
  const recordSystemError = vi.fn().mockResolvedValue(undefined);
  return {
    __esModule: true,
    recordSystemEvent: (...args: unknown[]) => recordSystemEvent(...args),
    recordSystemError,
    recordSystemEventSafe: (...args: unknown[]) => recordSystemEvent(...args),
    recordSystemErrorSafe: recordSystemError,
  };
});

const parkUnappliedCapture = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/webhooks/unapplied-capture", () => ({
  parkUnappliedCapture: (...a: unknown[]) => parkUnappliedCapture(...a),
}));

const findUnique = vi.hoisted(() => vi.fn());
const updateMany = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: {
      findUnique: (...a: unknown[]) => findUnique(...a),
      updateMany: (...a: unknown[]) => updateMany(...a),
    },
    $transaction: (work: (tx: unknown) => unknown) => work({}),
  },
}));

vi.mock("@sentry/nextjs", async () => ({
  ...(await vi.importActual<typeof import("@sentry/nextjs")>("@sentry/nextjs")),
  captureException: vi.fn(),
}));

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { POST } from "../../app/api/checkout/verify-signature/route";
import { GET as verifyGet } from "../../app/api/checkout/verify/route";
import { applyRateLimit } from "../../lib/rate-limit";
import { CaptureLockBusyError } from "../../lib/payments/webhooks/capture-lock";

const SECRET = "test_secret";
const ORDER_ID = "order_ABC123";
const PAY_ID = "pay_XYZ789";
const USER_ID = "user_1";

function signedRequest(): NextRequest {
  const signature = crypto
    .createHmac("sha256", SECRET)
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

/** A PENDING payment owned by the caller. */
const pendingPayment = () => ({
  id: "p1",
  userId: USER_ID,
  paymentStatus: "PENDING",
});

beforeEach(() => {
  vi.clearAllMocks();
  afterCallbacks.length = 0;
  process.env.RAZORPAY_SECRET = SECRET;
  lookupSession.mockResolvedValue({
    kind: "found",
    session: { user: { id: USER_ID } },
  });
  paymentsFetch.mockResolvedValue({
    id: PAY_ID,
    order_id: ORDER_ID,
    amount: 250000,
    currency: "INR",
    status: "captured",
    created_at: 1_764_000_000,
    notes: { appointmentType: "CONSULTATION" },
  });
});

describe("verify-signature drives the canonical pipeline", () => {
  it("never writes paymentStatus itself", async () => {
    findUnique.mockResolvedValue(pendingPayment());

    await POST(signedRequest());
    await flushAfter();

    // The whole point: this route no longer sets the status. If it did, the
    // webhook's already-SUCCEEDED guard would skip the pipeline.
    expect(updateMany).not.toHaveBeenCalled();
    expect(routeCapturedPayment).toHaveBeenCalledTimes(1);
  });

  it("passes gateway truth — amount and notes — so the parity check can run", async () => {
    findUnique.mockResolvedValue(pendingPayment());

    await POST(signedRequest());
    await flushAfter();

    // The signature proves the id pair came from Razorpay but carries neither
    // the captured amount nor the notes; both have to come off the gateway.
    expect(routeCapturedPayment).toHaveBeenCalledWith({
      orderId: ORDER_ID,
      notes: { appointmentType: "CONSULTATION" },
      amountPaise: 250000,
      // Read fresh here, so the booking rail does not read the refunds again.
      refundedAtGatewayPaise: 0,
      currency: "INR",
      gatewayPaymentId: PAY_ID,
      captureTime: {
        kind: "payment_started",
        at: new Date(1_764_000_000 * 1000),
      },
    });
  });

  it("responds before the pipeline runs, and says so", async () => {
    findUnique.mockResolvedValue(pendingPayment());

    const body = await (await POST(signedRequest())).json();

    // Dispatched, not finished. checkout-success polls /api/checkout/verify
    // until the appointment appears and renders "confirming your booking"
    // meanwhile — never an unqualified success.
    expect(body).toMatchObject({ verified: true, pendingConfirmation: true });
    expect(routeCapturedPayment).not.toHaveBeenCalled(); // still queued
  });
});

describe("the race, both directions", () => {
  it("webhook first: verify-signature becomes a no-op", async () => {
    // The webhook already ran the pipeline and set SUCCEEDED.
    findUnique.mockResolvedValue({
      id: "p1",
      userId: USER_ID,
      paymentStatus: "SUCCEEDED",
    });

    const body = await (await POST(signedRequest())).json();
    await flushAfter();

    expect(routeCapturedPayment).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    expect(body).toMatchObject({ verified: true, paymentStatus: "SUCCEEDED" });
  });

  it("verify-signature first: it drives the pipeline, and a later webhook is idempotent", async () => {
    findUnique.mockResolvedValue(pendingPayment());

    await POST(signedRequest());
    await flushAfter();
    expect(routeCapturedPayment).toHaveBeenCalledTimes(1);

    // The webhook arriving afterwards calls the same idempotent entry point;
    // handlePaymentSuccess's already-SUCCEEDED guard makes it a no-op. That
    // guard is now CORRECT, because SUCCEEDED again implies the pipeline ran.
    routeCapturedPayment.mockClear();
    findUnique.mockResolvedValue({
      id: "p1",
      userId: USER_ID,
      paymentStatus: "SUCCEEDED",
    });
    await POST(signedRequest());
    await flushAfter();
    expect(routeCapturedPayment).not.toHaveBeenCalled();
  });
});

describe("a capture that fails inside the pipeline", () => {
  it("does not report another door holding the order's capture lock", async () => {
    findUnique.mockResolvedValue(pendingPayment());
    routeCapturedPayment.mockRejectedValueOnce(
      new CaptureLockBusyError(ORDER_ID),
    );

    await POST(signedRequest());
    await flushAfter();

    expect(routeCapturedPayment).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("reports a lock timeout from a later statement", async () => {
    findUnique.mockResolvedValue(pendingPayment());
    const rowLockTimeout = Object.assign(
      new Error("canceling statement due to lock timeout"),
      {
        name: "DriverAdapterError",
        cause: { kind: "postgres", code: "55P03", originalCode: "55P03" },
      },
    );
    routeCapturedPayment.mockRejectedValueOnce(rowLockTimeout);

    await POST(signedRequest());
    await flushAfter();

    expect(Sentry.captureException).toHaveBeenCalledWith(
      rowLockTimeout,
      expect.anything(),
    );
  });
});

describe("capture state is verified, not assumed", () => {
  it("refuses to run the pipeline on an authorized-but-uncaptured payment", async () => {
    // With a non-zero auto-capture delay on the account, the modal handler
    // fires while the payment is still `authorized`. Confirming there would
    // journal a CASH debit for money never received — and Razorpay voids the
    // authorization days later, leaving the ledger simply wrong. The webhook
    // path cannot hit this (payment.captured fires on capture by definition),
    // so this route is the only place that has to look.
    paymentsFetch.mockResolvedValue({
      id: PAY_ID,
      order_id: ORDER_ID,
      amount: 250000,
      currency: "INR",
      status: "authorized",
      notes: { appointmentType: "CONSULTATION" },
    });
    findUnique.mockResolvedValue(pendingPayment());

    const body = await (await POST(signedRequest())).json();
    await flushAfter();

    expect(routeCapturedPayment).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    expect(body.pendingConfirmation).toBe(true);
  });

  it("leaves a capture already refunded in part at Razorpay to the reconcile job, unconfirmed", async () => {
    paymentsFetch.mockResolvedValue({
      id: PAY_ID,
      order_id: ORDER_ID,
      amount: 250000,
      amount_refunded: 100000,
      currency: "INR",
      status: "captured",
      notes: { appointmentType: "CONSULTATION" },
    });
    findUnique.mockResolvedValue(pendingPayment());

    const body = await (await POST(signedRequest())).json();
    await flushAfter();

    expect(routeCapturedPayment).not.toHaveBeenCalled();
    expect(body.pendingConfirmation).toBe(true);
  });
});

describe("gateway-fetch failure", () => {
  it("defers to the webhook instead of falling back to a bare status flip", async () => {
    findUnique.mockResolvedValue(pendingPayment());
    paymentsFetch.mockRejectedValue(new Error("ECONNRESET"));

    const body = await (await POST(signedRequest())).json();
    await flushAfter();

    // Falling back to the flip is exactly the behaviour being removed: it
    // would confirm a payment whose amount we never verified, and poison the
    // webhook's guard on the way.
    expect(updateMany).not.toHaveBeenCalled();
    expect(routeCapturedPayment).not.toHaveBeenCalled();
    expect(body.pendingConfirmation).toBe(true);
  });
});

describe("signature and ownership are still enforced", () => {
  // #1584 P1-AZ01 — a cookie-cached read let a banned session drive the capture.
  it("answers 403 to a banned session before touching the pipeline", async () => {
    lookupSession.mockResolvedValue({
      kind: "found",
      session: { user: { id: USER_ID, banned: true } },
    });

    const res = await POST(signedRequest());

    expect(res.status).toBe(403);
    expect(routeCapturedPayment).not.toHaveBeenCalled();
  });

  it("rejects a bad signature without touching the pipeline", async () => {
    const req = new NextRequest(
      "https://x.test/api/checkout/verify-signature",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          razorpay_order_id: ORDER_ID,
          razorpay_payment_id: PAY_ID,
          razorpay_signature: "a".repeat(64),
        }),
      },
    );

    const res = await POST(req);
    await flushAfter();

    expect(res.status).toBe(400);
    expect(routeCapturedPayment).not.toHaveBeenCalled();
  });

  it("rejects another user's payment", async () => {
    findUnique.mockResolvedValue({
      id: "p1",
      userId: "someone_else",
      paymentStatus: "PENDING",
    });

    const res = await POST(signedRequest());
    await flushAfter();

    expect(res.status).toBe(403);
    expect(routeCapturedPayment).not.toHaveBeenCalled();
  });
});

// #1592 S-P0-05 / #1599 F-P0-02 — the on-demand sync is the third writer that
// funnels into routeCapturedPayment, and it was the one a client could drive
// without a budget or a bound on the gateway read.
describe("GET /api/checkout/verify?sync=true is budgeted and time-boxed", () => {
  const verifyRequest = () =>
    new NextRequest(
      `https://x.test/api/checkout/verify?payment_intent=${ORDER_ID}&sync=true`,
    );

  beforeEach(() => {
    findUnique.mockResolvedValue({
      ...pendingPayment(),
      paymentIntent: ORDER_ID,
      appointment: null,
    });
    ordersFetch.mockResolvedValue({ status: "created", notes: {} });
  });

  it("skips the gateway when the sync budget is spent and answers the poller's keep-waiting 400 with retryAfter", async () => {
    (applyRateLimit as Mock).mockResolvedValueOnce(
      NextResponse.json(
        { error: "Too many requests", code: "RATE_LIMITED" },
        { status: 429, headers: { "Retry-After": "42" } },
      ),
    );

    const res = await verifyGet(verifyRequest());
    const body = await res.json();

    expect(applyRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      `verify-sync:${USER_ID}`,
    );
    expect(ordersFetch).not.toHaveBeenCalled();
    expect(routeCapturedPayment).not.toHaveBeenCalled();
    // The success page treats 400 as "still processing"; a 429 it would
    // render as a failure over a payment that may already be captured.
    expect(res.status).toBe(400);
    expect(body).toMatchObject({ status: "PENDING", retryAfter: 42 });
  });

  it("wraps the order read in the SDK timeout when the budget allows it", async () => {
    const res = await verifyGet(verifyRequest());

    expect(withRazorpaySdkTimeout).toHaveBeenCalledWith(
      "orders.fetch",
      expect.any(Function),
    );
    expect(ordersFetch).toHaveBeenCalledWith(ORDER_ID);
    expect(res.status).toBe(400);
    expect((await res.json()).retryAfter).toBeUndefined();
  });

  it("confirms with the INR capture when one in another currency is listed first, and parks the other", async () => {
    ordersFetch.mockResolvedValue({ status: "paid", notes: {} });
    const capture = { status: "captured", amount: 50000, notes: [] };
    ordersFetchPayments.mockResolvedValue({
      items: [
        { ...capture, id: "pay_usd", currency: "USD" },
        { ...capture, id: PAY_ID, currency: "INR" },
      ],
    });

    await verifyGet(verifyRequest());

    expect(routeCapturedPayment).toHaveBeenCalledTimes(1);
    expect(routeCapturedPayment).toHaveBeenCalledWith(
      expect.objectContaining({ gatewayPaymentId: PAY_ID, currency: "INR" }),
    );
    expect(parkUnappliedCapture).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(parkUnappliedCapture.mock.calls[0])).toContain(
      "pay_usd",
    );
  });

  it("hands the pipeline the order's notes when the captured payment carries none", async () => {
    ordersFetch.mockResolvedValue({
      status: "paid",
      notes: { appointmentType: "CONSULTATION", userId: USER_ID },
    });
    // Razorpay answers an empty notes map as an array.
    ordersFetchPayments.mockResolvedValue({
      items: [
        {
          id: PAY_ID,
          status: "captured",
          amount: 50000,
          notes: [],
          created_at: 1_764_000_000,
        },
      ],
    });

    await verifyGet(verifyRequest());

    expect(routeCapturedPayment).toHaveBeenCalledWith({
      orderId: ORDER_ID,
      notes: { appointmentType: "CONSULTATION", userId: USER_ID },
      amountPaise: 50000,
      refundedAtGatewayPaise: 0,
      gatewayPaymentId: PAY_ID,
      // The fetched payment carries only when it started.
      captureTime: {
        kind: "payment_started",
        at: new Date(1_764_000_000 * 1000),
      },
    });
  });

  it.each([
    [
      "a capture refunded in part",
      { status: "captured", amount_refunded: 20000 },
    ],
    [
      "a capture refunded in full",
      { status: "refunded", captured: true, amount_refunded: 50000 },
    ],
  ])(
    "leaves %s at Razorpay to the reconcile job, answering keep-waiting",
    async (_case, refunded) => {
      ordersFetch.mockResolvedValue({
        status: "paid",
        notes: { appointmentType: "CONSULTATION", userId: USER_ID },
      });
      ordersFetchPayments.mockResolvedValue({
        items: [{ id: PAY_ID, amount: 50000, notes: [], ...refunded }],
      });

      const res = await verifyGet(verifyRequest());

      expect(routeCapturedPayment).not.toHaveBeenCalled();
      expect(res.status).toBe(400);
      expect((await res.json()).status).toBe("PENDING");
    },
  );
});

// #1775 C-2 — the 48 h allocate-or-refund clock is stamped by the single
// writer's confirm CAS, and a replayed webhook (the SUCCEEDED short-circuit)
// never restamps it.
describe("capture clock", async () => {
  const handlers = (
    await vi.importActual<typeof import("fs")>("fs")
  ).readFileSync(`${process.cwd()}/lib/payments/webhooks/handlers.ts`, "utf8");

  it("the confirm CAS stamps capturedAt; the replay short-circuit does not", () => {
    const confirm = handlers
      .split("const confirmed = await tx.payment.updateMany(")[1]
      .split("if (confirmed.count === 0)")[0];
    expect(confirm).toContain("paymentStatus: PaymentStatus.PENDING");
    // The CAS writes the one instant the capture also hands to its split.
    expect(confirm).toMatch(/\bcapturedAt,/);
    // Only the replay block is read: the EXPIRED/FAILED claim also stamps `capturedAt`, on another path.
    const replay = handlers
      .split("if (alreadyProcessed) {")[1]
      .split("return null; // Signal: already processed")[0];
    expect(replay).toBeDefined();
    expect(replay).not.toContain("capturedAt");
    // …and the two guards really are distinct, or the slice proves nothing.
    expect(handlers).toMatch(
      /const alreadyProcessed =\s+payment\.paymentStatus === PaymentStatus\.SUCCEEDED;/,
    );
  });
});

// A held paid trial is confirmed at capture; a trial the platform already closed is refunded instead.
describe("paid trial capture", async () => {
  const handlers = (
    await vi.importActual<typeof import("fs")>("fs")
  ).readFileSync(`${process.cwd()}/lib/payments/webhooks/handlers.ts`, "utf8");
  const arm = handlers
    .split("if (metadata.trialId) {")[1]
    .split("const confirmResult = await confirmExistingAppointment(")[0];

  it("refunds a capture whose held trial session already started, before confirming it", () => {
    const refusal = arm.split("if (startedHold) {")[1];
    expect(arm).toContain("startsAt: { lte: confirmNow }");
    expect(refusal).toContain("to: TrialStatus.CANCELLED");
    expect(refusal).toContain("fromIn: [TrialStatus.AWAITING_PAYMENT]");
    expect(refusal).toContain("autoRefundPendingDescription(");
    expect(refusal).toContain("await parkCapture();");
    expect(refusal).toContain('outcome: "captured_after_release"');
  });

  it("schedules the trial only after the overlap re-check let it through", () => {
    expect(arm).not.toContain("scheduleTrialAtCapture(");
    const [, afterConfirm] = handlers.split(
      "const confirmResult = await confirmExistingAppointment(",
    );
    const [blockedArm, bookedArm] = afterConfirm
      .split("if (blocked) {")[1]
      .split("await createEarningsFromPayment(")[0]
      .split(/\} else \{\s+\/\//);
    expect(blockedArm).not.toContain("scheduleTrialAtCapture(");
    expect(bookedArm).toContain("scheduleTrialAtCapture(");
  });

  it("answers captured_after_release when the trial no longer awaits payment (a CANCELLED trial)", () => {
    const miss = arm.split("if (!trialAwaitsPayment) {")[1];
    expect(miss).toContain("if (!alreadyOurs) {");
    // A SCHEDULED trial already bound to another payment does not own this one.
    expect(miss).toContain("trial.paymentId === null");
    expect(miss).toContain('outcome: "captured_after_release"');
  });
});
