/**
 * What a failed refund owes back to the payment's owed-refund marker: the hand
 * refund's settled share given back, and the marker's own drive counted as a
 * failed attempt. Kept apart from the refund door so the door's own helpers
 * (the placeholder retirement among them) can run it without an import cycle.
 */
import { PaymentStatus, Prisma, RefundStatus } from "@prisma/client";
import { z } from "zod";

import type { Tx } from "@/lib/prisma";
import {
  refundMetadataObject,
  refundMetadataSchema,
  type HandSettledOwed,
} from "@/schemas/refund-metadata";
import {
  recordSystemError,
  recordSystemEvent,
} from "@/lib/enterprise/system-events";
import { formatCurrencyAmount } from "@/utils/formatting";
import {
  REFUNDABLE_BALANCE_SELECT,
  owedBalancePaise,
} from "@/lib/payments/refundable-balance";

import {
  GOODWILL_OWED_KEY_PREFIX,
  isGoodwillOwedKey,
} from "@/lib/payments/billing/member-paid-record";

/** Rupees with two decimals, for operator copy. */
export const rupees = (paise: number) => `₹${(paise / 100).toFixed(2)}`;

/** Every marker column as it reads once the marker is gone. */
export const CLEARED_MARKER = {
  refundOwedKey: null,
  refundOwedPaise: null,
  refundOwedReason: null,
  refundOwedAt: null,
  refundOwedAttempts: 0,
  refundOwedNextAt: null,
} as const;

const RESTORED = ":restored:";

/** The key a failed hand refund gives its settled owed refund back under; a give-back given back again nests. */
export const restoredOwedKey = (settledKey: string, refundRowId: string) =>
  `${settledKey}${RESTORED}${refundRowId}`;

/** The refund whose give-back an owed key is (the last one to give it back), or null for a door's own key. */
export function restoredOwedKeyOwner(owedKey: string): string | null {
  const at = owedKey.lastIndexOf(RESTORED);
  return at < 0 ? null : owedKey.slice(at + RESTORED.length);
}

/** The door's own key under any give-backs. */
export const owedKeyBase = (owedKey: string) => owedKey.split(RESTORED)[0];

/** The key of goodwill a member is owed on their own payment, by the booking's refund row that gave it. */
export const goodwillOwedKey = (refundRowId: string) =>
  `${GOODWILL_OWED_KEY_PREFIX}${refundRowId}`;

/** The key a failed refund is owed under when its own key names nothing it paid: `<prefix><refundRowId>`. */
export const FAILED_REFUND_KEY_PREFIX = "refund-failed:";

/** Every key a refund's own debt can be owed under, its give-backs aside. */
export const debtKeysOf = (refund: {
  id: string;
  dedupeKey: string | null;
}): string[] => [
  ...(refund.dedupeKey ? [refund.dedupeKey] : []),
  `${FAILED_REFUND_KEY_PREFIX}${refund.id}`,
  goodwillOwedKey(refund.id),
];

/** The refusal of a hand refund that would send that money together with more. */
export const GOODWILL_OWED_FIRST = "GOODWILL_OWED_FIRST";

/**
 * What a goodwill refund that just failed leaves owed: the part of the goodwill that covered money a close owed and
 * that no other goodwill, sent, on its way or owed again, still stands for. Null when nothing is.
 */
async function owedByFailedGoodwill(
  tx: Tx,
  paymentId: string,
): Promise<HandSettledOwed | null> {
  // The write orders this against a close that read the refund as on its way.
  const payment = await tx.payment.update({
    where: { id: paymentId },
    data: { updatedAt: new Date() },
    select: {
      goodwillCoveredPaise: true,
      refundOwedKey: true,
      refundOwedPaise: true,
      refunds: {
        where: {
          purpose: "GOODWILL",
          status: { in: [RefundStatus.PENDING, RefundStatus.SUCCEEDED] },
        },
        select: { amountPaise: true, dedupeKey: true },
      },
    },
  });
  const marker = payment.refundOwedKey;
  // Its own refund, once sent, clears the whole marker, so only an unsent one may grow.
  const standing =
    marker &&
    isGoodwillOwedKey(marker) &&
    !payment.refunds.some((r) => r.dedupeKey === marker)
      ? marker
      : null;
  const waiting = standing ? Number(payment.refundOwedPaise ?? 0) : 0;
  const stands = payment.refunds.reduce(
    (sum, r) => sum + Number(r.amountPaise),
    waiting,
  );
  const owedPaise = Number(payment.goodwillCoveredPaise) - stands;
  if (owedPaise <= 0) return null;
  return {
    key: standing ?? `${GOODWILL_OWED_KEY_PREFIX}${paymentId}`,
    reason: "a refund the bank refused, which the closed plan still owes",
    owedPaise,
    settledPaise: owedPaise,
    stillOwedPaise: 0,
    note: `${rupees(owedPaise)} of a goodwill refund stood in for money the plan owed.`,
  };
}

/** Failed drives after which an operator refunds by hand. */
export const MAX_REFUND_OWED_ATTEMPTS = 3;

/**
 * The wait after the first and second failed drive before the sweep drives
 * again; with the sweep's 15-minute grace the cap pages about 5 h after the stamp.
 */
export const REFUND_OWED_BACKOFF_MS = [60 * 60_000, 4 * 60 * 60_000] as const;

/** A failed hand refund's metadata: what it settled, and whether that was given back. */
export const FAILED_HAND_REFUND = refundMetadataSchema
  .pick({
    settledOwed: true,
    settledOwedRestored: true,
    settledOwedRestoredPaise: true,
    settledOwedRestoredKey: true,
    settledOwedResettled: true,
  })
  .required({ settledOwed: true });

/** Re-reads a failed hand refund's restore takes against a marker other hand refunds keep moving. */
const RESTORE_ATTEMPTS = 3;

/** A re-stamped marker waits out the sweep's grace like a fresh one. */
const RESTAMP_GRACE_MS = 15 * 60_000;

/**
 * A hand refund that failed gives back the owed refund it settled, and a
 * goodwill refund the money it stood in for (`owedByFailedGoodwill`), in the
 * transaction that failed it, capped at the refundable balance: a reduced
 * marker grows back by CAS, a cleared one is re-stamped under a new key.
 * `settledOwedRestored`, claimed by CAS on the row, makes it once-only.
 */
export async function restoreOwedOnFailedRefund(
  tx: Tx,
  refundRowId: string,
): Promise<void> {
  const refund = await tx.refund.findUnique({
    where: { id: refundRowId },
    select: {
      paymentId: true,
      status: true,
      metadata: true,
      purpose: true,
      updatedAt: true,
    },
  });
  if (refund?.status !== RefundStatus.FAILED) return;
  const meta = FAILED_HAND_REFUND.safeParse(refund.metadata);
  if (meta.success && meta.data.settledOwedRestored) return;
  const goodwill = refund.purpose === "GOODWILL";
  const settled = goodwill
    ? await owedByFailedGoodwill(tx, refund.paymentId)
    : meta.data?.settledOwed;
  if (!settled) return;
  // A concurrent hand refund can move the marker between the read and the
  // CAS, so the plan is re-read against the debt as it stands now.
  for (let attempt = 0; attempt < RESTORE_ATTEMPTS; attempt += 1) {
    const plan = await planOwedRestore(
      tx,
      refund.paymentId,
      refundRowId,
      settled,
    );
    if (plan.kind === "write" && (await plan.write()).count !== 1) continue;
    if (plan.kind === "unrestorable") {
      await recordSystemError({
        organizationId: null,
        category: "PAYMENT",
        summary: `A failed hand refund on payment ${refund.paymentId} could not give back the ${rupees(settled.settledPaise)} it settled (${settled.key}): another refund is owed or the payment is no longer live — refund by hand${goodwill ? ", marked as goodwill" : ""}`,
        err: new Error("OWED_REFUND_NOT_RESTORED"),
        context: { refundRowId, heldKey: plan.heldKey, ...settled },
        db: tx,
      });
    }
    const restoredPaise = plan.kind === "write" ? plan.paise : 0;
    const claimed = await tx.refund.updateMany({
      where: {
        id: refundRowId,
        status: RefundStatus.FAILED,
        updatedAt: refund.updatedAt,
      },
      data: {
        metadata: {
          ...refundMetadataObject(refund.metadata),
          settledOwed: settled,
          settledOwedRestored: true,
          settledOwedRestoredPaise: restoredPaise,
          ...(plan.kind === "write"
            ? { settledOwedRestoredKey: plan.key }
            : {}),
        } as Prisma.InputJsonValue,
      },
    });
    if (claimed.count === 1) return;
    // Another writer restored it first; roll this restore back with the transaction.
    throw new Error(
      `Failed hand refund ${refundRowId} was restored concurrently`,
    );
  }
  throw new Error(
    `Owed refund on payment ${refund.paymentId} kept changing while failed hand refund ${refundRowId} gave it back`,
  );
}

type RestorePlan =
  | {
      kind: "write";
      paise: number;
      key: string;
      write: () => Promise<{ count: number }>;
    }
  | { kind: "nothing" }
  | { kind: "unrestorable"; heldKey: string | null };

/** How to give back `settled` against the payment's marker as it reads now, capped at the refundable balance. */
async function planOwedRestore(
  tx: Tx,
  paymentId: string,
  refundRowId: string,
  settled: HandSettledOwed,
): Promise<RestorePlan> {
  const payment = await tx.payment.findUnique({
    where: { id: paymentId },
    select: {
      amountPaise: true,
      paymentStatus: true,
      deletedAt: true,
      refundOwedKey: true,
      refundOwedPaise: true,
      ...REFUNDABLE_BALANCE_SELECT,
    },
  });
  if (!payment) return { kind: "nothing" };
  const refundable = owedBalancePaise(Number(payment.amountPaise), payment);
  const owedNow =
    payment.refundOwedPaise === null ? null : Number(payment.refundOwedPaise);
  if (payment.refundOwedKey === settled.key) {
    // A full-balance marker (null) already owes everything that is left.
    if (owedNow === null) return { kind: "nothing" };
    const paise = Math.max(
      0,
      Math.min(owedNow + settled.settledPaise, refundable) - owedNow,
    );
    if (paise === 0) return { kind: "nothing" };
    return {
      kind: "write",
      paise,
      key: settled.key,
      write: () =>
        tx.payment.updateMany({
          where: {
            id: paymentId,
            refundOwedKey: settled.key,
            refundOwedPaise: owedNow,
          },
          data: { refundOwedPaise: owedNow + paise },
        }),
    };
  }
  // A marker is only ever stamped on a live SUCCEEDED payment.
  const stampable =
    payment.paymentStatus === PaymentStatus.SUCCEEDED &&
    payment.deletedAt === null;
  if (payment.refundOwedKey !== null || !stampable) {
    return { kind: "unrestorable", heldKey: payment.refundOwedKey };
  }
  const paise = Math.max(0, Math.min(settled.settledPaise, refundable));
  if (paise === 0) return { kind: "nothing" };
  const key = restoredOwedKey(settled.key, refundRowId);
  const now = new Date();
  return {
    kind: "write",
    paise,
    key,
    write: () =>
      tx.payment.updateMany({
        where: {
          id: paymentId,
          refundOwedKey: null,
          paymentStatus: PaymentStatus.SUCCEEDED,
          deletedAt: null,
        },
        data: {
          refundOwedKey: key,
          refundOwedPaise: paise,
          refundOwedReason: settled.reason,
          refundOwedAt: now,
          refundOwedAttempts: 0,
          refundOwedNextAt: new Date(now.getTime() + RESTAMP_GRACE_MS),
        },
      }),
  };
}

/** A failed refund's metadata, with whether its drive failure was counted. */
const COUNTED_FAILURE = z
  .object({ owedDriveFailureCounted: z.boolean().optional() })
  .passthrough();

const LAST_TRY = refundMetadataSchema.pick({
  refusedForGood: true,
  speedRequested: true,
});

/**
 * Whether this failed refund was the last that could work: the gateway said so, or it took the one instant try a
 * payment over six months old gets and then failed it. A refund it never took has no number of its own, and may be
 * tried again.
 */
export function wasLastTry(refund: {
  refundId: string;
  metadata: unknown;
}): boolean {
  const facts = LAST_TRY.safeParse(refund.metadata ?? {}).data;
  return (
    facts?.refusedForGood === true ||
    (facts?.speedRequested === "optimum" &&
      !refund.refundId.startsWith("pending_"))
  );
}

/**
 * A marker's own refund confirmed FAILED (a refusal, or reconcile failing an
 * ambiguous answer) is one failed drive: counted by CAS in the failing
 * transaction, so a gateway that keeps answering ambiguously still reaches
 * the needs-human cap. `owedDriveFailureCounted`, claimed by CAS on the row,
 * makes it once per refund whichever caller settles the failure.
 */
export async function countOwedDriveFailure(
  tx: Tx,
  refundRowId: string,
): Promise<void> {
  const refund = await tx.refund.findUnique({
    where: { id: refundRowId },
    select: {
      paymentId: true,
      dedupeKey: true,
      refundId: true,
      metadata: true,
      updatedAt: true,
    },
  });
  if (!refund?.dedupeKey) return;
  const lastTry = wasLastTry(refund);
  const meta = COUNTED_FAILURE.safeParse(refund.metadata ?? {});
  if (!meta.success || meta.data.owedDriveFailureCounted) return;
  const claimed = await tx.refund.updateMany({
    where: { id: refundRowId, updatedAt: refund.updatedAt },
    data: {
      metadata: {
        ...meta.data,
        owedDriveFailureCounted: true,
      } as Prisma.InputJsonValue,
    },
  });
  if (claimed.count !== 1) return;
  const payment = await tx.payment.findUnique({
    where: { id: refund.paymentId },
    select: { refundOwedKey: true, refundOwedAttempts: true },
  });
  if (!payment || payment.refundOwedKey !== refund.dedupeKey) return;
  const attempts = payment.refundOwedAttempts;
  const bumped = await bumpOwedAttempt(tx, {
    paymentId: refund.paymentId,
    key: refund.dedupeKey,
    attempts,
    permanent: lastTry,
  });
  if (!bumped.counted || !bumped.stuck) return;
  await recordSystemError({
    organizationId: null,
    category: "PAYMENT",
    summary: lastTry
      ? `Refund owed on payment ${refund.paymentId} can't be sent by the gateway — pay it by bank`
      : `Refund owed on payment ${refund.paymentId} failed ${bumped.next} times — refund by hand`,
    err: new Error("OWED_REFUND_ATTEMPTS_SPENT"),
    context: {
      paymentId: refund.paymentId,
      key: refund.dedupeKey,
      refundRowId,
    },
    db: tx,
  });
}

/**
 * One failed drive, by CAS on the marker's key, the attempt count read and,
 * from a drive, the amount it drove: a marker netted or reduced meanwhile is
 * left due and uncounted. The sweep's next drive is scheduled; a permanent
 * failure spends the budget.
 */
export async function bumpOwedAttempt(
  db: Pick<Tx, "payment">,
  args: {
    paymentId: string;
    key: string;
    /** The amount the drive read; absent where the caller re-read the marker in its own transaction. */
    owedPaise?: number | null;
    attempts: number;
    permanent: boolean;
  },
): Promise<{ counted: boolean; stuck: boolean; next: number }> {
  const { next, stuck } = nextAttempt(args.attempts, args.permanent);
  const { count } = await db.payment.updateMany({
    where: {
      id: args.paymentId,
      refundOwedKey: args.key,
      refundOwedAttempts: args.attempts,
      ...(args.owedPaise === undefined
        ? {}
        : { refundOwedPaise: args.owedPaise }),
    },
    data: {
      refundOwedAttempts: next,
      refundOwedNextAt: stuck
        ? null
        : new Date(Date.now() + REFUND_OWED_BACKOFF_MS[next - 1]),
    },
  });
  return { counted: count === 1, stuck, next };
}

/** The attempt count after one more failed drive, and whether it spends the budget. */
export function nextAttempt(
  attempts: number,
  permanent: boolean,
): { next: number; stuck: boolean } {
  const next = permanent
    ? Math.max(attempts + 1, MAX_REFUND_OWED_ATTEMPTS)
    : attempts + 1;
  return { next, stuck: next >= MAX_REFUND_OWED_ATTEMPTS };
}

/** A door's own refund of one session unit: `occ:<occurrence>:pay:<payment>`. */
const SESSION_UNIT_KEY = /^occ:([^:]+):pay:[^:]+$/;

/** The operator item for a session unit's refund that failed after it was sent: `session-refund-failed:<refundRowId>`. */
export const SESSION_REFUND_FAILED_PREFIX = "session-refund-failed:";

/**
 * A session unit's own refund that failed after its door was answered PENDING: that door settled its session, and
 * every door counts a sold session refunded once, so nothing re-drives it. One operator item per failed refund, in the
 * transaction that failed it; a marker's own drive is left to the marker's retry.
 */
export async function reportFailedSessionRefund(
  tx: Tx,
  refundRowId: string,
): Promise<void> {
  const refund = await tx.refund.findUnique({
    where: { id: refundRowId },
    select: { paymentId: true, dedupeKey: true, amountPaise: true },
  });
  const sessionKey = refund?.dedupeKey
    ? SESSION_UNIT_KEY.exec(refund.dedupeKey)
    : null;
  if (!refund?.dedupeKey || !sessionKey) return;
  // The item is dated under the lock a class's early end takes first, so a reader knows which came first.
  await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${refund.paymentId} FOR UPDATE`;
  const payment = await tx.payment.findUnique({
    where: { id: refund.paymentId },
    select: { refundOwedKey: true },
  });
  if (
    payment?.refundOwedKey &&
    owedKeyBase(payment.refundOwedKey) === refund.dedupeKey
  ) {
    return;
  }
  const correlationId = `${SESSION_REFUND_FAILED_PREFIX}${refundRowId}`;
  const seen = await tx.systemEvent.findFirst({
    where: { correlationId },
    select: { id: true },
  });
  if (seen) return;
  await recordSystemEvent({
    db: tx,
    strict: true,
    category: "PAYMENT",
    severity: "WARN",
    message: `A ${formatCurrencyAmount(Number(refund.amountPaise), "INR")} refund for one class or plan session failed at the bank after it was sent, and it is not retried automatically. Refund it by hand from the session's refund door. Refund key: ${refund.dedupeKey}`,
    context: {
      paymentId: refund.paymentId,
      occurrenceId: sessionKey[1],
      unitPaise: Number(refund.amountPaise),
      refundRowId,
      dedupeKey: refund.dedupeKey,
    },
    correlationId,
  });
}
