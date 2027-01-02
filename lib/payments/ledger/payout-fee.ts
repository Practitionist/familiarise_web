import { Prisma, PayoutStatus } from "@prisma/client";
import { isUniqueViolation } from "@/lib/db/pg-errors";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { postRazorpayFee } from "@/lib/payments/ledger/gateway-fee";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import { sumPaise } from "@/lib/payments/utils/money";
import prisma, { type Tx } from "@/lib/prisma";

/** One fee journal per payout: the payout webhook and the status job share this key. */
const payoutFeeKey = (gatewayPayoutId: string): string =>
  `payoutfee:${gatewayPayoutId}`;

/** What RazorpayX says a payout cost: `feePaise` includes the GST, `taxPaise` is that part. */
export type PayoutFee = { feePaise: number; taxPaise: number };

/** The fee in RazorpayX's words; undefined while it names none. */
export function payoutFeeOf(body: {
  fees?: unknown;
  tax?: unknown;
}): PayoutFee | undefined {
  const { fees, tax } = body;
  if (typeof fees !== "number" || !Number.isSafeInteger(fees)) return undefined;
  const taxPaise =
    typeof tax === "number" && Number.isSafeInteger(tax) ? tax : 0;
  return { feePaise: fees, taxPaise };
}

/**
 * Books RazorpayX's fee on a completed payout of either rail, out of CASH like the payout itself. The status read is
 * Serializable with the journal, so a reversal that commits meanwhile either returns this fee or leaves none booked.
 */
export async function bookPayoutFee(
  gatewayPayoutId: string,
  fee: PayoutFee | undefined,
): Promise<void> {
  if (!fee || fee.feePaise <= 0) return;
  try {
    await withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          const completed = { status: PayoutStatus.COMPLETED };
          const payout =
            (await tx.organizationPayout.findFirst({
              where: { gatewayPayoutId, ...completed },
              select: { id: true },
            })) ??
            (await tx.expertPayout.findFirst({
              where: { providerPayoutId: gatewayPayoutId, ...completed },
              select: { id: true },
            }));
          if (!payout) return;
          await postRazorpayFee(tx, {
            idempotencyKey: payoutFeeKey(gatewayPayoutId),
            description: `RazorpayX fee on ${gatewayPayoutId}`,
            payoutId: payout.id,
            paidFrom: { kind: "CASH" },
            ...fee,
          });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  } catch (err) {
    // Another reader of the same payout booked its fee first.
    if (!isUniqueViolation(err)) throw err;
  }
}

/** RazorpayX credits a returned payout back with its fee, so the booked fee is reversed in the payout's own reversal. */
export async function returnPayoutFee(
  tx: Tx,
  payout: { id: string; gatewayPayoutId: string | null },
): Promise<void> {
  if (!payout.gatewayPayoutId) return;
  const idempotencyKey = payoutFeeKey(payout.gatewayPayoutId);
  const booked = await tx.ledgerTransaction.findUnique({
    where: { idempotencyKey },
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
  if (!booked) return;
  await postLedgerTxn(tx, {
    idempotencyKey: `${idempotencyKey}:returned`,
    kind: "GATEWAY_FEE",
    description: `RazorpayX fee on ${payout.gatewayPayoutId}, returned with the payout`,
    payoutId: payout.id,
    postings: booked.entries.map((e) => ({
      account: { kind: e.account.kind },
      direction: e.direction === "DEBIT" ? "CREDIT" : "DEBIT",
      amountPaise: sumPaise(e.amountPaise),
    })),
  });
}
