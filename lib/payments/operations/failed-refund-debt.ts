/**
 * What the payer of a failed refund is still due. Telling them and owing it happen together, so a person can always
 * pay what the email promised, by bank or from the refund dialog, once.
 */
import { type Prisma, RefundStatus } from "@prisma/client";

import { isGoodwillOwedKey } from "@/lib/payments/billing/member-paid-record";
import {
  REFUNDABLE_BALANCE_SELECT,
  RETURNED_REFUND_STATUSES,
  owedBalancePaise,
} from "@/lib/payments/refundable-balance";
import {
  AUTO_REFUND_PENDING_PREFIX,
  captureMarker,
} from "@/lib/payments/webhooks/auto-refund-marker";
import type { Tx } from "@/lib/prisma";
import { isId } from "@/schemas/common/id";
import {
  type RefundMetadata,
  refundMetadataSchema,
} from "@/schemas/refund-metadata";

import {
  FAILED_REFUND_KEY_PREFIX,
  goodwillOwedKey,
  MAX_REFUND_OWED_ATTEMPTS,
  owedKeyBase,
  restoredOwedKeyOwner,
} from "./owed-refund-failure";
import { closesBooking, namesKnownObligation } from "./refund-purpose";
import { handRecordedPaise } from "./top-up-record";

export const FAILED_REFUND_DEBT_SELECT = {
  id: true,
  dedupeKey: true,
  amountPaise: true,
  createdAt: true,
  updatedAt: true,
  failedAt: true,
  lastReconciledAt: true,
  reason: true,
  purpose: true,
  metadata: true,
  payment: {
    select: {
      amountPaise: true,
      description: true,
      refundOwedKey: true,
      refundOwedAt: true,
      refundOwedAttempts: true,
      disputes: REFUNDABLE_BALANCE_SELECT.disputes,
      refunds: {
        select: {
          id: true,
          dedupeKey: true,
          amountPaise: true,
          status: true,
          purpose: true,
          createdAt: true,
          metadata: true,
        },
      },
    },
  },
} satisfies Prisma.RefundSelect;

type FailedRefund = Prisma.Result<
  Tx["refund"],
  { select: typeof FAILED_REFUND_DEBT_SELECT },
  "findUniqueOrThrow"
>;
type OtherRefund = FailedRefund["payment"]["refunds"][number];

/** What to do about a failed refund's payer now: `tell` with `owedKey` also stamps the debt under that key. */
export type FailedRefundStep =
  | { kind: "silent" }
  | { kind: "wait" }
  | { kind: "tell"; paise: number; owedKey: string | null };

const SILENT = { kind: "silent" } as const;
const WAIT = { kind: "wait" } as const;

const factsOf = (metadata: unknown): RefundMetadata =>
  refundMetadataSchema.safeParse(metadata ?? {}).data ?? {};

/** The key a failed refund is owed under: its own when that names what it paid, else one that names the refund. */
function debtKeyOf(refund: FailedRefund): string {
  if (refund.purpose === "GOODWILL") return goodwillOwedKey(refund.id);
  return refund.dedupeKey && namesKnownObligation(refund.dedupeKey)
    ? refund.dedupeKey
    : `${FAILED_REFUND_KEY_PREFIX}${refund.id}`;
}

/** The failed refund an owed key stands for, when this payment has one. */
export async function failedRefundOfKey(
  tx: Pick<Tx, "refund">,
  paymentId: string,
  owedKey: string,
): Promise<{ metadata: Prisma.JsonValue } | null> {
  const key = owedKeyBase(owedKey);
  const id = key.slice(key.lastIndexOf(":") + 1);
  return tx.refund.findFirst({
    where: {
      paymentId,
      status: RefundStatus.FAILED,
      OR: [
        { dedupeKey: key },
        ...(isId(id) &&
        (key.startsWith(FAILED_REFUND_KEY_PREFIX) || isGoodwillOwedKey(key))
          ? [{ id }]
          : []),
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { metadata: true },
  });
}

/** What a later refund, sent or on its way, gave towards the failed one. */
function coveredBy(refund: FailedRefund, later: OtherRefund): number {
  const facts = factsOf(later.metadata);
  const session = facts.paysSession;
  if (session && session.key === refund.dedupeKey) return session.paise;
  const sameKind =
    (later.purpose === "GOODWILL") === (refund.purpose === "GOODWILL");
  if (!sameKind || namesKnownObligation(later.dedupeKey)) return 0;
  return Math.max(0, later.amountPaise - handRecordedPaise(later.metadata));
}

/**
 * Whether a later refund closed the booking after this one had failed: it was counted from what had really gone back,
 * so it pays this one's money too. One the payment already owed while this one waited was counted before, and does not.
 */
function closedSince(refund: FailedRefund, later: OtherRefund): boolean {
  const failedAt = refund.failedAt ?? refund.updatedAt;
  const hasWaited =
    refund.lastReconciledAt !== null && refund.lastReconciledAt > failedAt;
  return (
    !hasWaited &&
    refund.purpose !== "GOODWILL" &&
    later.createdAt > failedAt &&
    later.dedupeKey !== null &&
    restoredOwedKeyOwner(later.dedupeKey) !== refund.id &&
    closesBooking(later.dedupeKey)
  );
}

/** Whether a later refund settled the very debt this one was an attempt of. */
function settledSameDebt(refund: FailedRefund, later: OtherRefund): boolean {
  const settled = factsOf(later.metadata).settledOwed?.key;
  return (
    refund.dedupeKey !== null &&
    settled !== undefined &&
    owedKeyBase(settled) === owedKeyBase(refund.dedupeKey)
  );
}

/** Decides one failed refund nobody was told of, from the payment as it stands now. */
export function failedRefundStep(refund: FailedRefund): FailedRefundStep {
  const { payment } = refund;
  const failed = payment.refunds.filter((r) => r.status === "FAILED");
  const isNewest = !failed.some((r) => r.createdAt > refund.createdAt);
  const owedKey = payment.refundOwedKey;
  // An attempt of what the payment owes: the payer is told once, on the last one.
  if (
    owedKey &&
    payment.refundOwedAt &&
    refund.createdAt >= payment.refundOwedAt
  ) {
    return payment.refundOwedAttempts >= MAX_REFUND_OWED_ATTEMPTS && isNewest
      ? { kind: "tell", paise: refund.amountPaise, owedKey: null }
      : SILENT;
  }
  const automatic = captureMarker(payment.description) === "GOING_BACK";
  if (automatic && !isNewest) return SILENT;
  if (payment.description?.startsWith(AUTO_REFUND_PENDING_PREFIX)) return WAIT;

  const later = payment.refunds.filter((r) => r.createdAt > refund.createdAt);
  // Its key went to a retry, which speaks for it.
  if (!automatic && !refund.dedupeKey && later.length > 0) return SILENT;
  const sent = later.filter((r) => RETURNED_REFUND_STATUSES.has(r.status));
  if (sent.some((r) => settledSameDebt(refund, r) || closedSince(refund, r)))
    return SILENT;
  const restPaise =
    refund.amountPaise -
    (factsOf(refund.metadata).settledOwedRestoredPaise ?? 0) -
    sent.reduce((sum, r) => sum + coveredBy(refund, r), 0);
  if (restPaise <= 0) return SILENT;
  // One refund is owed at a time, and the one before it goes first.
  if (owedKey) return WAIT;
  const paise = Math.min(
    restPaise,
    owedBalancePaise(payment.amountPaise, payment),
  );
  return paise > 0
    ? { kind: "tell", paise, owedKey: debtKeyOf(refund) }
    : SILENT;
}
