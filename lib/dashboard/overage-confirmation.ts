import { z } from "zod";

/**
 * A browser-side note that the member finished Razorpay checkout for an
 * overage charge. A UI hint only: it hides Pay until the server says the
 * charge settled or failed, and never counts as a settlement claim.
 */
const STORAGE_KEY = "familiarise.overageSubmittedPayments";

const markerSchema = z.object({
  chargeId: z.string().min(1),
  orderId: z.string().min(1),
  submittedAt: z.number().int().positive(),
});
export type OverageMarker = z.infer<typeof markerSchema>;

export const MARKER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** After this long unconfirmed, the pending card adds the refund and support copy. */
export const OVERDUE_AFTER_MS = 15 * 60 * 1000;
/** Auto-recheck back-off, about two minutes in all; stays under the verify-sync limit of 5 a minute. */
export const AUTO_RECHECK_DELAYS_MS = [
  4000, 6000, 10000, 10000, 15000, 20000, 25000, 30000,
];
const STALE_RECHECK_DELAY_MS = 1000;
const MAX_RETRY_AFTER_MS = 30000;

function storage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Drops markers past the TTL and keeps one marker per charge, the newest. */
export function pruneMarkers(
  markers: readonly OverageMarker[],
  now: number,
): OverageMarker[] {
  const byCharge = new Map<string, OverageMarker>();
  for (const m of markers) {
    if (now - m.submittedAt >= MARKER_TTL_MS) continue;
    const kept = byCharge.get(m.chargeId);
    if (!kept || kept.submittedAt < m.submittedAt) byCharge.set(m.chargeId, m);
  }
  return [...byCharge.values()];
}

export function upsertMarker(
  markers: readonly OverageMarker[],
  marker: OverageMarker,
): OverageMarker[] {
  return [...markers.filter((m) => m.chargeId !== marker.chargeId), marker];
}

export function withoutMarker(
  markers: readonly OverageMarker[],
  chargeId: string,
): OverageMarker[] {
  return markers.filter((m) => m.chargeId !== chargeId);
}

/** Best-effort write; an empty list removes the key. */
export function storeMarkers(markers: readonly OverageMarker[]): void {
  const store = storage();
  if (!store) return;
  try {
    if (markers.length === 0) store.removeItem(STORAGE_KEY);
    else store.setItem(STORAGE_KEY, JSON.stringify(markers));
  } catch {
    // Private mode or a full quota: the in-memory list still hides Pay this visit.
  }
}

/** The stored markers, pruned; a corrupt entry is dropped without losing the rest. */
export function loadMarkers(now: number): OverageMarker[] {
  const store = storage();
  if (!store) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(store.getItem(STORAGE_KEY) ?? "[]");
  } catch {
    raw = null;
  }
  const entries = Array.isArray(raw) ? raw : [];
  const parsed = entries.flatMap((entry) => {
    const result = markerSchema.safeParse(entry);
    return result.success ? [result.data] : [];
  });
  const markers = pruneMarkers(parsed, now);
  if (!Array.isArray(raw) || markers.length !== entries.length) {
    storeMarkers(markers);
  }
  return markers;
}

export type MarkerVerdict = "pending" | "confirmed" | "failed";

/**
 * What a list read says about a marker. Only a read started after the
 * checkout counts: absent means settled, FAILED means a late failure.
 */
export function markerVerdict(
  marker: OverageMarker,
  read: {
    startedAt: number;
    charges: readonly { id: string; status: string }[];
  },
): MarkerVerdict {
  if (read.startedAt < marker.submittedAt) return "pending";
  const listed = read.charges.find((c) => c.id === marker.chargeId);
  if (!listed) return "confirmed";
  return listed.status === "FAILED" ? "failed" : "pending";
}

export type ChargeView = "pay" | "confirming" | "slow" | "overdue";

/** Pay only without a marker; with one, how long it has waited decides the copy. */
export function chargeView(
  marker: OverageMarker | undefined,
  now: number,
  autoRecheckDone: boolean,
): ChargeView {
  if (!marker) return "pay";
  if (now - marker.submittedAt >= OVERDUE_AFTER_MS) return "overdue";
  return autoRecheckDone ? "slow" : "confirming";
}

/** A marker older than the back-off gets one prompt recheck, not the whole schedule. */
export function autoRecheckDelays(ageMs: number): number[] {
  const budget = AUTO_RECHECK_DELAYS_MS.reduce((sum, d) => sum + d, 0);
  return ageMs >= budget ? [STALE_RECHECK_DELAY_MS] : AUTO_RECHECK_DELAYS_MS;
}

const verifySucceededSchema = z.object({ status: z.literal("SUCCEEDED") });
const verifyWaitSchema = z.object({ retryAfter: z.number().optional() });

export type VerifyOutcome =
  { kind: "succeeded" } | { kind: "wait"; retryAfterMs: number | null };

/** Reads a /api/checkout/verify answer: SUCCEEDED settles, anything else keeps waiting. */
export function verifyOutcome(
  status: number,
  body: unknown,
  retryAfterHeader: string | null,
): VerifyOutcome {
  if (status >= 200 && status < 300) {
    if (verifySucceededSchema.safeParse(body).success) {
      return { kind: "succeeded" };
    }
    return { kind: "wait", retryAfterMs: null };
  }
  const parsed = verifyWaitSchema.safeParse(body);
  const seconds =
    (parsed.success ? parsed.data.retryAfter : undefined) ??
    Number(retryAfterHeader);
  const retryAfterMs =
    Number.isFinite(seconds) && seconds > 0
      ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
      : null;
  return { kind: "wait", retryAfterMs };
}
