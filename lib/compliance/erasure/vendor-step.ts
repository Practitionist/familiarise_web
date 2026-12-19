import type { ErasureVendor, Prisma } from "@prisma/client";

import type { Db } from "@/lib/prisma";
import { OUTBOX_DRAINABLE } from "@/lib/outbox/status";
import { nextRetryAt } from "@/lib/retry/backoff";
import { REVOCATION_ATTEMPT_CAP } from "@/lib/stream/revocation-retry-policy";

/** What the step keeps for its next attempt; `Prisma.DbNull` clears it. */
type StepPayload = Prisma.InputJsonValue | typeof Prisma.DbNull;

/** How one attempt at a vendor erasure step ended. */
export type VendorStepOutcome =
  | { kind: "sent" }
  | { kind: "failed"; error: string; payload?: StepPayload }
  /** Nothing failed, but the proof can only be taken later; costs no attempt. */
  | { kind: "held"; until: Date; reason: string; payload?: StepPayload };

export interface VendorStepKey {
  erasureRequestId: string;
  vendor: ErasureVendor;
  vendorRef: string;
}

export interface RecordedVendorStep {
  status: "SENT" | "RETRY" | "DEAD_LETTER" | "PENDING";
  attempts: number;
}

/** Re-reads before giving up on a row that other attempts keep moving. */
const MAX_PASSES = 5;

function stepWrite(outcome: VendorStepOutcome, attempts: number, now: Date) {
  const kept =
    outcome.kind !== "sent" && outcome.payload !== undefined
      ? { payload: outcome.payload }
      : {};
  if (outcome.kind === "held") {
    return {
      status: "PENDING" as const,
      attempts,
      nextRetryAt: outcome.until,
      lastError: outcome.reason,
      ...kept,
    };
  }
  const tried = attempts + 1;
  if (outcome.kind === "sent") {
    return {
      status: "SENT" as const,
      attempts: tried,
      nextRetryAt: null,
      lastError: null,
      completedAt: now,
    };
  }
  // Past the cap the sweep no longer picks the row up, so a refusal there is a dead letter.
  const gaveUp = tried >= REVOCATION_ATTEMPT_CAP;
  return {
    status: gaveUp ? ("DEAD_LETTER" as const) : ("RETRY" as const),
    attempts: tried,
    nextRetryAt: gaveUp ? null : nextRetryAt(tried, now),
    lastError: outcome.error,
    ...kept,
  };
}

/**
 * Records one attempt, written only over the state it was computed from and recomputed when
 * another attempt moved the row first, so the count and the status always agree. Null when
 * nothing was written: the step is already SENT, or a hold met a dead letter. A step the request
 * never staged is created.
 */
export async function recordVendorStep(
  db: Pick<Db, "vendorErasureOutbox">,
  key: VendorStepKey,
  outcome: VendorStepOutcome,
  now: Date,
): Promise<RecordedVendorStep | null> {
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const seen = await db.vendorErasureOutbox.findUnique({
      where: { erasureRequestId_vendor_vendorRef: key },
      select: { status: true, attempts: true },
    });
    if (seen?.status === "SENT") return null;
    if (
      outcome.kind === "held" &&
      seen &&
      !OUTBOX_DRAINABLE.some((status) => status === seen.status)
    ) {
      return null;
    }
    const data = stepWrite(outcome, seen?.attempts ?? 0, now);
    const { count } = seen
      ? await db.vendorErasureOutbox.updateMany({
          where: { ...key, status: seen.status, attempts: seen.attempts },
          data,
        })
      : await db.vendorErasureOutbox.createMany({
          data: [{ ...key, ...data }],
          skipDuplicates: true,
        });
    if (count > 0) return { status: data.status, attempts: data.attempts };
  }
  throw new Error("The erasure step kept changing while its outcome was saved");
}
