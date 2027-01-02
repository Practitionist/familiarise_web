import * as Sentry from "@sentry/nextjs";
import { reportSentryError } from "@/lib/observability/report";
import { GATEWAY_ORDER_MAX_MS } from "@/lib/payments/constants";
import { isUnknownIdAnswer } from "@/lib/payments/core/razorpay-unknown-id";
import Razorpay from "razorpay";
import { z } from "zod";
import { createHash, randomInt } from "node:crypto";
import {
  PaymentIntentParams,
  PaymentIntent,
  RefundParams,
  RefundResult,
  PaymentError,
  RefundError,
  GATEWAY_NOT_FOUND,
  GatewayCallTimeoutError,
  REFUND_TOO_OLD,
  type RefundSpeed,
} from "./types";
import {
  mapGatewayRefundStatus,
  unknownRefundStatus,
} from "@/lib/payments/refund-status";
import {
  assertInrSettlement,
  ForeignCaptureError,
  GatewayCurrencyError,
  requireGatewayCurrency,
  SETTLEMENT_CURRENCY,
  toSettlementCurrency,
  type ForeignCapture,
} from "@/lib/payments/validation/currency-guards";
import { normalizeRazorpayContact } from "@/lib/payments/razorpay-prefill";
import { isUniqueViolation } from "@/lib/db/pg-errors";
import {
  gatewayCurrencySchema,
  gatewayPaymentTime,
  razorpayListedRefundPageSchema,
  razorpayListedRefundSchema,
  razorpayOrderEntitySchema,
  razorpayPaymentEntitySchema,
  type RazorpayListedRefund,
  type RazorpayOrderEntity,
} from "@/schemas/webhooks/razorpay";

// ============================================================================
// Razorpay Client Initialization
// ============================================================================

// PM-10 — nothing downstream distinguishes test mode from live mode, so a
// TEST key in a production posture boots cleanly and fails only at the first
// customer: charges decline, refunds dead-end, webhooks never verify, while
// every Payment row still reads as gateway-authoritative. Fail the boot
// loudly instead. Dev / preview / test keep legitimate access to test keys —
// this fires on the production posture only.
//
// This guard runs AT MODULE LOAD — it is an env read, not SDK construction,
// so #1221's lazy-client change keeps its cost at microseconds. Do NOT move
// it inside the lazy initializer: the fail-fast contract (razorpay-test-key-
// guard.test.ts) is that a misconfigured production posture dies at require
// time, before any route boots.
//
// EXCEPT during `next build`: builds run with NODE_ENV=production (and CI /
// Netlify build environments legitimately hold test keys — a build moves no
// money), and this module loads while Next collects page data, so an
// unconditional throw broke every deploy preview + the CI build job. The
// guard still fires on the first real runtime boot in production, which is
// where the customer-facing failure it exists for would happen. Before
// launch the production site legitimately runs on test keys (signup is
// closed, checkout is exercised with test cards), so
// RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION=true downgrades the throw to a loud
// error log; the variable must go away with the first LIVE keys. (The
// RazorpayX payouts client carries the same guard keyed to
// ENABLE_LIVE_PAYOUTS instead of NODE_ENV — see getRazorpayPayoutsService
// in lib/payments/payouts/razorpay-payouts.ts.)
{
  const guardKeyId = process.env.RAZORPAY_KEY_ID;
  if (
    process.env.NODE_ENV === "production" &&
    process.env.NEXT_PHASE !== "phase-production-build" &&
    guardKeyId &&
    /^rzp_test_/.test(guardKeyId)
  ) {
    if (process.env.RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION === "true") {
      console.error(
        `[razorpay] RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION=true: the production posture is running on Razorpay TEST key ${guardKeyId}. ` +
          "No real money can move. Delete the variable and set LIVE keys before signup opens.",
      );
    } else {
      throw new PaymentError(
        `RAZORPAY_KEY_ID is set to a Razorpay TEST key (${guardKeyId}) while NODE_ENV=production. ` +
          "Live checkout, refunds and webhooks cannot run against Razorpay test mode. " +
          "Fix: replace RAZORPAY_KEY_ID and RAZORPAY_SECRET with the account's LIVE keys " +
          "(dashboard.razorpay.com → Settings → API Keys → Live mode) and redeploy.",
        "RAZORPAY_TEST_KEY_IN_PRODUCTION",
        "RAZORPAY",
      );
    }
  }
}

// L2 FIX: Removed module-load console.warn — per-call errors are more actionable
const initializeRazorpayClient = () => {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_SECRET;
  if (!keyId || !keySecret) {
    return null;
  }

  return new Razorpay({
    key_id: keyId,
    key_secret: keySecret,
  });
};

// Lazy singleton (lib/email/deliver.ts getResendClient convention). Instantiating at
// module scope put the SDK constructor on every cold boot of any route whose
// import graph reaches this file. MEASURED 2026-08-23 (#1221): this does NOT
// shrink the #1124 concurrent-instance event-loop stall — that reproduced
// 12/12 at full strength on a build carrying exactly this change. Keep the
// lazy pattern as boot hygiene; do not cite it as stall mitigation.
let razorpayClientInstance: Razorpay | null | undefined;

export function getRazorpayClient(): Razorpay | null {
  if (razorpayClientInstance === undefined) {
    razorpayClientInstance = initializeRazorpayClient();
  }
  return razorpayClientInstance;
}

// ============================================================================
// SDK call timeout & Circuit Breaker (#697 INF-3 / #1450 §0.4)
// ============================================================================

// razorpay-node exposes no timeout option — a hung connection to
// api.razorpay.com would hang the caller forever. Webhook after() callbacks
// and the refund phases all await these calls, and the stuck-event sweeper
// re-drives any event whose callback outlives its 6-minute staleness window,
// so an unbounded hang is a correctness problem, not just a latency one.
// Bound every SDK call; the raw-HTTP refund path already uses AbortSignal.
const SDK_CALL_TIMEOUT_MS = 30_000;

/** The HTTP status a Razorpay SDK rejection carries, at either depth. */
function razorpayStatusOf(error: object): unknown {
  const nestedError = (error as { error?: unknown }).error;
  return (
    (error as { statusCode?: unknown }).statusCode ??
    (error as { status?: unknown }).status ??
    (nestedError && typeof nestedError === "object"
      ? ((nestedError as { statusCode?: unknown; status?: unknown })
          .statusCode ?? (nestedError as { status?: unknown }).status)
      : undefined)
  );
}

/**
 * #697 (INF-3) — 4xx client/validation errors (e.g. BAD_REQUEST_ERROR on an
 * unknown order/refund ID or invalid contact) prove Razorpay is reachable and
 * must NEVER trip the circuit breaker. Only 5xx gateway faults and network /
 * timeout errors count toward opening the circuit.
 */
export function shouldTripRazorpayCircuitBreaker(error: unknown): boolean {
  if (!error || typeof error !== "object") return true;

  const statusCode = razorpayStatusOf(error);

  if (typeof statusCode === "number") {
    if (statusCode === 429) {
      return true;
    }
    if (statusCode >= 400 && statusCode < 500) {
      return false;
    }
    if (statusCode >= 500) {
      return true;
    }
  }

  const body = readRazorpayErrorBody(error);
  if (body?.code === "BAD_REQUEST_ERROR") {
    return false;
  }

  return true;
}

type RazorpayCircuitBreakerLike = {
  run: <T>(
    operation: () => Promise<T>,
    fallback?: () => T,
    shouldTrip?: (error: unknown) => boolean,
  ) => Promise<T>;
  reset: () => void;
  status: () => {
    name: string;
    state: string;
    failures: number;
    totalRequests?: number;
    lastFailure: number | null;
  };
};

let razorpayCircuitBreakerInstance: RazorpayCircuitBreakerLike | null = null;

async function getRazorpayCircuitBreaker(): Promise<RazorpayCircuitBreakerLike> {
  if (razorpayCircuitBreakerInstance) return razorpayCircuitBreakerInstance;
  try {
    // Lazy dynamic import so `lib/payments/core/razorpay.ts` does not evaluate
    // `lib/redis.ts` at module load (preserving the PM-10 boot guard order in
    // `razorpay-test-key-guard.test.ts`). Dynamic `import()` is the ESM form
    // of the lazy load; the no-inline-disable policy forbids `require`.
    const redisMod = (await import("@/lib/redis")) as {
      createCircuitBreaker?: (name: string) => RazorpayCircuitBreakerLike;
    };
    if (razorpayCircuitBreakerInstance) return razorpayCircuitBreakerInstance;
    if (typeof redisMod.createCircuitBreaker === "function") {
      razorpayCircuitBreakerInstance =
        redisMod.createCircuitBreaker("razorpay");
      return razorpayCircuitBreakerInstance;
    }
  } catch {
    // Fallback if Redis env is absent in isolated unit tests
  }
  razorpayCircuitBreakerInstance = {
    run: (op) => op(),
    reset: () => {},
    status: () => ({
      name: "razorpay",
      state: "CLOSED",
      failures: 0,
      totalRequests: 0,
      lastFailure: null,
    }),
  };
  return razorpayCircuitBreakerInstance;
}

export async function getRazorpayCircuitStatus() {
  return (await getRazorpayCircuitBreaker()).status();
}

export function resetRazorpayCircuitBreakerForTesting(): void {
  razorpayCircuitBreakerInstance?.reset();
}

function runWithTimeout<T>(
  op: string,
  call: () => Promise<T>,
  timeoutMs: number = SDK_CALL_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new GatewayCallTimeoutError(op, timeoutMs)),
      timeoutMs,
    );
    try {
      call().then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    } catch (err) {
      // call() threw SYNCHRONOUSLY — .then never attached, so the timer
      // would linger for the full window. Clear and propagate.
      clearTimeout(timer);
      throw err;
    }
  });
}

export async function withRazorpaySdkTimeout<T>(
  op: string,
  call: () => Promise<T>,
  timeoutMs: number = SDK_CALL_TIMEOUT_MS,
): Promise<T> {
  return (await getRazorpayCircuitBreaker()).run(
    () => runWithTimeout(op, call, timeoutMs),
    undefined,
    shouldTripRazorpayCircuitBreaker,
  );
}

const RATE_LIMIT_WAITS_MS = [1_000, 3_000];

/**
 * A read that waits out Razorpay's rate limit (429) twice, with jitter, inside
 * the one breaker call, so an answered retry never counts as a failure. No try
 * starts past that call's timeout. Reads only: a repeated write could move
 * money twice.
 */
export function readRazorpayList<T>(
  op: string,
  call: () => Promise<T>,
): Promise<T> {
  const attempt = async (tried: number, deadline: number): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      const longest = RATE_LIMIT_WAITS_MS[tried];
      const limited =
        !!error && typeof error === "object" && razorpayStatusOf(error) === 429;
      if (!limited || longest === undefined) throw error;
      const wait = randomInt(longest / 2, longest + 1);
      if (Date.now() + wait >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
      return attempt(tried + 1, deadline);
    }
  };
  return withRazorpaySdkTimeout(op, () =>
    attempt(0, Date.now() + SDK_CALL_TIMEOUT_MS),
  );
}

// ============================================================================
// Helper Functions
// ============================================================================

// After paise migration, all amounts in the DB are already in smallest currency unit (paise/cents).
// No conversion needed — amounts pass through directly to Razorpay.

// ============================================================================
// Checkout/Order Operations
// ============================================================================

/** Razorpay's floor for `automatic_expiry_period`, in minutes. */
const MIN_CAPTURE_WINDOW_MINUTES = 12;
/** Razorpay's ceiling for `manual_expiry_period` (five days), in minutes. */
const MAX_CAPTURE_WINDOW_MINUTES = 7200;

/**
 * #1861 L1 — a per-order capture window sized to the slot hold. Razorpay counts
 * it from authorization and refunds (without capture or fee) a payment still
 * `authorized` when it closes, so a slow authorization cannot land a capture
 * long after the hold freed the slot. Checkout's `timeout` bounds a late start.
 * Auto-capture stays on: nothing in this codebase captures manually.
 * https://razorpay.com/docs/payments/payments/capture-settings/api/
 */
function holdCaptureSettings(holdExpiresAt: Date) {
  const minutes = Math.min(
    MAX_CAPTURE_WINDOW_MINUTES,
    Math.max(
      MIN_CAPTURE_WINDOW_MINUTES,
      Math.ceil((holdExpiresAt.getTime() - Date.now()) / 60_000),
    ),
  );
  return {
    capture: "automatic" as const,
    capture_options: {
      automatic_expiry_period: minutes,
      manual_expiry_period: minutes,
      refund_speed: "normal" as const,
    },
  };
}

const MAX_RAZORPAY_NOTE_KEYS = 15;
const MAX_RAZORPAY_NOTE_VALUE_CHARS = 256;

/** Enforce Razorpay's hard limit of 15 note entries and 256 chars per value. */
export function sanitizeRazorpayNotes(
  metadata: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!metadata) return undefined;
  return Object.fromEntries(
    Object.entries(metadata)
      .slice(0, MAX_RAZORPAY_NOTE_KEYS)
      .map(([k, v]) => [
        k.slice(0, MAX_RAZORPAY_NOTE_VALUE_CHARS),
        String(v).slice(0, MAX_RAZORPAY_NOTE_VALUE_CHARS),
      ]),
  );
}

/**
 * Create a Razorpay Order. `timeoutMs` is one wait for the whole call, the
 * stale-customer second attempt included. Our timeout does not cancel the order at the
 * gateway, so a failure is logged with the receipt that finds it there.
 */
export async function createRazorpayOrder(
  {
    amount,
    currency,
    metadata,
    customerId,
    holdExpiresAt,
  }: PaymentIntentParams,
  timeoutMs: number = GATEWAY_ORDER_MAX_MS,
): Promise<PaymentIntent> {
  // Normalise settlement currency before client initialisation so non-INR orders
  // never reach Razorpay on any call path.
  const settlementCurrency = assertInrSettlement(
    currency,
    "create a Razorpay order",
    "RAZORPAY",
  );

  const razorpayClient = getRazorpayClient();
  if (!razorpayClient) {
    throw new PaymentError(
      "Razorpay client not initialized - check RAZORPAY_KEY_ID and RAZORPAY_SECRET environment variables",
      "RAZORPAY_NOT_INITIALIZED",
      "RAZORPAY",
    );
  }

  if (!Number.isSafeInteger(amount) || amount < 100) {
    throw new PaymentError(
      "Razorpay order amount must be an integer of at least 100 paise (INR 1.00)",
      "INVALID_AMOUNT",
      "RAZORPAY",
    );
  }

  const sanitizedNotes = sanitizeRazorpayNotes(metadata);
  // The last attempt's; each attempt has its own, because Razorpay reads a receipt as an idempotency key.
  let receipt = "";
  const waitEndsAt = Date.now() + timeoutMs;
  const submitOrder = (resolvedCustomerId?: string) => {
    const wait = waitEndsAt - Date.now();
    if (wait <= 0) {
      return Promise.reject(
        new GatewayCallTimeoutError("orders.create", timeoutMs),
      );
    }
    // Random v4, not newId(): the receipt keeps 8 random hex digits, and a v7 starts with the clock.
    receipt = `receipt_${Date.now()}_${globalThis.crypto.randomUUID().slice(0, 8)}`;
    const call = () =>
      razorpayClient.orders.create({
        amount,
        currency: settlementCurrency,
        notes: sanitizedNotes,
        receipt,
        ...(resolvedCustomerId ? { customer_id: resolvedCustomerId } : {}),
        ...(holdExpiresAt
          ? { payment: holdCaptureSettings(holdExpiresAt) }
          : {}),
      });
    return Sentry.startSpan(
      { op: "http.client", name: "razorpay.createOrder" },
      () => withRazorpaySdkTimeout("orders.create", call, wait),
    );
  };

  const untilWaitEnds = async <T>(work: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new GatewayCallTimeoutError("orders.create", timeoutMs)),
        Math.max(0, waitEndsAt - Date.now()),
      );
    });
    try {
      return await Promise.race([work, cut]);
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let effectiveCustomerId = customerId;
    let order;
    try {
      order = await submitOrder(effectiveCustomerId);
    } catch (firstErr) {
      // Stale customer_id across Test -> Live key cutover rejects orders.create with 400/404;
      // clear the stale customer pointer and retry order creation without customer_id.
      if (effectiveCustomerId && isUnknownOrderId(firstErr)) {
        const { default: prisma } = await import("@/lib/prisma");
        // The cleanup waits only within the order's one wait; a write still running then may finish on its own.
        await untilWaitEnds(
          prisma.user.updateMany({
            where: { razorpayCustomerId: effectiveCustomerId },
            data: { razorpayCustomerId: null },
          }),
        );
        effectiveCustomerId = undefined;
        order = await submitOrder(undefined);
      } else {
        throw firstErr;
      }
    }

    return {
      id: order.id,
      client_secret: order.id,
      amount: Number(order.amount),
      currency: toSettlementCurrency(order.currency),
      status: order.status,
      ...(effectiveCustomerId ? { customerId: effectiveCustomerId } : {}),
    };
  } catch (error) {
    console.error(`Razorpay order creation failed (${receipt}):`, error);
    reportSentryError(error, {
      subsystem: "payments",
      tags: { provider: "razorpay" },
      contexts: { payment: { amount, currency, receipt } },
    });
    throw handleRazorpayError(error);
  }
}

// ============================================================================
// Customers (saved cards, #1771 row 1)
// ============================================================================

const CUSTOMER_CREATE_TIMEOUT_MS = 8_000;

/**
 * Returns the buyer's Razorpay Customer id, creating the Customer once.
 *
 * `fail_existing: 0` makes Razorpay return the existing Customer for the same
 * email and contact, so a lost column write re-links instead of duplicating.
 * Prisma is imported lazily so this module's load graph stays gateway-only.
 */
export async function ensureRazorpayCustomer(userId: string): Promise<string> {
  const { default: prisma } = await import("@/lib/prisma");
  const readCustomerId = async () =>
    (
      await prisma.user.findUnique({
        where: { id: userId },
        select: { razorpayCustomerId: true },
      })
    )?.razorpayCustomerId ?? null;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { razorpayCustomerId: true, name: true, email: true, phone: true },
  });
  if (!user) {
    throw new PaymentError(
      "Cannot create a Razorpay customer for an unknown user",
      "USER_NOT_FOUND",
      "RAZORPAY",
    );
  }
  if (user.razorpayCustomerId) return user.razorpayCustomerId;

  const razorpayClient = getRazorpayClient();
  if (!razorpayClient) {
    throw new PaymentError(
      "Razorpay client not initialized - check RAZORPAY_KEY_ID and RAZORPAY_SECRET environment variables",
      "RAZORPAY_NOT_INITIALIZED",
      "RAZORPAY",
    );
  }
  const contact = normalizeRazorpayContact(user.phone);
  const name = user.name.trim().slice(0, 50);
  // Checkout calls this under its slot lock, so a slow Customer API must give up early.
  const customer = await withRazorpaySdkTimeout(
    "customers.create",
    () =>
      razorpayClient.customers.create({
        ...(name.length >= 3 ? { name } : {}),
        email: user.email,
        ...(contact ? { contact } : {}),
        fail_existing: 0,
      }),
    CUSTOMER_CREATE_TIMEOUT_MS,
  );

  try {
    // CAS on the null column: a concurrent caller got the same Customer back.
    await prisma.user.updateMany({
      where: { id: userId, razorpayCustomerId: null },
      data: { razorpayCustomerId: customer.id },
    });
  } catch (error) {
    // P2002 — another row already holds this Customer; never share its cards.
    if (!isUniqueViolation(error)) throw error;
  }
  const stored = await readCustomerId();
  if (!stored) {
    throw new PaymentError(
      "This Razorpay customer is already linked to another account",
      "RAZORPAY_CUSTOMER_CONFLICT",
      "RAZORPAY",
    );
  }
  return stored;
}

/**
 * #1771 row 5 — erasure deletes every saved-card token on the Customer and
 * returns how many it removed. Throws a typed error when the client is absent.
 */
export async function deleteRazorpayCustomerTokens(
  customerId: string,
): Promise<number> {
  const razorpayClient = getRazorpayClient();
  if (!razorpayClient) {
    throw new PaymentError(
      "Razorpay client not initialized - cannot delete saved-card tokens",
      "RAZORPAY_NOT_INITIALIZED",
      "RAZORPAY",
    );
  }
  const tokens = await withRazorpaySdkTimeout("customers.fetchTokens", () =>
    razorpayClient.customers.fetchTokens(customerId),
  );
  for (const token of tokens.items) {
    await withRazorpaySdkTimeout("customers.deleteToken", () =>
      razorpayClient.customers.deleteToken(customerId, token.id),
    );
  }
  return tokens.items.length;
}

/**
 * Owner decision 2026-09-25 (#1771 row 5) — Razorpay Customers cannot be
 * deleted, so erasure overwrites the name and email with placeholders. The
 * contact is left as it is: the Edit Customer API documents no way to clear it
 * and rejects a contact shorter than eight digits.
 */
export async function eraseRazorpayCustomerPii(
  customerId: string,
  userId: string,
): Promise<void> {
  const razorpayClient = getRazorpayClient();
  if (!razorpayClient) {
    throw new PaymentError(
      "Razorpay client not initialized - cannot erase the customer's details",
      "RAZORPAY_NOT_INITIALIZED",
      "RAZORPAY",
    );
  }
  const hash = createHash("sha256").update(userId).digest("hex").slice(0, 16);
  await withRazorpaySdkTimeout("customers.edit", () =>
    razorpayClient.customers.edit(customerId, {
      name: "Erased user",
      email: `erased+${hash}@familiarisenow.com`,
    }),
  );
}

/**
 * #1861 L2 — what the gateway holds against an order. Razorpay has no order
 * cancel, so the abandoned sweep asks instead and expires only on
 * `no_live_payment`.
 */
export type RazorpayOrderCancelResult =
  "no_live_payment" | "has_live_payment" | "unknown";

/** Payment states that mean the buyer's money is with the gateway. */
const LIVE_ORDER_PAYMENT_STATUSES: ReadonlySet<string> = new Set([
  "authorized",
  "captured",
]);

/** An SDK error for an order id Razorpay has no record of. */
function isUnknownOrderId(error: unknown): boolean {
  const err = error as
    | { statusCode?: unknown; error?: { description?: unknown } }
    | null
    | undefined;
  return isUnknownIdAnswer(err?.statusCode, err?.error?.description);
}

/**
 * "Cancel" a Razorpay order: report whether it carries a live payment.
 *
 * Failed and refunded attempts do not count, so a declined card retry cannot
 * pin the row. An order Razorpay does not know holds nothing. A missing client
 * or a failed fetch is `unknown`: unproven is not the same as safe.
 */
export async function cancelRazorpayOrder(
  orderId: string,
): Promise<RazorpayOrderCancelResult> {
  const razorpayClient = getRazorpayClient();
  if (!razorpayClient) {
    console.warn("Razorpay client not initialized - cannot check the order");
    return "unknown";
  }

  try {
    const payments = await withRazorpaySdkTimeout("orders.fetchPayments", () =>
      razorpayClient.orders.fetchPayments(orderId),
    );
    const live = payments.items.some((p) =>
      LIVE_ORDER_PAYMENT_STATUSES.has(p.status),
    );
    if (!live) {
      console.log(`✅ Razorpay order has no live payment: ${orderId}`);
      return "no_live_payment";
    }
    console.warn(`⚠️ Razorpay order has a live payment: ${orderId}`);
    return "has_live_payment";
  } catch (error) {
    if (isUnknownOrderId(error)) {
      console.log(`✅ Razorpay has no record of order ${orderId}`);
      return "no_live_payment";
    }
    reportSentryError(error, {
      subsystem: "payments",
      tags: { provider: "razorpay" },
      expected: true,
    });
    return "unknown";
  }
}

/** What an order holds at the gateway: its captured payment, an uncaptured live one, or nothing. */
export type RazorpayOrderHolding =
  | {
      kind: "captured";
      paymentId: string;
      amountPaise: number;
      /** When the payment was started; a fetched payment carries no capture time. */
      startedAt?: Date;
      /** Razorpay's `method` (card, netbanking, upi, wallet, ...). */
      method?: string;
      /** Captures of the same order in another currency, when it holds any. */
      foreign?: ForeignCapture[];
    }
  | { kind: "live" }
  /** `onlyFailed`: the order has attempts and every one of them failed. */
  | { kind: "empty"; onlyFailed: boolean };

/** A capture's amount as positive whole minor units and its currency code, or null when either is unreadable. */
function capturedMoney(payment: {
  id: string;
  amount?: number | string;
  currency?: string | null;
}): ForeignCapture | null {
  const amount = Number(payment.amount);
  const currency = gatewayCurrencySchema.safeParse(payment.currency).data;
  return Number.isSafeInteger(amount) &&
    amount > 0 &&
    currency &&
    /^[A-Z]{3}$/.test(currency)
    ? { paymentId: payment.id, amount, currency }
    : null;
}

/** The INR capture among an order's captures (the preferred one, else the first), null when there are none; throws when none of them is usable INR money. */
function inrCaptureOf<P extends Parameters<typeof capturedMoney>[0]>(
  orderId: string,
  captures: P[],
  preferredId?: string,
): { captured: P; amountPaise: number; foreign: ForeignCapture[] } | null {
  if (captures.length === 0) return null;
  const foreign: ForeignCapture[] = [];
  let inr: { captured: P; amountPaise: number } | null = null;
  for (const captured of captures) {
    const money = capturedMoney(captured);
    if (!money) continue;
    if (money.currency !== SETTLEMENT_CURRENCY) foreign.push(money);
    else if (!inr || captured.id === preferredId) {
      inr = { captured, amountPaise: money.amount };
    }
  }
  if (inr) return { ...inr, foreign };
  if (foreign.length > 0) throw new ForeignCaptureError(orderId, foreign);
  const [{ amount, currency }] = captures;
  throw new Error(
    `Order ${orderId} captured ${String(amount)} ${currency}, not positive whole INR paise`,
  );
}

/**
 * Reads the order's payments; an order Razorpay does not know holds nothing.
 * Throws without a client or when the gateway cannot answer, so a caller never
 * mistakes "unproven" for "empty". An INR capture wins over one in another
 * currency; with only the latter it throws {@link ForeignCaptureError}. Of two
 * INR captures it answers `preferredId`'s when the order holds it, else the first.
 */
export async function readRazorpayOrderHolding(
  orderId: string,
  timeoutMs: number = SDK_CALL_TIMEOUT_MS,
  preferredId?: string,
): Promise<RazorpayOrderHolding> {
  const razorpayClient = getRazorpayClient();
  if (!razorpayClient) throw new Error("RAZORPAY_NOT_INITIALIZED");
  let payments;
  try {
    payments = await withRazorpaySdkTimeout(
      "orders.fetchPayments",
      () => razorpayClient.orders.fetchPayments(orderId),
      timeoutMs,
    );
  } catch (error) {
    if (isUnknownOrderId(error)) return { kind: "empty", onlyFailed: false };
    throw error;
  }
  const inr = inrCaptureOf(
    orderId,
    payments.items.filter((p) => p.status === "captured"),
    preferredId,
  );
  if (inr) {
    const { captured, amountPaise, foreign } = inr;
    const startedAt = gatewayPaymentTime(captured.created_at);
    return {
      kind: "captured",
      paymentId: captured.id,
      amountPaise,
      ...(startedAt ? { startedAt } : {}),
      ...(captured.method ? { method: captured.method } : {}),
      ...(foreign.length > 0 ? { foreign } : {}),
    };
  }
  if (payments.items.some((p) => LIVE_ORDER_PAYMENT_STATUSES.has(p.status))) {
    return { kind: "live" };
  }
  return {
    kind: "empty",
    onlyFailed:
      payments.items.length > 0 &&
      payments.items.every((p) => p.status === "failed"),
  };
}

/** A payment as the gateway records it: its status, its whole INR paise and the order it was made on. */
export interface RazorpayPaymentCapture {
  status: string;
  amountPaise: number;
  orderId: string | null;
}

/** Reads one payment by id; throws without a client, on a non-INR payment, or when the gateway cannot answer. */
export async function readRazorpayPaymentCapture(
  paymentId: string,
  timeoutMs: number = SDK_CALL_TIMEOUT_MS,
): Promise<RazorpayPaymentCapture> {
  const razorpayClient = getRazorpayClient();
  if (!razorpayClient) throw new Error("RAZORPAY_NOT_INITIALIZED");
  const payment = razorpayPaymentEntitySchema.parse(
    await withRazorpaySdkTimeout(
      "payments.fetch",
      () => razorpayClient.payments.fetch(paymentId),
      timeoutMs,
    ),
  );
  if (payment.currency !== SETTLEMENT_CURRENCY) {
    throw new Error(`Payment ${paymentId} is in ${payment.currency}, not INR`);
  }
  return {
    status: payment.status,
    amountPaise: payment.amount,
    orderId: payment.order_id ?? null,
  };
}

/** The gateway's own order record; null without a client, throws when Razorpay cannot answer. */
export async function fetchRazorpayOrder(
  orderId: string,
  timeoutMs: number = SDK_CALL_TIMEOUT_MS,
): Promise<RazorpayOrderEntity | null> {
  const razorpayClient = getRazorpayClient();
  if (!razorpayClient) return null;
  const order = await withRazorpaySdkTimeout(
    "orders.fetch",
    () => razorpayClient.orders.fetch(orderId),
    timeoutMs,
  );
  return razorpayOrderEntitySchema.parse(order);
}

// ============================================================================
// Refund Operations
// ============================================================================

const RAZORPAY_API_BASE = "https://api.razorpay.com/v1";
const REFUND_TIMEOUT_MS = 30_000;

/** Razorpay: at least 10 chars, only letters, digits, hyphens and underscores. */
const IDEMPOTENCY_KEY_MIN_LENGTH = 10;
/** That documented rule as a whole-string match, so a key is accepted or refused, never rewritten. */
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{10,}$/;

type RazorpayRefundResponse = {
  id: string;
  amount: number;
  currency?: string;
  status: string | null;
  notes?: Record<string, unknown>;
  acquirer_data?: unknown;
};

/** The bank's references on a refund: a card's ARN first, the one its bank searches by. */
const acquirerDataSchema = z
  .object({
    arn: z.string().nullish().catch(null),
    rrn: z.string().nullish().catch(null),
    utr: z.string().nullish().catch(null),
  })
  .catch({});

/**
 * POST /v1/payments/:id/refund over raw HTTP instead of the SDK.
 *
 * `X-Refund-Idempotency` is the only thing between a network-error retry and a
 * second refund landing on the customer's card, and razorpay-node cannot send
 * it at all: `getValidHeaders()` whitelists exactly `X-Razorpay-Account` and
 * `Content-Type` and silently drops everything else, so the header is
 * unreachable per-request *and* per-client. Raw HTTP is the only path.
 * https://razorpay.com/docs/api/refunds/normal-refunds-idempotent/
 *
 * #1352 — the key is required, not optional. The caller must supply one that it
 * can reproduce on a retry; deriving one here from paymentId+amount would make
 * two legitimate partial refunds of equal amount collide, and the second would
 * silently return the first refund instead of moving any money.
 */
async function postRefund({
  paymentId,
  amount,
  notes,
  idempotencyKey,
  receipt,
  speed,
}: {
  paymentId: string;
  amount?: number;
  notes: Record<string, unknown>;
  idempotencyKey: string;
  receipt?: string;
  speed: RefundSpeed;
}): Promise<RazorpayRefundResponse> {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_SECRET;
  if (!keyId || !keySecret) {
    throw new RefundError(
      "Razorpay credentials missing - cannot process refund",
      "RAZORPAY_NOT_INITIALIZED",
      "RAZORPAY",
    );
  }

  const headers: Record<string, string> = {
    Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
    "Content-Type": "application/json",
  };
  // Every refund is asking for exactly-once semantics, so the header is never
  // optional, and a bad key is rejected rather than repaired. Rewriting it is
  // the more dangerous option: stripping the characters Razorpay rejects is
  // lossy, so two distinct keys can collapse onto one header value and the
  // second refund would come back as a replay of the first. Sending nothing is
  // worse still — that downgrades a refund to at-least-once delivery against a
  // customer's card with no signal it happened. So fail closed; every real
  // caller passes `Refund.id`, so this only fires on a programming error. #1352
  if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    throw new RefundError(
      `Refund idempotency key "${idempotencyKey}" is not a valid Razorpay key ` +
        `(at least ${IDEMPOTENCY_KEY_MIN_LENGTH} chars of letters, digits, ` +
        `hyphens and underscores only). ` +
        `Refusing to issue a non-idempotent refund.`,
      "REFUND_IDEMPOTENCY_KEY_INVALID",
      "RAZORPAY",
    );
  }
  headers["X-Refund-Idempotency"] = idempotencyKey;

  // The speed is always named, so the dashboard's default speed and its instant fee never apply by themselves.
  // A request keeps this key order: a resend under a seen key must be the same bytes.
  const body = JSON.stringify({
    ...(amount ? { amount } : {}),
    ...(receipt ? { receipt } : {}),
    speed,
    notes,
  });
  const url = `${RAZORPAY_API_BASE}/payments/${encodeURIComponent(paymentId)}/refund`;

  // Razorpay answers a *concurrent* duplicate of the same key with 409 while the
  // original is still in flight; once it settles the same key returns the
  // original refund. One bounded retry converts that race into the right answer.
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(REFUND_TIMEOUT_MS),
    });

    if (res.ok) {
      return (await res.json()) as RazorpayRefundResponse;
    }

    // #1451 — Razorpay answers 409 for TWO conditions and only one of them is
    // worth waiting on: "Another request with the same idempotency key is
    // still in progress" (the concurrent duplicate this loop exists for)
    // versus "Different request with the same idempotency key has already been
    // processed" — a key collision that will answer 409 for as long as the key
    // lives, so retrying it only buys a second wasted second and reports the
    // wrong cause. The key material itself is never rewritten (see above); the
    // collision is surfaced under its own code so it reads as our bug.
    if (res.status === 409) {
      const conflict = await res.json().catch(() => null);
      const conflictBody = readRazorpayErrorBody(conflict);
      const keyReused = /different request/i.test(
        conflictBody?.description ?? "",
      );
      if (attempt === 0 && !keyReused) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        continue;
      }
      throw new RefundError(
        conflictBody?.description ??
          "Razorpay refund is still in flight for this idempotency key",
        keyReused ? "REFUND_IDEMPOTENCY_KEY_REUSED" : "REFUND_IN_FLIGHT",
        "RAZORPAY",
      );
    }

    // Razorpay's error body is `{ error: { code, description } }` — the shape
    // handleRazorpayRefundError already parses, so throw it through unchanged.
    const parsed = await res.json().catch(() => null);
    if (res.status === 404) {
      throw new RefundError(
        readRazorpayErrorBody(parsed)?.description ??
          "Razorpay has no such payment for these keys",
        GATEWAY_NOT_FOUND,
        "RAZORPAY",
        { statusCode: 404, body: parsed },
      );
    }
    if (parsed && typeof parsed === "object" && "error" in parsed) {
      throw parsed;
    }
    throw new RefundError(
      `Razorpay refund failed with HTTP ${res.status}`,
      "UNKNOWN_ERROR",
      "RAZORPAY",
    );
  }
}

/**
 * A refund as Razorpay answers it, whichever call it came from. One not in
 * `expectedCurrency`, its capture's own, throws before any caller can read it.
 */
function refundResultOf(
  refund: {
    id: string;
    amount?: number | string;
    currency?: string | null;
    status: string | null;
    notes?: unknown;
    acquirer_data?: unknown;
  },
  expectedCurrency: string = SETTLEMENT_CURRENCY,
): RefundResult {
  requireGatewayCurrency(refund.currency, expectedCurrency);
  const unknownStatus = unknownRefundStatus(refund.status);
  const { arn, rrn, utr } = acquirerDataSchema.parse(
    refund.acquirer_data ?? {},
  );
  const bankReference = arn || rrn || utr;
  return {
    refundId: refund.id,
    amount: Number(refund.amount), // already in smallest currency unit
    currency: expectedCurrency,
    status: mapGatewayRefundStatus(refund.status),
    ...(unknownStatus ? { unknownStatus } : {}),
    ...(bankReference ? { bankReference } : {}),
    metadata: refund.notes
      ? (refund.notes as Record<string, unknown>)
      : undefined,
  };
}

type RazorpaySdkClient = NonNullable<ReturnType<typeof getRazorpayClient>>;

/** The order's one captured payment; refusing an order that holds none, or that ever captured more than one. */
async function capturedPaymentIdOfOrder(
  razorpayClient: RazorpaySdkClient,
  orderId: string,
  expectedCurrency: string = SETTLEMENT_CURRENCY,
): Promise<string> {
  const payments = await withRazorpaySdkTimeout("orders.fetchPayments", () =>
    razorpayClient.orders.fetchPayments(orderId),
  );

  if (payments.count === 0) {
    throw new RefundError(
      "No payment found for this order",
      "NO_PAYMENT_FOUND",
      "RAZORPAY",
    );
  }

  // An order can carry failed attempts before the captured one, and one with
  // no captured payment has nothing to refund, so never fall back to items[0].
  const captured = payments.items.filter((p) => p.status === "captured");
  // A capture already refunded whole may have been this booking's, so it counts; a refunded authorisation never was one.
  const refunded = payments.items.filter(
    (p) => p.status === "refunded" && p.captured !== false,
  );
  if (captured.length === 0) {
    throw new RefundError(
      `Order ${orderId} has no captured payment — nothing to refund`,
      "NOT_CAPTURED",
      "RAZORPAY",
    );
  }
  const [payment] = captured;
  const currency = gatewayCurrencySchema.nullish().parse(payment.currency);
  if (
    captured.length + refunded.length > 1 ||
    (currency ?? expectedCurrency) !== expectedCurrency
  )
    throw new RefundError(
      `Order ${orderId} holds ${captured.length} captured and ${refunded.length} refunded payment(s), and none is known to be this booking's`,
      "CAPTURE_AMBIGUOUS",
      "RAZORPAY",
    );
  return payment.id;
}

/**
 * Create a refund for a Razorpay payment
 * Note: Razorpay refunds are created on payment IDs, not order IDs
 */
export async function createRazorpayRefund({
  paymentIntentId,
  capturedPaymentId,
  amount,
  reason,
  metadata,
  idempotencyKey,
  receipt,
  speed = "normal",
  expectedCurrency,
  failureReportedByCaller,
}: RefundParams): Promise<RefundResult> {
  const razorpayClient = getRazorpayClient();
  if (!razorpayClient) {
    throw new RefundError(
      "Razorpay client not initialized - cannot process refund",
      "RAZORPAY_NOT_INITIALIZED",
      "RAZORPAY",
    );
  }

  // #1584 P2-P0-01 — Razorpay refunds the ENTIRE payment when `amount` is
  // omitted, so `amount || undefined` promoted 0/NaN to a full refund. The
  // only caller (operations/refund.ts) already passes a positive Int; this
  // is defence at the boundary.
  if (amount === undefined || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new RefundError(
      `Refund amount must be a positive whole number of paise (got ${String(amount)})`,
      "INVALID_AMOUNT",
      "RAZORPAY",
    );
  }

  try {
    // The capture stored on the payment, or a `pay_…` intent, names one capture on a shared order; refund exactly it.
    const named = capturedPaymentId ?? paymentIntentId;
    const paymentId = named.startsWith("pay_")
      ? named
      : await capturedPaymentIdOfOrder(
          razorpayClient,
          paymentIntentId,
          expectedCurrency,
        );

    // Create refund on the payment. Raw HTTP, not the SDK — see postRefund.
    const refund = await postRefund({
      paymentId,
      amount, // already in smallest currency unit (paise)
      notes: {
        reason: reason || "requested_by_customer",
        ...metadata,
      },
      idempotencyKey,
      receipt,
      speed,
    });

    return refundResultOf(refund, expectedCurrency);
  } catch (error) {
    console.error("Razorpay refund creation failed:", error);
    // Not a refusal of the request: the gateway did create this refund.
    if (error instanceof GatewayCurrencyError) throw error;
    // NO_PAYMENT_FOUND/etc are our own pre-gateway validation (thrown above in
    // this same try), not a gateway fault — tag by origin so the dashboard
    // doesn't conflate "Razorpay is down" with "this order has no payment".
    const refundError = handleRazorpayRefundError(error);
    // An unknown payment is permanent; the refund-owed stuck alert is its one report.
    const isModelledValidation =
      (error instanceof RefundError && error.code !== "UNKNOWN_ERROR") ||
      refundError.code === GATEWAY_NOT_FOUND;
    reportSentryError(error, {
      subsystem: "payments",
      tags: { provider: "razorpay" },
      expected: isModelledValidation || failureReportedByCaller === true,
    });
    throw refundError;
  }
}

/**
 * Get refund status from Razorpay
 */
export async function getRazorpayRefund(
  refundId: string,
): Promise<RefundResult> {
  const razorpayClient = getRazorpayClient();
  if (!razorpayClient) {
    throw new RefundError(
      "Razorpay client not initialized",
      "RAZORPAY_NOT_INITIALIZED",
      "RAZORPAY",
    );
  }

  try {
    const refund = await withRazorpaySdkTimeout("refunds.fetch", () =>
      razorpayClient.refunds.fetch(refundId),
    );

    return refundResultOf(refund);
  } catch (error) {
    console.error("Razorpay refund retrieval failed:", error);
    if (error instanceof GatewayCurrencyError) throw error;
    const refundError = handleRazorpayRefundError(error);
    // An id the gateway has no record of, by either answer, is a modelled
    // outcome the reconciler reports once per run, not a fault per poll.
    if (
      !isRazorpayUnknownRefundIdError(refundError) &&
      !isRazorpayUnknownOrderError(refundError)
    ) {
      reportSentryError(error, {
        subsystem: "payments",
        tags: { provider: "razorpay" },
      });
    }
    throw refundError;
  }
}

/**
 * True when Razorpay answered a refund lookup with HTTP 400
 * `BAD_REQUEST_ERROR` / `input_validation_failed` — the shape it returns for
 * an id it has never seen AND for a test-mode id read with live keys (it
 * never answers 404). Neither can become known on a later poll.
 */
export function isRazorpayUnknownRefundIdError(
  error: unknown,
): error is RefundError {
  return (
    error instanceof RefundError &&
    error.gateway === "RAZORPAY" &&
    error.code === "BAD_REQUEST_ERROR" &&
    error.reason === "input_validation_failed"
  );
}

/**
 * True when Razorpay answered with HTTP 404: these keys have no such order, so
 * no refund exists under it and a new one would fail before money moves.
 */
export function isRazorpayUnknownOrderError(
  error: unknown,
): error is RefundError {
  return (
    error instanceof RefundError &&
    error.gateway === "RAZORPAY" &&
    (error.originalError as { statusCode?: unknown } | undefined)
      ?.statusCode === 404
  );
}

/** The order's captured payment, else its first attempt; null when it has none. */
async function firstPaymentIdOfOrder(
  razorpayClient: RazorpaySdkClient,
  orderId: string,
): Promise<string | null> {
  const payments = await withRazorpaySdkTimeout("orders.fetchPayments", () =>
    razorpayClient.orders.fetchPayments(orderId),
  );
  if (payments.count === 0) return null;
  // Prefer the captured payment over a failed earlier attempt.
  return (
    payments.items.find((p) => p.status === "captured") ?? payments.items[0]
  ).id;
}

/**
 * One page of the refunds of a payment: an order id, or the `pay_…` id of one
 * capture. A page shorter than `limit` is the last one.
 */
export async function listRazorpayRefunds(
  orderId: string,
  limit: number = 10,
  skip: number = 0,
  /** Set by a caller that reports its failures once per run, as a sweep does. */
  opts: { failureReportedByCaller?: boolean } = {},
): Promise<RefundResult[]> {
  const razorpayClient = getRazorpayClient();
  if (!razorpayClient) {
    throw new RefundError(
      "Razorpay client not initialized",
      "RAZORPAY_NOT_INITIALIZED",
      "RAZORPAY",
    );
  }

  try {
    const paymentId = orderId.startsWith("pay_")
      ? orderId
      : await firstPaymentIdOfOrder(razorpayClient, orderId);
    if (!paymentId) {
      return []; // No payments for this order, so no refunds
    }

    // Fetch refunds for the specific payment using the SDK method
    const refundsResponse = await withRazorpaySdkTimeout(
      "payments.fetchMultipleRefund",
      () =>
        razorpayClient.payments.fetchMultipleRefund(paymentId, {
          count: limit,
          skip,
        }),
    );

    return refundsResponse.items.map((refund) => refundResultOf(refund));
  } catch (error) {
    console.error("Razorpay refunds list failed:", error);
    if (error instanceof GatewayCurrencyError) throw error;
    const refundError = handleRazorpayRefundError(error);
    // The reconciler reports an unknown id once per run, not per row.
    if (
      !opts.failureReportedByCaller &&
      !isRazorpayUnknownOrderError(refundError) &&
      !isRazorpayUnknownRefundIdError(refundError)
    ) {
      reportSentryError(error, {
        subsystem: "payments",
        tags: { provider: "razorpay" },
      });
    }
    throw refundError;
  }
}

/**
 * One page of the account's refunds created inside `[from, to]` (Unix
 * seconds). A page shorter than `count` is the last one; no ordering is assumed.
 */
export async function listRazorpayRefundsCreatedBetween(
  window: { from: number; to: number },
  count: number,
  skip: number,
): Promise<RazorpayListedRefund[]> {
  const razorpayClient = getRazorpayClient();
  if (!razorpayClient) {
    throw new RefundError(
      "Razorpay client not initialized",
      "RAZORPAY_NOT_INITIALIZED",
      "RAZORPAY",
    );
  }
  try {
    const page = await readRazorpayList("refunds.all", () =>
      razorpayClient.refunds.all({
        from: window.from,
        to: window.to,
        count,
        skip,
      }),
    );
    return razorpayListedRefundPageSchema.parse(page).items;
  } catch (error) {
    // The SDK rejects with a plain object; a timeout or a parse failure is already an Error.
    throw error instanceof Error ? error : handleRazorpayRefundError(error);
  }
}

/** One refund by its gateway id, in the shape the account list returns it. */
export async function fetchRazorpayRefundEntity(
  refundId: string,
): Promise<RazorpayListedRefund> {
  const razorpayClient = getRazorpayClient();
  if (!razorpayClient) {
    throw new RefundError(
      "Razorpay client not initialized",
      "RAZORPAY_NOT_INITIALIZED",
      "RAZORPAY",
    );
  }
  try {
    const refund = await withRazorpaySdkTimeout("refunds.fetch", () =>
      razorpayClient.refunds.fetch(refundId),
    );
    return razorpayListedRefundSchema.parse(refund);
  } catch (error) {
    // The SDK rejects with a plain object; a timeout or a parse failure is already an Error.
    throw error instanceof Error ? error : handleRazorpayRefundError(error);
  }
}

// ============================================================================
// Dispute Operations
// ============================================================================

/**
 * #1771 K-7 — Razorpay disputes arrive by webhook (payment.dispute.created /
 * won / lost / closed) and are contested through its API: evidence documents
 * via POST /v1/documents and PATCH /v1/disputes/{id}/contest. Both calls live
 * in lib/payments/core/razorpay-disputes.ts.
 */

// ============================================================================
// Mapping Helpers
// ============================================================================

// ============================================================================
// Error Handlers
// ============================================================================

/**
 * #1353 — `"error" in error` also passes for `{ error: undefined }`, and the
 * envelope really does arrive that way; reading `.code` off it then throws a
 * TypeError that escapes the handler entirely (E2E 2026-09-04: reconcile-refunds
 * lost 4 of 8 rows to it instead of classifying them). Returns the body only
 * when its fields are readable, so callers fall through to their generic error.
 */
function readRazorpayErrorBody(
  error: unknown,
): { code?: string; description?: string; reason?: string } | null {
  if (!error || typeof error !== "object" || !("error" in error)) {
    return null;
  }

  const body = (error as { error: unknown }).error;
  if (!body || typeof body !== "object") {
    return null;
  }

  const { code, description, reason } = body as {
    code?: unknown;
    description?: unknown;
    reason?: unknown;
  };

  return {
    // A non-string code would break the `.includes` branching below.
    code: typeof code === "string" ? code : undefined,
    description: typeof description === "string" ? description : undefined,
    // #1437 — the auth-shape test below reads it; same string guard.
    reason: typeof reason === "string" ? reason : undefined,
  };
}

function handleRazorpayError(error: unknown): PaymentError {
  const razorpayError = readRazorpayErrorBody(error);
  if (razorpayError) {
    const code = razorpayError.code || "UNKNOWN_ERROR";
    const description = razorpayError.description || "Failed to create order";

    // #1437 — BAD_REQUEST_ERROR is Razorpay's generic 4xx class: a bad
    // amount, an over-long note, a malformed receipt and genuinely bad
    // credentials all arrive under it. Reporting every one of them as an
    // auth failure sent operators to rotate keys that were fine, and hid the
    // one field the gateway actually named. Only the auth-shaped payloads
    // (HTTP 401, or a description/reason that says so) keep that wording.
    if (code.includes("BAD_REQUEST_ERROR")) {
      const statusCode = (error as { statusCode?: number }).statusCode;
      const reason = razorpayError.reason || "";
      const looksLikeAuthFailure =
        statusCode === 401 ||
        /authentic/i.test(description) ||
        /authentic/i.test(reason);

      if (looksLikeAuthFailure) {
        return new PaymentError(
          "Authentication failed - Invalid Razorpay credentials",
          "AUTH_ERROR",
          "RAZORPAY",
          error,
        );
      }

      return new PaymentError(
        `Razorpay rejected the request: ${description}`,
        "GATEWAY_REJECTED",
        "RAZORPAY",
        error,
      );
    }

    if (code.includes("GATEWAY_ERROR")) {
      return new PaymentError(
        "Payment gateway temporarily unavailable",
        "GATEWAY_ERROR",
        "RAZORPAY",
        error,
      );
    }

    return new PaymentError(description, code, "RAZORPAY", error);
  }

  return new PaymentError(
    "Failed to create payment order",
    "UNKNOWN_ERROR",
    "RAZORPAY",
    error,
  );
}

/** Razorpay's words for a payment past six months, and for an instant refund its method can't take, which only such a payment is asked for. */
const NEVER_REFUNDABLE =
  /more than 6 months old|instant refund (is )?not supported/i;

function handleRazorpayRefundError(error: unknown): RefundError {
  // Already classified upstream (NO_PAYMENT_FOUND, REFUND_IN_FLIGHT,
  // RAZORPAY_NOT_INITIALIZED) — re-wrapping would flatten it to UNKNOWN_ERROR
  // and lose the code callers branch on.
  if (error instanceof RefundError) {
    return error;
  }

  const razorpayError = readRazorpayErrorBody(error);
  const notFound =
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    error.statusCode === 404;
  if (notFound) {
    return new RefundError(
      razorpayError?.description ??
        "Razorpay has no such payment or order for these keys",
      GATEWAY_NOT_FOUND,
      "RAZORPAY",
      error,
      razorpayError?.reason,
    );
  }
  if (razorpayError) {
    const description = razorpayError.description || "Failed to process refund";
    const code = NEVER_REFUNDABLE.test(description)
      ? REFUND_TOO_OLD
      : razorpayError.code || "UNKNOWN_ERROR";

    return new RefundError(
      description,
      code,
      "RAZORPAY",
      error,
      razorpayError.reason,
    );
  }

  return new RefundError(
    "Failed to process refund",
    "UNKNOWN_ERROR",
    "RAZORPAY",
    error,
  );
}
