import type { PrismaLike } from "@/lib/prisma";
import { gatewayCashAccount } from "@/lib/payments/ledger/gateway-account";
import {
  LedgerReplayConflictError,
  postLedgerTxn,
  type Posting,
} from "@/lib/payments/ledger/post";
import { sumPaise } from "@/lib/payments/utils/money";

/** One fee journal per capture: the capture webhook and the settlement job share this key. */
export const gatewayFeeKey = (gatewayPaymentId: string): string =>
  `gatewayfee:${gatewayPaymentId}`;

/**
 * Dr GATEWAY_FEE (fee − tax) / Dr GST_INPUT_CREDIT (tax) / Cr GATEWAY_CLEARING (fee).
 * `feePaise` is the gateway's fee including GST; `taxPaise` is the GST part.
 * The first booking for a capture stands: a later writer with other figures posts
 * nothing and gets the booked fee total back, which the settlement job compares
 * with the report to mark FEE_MISMATCH.
 */
export async function postGatewayFee(
  db: PrismaLike,
  input: { gatewayPaymentId: string; feePaise: number; taxPaise: number },
): Promise<{ created: boolean; bookedFeePaise: number | null }> {
  const { gatewayPaymentId, feePaise } = input;
  if (!Number.isSafeInteger(feePaise) || feePaise <= 0) {
    return { created: false, bookedFeePaise: null };
  }
  const idempotencyKey = gatewayFeeKey(gatewayPaymentId);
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
    account: gatewayCashAccount(),
    direction: "CREDIT",
    amountPaise: feePaise,
  });
  try {
    const { created } = await postLedgerTxn(
      db,
      {
        idempotencyKey,
        kind: "GATEWAY_FEE",
        description: `Gateway fee on ${gatewayPaymentId}`,
        postings,
      },
      { replayConflictExpected: true },
    );
    return { created, bookedFeePaise: feePaise };
  } catch (err) {
    // A concurrent writer booked this capture's fee first, with other figures; its booking stands.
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
