import type { PrismaLike } from "@/lib/prisma";
import {
  LedgerReplayConflictError,
  postLedgerTxn,
  type Posting,
} from "@/lib/payments/ledger/post";

/**
 * RazorpayX's fee and GST on one payout, in paise. RazorpayX deducts both from
 * the account balance on top of the payout amount and reports them once the
 * payout is processing. `feePaise` includes `taxPaise`.
 */
export interface PayoutFee {
  feePaise: number;
  taxPaise: number;
}

/** One fee journal per RazorpayX payout: the webhook and every status read share this key. */
export const payoutFeeKey = (gatewayPayoutId: string): string =>
  `payoutfee:${gatewayPayoutId}`;

/** The fee journal's mirror when RazorpayX credits the payout back, fee and tax included. */
export const payoutFeeReversalKey = (gatewayPayoutId: string): string =>
  `payoutfee-reversal:${gatewayPayoutId}`;

/** The fee as RazorpayX reports it, or null when it reports none or a value that is not whole paise. */
export function parsePayoutFee(fees: unknown, tax: unknown): PayoutFee | null {
  if (!Number.isSafeInteger(fees) || (fees as number) <= 0) return null;
  const feePaise = fees as number;
  const taxPaise = Number.isSafeInteger(tax) ? (tax as number) : 0;
  return { feePaise, taxPaise: Math.min(Math.max(0, taxPaise), feePaise) };
}

function feePostings({ feePaise, taxPaise }: PayoutFee): Posting[] {
  const postings: Posting[] = [];
  if (feePaise - taxPaise > 0) {
    postings.push({
      account: { kind: "GATEWAY_FEE" },
      direction: "DEBIT",
      amountPaise: feePaise - taxPaise,
    });
  }
  if (taxPaise > 0) {
    postings.push({
      account: { kind: "GST_INPUT_CREDIT" },
      direction: "DEBIT",
      amountPaise: taxPaise,
    });
  }
  postings.push({
    account: { kind: "CASH" },
    direction: "CREDIT",
    amountPaise: feePaise,
  });
  return postings;
}

/** Posts once under `idempotencyKey`; a concurrent or earlier booking with other figures stands. */
async function postOnce(
  db: PrismaLike,
  idempotencyKey: string,
  description: string,
  postings: Posting[],
): Promise<boolean> {
  try {
    const { created } = await postLedgerTxn(
      db,
      { idempotencyKey, kind: "GATEWAY_FEE", description, postings },
      { replayConflictExpected: true },
    );
    return created;
  } catch (err) {
    if (
      err instanceof LedgerReplayConflictError &&
      err.idempotencyKey === idempotencyKey
    ) {
      return false;
    }
    throw err;
  }
}

/**
 * Books RazorpayX's fee on a payout from its answer: Dr GATEWAY_FEE (fee − tax) /
 * Dr GST_INPUT_CREDIT (tax) / Cr CASH (fee) once the payout is processed, and the
 * mirror once it is reversed, because a reversal credits the fee and tax back.
 * Any other status, or an answer with no fee, books nothing. The first booking
 * for a payout stands, so a redelivery or a later read posts nothing.
 */
export async function bookPayoutFee(
  db: PrismaLike,
  gatewayPayoutId: string,
  status: string | null | undefined,
  fee: PayoutFee | null | undefined,
): Promise<void> {
  const answer = status?.toLowerCase();
  if (answer !== "processed" && answer !== "reversed") return;
  if (fee) {
    await postOnce(
      db,
      payoutFeeKey(gatewayPayoutId),
      `RazorpayX fee on payout ${gatewayPayoutId}`,
      feePostings(fee),
    );
  }
  if (answer !== "reversed") return;
  // The reversal mirrors what was booked, whatever this answer carries.
  const booked = await db.ledgerTransaction.findUnique({
    where: { idempotencyKey: payoutFeeKey(gatewayPayoutId) },
    select: {
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: { select: { kind: true } },
        },
      },
    },
  });
  if (!booked || booked.entries.length === 0) return;
  await postOnce(
    db,
    payoutFeeReversalKey(gatewayPayoutId),
    `RazorpayX fee returned with reversed payout ${gatewayPayoutId}`,
    booked.entries.map((e): Posting => ({
      account: { kind: e.account.kind },
      direction: e.direction === "DEBIT" ? "CREDIT" : "DEBIT",
      amountPaise: Number(e.amountPaise),
    })),
  );
}
