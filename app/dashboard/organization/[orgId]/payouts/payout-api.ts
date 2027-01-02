/** What the Payouts pages read and send, parsed. */
import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { fetchWithReauth } from "@/lib/auth/reauth-client";
import {
  getJson,
  orgApi,
  refusalText,
  RefusalError,
} from "@/lib/dashboard/org-commerce/request";

const payoutStatus = z.enum([
  "PENDING",
  "APPROVED",
  "PROCESSING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "REVERSED",
]);

const payoutFacts = z.object({
  id: z.string(),
  status: payoutStatus,
  amountPaise: z.number(),
  periodStart: z.string(),
  periodEnd: z.string(),
  createdAt: z.string(),
  processedAt: z.string().nullable(),
  platformApprovalRequiredAt: z.string().nullable(),
  platformHeldAt: z.string().nullable(),
});
export type PayoutFacts = z.output<typeof payoutFacts>;

const payoutsPage = z.object({
  data: z.array(
    payoutFacts.extend({ _count: z.object({ earnings: z.number() }) }),
  ),
  pagination: z.object({ total: z.number(), limit: z.number() }),
  stats: z.object({
    totalPaidPaise: z.number(),
    totalTdsPaise: z.number(),
    pendingPaise: z.number(),
    counts: z.record(z.string(), z.number()),
  }),
});
export type PayoutsPage = z.output<typeof payoutsPage>;

const onePayout = z.object({
  payout: payoutFacts.extend({
    netPayoutPaise: z.number(),
    refundsPaise: z.number(),
    tdsAmountPaise: z.number().nullable(),
    clawbackRecoveredPaise: z.number(),
    bookings: z.number(),
    preparedBy: z.object({ name: z.string(), you: z.boolean() }).nullable(),
    approvedBy: z.string().nullable(),
    bank: z.object({ name: z.string(), last4: z.string() }).nullable(),
    accountChanged: z.boolean(),
    earlierAccount: z.boolean(),
    /** The bank's reference, once paid. */
    utr: z.string().nullable(),
    /** Shares it released still wait for another payout. */
    moneyWaiting: z.boolean(),
    failedBecause: z
      .enum(["account-changed", "account", "practice", "other"])
      .nullable(),
    approval: z
      .discriminatedUnion("how", [
        z.object({ how: z.literal("press") }),
        z.object({ how: z.literal("type-address") }),
        z.object({
          how: z.literal("someone-else"),
          names: z.array(z.string()),
        }),
      ])
      .nullable(),
    needsFamiliarise: z
      .discriminatedUnion("why", [
        z.object({ why: z.literal("amount"), recentPaise: z.number() }),
        z.object({ why: z.literal("account-changed") }),
      ])
      .nullable(),
    canCancel: z.boolean(),
  }),
});
export type OnePayout = z.output<typeof onePayout>["payout"];

const readiness = z.object({
  amountPaise: z.number(),
  bookings: z.number(),
  from: z.string().nullable(),
  account: z
    .object({
      name: z.string(),
      last4: z.string(),
      status: z.string(),
      stopped: z.boolean(),
      waitsUntil: z.string().nullable(),
    })
    .nullable(),
  paused: z.boolean(),
});
export type Readiness = z.output<typeof readiness>;

const earningsPage = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      status: z.string(),
      orgSharePaise: z.number(),
      expertSharePaise: z.number(),
      refundedAmountPaise: z.number(),
      createdAt: z.string(),
      title: z.string().nullable(),
      expertName: z.string().nullable(),
      practice: z.boolean().default(false),
    }),
  ),
  pagination: z.object({ total: z.number(), limit: z.number() }),
});
export type EarningsPage = z.output<typeof earningsPage>;
export type Earning = EarningsPage["data"][number];

/** Every Payouts read sits under one key, so a change refreshes them together. */
export const payoutsKey = (orgId: string) => ["org-payouts", orgId] as const;

/**
 * After a change: reads again what is on screen, and forgets the rest, which
 * would otherwise be shown as it was when its page is opened next.
 */
export function refreshPayouts(
  queryClient: QueryClient,
  orgId: string,
): Promise<void> {
  const queryKey = payoutsKey(orgId);
  queryClient.removeQueries({ queryKey, type: "inactive" });
  return queryClient.invalidateQueries({ queryKey });
}

const PAGE_SIZE = 20;

export function fetchPayouts(
  orgId: string,
  { page, state }: { page: number; state: string | null },
): Promise<PayoutsPage> {
  const query = new URLSearchParams({
    limit: String(PAGE_SIZE),
    offset: String((page - 1) * PAGE_SIZE),
  });
  if (state) query.set("state", state);
  return getJson(orgApi(orgId, `payouts?${query}`), payoutsPage);
}

export const fetchReadiness = (orgId: string): Promise<Readiness> =>
  getJson(orgApi(orgId, "payouts/ready"), readiness);

export const fetchPayout = async (
  orgId: string,
  payoutId: string,
): Promise<OnePayout> =>
  (await getJson(orgApi(orgId, `payouts/${payoutId}`), onePayout)).payout;

export async function fetchEarnings(
  orgId: string,
  {
    page,
    status,
    payoutId,
  }: { page: number; status?: string | null; payoutId?: string },
): Promise<EarningsPage> {
  const query = new URLSearchParams({
    limit: String(PAGE_SIZE),
    page: String(page),
  });
  if (status) query.set("status", status);
  if (payoutId) query.set("payoutId", payoutId);
  return getJson(orgApi(orgId, `earnings?${query}`), earningsPage);
}

const decided = z.object({
  payout: payoutFacts.pick({ platformApprovalRequiredAt: true }),
});

/** Whether the answer to an approval left the payout waiting for Familiarise. */
export const leftWithFamiliarise = (answer: unknown): boolean =>
  Boolean(decided.safeParse(answer).data?.payout.platformApprovalRequiredAt);

/** Refusals only these pages meet, in their words. */
const REFUSED: Record<string, string> = {
  PAYOUT_CHANGED:
    "This payout has just changed. Close this and look at it again.",
  ILLEGAL_TRANSITION:
    "This payout has just changed. Close this and look at it again.",
  PAYOUT_HELD:
    "We’re checking this payout, so it can’t be cancelled until we’ve finished.",
  PAYOUT_AWAITING_PLATFORM_APPROVAL:
    "It’s already approved here. We’re checking it now.",
  PAYOUT_SECOND_APPROVER_REQUIRED:
    "You prepared this payout, so another owner or finance has to approve it.",
  PAYOUT_SELF_APPROVAL_CONFIRM_REQUIRED:
    "You prepared this payout and nobody else can approve it. Close this and approve it again to confirm it’s yours.",
  PAYOUT_APPROVE_FORBIDDEN: "Your role can’t approve payouts.",
  PAYOUT_LOCK_CONFLICT:
    "Someone else is preparing a payout right now. Wait a moment, then look at the list.",
  PAYOUT_VALIDATION_FAILED:
    "Something changed while this page was open. Reload it and look again.",
  PAYOUTS_STOPPED: "We’ve paused payouts for now. What you’ve earned is safe.",
  REAUTH_REQUIRED: "Confirm it’s you first, then try again.",
};

const refusal = z
  .object({ error: z.string().optional(), code: z.string().optional() })
  .catch({});

/** A money change: asks who is there when the sign-in isn't recent, and says a refusal plainly. */
export async function sendPayoutChange(
  orgId: string,
  path: string,
  method: "POST" | "PATCH" | "PUT",
  body: unknown,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchWithReauth(orgApi(orgId, path), {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new Error(refusalText(error));
  }
  const answer: unknown = await res.json().catch(() => ({}));
  if (res.ok) return answer;
  const { error, code } = refusal.parse(answer);
  throw new Error(
    (code && REFUSED[code]) ??
      refusalText(
        new RefusalError(
          error ?? "That didn’t go through. Please try again.",
          res.status,
          code,
        ),
      ),
  );
}
