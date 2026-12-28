/** What the Wallet tab reads and sends. */
import { z } from "zod";

import {
  getJson,
  orgApi,
  RefusalError,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import type { RazorpayCheckoutResponse } from "@/lib/payments/client/checkout-options";
import { topUpStatusSchema } from "@/schemas/wallet";

const walletSchema = z.object({
  billingAccount: z.object({
    walletBalancePaise: z.number(),
    minBalancePaise: z.number().nullable(),
  }),
  ledger: z.array(
    z.object({
      id: z.string(),
      deltaPaise: z.number(),
      reason: z.string(),
      createdAt: z.string(),
    }),
  ),
  /** Recent top-ups the gateway has not confirmed yet, newest first. */
  pendingTopUps: z.array(
    z.object({ topUpId: z.string(), amountPaise: z.number() }),
  ),
  meta: z.object({ total: z.number(), page: z.number(), perPage: z.number() }),
});

const topUpsSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      amountPaise: z.number(),
      status: z.enum(["PENDING", "CONFIRMED", "FAILED"]),
      createdAt: z.string(),
      capturedAt: z.string().nullable(),
      captureRefundedAt: z.string().nullable(),
    }),
  ),
  meta: z.object({ total: z.number(), page: z.number(), perPage: z.number() }),
});
export type TopUp = z.output<typeof topUpsSchema>["data"][number];

const topUpInitiateResponseSchema = z.object({
  topUpId: z.string().min(1),
  razorpayOrderId: z.string().startsWith("order_"),
  keyId: z.string().min(1),
  amountPaise: z.number().int().positive(),
  currency: z.string().length(3),
});
export type StartedTopUp = z.output<typeof topUpInitiateResponseSchema>;

const topUpStatusResponseSchema = z.object({
  topUp: z.object({
    topUpId: z.string(),
    status: topUpStatusSchema,
    amountPaise: z.number(),
  }),
});
export type TopUpSnapshot = z.output<typeof topUpStatusResponseSchema>["topUp"];

export const walletKey = (orgId: string) => ["org-wallet", orgId] as const;

const PER_PAGE = 20;
const path = (orgId: string, rest = "") =>
  orgApi(orgId, `billing-account/wallet${rest}`);

export const fetchWallet = (orgId: string, page: number) =>
  getJson(path(orgId, `?page=${page}&perPage=${PER_PAGE}`), walletSchema);

export const fetchTopUps = (orgId: string, page: number) =>
  getJson(
    path(orgId, `/top-ups?page=${page}&perPage=${PER_PAGE}`),
    topUpsSchema,
  );

/** The route's answer when the attempt's top-up was paid or has closed; the next press starts a new one. */
export class TopUpNotPendingError extends Error {
  constructor() {
    super(
      "This payment has already gone through or has closed. Check what is in the wallet before you add money again.",
    );
    this.name = "TopUpNotPendingError";
  }
}

export async function startTopUp(
  orgId: string,
  amountPaise: number,
  clientIdempotencyKey: string,
): Promise<StartedTopUp> {
  try {
    return topUpInitiateResponseSchema.parse(
      await sendJson(path(orgId, "/top-ups"), "POST", {
        amountPaise,
        clientIdempotencyKey,
      }),
    );
  } catch (error) {
    if (error instanceof RefusalError && error.code === "TOPUP_NOT_PENDING") {
      throw new TopUpNotPendingError();
    }
    throw error;
  }
}

export const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === "AbortError";

/**
 * The top-up's state, or null while nothing readable says it settled. No read failure is a verdict
 * (no answer, a 5xx, a cut or unreadable body): the caller keeps waiting. An abort still stops it.
 */
export async function fetchTopUpStatus(
  orgId: string,
  topUpId: string,
): Promise<TopUpSnapshot | null> {
  try {
    const res = await fetch(path(orgId, `/top-ups/${topUpId}`));
    if (!res.ok) return null;
    const parsed = topUpStatusResponseSchema.safeParse(await res.json());
    return parsed.success ? parsed.data.topUp : null;
  } catch (readFailure) {
    if (isAbortError(readFailure)) throw readFailure;
    return null;
  }
}

/** Drives the server's confirmation from Checkout's answer; the webhook stays the backstop. */
export async function verifyTopUp(
  orgId: string,
  topUpId: string,
  response: RazorpayCheckoutResponse,
): Promise<void> {
  await fetch(path(orgId, `/top-ups/${topUpId}/verify`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      razorpay_order_id: response.razorpay_order_id,
      razorpay_payment_id: response.razorpay_payment_id,
      razorpay_signature: response.razorpay_signature,
    }),
  });
}

/** Null turns the alert off. */
export const saveLowBalanceAlert = (
  orgId: string,
  minBalancePaise: number | null,
) => sendJson(orgApi(orgId, "billing-account"), "PATCH", { minBalancePaise });
