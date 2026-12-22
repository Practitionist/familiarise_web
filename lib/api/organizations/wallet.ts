/**
 * Wallet balance helpers. The wallet is a prepaid liability we owe an org,
 * cached on `BillingAccount.walletBalancePaise` and authoritatively recorded in
 * the double-entry journal (the org's WALLET LedgerAccount). #772 B3 removed
 * the old per-row WalletEntry log; balance movements ARE journal postings.
 *
 * Atomicity: the `walletDebit` helper uses a raw SQL
 *   `UPDATE ... WHERE "walletBalancePaise" >= :amount`
 * conditional update to prevent overdraft under concurrent transactions —
 * the same pattern the old seat-helpers.ts used for acquireSeat.
 *
 * Top-up flow (Razorpay-only for v1):
 *   1. API calls `initiateTopUp` → a PENDING WalletTopUp keyed by
 *      clientIdempotencyKey (@unique), then stamps the minted gatewayOrderId.
 *   2. Client completes Razorpay checkout.
 *   3. Webhook calls `confirmTopUp(clientIdempotencyKey, gatewayPaymentId)`.
 *   4. `confirmTopUp` atomically: flips the WalletTopUp PENDING → CONFIRMED
 *      (idempotent claim), settles the org's open shortfall receivable first,
 *      bumps walletBalancePaise by the rest, and posts one txn (Dr GATEWAY_CLEARING /
 *      Cr ORG_RECEIVABLE / Cr WALLET) — all in one transaction.
 *
 * Booking debit flow (at checkout):
 *   1. `walletDebit` atomically decrements the cached balance.
 *   2. Throws `WalletInsufficientFundsError` if balance would go negative.
 *   3. The Dr WALLET line posts in the same checkout transaction, inside the
 *      `booking:<paymentId>` journal; `assertWalletDebitJournaled` refuses the
 *      checkout when that journal did not post.
 */

import type { Prisma } from "@prisma/client";

/** Why a wallet balance moved; the domain classifier of `walletCredit` and `walletDebit`. */
export type WalletReason = "TOPUP" | "BOOKING" | "REFUND" | "ADJUSTMENT";

import prisma, { type Db, type PrismaLike, type Tx } from "@/lib/prisma";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { gatewayCashAccount } from "@/lib/payments/ledger/gateway-account";
import {
  LedgerReplayConflictError,
  postLedgerTxn,
  type Posting,
} from "@/lib/payments/ledger/post";
import {
  TOPUP_REFUND_SHORTFALL_KEY_PREFIX,
  walletEntryReason,
} from "@/lib/labels/money-labels";

/**
 * #1477 — an org that has run its wallet down is refusing a booking, not
 * failing at one. The stable `code` is what carries that through checkout's
 * catch (`isBusinessErrorCode`) and into the classifier, which would otherwise
 * fall back to matching prose and answer 500 "Failed to record payment
 * information" for a condition only a top-up fixes.
 *
 * `requestedPaise` is the whole shortfall we can report: the guard below is a
 * conditional `updateMany` that refuses without ever reading the row, and
 * re-reading the balance to fill in an `availablePaise` would add a query
 * inside the checkout transaction, which PG_POOL_MAX=1 serialises behind it.
 */
export class WalletInsufficientFundsError extends Error {
  public readonly code = "WALLET_INSUFFICIENT_FUNDS";
  public readonly httpStatus = 402;
  constructor(
    public billingAccountId: string,
    public requestedPaise: number,
  ) {
    super(
      `Insufficient wallet balance on billing account ${billingAccountId}: requested ${requestedPaise} paise`,
    );
    this.name = "WalletInsufficientFundsError";
  }
}

/**
 * A `walletBalancePaise` of NULL means "no cached balance was ever written",
 * not "zero", and arithmetic against it yields NULL rather than the new figure.
 * Only the still-NULL row matches, so this is a no-op on every account that
 * already carries a number and cannot clobber a concurrent writer's value. The
 * schema keeps the column nullable for now; a non-null default belongs to the
 * pre-MVP reset.
 */
async function seedNullWalletBalance(
  tx: Tx,
  billingAccountId: string,
): Promise<void> {
  await tx.billingAccount.updateMany({
    where: { id: billingAccountId, walletBalancePaise: null },
    data: { walletBalancePaise: 0 },
  });
}

/**
 * #1459 — the balance to report back is the one Postgres actually stored, so it
 * is read off the mutated row. A NULL here can no longer be a legitimate zero
 * (the seed above ran in the same transaction), so it means the arithmetic did
 * not take; coercing it with `?? 0` is exactly what let the drift go unnoticed.
 */
function readCachedBalance(
  billingAccountId: string,
  acct: { walletBalancePaise: number | null },
): number {
  if (acct.walletBalancePaise === null) {
    throw new Error(
      `Billing account ${billingAccountId} still has a NULL cached wallet balance after the mutation`,
    );
  }
  return acct.walletBalancePaise;
}

/**
 * Atomically debit a wallet. Throws WalletInsufficientFundsError if the
 * account would go negative. Must be called inside a Prisma transaction.
 */
export async function walletDebit(
  tx: Tx,
  params: {
    billingAccountId: string;
    amountPaise: number;
    reason: WalletReason;
    paymentId?: string;
    orgMembershipId?: string;
    notes?: string;
  },
): Promise<{ balanceAfter: number; ownerOrgId: string }> {
  if (params.amountPaise <= 0) {
    throw new Error(
      `walletDebit requires positive amountPaise, got ${params.amountPaise}`,
    );
  }
  // #1459 — Postgres NULL + x = NULL, so a decrement on a NULL cached balance
  // silently no-ops; INVOICE-funded accounts are created with a NULL cached
  // balance. Seeding the NULL to 0 first (the WHERE matches only the NULL row,
  // so a concurrent writer is untouched) keeps the cache a real number even
  // though the gte guard below still refuses the debit on a zero balance.
  await seedNullWalletBalance(tx, params.billingAccountId);
  // Atomic conditional decrement via the ORM (no raw SQL): updateMany only matches
  // a row whose balance is already sufficient (gte excludes NULL too), so two
  // concurrent debits can't overdraw — Postgres row-locks the matched row.
  const updated = await tx.billingAccount.updateMany({
    where: {
      id: params.billingAccountId,
      walletBalancePaise: { gte: params.amountPaise },
    },
    data: { walletBalancePaise: { decrement: params.amountPaise } },
  });
  if (updated.count === 0) {
    throw new WalletInsufficientFundsError(
      params.billingAccountId,
      params.amountPaise,
    );
  }
  const acct = await tx.billingAccount.findUniqueOrThrow({
    where: { id: params.billingAccountId },
    select: { walletBalancePaise: true, ownerOrgId: true },
  });
  const balanceAfter = readCachedBalance(params.billingAccountId, acct);
  // Every caller must post the matching Dr WALLET line, against ownerOrgId, in this same transaction.
  return { balanceAfter, ownerOrgId: acct.ownerOrgId };
}

/** A checkout wallet debit whose booking journal carries no Dr WALLET line. */
export class WalletDebitUnjournaledError extends Error {
  public readonly code = "WALLET_DEBIT_UNJOURNALED";
  constructor(public readonly paymentId: string) {
    super(
      `Wallet debit for payment ${paymentId} has no Dr WALLET line in booking:${paymentId}; refusing the checkout`,
    );
    this.name = "WalletDebitUnjournaledError";
  }
}

/**
 * The checkout's wallet debit commits only with its Dr WALLET journal line, so
 * an earnings early return rolls the cache move back instead of drifting it.
 */
export async function assertWalletDebitJournaled(
  tx: Tx,
  paymentId: string,
): Promise<void> {
  const line = await tx.ledgerEntry.findFirst({
    where: {
      direction: "DEBIT",
      account: { kind: "WALLET" },
      transaction: { idempotencyKey: `booking:${paymentId}` },
    },
    select: { id: true },
  });
  if (!line) throw new WalletDebitUnjournaledError(paymentId);
}

/**
 * Credit a wallet (top-up or refund). Same transaction semantics as debit.
 */
export async function walletCredit(
  tx: Tx,
  params: {
    billingAccountId: string;
    amountPaise: number;
    reason: WalletReason;
    paymentId?: string;
    orgMembershipId?: string;
    notes?: string;
  },
): Promise<{ balanceAfter: number; ownerOrgId: string }> {
  if (params.amountPaise <= 0) {
    throw new Error(
      `walletCredit requires positive amountPaise, got ${params.amountPaise}`,
    );
  }
  // #1459 — Postgres NULL + x = NULL, so an increment on a NULL cached balance
  // silently no-ops while the ledger CREDIT posts: permanent cache-vs-ledger
  // drift. INVOICE-funded accounts are created with a NULL cached balance, so
  // this is not hypothetical. Seed the NULL to 0 in the same transaction first.
  await seedNullWalletBalance(tx, params.billingAccountId);
  // Atomic increment via the ORM (no raw SQL). The seed above guarantees a
  // non-null operand, so increment is exact without a COALESCE. `update`
  // throws P2025 if the account is missing (a real error, like the old guard).
  const acct = await tx.billingAccount.update({
    where: { id: params.billingAccountId },
    data: { walletBalancePaise: { increment: params.amountPaise } },
    select: { walletBalancePaise: true, ownerOrgId: true },
  });
  const balanceAfter = readCachedBalance(params.billingAccountId, acct);

  // Every caller posts the matching Cr WALLET line in this same transaction.
  // ownerOrgId lets the refund cascade attribute the credit to the org even
  // when the payment itself carries no organizationId (#835 — the wallet is
  // the org's money regardless of how the payment was tagged).
  return { balanceAfter, ownerOrgId: acct.ownerOrgId };
}

/** An adjustment key replayed with a different signed amount. */
export class WalletAdjustmentKeyReusedError extends Error {
  public readonly code = "WALLET_ADJUSTMENT_KEY_REUSED";
  constructor(public readonly idempotencyKey: string) {
    super(
      `Wallet adjustment key ${idempotencyKey} was already used for a different amount`,
    );
    this.name = "WalletAdjustmentKeyReusedError";
  }
}

/**
 * An operator's signed wallet correction: the balanced journal and the cache
 * move commit in the caller's transaction. A credit is Dr PLATFORM_PROMO / Cr
 * WALLET, a debit Dr WALLET / Cr PLATFORM_FEE; a debit never overdraws.
 * Idempotent on `walletadj:<billingAccountId>:<idempotencyKey>`, so a key is scoped to one wallet.
 */
export async function adjustWallet(
  tx: Tx,
  params: {
    billingAccountId: string;
    amountPaise: number;
    idempotencyKey: string;
    description: string;
  },
): Promise<{ replayed: boolean; balanceAfter: number; ownerOrgId: string }> {
  const { billingAccountId, amountPaise } = params;
  if (!Number.isSafeInteger(amountPaise) || amountPaise === 0) {
    throw new Error(
      `adjustWallet requires a non-zero whole paise amount, got ${amountPaise}`,
    );
  }
  const { ownerOrgId } = await tx.billingAccount.findUniqueOrThrow({
    where: { id: billingAccountId },
    select: { ownerOrgId: true },
  });
  const isCredit = amountPaise > 0;
  const magnitude = Math.abs(amountPaise);
  const wallet = { kind: "WALLET" as const, organizationId: ownerOrgId };
  const idempotencyKey = `walletadj:${billingAccountId}:${params.idempotencyKey}`;
  // A key replayed with any other signed amount moves different lines: a reused key.
  const posted = await postLedgerTxn(
    tx,
    {
      idempotencyKey,
      kind: "WALLET_ADJUSTMENT",
      description: params.description,
      postings: isCredit
        ? [
            {
              account: { kind: "PLATFORM_PROMO" },
              direction: "DEBIT",
              amountPaise: magnitude,
            },
            { account: wallet, direction: "CREDIT", amountPaise: magnitude },
          ]
        : [
            { account: wallet, direction: "DEBIT", amountPaise: magnitude },
            {
              account: { kind: "PLATFORM_FEE" },
              direction: "CREDIT",
              amountPaise: magnitude,
            },
          ],
    },
    { replayConflictExpected: true },
  ).catch((err: unknown) => {
    if (err instanceof LedgerReplayConflictError) {
      throw new WalletAdjustmentKeyReusedError(params.idempotencyKey);
    }
    throw err;
  });

  if (!posted.created) {
    const acct = await tx.billingAccount.findUniqueOrThrow({
      where: { id: billingAccountId },
      select: { walletBalancePaise: true },
    });
    return {
      replayed: true,
      balanceAfter: acct.walletBalancePaise ?? 0,
      ownerOrgId,
    };
  }

  await seedNullWalletBalance(tx, billingAccountId);
  const moved = await tx.billingAccount.updateMany({
    where: isCredit
      ? { id: billingAccountId }
      : { id: billingAccountId, walletBalancePaise: { gte: magnitude } },
    data: {
      walletBalancePaise: isCredit
        ? { increment: magnitude }
        : { decrement: magnitude },
    },
  });
  if (moved.count === 0) {
    throw new WalletInsufficientFundsError(billingAccountId, magnitude);
  }
  const acct = await tx.billingAccount.findUniqueOrThrow({
    where: { id: billingAccountId },
    select: { walletBalancePaise: true },
  });
  return {
    replayed: false,
    balanceAfter: readCachedBalance(billingAccountId, acct),
    ownerOrgId,
  };
}

/**
 * Initiate a top-up: a PENDING WalletTopUp keyed by its unique
 * clientIdempotencyKey, so a second POST with the same key fails fast. The
 * creating request holds the mint claim; the amount is stored up front so
 * confirmTopUp can assert the webhook amount matches what was authorized.
 */
export async function initiateTopUp(
  db: Tx | typeof prisma,
  params: {
    billingAccountId: string;
    amountPaise: number;
    clientIdempotencyKey: string;
    orderMintClaimId: string;
    notes?: string;
  },
): Promise<void> {
  await db.walletTopUp.create({
    data: {
      billingAccountId: params.billingAccountId,
      amountPaise: params.amountPaise,
      clientIdempotencyKey: params.clientIdempotencyKey,
      orderMintClaimId: params.orderMintClaimId,
      orderMintClaimedAt: new Date(),
      status: "PENDING",
      notes: params.notes ?? "Top-up initiated; awaiting webhook",
    },
  });
}

/** Why a late capture on an abandoned top-up goes back to the card instead of the wallet. */
export type LateTopUpRefundReason = "WALLET_FROZEN" | "ACCOUNT_CLOSED";

async function lateTopUpRefundReason(
  db: PrismaLike,
  billingAccountId: string,
  ownerOrgId: string,
): Promise<LateTopUpRefundReason | null> {
  // Loaded lazily, like the refund below: importing the wallet helpers loads no database or gateway client.
  const { isWalletFrozen } = await import("@/lib/payments/wallet-freeze");
  if (await isWalletFrozen(db, billingAccountId)) return "WALLET_FROZEN";
  const org = await db.organization.findUnique({
    where: { id: ownerOrgId },
    select: { status: true, deletedAt: true },
  });
  return !org || org.status === "DEACTIVATED" || org.deletedAt
    ? "ACCOUNT_CLOSED"
    : null;
}

interface TopUpCapture {
  clientIdempotencyKey: string;
  gatewayPaymentId: string;
  amountPaise: number;
}

// The ledger key dedupes the posting but not the amount, so a delivery that
// names another figure is refused before anything is credited or refunded.
function assertAuthorizedAmount(
  params: TopUpCapture,
  authorizedPaise: number,
): void {
  if (params.amountPaise !== authorizedPaise) {
    throw new Error(
      `Top-up amount mismatch for order ${params.clientIdempotencyKey}: ` +
        `confirm=${params.amountPaise} paise vs authorized=${authorizedPaise} paise`,
    );
  }
}

/** What the gateway already refunded of a late capture, booked with its credit. */
interface LateCapture {
  refundReason: LateTopUpRefundReason | null;
  refunds: { refundId: string; amountPaise: number }[];
}

/**
 * Claims a top-up, settles the org's open shortfall and credits the wallet with
 * the rest, in one transaction. `late` claims an abandoned (FAILED) one and books
 * the refunds its capture already got. Null when the top-up is not there to claim.
 */
async function settleTopUp(
  prisma: Db,
  params: TopUpCapture,
  late: LateCapture | null,
): Promise<{
  confirmed: true;
  balanceAfter: number;
  receivableSettledPaise: number;
} | null> {
  return prisma.$transaction(async (tx) => {
    // Exactly one racing delivery sees count === 1 and credits the wallet.
    const claim = await tx.walletTopUp.updateMany({
      where: {
        clientIdempotencyKey: params.clientIdempotencyKey,
        status: late ? "FAILED" : "PENDING",
      },
      data: {
        status: "CONFIRMED",
        gatewayPaymentId: params.gatewayPaymentId,
        confirmedAt: new Date(),
      },
    });
    if (claim.count === 0) return null;

    const topUp = await tx.walletTopUp.findUniqueOrThrow({
      where: { clientIdempotencyKey: params.clientIdempotencyKey },
      select: {
        id: true,
        billingAccountId: true,
        amountPaise: true,
        notes: true,
      },
    });
    assertAuthorizedAmount(params, topUp.amountPaise);
    // A no-op write row-locks the account, so concurrent top-ups settle the receivable one at a time.
    const { ownerOrgId } = await tx.billingAccount.update({
      where: { id: topUp.billingAccountId },
      data: { walletBalancePaise: { increment: 0 } },
      select: { ownerOrgId: true },
    });
    if (late?.refundReason) {
      await tx.walletTopUp.update({
        where: { id: topUp.id },
        data: {
          notes: `${topUp.notes ?? ""}; late capture refunded to the card: ${late.refundReason}`,
        },
      });
    } else if (late) {
      // The wallet can freeze, or the organisation close, between the check and this lock.
      const reason = await lateTopUpRefundReason(
        tx,
        topUp.billingAccountId,
        ownerOrgId,
      );
      if (reason) {
        throw new Error(
          `Late top-up ${params.clientIdempotencyKey} was not credited: ${reason}`,
        );
      }
    }
    const receivableSettledPaise = Math.min(
      topUp.amountPaise,
      await openShortfallReceivablePaise(tx, ownerOrgId),
    );
    const walletPaise = topUp.amountPaise - receivableSettledPaise;
    const credits: Posting[] = [
      {
        account: { kind: "ORG_RECEIVABLE", organizationId: ownerOrgId },
        direction: "CREDIT",
        amountPaise: receivableSettledPaise,
      },
      {
        account: { kind: "WALLET", organizationId: ownerOrgId },
        direction: "CREDIT",
        amountPaise: walletPaise,
      },
    ];
    await postLedgerTxn(tx, {
      idempotencyKey: `topup:${params.clientIdempotencyKey}`,
      kind: "TOPUP",
      postings: [
        {
          account: gatewayCashAccount(),
          direction: "DEBIT",
          amountPaise: topUp.amountPaise,
        },
        ...credits.filter((c) => c.amountPaise > 0),
      ],
    });
    if (walletPaise > 0) {
      await walletCredit(tx, {
        billingAccountId: topUp.billingAccountId,
        amountPaise: walletPaise,
        reason: "TOPUP",
        notes: `Top-up confirmed via webhook; order=${params.clientIdempotencyKey}`,
      });
    }
    if (late && late.refunds.length > 0) {
      const { bookTopUpRefund } =
        await import("@/lib/payments/operations/wallet-refund");
      for (const { refundId, amountPaise } of late.refunds) {
        await bookTopUpRefund(tx, {
          topUp: {
            billingAccountId: topUp.billingAccountId,
            amountPaise: topUp.amountPaise,
            clientIdempotencyKey: params.clientIdempotencyKey,
          },
          refundId,
          amountPaise,
        });
      }
    }
    const { walletBalancePaise } = await tx.billingAccount.findUniqueOrThrow({
      where: { id: topUp.billingAccountId },
      select: { walletBalancePaise: true },
    });
    return {
      confirmed: true as const,
      balanceAfter: walletBalancePaise ?? 0,
      receivableSettledPaise,
    };
  });
}

/**
 * Confirm a top-up from a webhook. Idempotent: if the same clientIdempotencyKey
 * is confirmed twice, the second call is a no-op. A FAILED (abandoned) row's
 * order can still capture; it is credited like a PENDING one, or refunded to
 * the card when the wallet is frozen or the organisation closed. It stays FAILED
 * until the gateway has refunded all of it, so the orphaned-captures sweep retries.
 */
export async function confirmTopUp(
  // #780 — must be the extended client; bare PrismaClient re-introduces bigint
  // money types and its tx callback type blows the structural-compare limit.
  prisma: Db,
  params: TopUpCapture,
): Promise<{
  confirmed: boolean;
  balanceAfter?: number;
  receivableSettledPaise?: number;
  /** Set when a late capture goes back to the card; `refundIssued` once the gateway holds the refund. */
  lateCaptureRefund?: { reason: LateTopUpRefundReason; refundIssued: boolean };
}> {
  // #785 — record the gateway capture OUTSIDE the tx below so it survives a
  // ledger-post rollback. The whole confirm body is one $transaction, so a
  // walletCredit/postLedgerTxn failure reverts the CONFIRMED claim back to
  // PENDING; without this the abandoned-cleanup cron reaps the row and the
  // captured money's only trace is lost. capturedAt + gatewayPaymentId persist
  // so the cleanup skips it and sweep-orphaned-topup-captures can re-credit it.
  await prisma.walletTopUp.updateMany({
    where: {
      clientIdempotencyKey: params.clientIdempotencyKey,
      capturedAt: null,
    },
    data: {
      capturedAt: new Date(),
      gatewayPaymentId: params.gatewayPaymentId,
    },
  });

  const credited = await settleTopUp(prisma, params, null);
  if (credited) return credited;

  const topUp = await prisma.walletTopUp.findUnique({
    where: { clientIdempotencyKey: params.clientIdempotencyKey },
    select: {
      id: true,
      status: true,
      amountPaise: true,
      billingAccountId: true,
      billingAccount: {
        select: { ownerOrgId: true, walletBalancePaise: true },
      },
    },
  });
  if (!topUp) {
    throw new Error(
      `No WalletTopUp for clientIdempotencyKey=${params.clientIdempotencyKey}`,
    );
  }
  const unchanged = {
    confirmed: false,
    balanceAfter: topUp.billingAccount.walletBalancePaise ?? 0,
  };
  // Already confirmed by a prior delivery.
  if (topUp.status !== "FAILED") return unchanged;
  assertAuthorizedAmount(params, topUp.amountPaise);

  const reason = await lateTopUpRefundReason(
    prisma,
    topUp.billingAccountId,
    topUp.billingAccount.ownerOrgId,
  );
  const { returnLateCapture } =
    await import("@/lib/payments/operations/wallet-refund");
  let back: Awaited<ReturnType<typeof returnLateCapture>>;
  try {
    back = await returnLateCapture(
      {
        id: topUp.id,
        billingAccountId: topUp.billingAccountId,
        amountPaise: topUp.amountPaise,
        clientIdempotencyKey: params.clientIdempotencyKey,
        gatewayPaymentId: params.gatewayPaymentId,
      },
      reason && `Late top-up capture: ${reason}`,
    );
  } catch (error) {
    // With a refund owed, the row stays FAILED and the sweep sends it again.
    if (!reason) throw error;
    return {
      ...unchanged,
      lateCaptureRefund: { reason, refundIssued: false },
    };
  }
  const lateCaptureRefund = reason
    ? { lateCaptureRefund: { reason, refundIssued: true } }
    : {};
  // A refund still in flight is waited for, even once the wallet could take the money: it may yet return it all.
  if (back.pending || (reason && !back.returned))
    return { ...unchanged, ...lateCaptureRefund };
  const settled = await settleTopUp(prisma, params, {
    refundReason: reason,
    refunds: back.refunds,
  });
  return { ...(settled ?? unchanged), ...lateCaptureRefund };
}

/**
 * Key prefixes of the ORG_RECEIVABLE shortfalls a top-up settles, and of the top-ups and late overage recarves that settled them.
 * `clawback:` stays off: a payout clawback is recovered from the host's next payout, never a funder's top-up.
 */
const TOPUP_SETTLED_RECEIVABLE_KEYS = [
  "overage-restore:",
  "overage-recarve:",
  TOPUP_REFUND_SHORTFALL_KEY_PREFIX,
  "chargeback:",
  "topup:",
];

/** The org's open shortfall receivable; invoice accruals stay with the invoices that collect them. */
export async function openShortfallReceivablePaise(
  tx: Tx,
  organizationId: string,
): Promise<number> {
  const rows = await tx.ledgerEntry.findMany({
    where: {
      account: { kind: "ORG_RECEIVABLE", organizationId },
      transaction: {
        OR: TOPUP_SETTLED_RECEIVABLE_KEYS.map((prefix) => ({
          idempotencyKey: { startsWith: prefix },
        })),
      },
    },
    select: { direction: true, amountPaise: true },
  });
  return Math.max(0, -signedDeltaPaise(rows));
}

/** Member overage states that can still restore a base onto a wallet parent, or carve it back out. */
const WALLET_RESTORABLE_OVERAGE_STATUSES = ["PENDING", "FAILED"] as const;

/**
 * Refuses moving an account off WALLET while the wallet still owes a shortfall
 * or a member overage could still restore onto it: no top-up could settle either afterwards.
 */
export async function assertWalletFundingSwitchable(
  tx: Tx,
  billingAccountId: string,
): Promise<void> {
  // A no-op write row-locks the account, as confirmTopUp does, before the reads below.
  const { ownerOrgId } = await tx.billingAccount.update({
    where: { id: billingAccountId },
    data: { walletBalancePaise: { increment: 0 } },
    select: { ownerOrgId: true },
  });
  if ((await openShortfallReceivablePaise(tx, ownerOrgId)) > 0) {
    throw new OpsRefusal(
      "WALLET_SHORTFALL_OPEN",
      "Cannot switch funding source while the organization owes a wallet shortfall. Settle it with a top-up first.",
    );
  }
  const unsettled = await tx.overageEvent.count({
    where: {
      overageBehavior: "CHARGE_MEMBER",
      chargeStatus: { in: [...WALLET_RESTORABLE_OVERAGE_STATUSES] },
      payment: {
        parentPayment: {
          billingAccountId,
          legs: { some: { source: "WALLET" } },
        },
      },
    },
  });
  if (unsettled > 0) {
    throw new OpsRefusal(
      "WALLET_OVERAGE_UNSETTLED",
      `Cannot switch funding source while ${unsettled} member overage charge(s) on wallet-funded bookings are unpaid. Wait until they are paid or reversed.`,
    );
  }
}

/**
 * Attach a running balance to one page of wallet-ledger rows.
 *
 * The client's ledger table has always had a "Balance" column, but no endpoint
 * ever produced the field it reads. Because the client validates the payload
 * with a required `z.number()`, the miss did not degrade to "₹NaN" — it threw,
 * so the whole Wallet tab sat on its loading state forever for any org that had
 * ever moved money. Computing it here is what makes the column real.
 *
 * `rows` must be newest-first, and `balanceAfterNewestRow` is the account
 * balance immediately after the first row in `rows` — which for a paginated
 * view is the whole-journal balance minus every delta newer than this page.
 * Walking backwards from there is what makes page 2 agree with page 1.
 *
 * Derived from the journal rather than `BillingAccount.walletBalancePaise`: that
 * column is a cache the reconciler checks against exactly this sum, so
 * anchoring on it would let a drift hide instead of showing up as a ledger
 * whose oldest row does not land where it should.
 */
export function withRunningBalance<T extends { deltaPaise: number }>(
  rows: readonly T[],
  balanceAfterNewestRow: number,
): (T & { balanceAfter: number })[] {
  let running = balanceAfterNewestRow;
  return rows.map((row) => {
    const balanceAfter = running;
    running -= row.deltaPaise;
    return { ...row, balanceAfter };
  });
}

/** Signed paise total for ledger rows: CREDIT adds, DEBIT subtracts.
 *  Asserts the safe-integer range like `sumPaise` — an unguarded BigInt sum
 *  silently loses precision past 2^53 instead of failing loudly. */
export function signedDeltaPaise(
  rows: readonly { direction: string; amountPaise: bigint | number }[],
): number {
  let total = 0;
  for (const r of rows) {
    const amount =
      typeof r.amountPaise === "bigint" ? Number(r.amountPaise) : r.amountPaise;
    if (!Number.isSafeInteger(amount)) {
      throw new Error(
        `signedDeltaPaise: amount ${r.amountPaise} exceeds the safe integer range`,
      );
    }
    total += r.direction === "CREDIT" ? amount : -amount;
    // Validate the RUNNING total too: a later debit can bring an imprecise
    // sum back into range after precision was already lost mid-accumulation.
    if (!Number.isSafeInteger(total)) {
      throw new Error(
        `signedDeltaPaise: intermediate total ${total} exceeds the safe integer range`,
      );
    }
  }
  return total;
}

/** What every org-facing wallet reader selects per journal line; descriptions are internal and stay out. */
export const walletLedgerLineSelect = {
  id: true,
  direction: true,
  amountPaise: true,
  createdAt: true,
  transaction: {
    select: { kind: true, idempotencyKey: true, paymentId: true },
  },
} as const satisfies Prisma.LedgerEntrySelect;

/** A selected wallet line as the extended client returns it, with amountPaise mapped to number. */
export type WalletLedgerLine = Omit<
  Prisma.LedgerEntryGetPayload<{ select: typeof walletLedgerLineSelect }>,
  "amountPaise"
> & { amountPaise: number };

type WalletLineReason = ReturnType<typeof walletEntryReason>;

/** One wallet line as the org's Wallet tab shows it: a signed amount and why it moved. */
export function walletLedgerRow(line: WalletLedgerLine): {
  id: string;
  deltaPaise: number;
  reason: WalletLineReason;
  paymentId: string | null;
  createdAt: Date;
} {
  return {
    id: line.id,
    deltaPaise:
      line.direction === "CREDIT" ? line.amountPaise : -line.amountPaise,
    reason: walletEntryReason(line),
    paymentId: line.transaction.paymentId,
    createdAt: line.createdAt,
  };
}

/** Wallet lines grouped by the same reason the Wallet tab shows, each with its count and signed total. */
export function walletActivityByReason(
  lines: readonly WalletLedgerLine[],
): Array<{
  reason: WalletLineReason;
  count: number;
  deltaPaise: number;
}> {
  const byReason = new Map<
    WalletLineReason,
    { count: number; deltaPaise: number }
  >();
  for (const line of lines) {
    const { reason, deltaPaise } = walletLedgerRow(line);
    const cur = byReason.get(reason) ?? { count: 0, deltaPaise: 0 };
    cur.count += 1;
    cur.deltaPaise += deltaPaise;
    byReason.set(reason, cur);
  }
  return Array.from(byReason, ([reason, v]) => ({ reason, ...v }));
}
