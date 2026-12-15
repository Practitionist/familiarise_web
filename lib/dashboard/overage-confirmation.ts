import { z } from "zod";

/**
 * A browser-side note that the member finished Razorpay checkout for an
 * overage charge. A UI hint only: it hides Pay until the server says the
 * charge settled or failed, and never counts as a settlement claim.
 */
const STORAGE_KEY_PREFIX = "familiarise.overageSubmittedPayments:";

/** One key per account, so a shared browser never shows one member's checkout to another. */
export function markerStorageKey(userId: string): string {
  return `${STORAGE_KEY_PREFIX}${userId}`;
}

const markerSchema = z.object({
  chargeId: z.string().min(1),
  orderId: z.string().min(1),
  submittedAt: z.number().int().positive(),
  // Set once /api/checkout/verify answered SUCCEEDED for this order.
  serverPaid: z.literal(true).optional(),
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

function sameCheckout(a: OverageMarker, b: OverageMarker): boolean {
  return a.chargeId === b.chargeId && a.orderId === b.orderId;
}

export function upsertMarker(
  markers: readonly OverageMarker[],
  marker: OverageMarker,
): OverageMarker[] {
  return [...markers.filter((m) => m.chargeId !== marker.chargeId), marker];
}

/** Removes only these checkouts, so a newer checkout for the same charge survives. */
export function removeMarkers(
  markers: readonly OverageMarker[],
  decided: readonly OverageMarker[],
): OverageMarker[] {
  return markers.filter((m) => !decided.some((d) => sameCheckout(m, d)));
}

export function markServerPaid(
  markers: readonly OverageMarker[],
  target: OverageMarker,
): OverageMarker[] {
  return markers.map((m) =>
    sameCheckout(m, target) ? { ...m, serverPaid: true } : m,
  );
}

/** Best-effort write; an empty list removes the key. False when storage refused it. */
function writeMarkers(
  userId: string,
  markers: readonly OverageMarker[],
): boolean {
  const store = storage();
  if (!store) return false;
  try {
    if (markers.length === 0) store.removeItem(markerStorageKey(userId));
    else store.setItem(markerStorageKey(userId), JSON.stringify(markers));
    return true;
  } catch {
    return false;
  }
}

/** The stored markers, pruned, or null when storage can't be read; a corrupt entry is dropped without losing the rest. */
function readMarkers(userId: string, now: number): OverageMarker[] | null {
  const store = storage();
  if (!store) return null;
  let raw: unknown;
  try {
    const text = store.getItem(markerStorageKey(userId));
    try {
      raw = JSON.parse(text ?? "[]");
    } catch {
      raw = null;
    }
  } catch {
    return null;
  }
  const entries = Array.isArray(raw) ? raw : [];
  const parsed = entries.flatMap((entry) => {
    const result = markerSchema.safeParse(entry);
    return result.success ? [result.data] : [];
  });
  const markers = pruneMarkers(parsed, now);
  if (!Array.isArray(raw) || markers.length !== entries.length) {
    writeMarkers(userId, markers);
  }
  return markers;
}

export function loadMarkers(userId: string, now: number): OverageMarker[] {
  return readMarkers(userId, now) ?? [];
}

/**
 * Applies op to the stored list read just before the write, so another tab's
 * markers survive; without working storage it applies op to the in-memory list.
 */
export function updateStoredMarkers(
  userId: string,
  now: number,
  inMemory: readonly OverageMarker[],
  op: (markers: readonly OverageMarker[]) => OverageMarker[],
): OverageMarker[] {
  const stored = readMarkers(userId, now);
  if (stored) {
    const next = op(stored);
    if (writeMarkers(userId, next)) return next;
  }
  return op(pruneMarkers(inMemory, now));
}

export type MarkerVerdict = "pending" | "paid" | "cleared" | "failed";

/**
 * What a list read says about a marker. Only a read started after the
 * checkout counts. Absent is "paid" only after verify answered SUCCEEDED;
 * otherwise "cleared", since a refund reversal also removes an unpaid charge.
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
  if (!listed) return marker.serverPaid ? "paid" : "cleared";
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
