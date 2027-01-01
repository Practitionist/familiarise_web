import type { PrismaLike } from "@/lib/prisma";
import { gatewayCashAccount } from "@/lib/payments/ledger/gateway-account";
import {
  LedgerReplayConflictError,
  postLedgerTxn,
  type AccountRef,
  type Posting,
} from "@/lib/payments/ledger/post";
import { sumPaise } from "@/lib/payments/utils/money";

/** One fee journal per capture: the capture webhook and the settlement job share this key. */
export const gatewayFeeKey = (gatewayPaymentId: string): string =>
  `gatewayfee:${gatewayPaymentId}`;

/** The fee on a capture, out of GATEWAY_CLEARING; the settlement job compares the booked total with the report to mark FEE_MISMATCH. */
export function postGatewayFee(
  db: PrismaLike,
  input: { gatewayPaymentId: string; feePaise: number; taxPaise: number },
): Promise<BookedFee> {
  const { gatewayPaymentId, feePaise, taxPaise } = input;
  return postRazorpayFee(db, {
    idempotencyKey: gatewayFeeKey(gatewayPaymentId),
    description: `Gateway fee on ${gatewayPaymentId}`,
    paidFrom: gatewayCashAccount(),
    feePaise,
    taxPaise,
  });
}

type BookedFee = { created: boolean; bookedFeePaise: number | null };

/**
 * Dr GATEWAY_FEE (fee − tax) / Dr GST_INPUT_CREDIT (tax) / Cr the account Razorpay takes it from (fee).
 * `feePaise` is the fee including GST; `taxPaise` is the GST part. The first booking under a key stands:
 * a later writer with other figures posts nothing and gets the booked fee total back.
 */
export async function postRazorpayFee(
  db: PrismaLike,
  input: {
    idempotencyKey: string;
    description: string;
    paidFrom: AccountRef;
    payoutId?: string;
    feePaise: number;
    taxPaise: number;
  },
): Promise<BookedFee> {
  const { idempotencyKey, feePaise } = input;
  if (!Number.isSafeInteger(feePaise) || feePaise <= 0) {
    return { created: false, bookedFeePaise: null };
  }
  const booked = await db.ledgerTransaction.findUnique({
    where: { idempotencyKey },
    select: { entries: { select: { direction: true, amountPaise: true } } },
  });
  if (booked) {
    return {
      created: false,
      bookedFeePaise: booked.entries
        .filter((e) => e.direction === "DEBIT")
        .reduce((sum, e) => sum + sumPaise(e.amountPaise), 0),
    };
  }
  const taxPaise = Math.min(Math.max(0, input.taxPaise), feePaise);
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
    account: input.paidFrom,
    direction: "CREDIT",
    amountPaise: feePaise,
  });
  try {
    const { created } = await postLedgerTxn(
      db,
      {
        idempotencyKey,
        kind: "GATEWAY_FEE",
        description: input.description,
        payoutId: input.payoutId,
        postings,
      },
      { replayConflictExpected: true },
    );
    return { created, bookedFeePaise: feePaise };
  } catch (err) {
    // A concurrent writer booked this fee first, with other figures; its booking stands.
    if (
      err instanceof LedgerReplayConflictError &&
      err.idempotencyKey === idempotencyKey
    ) {
      return {
        created: false,
        bookedFeePaise: err.stored.lines
          .filter((l) => l.direction === "DEBIT")
          .reduce((sum, l) => sum + l.amountPaise, 0),
      };
    }
    throw err;
  }
}
