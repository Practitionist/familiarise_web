/**
 * @vitest-environment node
 */

// One 22 s request deadline bounds every checkout stage: the checks end by
// 12 s, the gateway order waits at most 6 s, and the commit gets the rest, so a
// slow database or gateway ends in the typed 503 inside the edge budget, not a 504.

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
type TxOptions = { maxWait: number; timeout: number };

const T0 = vi.hoisted(() => Date.UTC(2026, 11, 1, 9));
const clock = vi.hoisted(() => ({ now: T0 }));
/** Controlled-clock cost of each awaited step after the early stages. */
const delays = vi.hoisted(() => ({
  renew: 0,
  policy: 0,
  notice: 0,
  admission: 0,
  commit: 0,
}));
/** The ~26 s edge 504 measured on this host. */
const EDGE_504_MS = 26_000;
/** Each stage's own limit before the request deadline existed. */
const FIXED_STAGE_LIMIT: TxOptions = { maxWait: 2_000, timeout: 8_000 };

const $transaction = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (...a: unknown[]) => $transaction(...a),
    expertProfile: { findUnique: vi.fn(async () => null) },
    payment: {
      findMany: vi.fn(async () => [{ id: "pay-seat" }]),
    },
  },
}));
const PRICED = {
  amount: 100_000,
  originalAmount: 100_000,
  taxAmount: 0,
  currency: "INR",
  creditsApplied: 0,
  learnerProfileId: "cp-1",
  gstRegime: "UNREGISTERED",
  discountCodeId: null,
  subscriptionSchedulingPeriod: null,
};
const calculateAmountAndValidate = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/checkout/pricing", () => ({
  calculateAmountAndValidate: (...a: unknown[]) =>
    calculateAmountAndValidate(...a),
}));
const revalidateInsideLock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/checkout/revalidate", () => ({
  revalidateInsideLock: (...a: unknown[]) => revalidateInsideLock(...a),
}));
const acquireCheckoutLock = vi.hoisted(() =>
  vi.fn(async function () {
    return { key: "k", token: "t" };
  }),
);
vi.mock("../../lib/payments/checkout/locks", () => ({
  getPlanDataForLock: vi.fn(async function () {
    return {};
  }),
  acquireCheckoutLock: (...a: unknown[]) => acquireCheckoutLock(...(a as [])),
  releaseCheckoutLock: vi.fn(),
  lockBuyerSeatAtoms: vi.fn(async () => null),
  lockExpertPlanSales: vi.fn(async () => null),
}));
vi.mock("../../utils/appointmentlock", async () => ({
  ...(await vi.importActual<typeof import("../../utils/appointmentlock")>(
    "../../utils/appointmentlock",
  )),
  lockConsulteeBooking: vi.fn(async () => null),
  unlockConsulteeBooking: vi.fn(),
  extendLock: vi.fn(async () => {
    clock.now += delays.renew;
    return true;
  }),
}));
const findReusablePendingOrderPayment = vi.hoisted(() => vi.fn());
const releaseSupersededHolds = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/checkout/order-reuse", () => ({
  openOrderTargetOf: () => ({ userId: "buyer" }),
  findReusablePendingOrderPayment: (...a: unknown[]) =>
    findReusablePendingOrderPayment(...a),
  releaseSupersededHolds: (...a: unknown[]) => releaseSupersededHolds(...a),
  ownOpenOrderSubscriptionIds: vi.fn(async () => []),
}));
vi.mock("../../lib/payments/checkout/handlers/webinar", () => ({
  assertWebinarOnSale: vi.fn(),
}));
vi.mock("../../lib/payments/operations/cancellation-policy-store", () => ({
  ensurePlatformCancellationPolicy: vi.fn(async () => {
    clock.now += delays.policy;
  }),
  resolveCheckoutCancellationPolicyId: vi.fn(),
}));
vi.mock("../../lib/payments/billing/overage-settlement", () => ({
  notifyOverageDueAfterCommit: vi.fn(),
}));
vi.mock("../../lib/payments/checkout/booked-notice", () => ({
  prepareSeatNotice: vi.fn(async () => {
    clock.now += delays.notice;
    return null;
  }),
}));
vi.mock("../../lib/payments/checkout/subscription-demand", () => ({
  resolveSubscriptionPurchase: vi.fn(async () => {
    clock.now += delays.admission;
    return {};
  }),
  assertPlanNotHeldWithSessionsLeft: vi.fn(async () => {
    clock.now += delays.admission;
  }),
  assertSubscriptionDemandRoom: vi.fn(async () => {
    clock.now += delays.admission;
  }),
}));
vi.mock("../../lib/payments/tax/gst-regime", async () => ({
  ...(await vi.importActual<typeof import("../../lib/payments/tax/gst-regime")>(
    "../../lib/payments/tax/gst-regime",
  )),
  assertOrgBillingAvailable: vi.fn(),
}));
const createPaymentIntent = vi.hoisted(() =>
  vi.fn(async function (_order: unknown, _timeoutMs?: number) {
    return {
      id: "order_new",
      client_secret: null,
    };
  }),
);
const cancelPaymentIntent = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/index", () => ({
  createPaymentIntent: (order: unknown, timeoutMs?: number) =>
    createPaymentIntent(order, timeoutMs),
  cancelPaymentIntent: (id: string) => cancelPaymentIntent(id),
}));
const tombstoneAbortedGatewayOrder = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/checkout/gateway-intent", () => ({
  tombstoneAbortedGatewayOrder: (...a: unknown[]) =>
    tombstoneAbortedGatewayOrder(...a),
}));
vi.mock("../../lib/booking/pending-payment-expiry", () => ({
  cancelGatewayOrders: vi.fn(),
}));
/** Booking transactions started: the commit renews its locks, then writes. */
const writes = vi.hoisted(() => ({ count: 0 }));
const commitCheckout = await vi.hoisted(async () =>
  vi.fn(
    async (input: {
      renewOrAbort: (ttl: number) => Promise<void>;
      perAttemptTtl: number;
    }) => {
      await input.renewOrAbort(input.perAttemptTtl);
      clock.now += delays.commit;
      writes.count += 1;
      return {
        paymentId: "pay-new",
        appointmentId: "appt-new",
        holdExpiresAt: null,
        creditNotices: { bells: [], emails: [] },
      };
    },
  ),
);
vi.mock("../../lib/payments/checkout/commit", () => ({
  commitCheckout: (input: Parameters<typeof commitCheckout>[0]) =>
    commitCheckout(input),
}));
const flushNotificationsAfter = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => {}),
);
vi.mock("../../lib/novu/stage-then-attempt", async () => ({
  ...(await vi.importActual<typeof import("../../lib/novu/stage-then-attempt")>(
    "../../lib/novu/stage-then-attempt",
  )),
  flushNotificationsAfter: (...a: unknown[]) => flushNotificationsAfter(...a),
}));
vi.mock("../../hooks/use-toast", () => ({
  __esModule: true,
  useToast: vi.fn(),
}));
import { captureException } from "../fixtures/checkout-route-boundary.vt";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { POST } from "../../app/api/checkout/route";
import { resolveOrgFunding } from "../../lib/payments/checkout/org-funding";
import {
  ConsulteeBookingBusyError,
  lockConsulteeBooking,
} from "../../utils/appointmentlock";
import {
  checkoutDeadline,
  CheckoutDeadlineError,
  CHECKOUT_CHECKS_DEADLINE_MS,
  CHECKOUT_PRE_COMMIT_TX_OPTIONS,
  stageTxOptions,
} from "../../lib/payments/checkout/request-deadline";
import {
  GatewayCallTimeoutError,
  PaymentError,
} from "../../lib/payments/core/types";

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

function stages(
  ms: {
    pricing?: number;
    revalidate?: number;
    release?: number;
  },
  priced: typeof PRICED = PRICED,
) {
  calculateAmountAndValidate.mockImplementation((...a: unknown[]) =>
    stageTaking(ms.pricing ?? 50, priced, a[4] as TxOptions | undefined),
  );
  revalidateInsideLock.mockImplementation((...a: unknown[]) =>
    stageTaking(ms.revalidate ?? 50, null, a[4] as TxOptions | undefined),
  );
  releaseSupersededHolds.mockImplementation(
    (params: { txOptions?: TxOptions }) =>
      stageTaking(ms.release ?? 50, undefined, params.txOptions),
  );
}

function checkoutRequest(body: Record<string, unknown>) {
  return new NextRequest("https://x.test/api/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      planId: "plan-1",
      paymentGateway: "RAZORPAY",
      clientIdempotencyKey: "key-1",
      ...body,
    }),
  });
}
const consultationCheckout = () =>
  checkoutRequest({
    appointmentType: "CONSULTATION",
    startsAt: "2026-12-10T10:00:00.000Z",
    endsAt: "2026-12-10T11:00:00.000Z",
  });
const webinarCheckout = () =>
  checkoutRequest({ appointmentType: "WEBINAR", eventId: "web-1" });
const subscriptionCheckout = () =>
  checkoutRequest({ appointmentType: "MENTORSHIP" });
const FREE = { ...PRICED, amount: 0, originalAmount: 0 };

const DATABASE_BUSY_BODY = {
  errorType: "DATABASE_BUSY",
  retryAfter: 5,
  yourCardWasNotCharged: true,
};

/** The checkout is paid by an organisation, on the rail named. */
const orgPays = (fundingSource: "WALLET" | "INVOICE" | "LICENSE") =>
  vi
    .mocked(resolveOrgFunding, { deep: true })
    .mockImplementationOnce(async function (validatedData) {
      return {
        validatedData,
        organizationId: "org-1",
        organizationName: "Acme Corp",
        programAssignmentId: "pa-1",
        fundingProgramId: "prog-1",
        callerMembershipId: "mem-1",
        referralCreditsDropped: false,
        billingAccountId: "ba-1",
        fundingSource,
        creditEffectiveLimit: null,
      };
    });

beforeEach(() => {
  vi.clearAllMocks();
  clock.now = T0;
  writes.count = 0;
  Object.assign(delays, {
    renew: 0,
    policy: 0,
    notice: 0,
    admission: 0,
    commit: 0,
  });
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  findReusablePendingOrderPayment.mockResolvedValue({
    reusable: null,
    supersede: [{ id: "pay-old", reason: "amount-mismatch" }],
  });
});

afterEach(() => vi.restoreAllMocks());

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
  // The order waits its full 6 s: the checks ended well before 12 s.
  expect(createPaymentIntent.mock.calls[0][1]).toBe(6_000);
  expect(commitCheckout).toHaveBeenCalledTimes(1);
});

it("a slow pricing stage alone keeps its full limits, and the lock wait ends at the checks' deadline", async () => {
  findReusablePendingOrderPayment.mockResolvedValue({
    reusable: null,
    supersede: [],
  });
  stages({ pricing: 9_500 });

  const res = await POST(consultationCheckout());

  expect(res.status).toBe(200);
  expect(calculateAmountAndValidate.mock.calls[0][4]).toEqual(
    CHECKOUT_PRE_COMMIT_TX_OPTIONS,
  );
  const lockBudget = (acquireCheckoutLock.mock.calls[0] as unknown[])[3] as {
    deadlineAt: number;
  };
  expect(lockBudget.deadlineAt).toBe(T0 + CHECKOUT_CHECKS_DEADLINE_MS);
  expect(commitCheckout).toHaveBeenCalledTimes(1);
});

it("checks that end at 12 s stop before the gateway order; the retry mints afresh", async () => {
  stages({ pricing: 5_000, revalidate: 5_000, release: 2_000 });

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

describe("nothing irreversible starts once the checks' 12 s have passed", () => {
  // 11.8 s of early stages; what follows crosses 12 s.
  const EARLY = { pricing: 5_000, revalidate: 4_500, release: 2_300 };

  /** What one request did: its answer, orders minted, bookings written, reports filed. */
  async function outcome(req: NextRequest) {
    const res = await POST(req);
    return {
      status: res.status,
      body: await res.json(),
      mints: createPaymentIntent.mock.calls.length,
      writes: writes.count,
      reports: captureException.mock.calls.length,
    };
  }
  const STOPPED_CLEAN = {
    status: 503,
    body: expect.objectContaining(DATABASE_BUSY_BODY),
    mints: 0,
    writes: 0,
    reports: 1,
  };

  it("a card checkout whose lock renewal crosses the deadline mints no order", async () => {
    stages(EARLY);
    delays.renew = 1_200;
    expect(await outcome(consultationCheckout())).toEqual(STOPPED_CLEAN);
  });

  it("a subscription whose admission reads cross the deadline mints no order", async () => {
    stages(EARLY);
    delays.admission = 600;
    expect(await outcome(subscriptionCheckout())).toEqual(STOPPED_CLEAN);
  });

  it("a free seat that crosses the deadline while preparing its notice writes nothing", async () => {
    stages(EARLY, FREE);
    delays.notice = 1_000;
    expect(await outcome(webinarCheckout())).toEqual(STOPPED_CLEAN);
  });

  it("a paid seat, minted after its commit, writes nothing once its renewal crosses the deadline", async () => {
    stages(EARLY);
    delays.renew = 1_200;
    expect(await outcome(webinarCheckout())).toEqual(STOPPED_CLEAN);
  });

  it("an organisation-funded booking that crosses the deadline while preparing its policy writes nothing", async () => {
    orgPays("WALLET");
    stages(EARLY);
    delays.policy = 1_000;
    expect(await outcome(consultationCheckout())).toEqual(STOPPED_CLEAN);
  });

  it("the same slow path that still fits mints once and commits once", async () => {
    stages({ pricing: 5_000, revalidate: 4_500, release: 1_500 });
    delays.renew = 400;

    const res = await POST(consultationCheckout());

    expect(res.status).toBe(200);
    expect(createPaymentIntent).toHaveBeenCalledTimes(1);
    expect(writes.count).toBe(1);
  });
});

describe("a stage's connection wait as the deadline nears", () => {
  it.each([
    [10_000, { maxWait: 2_000, timeout: 8_000 }],
    [5_000, { maxWait: 2_000, timeout: 3_000 }],
    [2_000, { maxWait: 1_000, timeout: 1_000 }],
  ])(
    "with %i ms left the wait keeps what it can and the stage ends by the deadline",
    (left, limits) => {
      const deadline = checkoutDeadline(
        clock.now + left - CHECKOUT_CHECKS_DEADLINE_MS,
      );
      expect(stageTxOptions(deadline, "a stage")).toEqual(limits);
    },
  );

  it("a stage that cannot get a connection in time answers the busy retry, reported once as a warning", async () => {
    stages({});
    releaseSupersededHolds.mockRejectedValueOnce(
      Object.assign(
        new Error(
          "Transaction API error: Unable to start a transaction in the given time.",
        ),
        { name: "TransactionManagerError", code: "P2028" },
      ),
    );

    const res = await POST(consultationCheckout());

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject(DATABASE_BUSY_BODY);
    expect(createPaymentIntent).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException.mock.calls[0][1]).toMatchObject({
      level: "warning",
    });
  });
});

describe("a lock wait the deadline cuts short", async () => {
  const sentry = (await import("@sentry/nextjs")) as unknown as {
    metrics: { count: Mock };
  };
  const conflictsCounted = () =>
    sentry.metrics.count.mock.calls.filter(
      ([name]) => name === "checkout.conflict",
    ).length;

  /** The consultee tier as a slow Redis call leaves it: cut at `at`, answering its busy error. */
  function consulteeTierRefusedAt(
    at: (budget: { deadlineAt: number }) => number,
  ) {
    vi.mocked(lockConsulteeBooking, { deep: true }).mockImplementationOnce(
      async (_user, _ttl, budget) => {
        clock.now = at(budget as { deadlineAt: number });
        throw new ConsulteeBookingBusyError();
      },
    );
  }

  it("at the checks' deadline answers the busy retry, not another device's checkout", async () => {
    stages({ pricing: 9_000 });
    consulteeTierRefusedAt((budget) => budget.deadlineAt);

    const res = await POST(consultationCheckout());

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject(DATABASE_BUSY_BODY);
    expect(conflictsCounted()).toBe(0);
    expect(revalidateInsideLock).not.toHaveBeenCalled();
    expect(createPaymentIntent).not.toHaveBeenCalled();
  });

  it("before the checks' deadline is still the account's busy answer", async () => {
    stages({ pricing: 9_000 });
    consulteeTierRefusedAt((budget) => budget.deadlineAt - 300);

    const res = await POST(consultationCheckout());

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      errorType: "CONSULTEE_BOOKING_BUSY",
    });
    expect(conflictsCounted()).toBe(1);
  });
});

/** 11.8 s of checks with no superseded order to release. */
const EARLY_SEAT = { pricing: 5_000, revalidate: 6_800 };

describe("after the checks: the gateway order and the commit share the 22 s", () => {
  // Checks done at 11.9 s, the latest a gateway order may start.
  const LATE_CHECKS = { pricing: 6_000, revalidate: 5_900 };

  beforeEach(() => {
    findReusablePendingOrderPayment.mockResolvedValue({
      reusable: null,
      supersede: [],
    });
  });

  it("a gateway silent for its 6 s wait is refused at 17.9 s as not charged, and nothing commits", async () => {
    stages(LATE_CHECKS);
    createPaymentIntent.mockImplementationOnce(async (_order, timeoutMs) => {
      clock.now += timeoutMs!;
      throw new PaymentError(
        "Failed to create payment order",
        "UNKNOWN_ERROR",
        "RAZORPAY",
        new GatewayCallTimeoutError("orders.create", timeoutMs!),
      );
    });

    const res = await POST(consultationCheckout());

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject(DATABASE_BUSY_BODY);
    expect(createPaymentIntent.mock.calls[0][1]).toBe(6_000);
    expect(clock.now - T0).toBe(17_900);
    expect(commitCheckout).not.toHaveBeenCalled();
    expect(tombstoneAbortedGatewayOrder).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it("a commit the deadline refuses after the order exists retires the order and answers not charged", async () => {
    stages({});
    commitCheckout.mockRejectedValueOnce(
      new CheckoutDeadlineError("the booking commit"),
    );

    const res = await POST(consultationCheckout());

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject(DATABASE_BUSY_BODY);
    expect(cancelPaymentIntent).toHaveBeenCalledWith("order_new");
    expect(tombstoneAbortedGatewayOrder).toHaveBeenCalledWith(
      expect.objectContaining({ paymentIntent: "order_new" }),
    );
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  /** When the booking commit handed this checkout must end, from route entry. */
  const commitEndsAt = () =>
    (
      commitCheckout.mock.calls[0][0] as unknown as {
        deadline: { until: number };
      }
    ).deadline.until - T0;

  it("a paid seat, minted after its commit, commits by 16 s to leave its mint 2 s and its fill 4 s", async () => {
    stages(EARLY_SEAT);

    await POST(webinarCheckout());

    expect(commitEndsAt()).toBe(16_000);
  });

  it("a consultation, whose order is minted before its commit, commits by 22 s", async () => {
    stages(EARLY_SEAT);

    await POST(consultationCheckout());

    expect(commitEndsAt()).toBe(22_000);
  });

  it("a paid seat committed at 14 s mints on min(6 s, 22 - 14 - 4) and releases its seat when that runs out", async () => {
    stages(EARLY_SEAT);
    delays.commit = 2_200;
    createPaymentIntent.mockImplementationOnce(async (_order, timeoutMs) => {
      clock.now += timeoutMs!;
      throw new PaymentError(
        "Failed to create payment order",
        "UNKNOWN_ERROR",
        "RAZORPAY",
        new GatewayCallTimeoutError("orders.create", timeoutMs!),
      );
    });

    const res = await POST(webinarCheckout());

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject(DATABASE_BUSY_BODY);
    expect(createPaymentIntent.mock.calls[0][1]).toBe(4_000);
    expect(releaseSupersededHolds).toHaveBeenLastCalledWith(
      expect.objectContaining({ paymentIds: ["pay-seat"] }),
    );
    expect(clock.now - T0).toBeLessThan(22_000);
  });
});

describe("a booking confirmed at checkout", () => {
  it.each([
    ["₹0", null],
    ["WALLET", "WALLET" as const],
  ])(
    "a %s consultation sends the booked notice its commit staged",
    async (_rail, fundingSource) => {
      if (fundingSource) orgPays(fundingSource);
      stages({}, FREE);
      const committed = {
        paymentId: "pay-new",
        appointmentId: "appt-new",
        holdExpiresAt: null,
        creditNotices: { bells: [], emails: [] },
        bookedNotice: { bells: [{ id: "bell-booked" }] },
      };
      commitCheckout.mockResolvedValueOnce(committed);

      const res = await POST(consultationCheckout());

      expect(res.status).toBe(200);
      // Only an organisation's own rail names it to the learner as the payer.
      expect(commitCheckout).toHaveBeenCalledWith(
        expect.objectContaining({
          paidBy: fundingSource ? "Acme Corp" : null,
        }),
      );
      expect(flushNotificationsAfter).toHaveBeenCalledWith(
        committed.bookedNotice,
        "checkout.booked",
      );
    },
  );

  const OVERAGE = {
    userId: "buyer",
    programAssignmentId: "pa-1",
    marginalPaise: 50_000,
    overageEventId: "overage-1",
  };

  it.each([
    [
      "owes an extra amount",
      OVERAGE,
      /^Your booking is confirmed\. .*is due from you/,
    ],
    ["owes nothing", null, /^Payment completed via organization funding/],
  ])(
    "an organisation's booking tells the learner who %s",
    async (_case, overageBell, message) => {
      orgPays("WALLET");
      stages({});
      commitCheckout.mockResolvedValueOnce({
        paymentId: "pay-new",
        appointmentId: "appt-new",
        holdExpiresAt: null,
        creditNotices: { bells: [], emails: [] },
        overageBell,
      } as never);

      // The checkout page shows `message` as its toast.
      const answer = await (await POST(consultationCheckout())).json();

      expect(answer.message).toMatch(message);
    },
  );
});
