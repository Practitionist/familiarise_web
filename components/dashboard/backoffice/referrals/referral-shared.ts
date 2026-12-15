/**
 * What the referral tabs share: the rows their list routes return, a credit's
 * and a waiver's state, and the amount readers their forms submit through.
 */

import { z } from "zod";

import { rupeesToPaise } from "@/lib/backoffice/rupees";
import { formatOperatorInstant } from "@/lib/time/operator-zone";

// Random v4, not newId(): an idempotency key.
export const newIdempotencyKey = () => crypto.randomUUID();

export const MIN_AUDIT_REASON_LENGTH = 5;

export const CREDIT_SOURCES = [
  "REFERRAL_BONUS",
  "REFEREE_BONUS",
  "PROMOTION",
  "COMPENSATION",
  "MANUAL",
] as const;

type CreditSourceType = (typeof CREDIT_SOURCES)[number];
type ReferralCreditStateType = "PENDING" | "VESTED" | "EXPIRED" | "VOID";

interface CreditUsageItem {
  id: string;
  paymentId: string;
  amountPaise: number;
  originalAmountPaise: number;
  restoredAmountPaise: number;
  createdAt: string;
}

export interface ReferralCreditItem {
  id: string;
  userId: string;
  amountPaise: number;
  usedAmountPaise: number;
  remainingAmountPaise: number;
  currency: string;
  source: CreditSourceType;
  state?: ReferralCreditStateType;
  referralId: string | null;
  expiresAt: string | null;
  usedAt: string | null;
  vestedAt?: string | null;
  voidedAt?: string | null;
  reason: string | null;
  issuedBy: string | null;
  reversedAt: string | null;
  reversedBy: string | null;
  reversedReason: string | null;
  createdAt: string;
  user: {
    id: string;
    name: string | null;
    email: string | null;
    referralCode: {
      code: string;
      customCode: string | null;
    } | null;
  };
  usages: CreditUsageItem[];
}

export interface FeeWaiverItem {
  id: string;
  expertProfileId: string;
  reason: "REFERRED_EXPERT" | "REFERRING_EXPERT" | "FOUNDING_EXPERT";
  sessionsRemaining: number;
  expiresAt: string;
  referralId: string | null;
  createdAt: string;
  expertProfile: {
    id: string;
    userId: string;
    user: {
      id: string;
      name: string | null;
      email: string | null;
    };
  };
  referral: {
    id: string;
    status: string;
    configVersion: number | null;
  } | null;
}

/** One page of a referral list route. */
export interface ReferralListPage<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export const REFERRAL_PAGE_SIZE = 25;

export const fmtDate = (d: string | null): string =>
  d ? formatOperatorInstant(d, "date") : "—";

/** A typed rupee amount above zero, in paise; null when it is not one. */
export function parseInrInputToPaise(raw: string): number | null {
  const paise = rupeesToPaise(raw);
  return paise !== null && paise >= 1 ? paise : null;
}

/** A credit's state in words, for its badge. */
const CREDIT_STATE_LABEL = {
  PENDING: "Pending",
  VESTED: "Available",
  EXPIRED: "Expired",
  VOID: "Void",
  EXHAUSTED: "Used up",
} as const;

export function deriveCreditState(c: ReferralCreditItem): {
  label: string;
  status: string;
  tone: "success" | "warning" | "critical" | "neutral";
} {
  if (c.reversedAt || c.state === "VOID") {
    return { label: CREDIT_STATE_LABEL.VOID, status: "VOID", tone: "critical" };
  }
  if (c.state === "PENDING") {
    return {
      label: CREDIT_STATE_LABEL.PENDING,
      status: "PENDING",
      tone: "warning",
    };
  }
  if (
    c.state === "EXPIRED" ||
    (c.expiresAt &&
      new Date(c.expiresAt) <= new Date() &&
      c.remainingAmountPaise > 0)
  ) {
    return {
      label: CREDIT_STATE_LABEL.EXPIRED,
      status: "EXPIRED",
      tone: "warning",
    };
  }
  if (c.remainingAmountPaise <= 0) {
    return {
      label: CREDIT_STATE_LABEL.EXHAUSTED,
      status: "EXHAUSTED",
      tone: "neutral",
    };
  }
  const st = c.state ?? "VESTED";
  return { label: CREDIT_STATE_LABEL[st], status: st, tone: "success" };
}

export function deriveWaiverState(w: FeeWaiverItem): {
  label: string;
  tone: "success" | "warning" | "neutral";
} {
  if (w.sessionsRemaining <= 0) {
    return { label: "Used up", tone: "neutral" };
  }
  if (new Date(w.expiresAt) <= new Date()) {
    return { label: "Expired", tone: "warning" };
  }
  return { label: "Active", tone: "success" };
}

const refusalBody = z.object({ error: z.string() });

/** The route's own message for a refusal, else `failure`. */
function refusalMessage(body: unknown, failure: string): string {
  const parsed = refusalBody.safeParse(body);
  return parsed.success ? parsed.data.error : failure;
}

/** GETs one page of a referral list; a refusal throws with the route's own message. */
export async function fetchReferralList<T>(
  endpoint: string,
  params: URLSearchParams,
  failure: string,
): Promise<ReferralListPage<T>> {
  const res = await fetch(`${endpoint}?${params.toString()}`);
  if (!res.ok) {
    throw new Error(
      refusalMessage(await res.json().catch(() => null), failure),
    );
  }
  return res.json();
}

/** POSTs or PATCHes one referral action; a refusal throws with the route's own message. */
export async function sendReferralAction(
  url: string,
  method: "POST" | "PATCH",
  body: Record<string, unknown>,
  failure: string,
): Promise<unknown> {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new Error(refusalMessage(json, failure));
  return json;
}
