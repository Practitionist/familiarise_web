/**
 * @jest-environment node
 */

// One request deadline bounds every checkout stage before the booking commit,
// so a slow database ends in the typed 503 inside the edge budget, not a 504.

type TxOptions = { maxWait: number; timeout: number };

const T0 = Date.UTC(2026, 11, 1, 9);
const clock = { now: T0 };
/** The ~26 s edge 504 measured on this host. */
const EDGE_504_MS = 26_000;
/** Each stage's own limit before the request deadline existed. */
const FIXED_STAGE_LIMIT: TxOptions = { maxWait: 2_000, timeout: 8_000 };

const $transaction = jest.fn();
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (...a: unknown[]) => $transaction(...a),
    consultantProfile: { findUnique: jest.fn(async () => null) },
  },
}));
const PRICED = {
  amount: 100_000,
  originalAmount: 100_000,
  taxAmount: 0,
  currency: "INR",
  creditsApplied: 0,
  consulteeProfileId: "cp-1",
  gstRegime: "UNREGISTERED",
  discountCodeId: null,
  subscriptionSchedulingPeriod: null,
};
const calculateAmountAndValidate = jest.fn();
jest.mock("../../lib/payments/checkout/pricing", () => ({
  calculateAmountAndValidate: (...a: unknown[]) =>
    calculateAmountAndValidate(...a),
}));
const revalidateInsideLock = jest.fn();
jest.mock("../../lib/payments/checkout/revalidate", () => ({
  revalidateInsideLock: (...a: unknown[]) => revalidateInsideLock(...a),
}));
const acquireCheckoutLock = jest.fn(async () => ({ key: "k", token: "t" }));
jest.mock("../../lib/payments/checkout/locks", () => ({
  getPlanDataForLock: jest.fn(async () => ({})),
  acquireCheckoutLock: (...a: unknown[]) => acquireCheckoutLock(...(a as [])),
  releaseCheckoutLock: jest.fn(),
  lockBuyerSeatAtoms: jest.fn(async () => null),
  lockExpertPlanSales: jest.fn(async () => null),
}));
jest.mock("../../utils/appointmentlock", () => ({
  ...jest.requireActual("../../utils/appointmentlock"),
  lockConsulteeBooking: jest.fn(async () => null),
  unlockConsulteeBooking: jest.fn(),
  extendLock: jest.fn(async () => true),
}));
const findReusablePendingOrderPayment = jest.fn();
const releaseSupersededHolds = jest.fn();
jest.mock("../../lib/payments/checkout/order-reuse", () => ({
  openOrderTargetOf: () => ({ userId: "buyer" }),
  findReusablePendingOrderPayment: (...a: unknown[]) =>
    findReusablePendingOrderPayment(...a),
  releaseSupersededHolds: (...a: unknown[]) => releaseSupersededHolds(...a),
}));
jest.mock("../../lib/payments/operations/cancellation-policy-store", () => ({
  ensurePlatformCancellationPolicy: jest.fn(),
  resolveCheckoutCancellationPolicyId: jest.fn(),
}));
const createPaymentIntent = jest.fn(async () => ({
  id: "order_new",
  client_secret: null,
}));
jest.mock("../../lib/payments/index", () => ({
  createPaymentIntent: () => createPaymentIntent(),
  cancelPaymentIntent: jest.fn(),
}));
jest.mock("../../lib/payments/checkout/gateway-intent", () => ({
  tombstoneAbortedGatewayOrder: jest.fn(),
}));
const commitCheckout = jest.fn(async () => ({
  paymentId: "pay-new",
  appointmentId: "appt-new",
  holdExpiresAt: null,
}));
jest.mock("../../lib/payments/checkout/commit", () => ({
  commitCheckout: (...a: unknown[]) => commitCheckout(...(a as [])),
}));
jest.mock("../../hooks/use-toast", () => ({
  __esModule: true,
  useToast: jest.fn(),
}));
import { captureException } from "../fixtures/checkout-route-boundary";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { POST } from "../../app/api/checkout/route";
import {
  CHECKOUT_PRE_COMMIT_DEADLINE_MS,
  CHECKOUT_PRE_COMMIT_TX_OPTIONS,
} from "../../lib/payments/checkout/request-deadline";

function expiredTransaction(timeout: number, timeTaken: number) {
  return new Prisma.PrismaClientKnownRequestError(
    `Transaction API error: A query cannot be executed on an expired transaction. The timeout for this transaction was ${timeout} ms, however ${timeTaken} ms passed since the start of the transaction.`,
    { code: "P2028", clientVersion: "7.10.1" },
  );
}

/**
 * A stage that spends `ms` of the request clock. Its transaction lives at most
 * maxWait + timeout, as Prisma's does; past that it expires instead of succeeding.
 */
function stageTaking<T>(
  ms: number,
  result: T,
  options: TxOptions | undefined,
): Promise<T> {
  const { maxWait, timeout } = options ?? FIXED_STAGE_LIMIT;
  const limit = maxWait + timeout;
  clock.now += Math.min(ms, limit);
  if (ms > limit) return Promise.reject(expiredTransaction(timeout, ms));
  return Promise.resolve(result);
}

function stages(ms: {
  pricing?: number;
  revalidate?: number;
  release?: number;
}) {
  calculateAmountAndValidate.mockImplementation((...a: unknown[]) =>
    stageTaking(ms.pricing ?? 50, PRICED, a[5] as TxOptions | undefined),
  );
  revalidateInsideLock.mockImplementation((...a: unknown[]) =>
    stageTaking(ms.revalidate ?? 50, null, a[4] as TxOptions | undefined),
  );
  releaseSupersededHolds.mockImplementation(
    (params: { txOptions?: TxOptions }) =>
      stageTaking(ms.release ?? 50, undefined, params.txOptions),
  );
}

function consultationCheckout() {
  return new NextRequest("https://x.test/api/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      appointmentType: "CONSULTATION",
      planId: "plan-1",
      startsAt: "2026-12-10T10:00:00.000Z",
      endsAt: "2026-12-10T11:00:00.000Z",
      paymentGateway: "RAZORPAY",
      clientIdempotencyKey: "key-1",
    }),
  });
}

const DATABASE_BUSY_BODY = {
  errorType: "DATABASE_BUSY",
  retryAfter: 5,
  yourCardWasNotCharged: true,
};

beforeEach(() => {
  jest.clearAllMocks();
  clock.now = T0;
  jest.spyOn(Date, "now").mockImplementation(() => clock.now);
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  findReusablePendingOrderPayment.mockResolvedValue({
    reusable: null,
    supersede: [{ id: "pay-old", reason: "amount-mismatch" }],
  });
});

afterEach(() => jest.restoreAllMocks());

it("three slow stages that each fit their own limit end in the typed 503 inside the edge budget", async () => {
  stages({ pricing: 9_000, revalidate: 9_000, release: 9_000 });

  const res = await POST(consultationCheckout());

  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject(DATABASE_BUSY_BODY);
  expect(createPaymentIntent).not.toHaveBeenCalled();
  expect(commitCheckout).not.toHaveBeenCalled();
  expect(clock.now - T0).toBeLessThan(EDGE_504_MS);
  expect(captureException).toHaveBeenCalledTimes(1);
});

it("fast stages with a superseded order still commit, each stage on its full limits", async () => {
  stages({});

  const res = await POST(consultationCheckout());

  expect(res.status).toBe(200);
  expect(releaseSupersededHolds).toHaveBeenCalledWith(
    expect.objectContaining({
      paymentIds: ["pay-old"],
      txOptions: CHECKOUT_PRE_COMMIT_TX_OPTIONS,
    }),
  );
  expect(createPaymentIntent).toHaveBeenCalledTimes(1);
  expect(commitCheckout).toHaveBeenCalledTimes(1);
});

it("a slow pricing stage alone keeps its full limits, and the lock wait ends at the deadline", async () => {
  findReusablePendingOrderPayment.mockResolvedValue({
    reusable: null,
    supersede: [],
  });
  stages({ pricing: 9_500 });

  const res = await POST(consultationCheckout());

  expect(res.status).toBe(200);
  expect(calculateAmountAndValidate.mock.calls[0][5]).toEqual(
    CHECKOUT_PRE_COMMIT_TX_OPTIONS,
  );
  const lockBudget = (acquireCheckoutLock.mock.calls[0] as unknown[])[3] as {
    deadlineAt: number;
  };
  expect(lockBudget.deadlineAt).toBe(T0 + CHECKOUT_PRE_COMMIT_DEADLINE_MS);
  expect(commitCheckout).toHaveBeenCalledTimes(1);
});

it("a deadline spent by the release stops before the gateway order; the retry mints afresh", async () => {
  stages({ pricing: 7_000, revalidate: 7_000, release: 2_000 });

  const stopped = await POST(consultationCheckout());

  expect(stopped.status).toBe(503);
  expect(await stopped.json()).toMatchObject(DATABASE_BUSY_BODY);
  expect(releaseSupersededHolds).toHaveBeenCalledTimes(1);
  expect(createPaymentIntent).not.toHaveBeenCalled();
  expect(commitCheckout).not.toHaveBeenCalled();
  expect(captureException).toHaveBeenCalledTimes(1);

  // The earlier order is EXPIRED now, so the retry finds nothing to resume or supersede.
  findReusablePendingOrderPayment.mockResolvedValue({
    reusable: null,
    supersede: [],
  });
  stages({});
  const retried = await POST(consultationCheckout());

  expect(retried.status).toBe(200);
  expect(releaseSupersededHolds).toHaveBeenCalledTimes(1);
  expect(createPaymentIntent).toHaveBeenCalledTimes(1);
  expect(commitCheckout).toHaveBeenCalledTimes(1);
});
