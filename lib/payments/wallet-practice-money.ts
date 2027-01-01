/**
 * Wallet money from before the go-live moment. It was topped up on test keys, so a booking it paid for would send
 * real money to an expert: nothing spends it, and staff take it out with a wallet adjustment.
 */
import { z } from "zod";
import type { PrismaLike } from "@/lib/prisma";
import { readGoLive } from "@/lib/payments/go-live";
import { sumPaise } from "@/lib/payments/utils/money";

/** What a wallet movement after the moment does to the reserve; a booking or a real top-up does nothing. */
const movementSchema = z.object({
  kind: z.enum(["BEFORE", "PRACTICE_IN", "ADJUSTMENT", "TAKEN"]),
  /** The signed change, in paise. */
  netPaise: z.bigint(),
  /** The wallet's journal balance right after it. */
  balancePaise: z.bigint(),
});

export interface WalletReserve {
  /** What is left of the practice money. */
  practicePaise: number;
  /** Credit staff granted after the moment, not yet taken back; it is real, and never top-up money. */
  grantedPaise: number;
}

/**
 * The one reading of what practice money a wallet still has: its WALLET journal is replayed in order, and what is left
 * never goes below zero.
 *
 * - All of the balance at the moment is practice money.
 * - Added later: the refund of a practice booking or of an invoice from before the moment, and a top-up opened
 *   before it.
 * - An administrator's debit takes practice money first; the rest of it is real money and carries nothing forward.
 * - A refund or a lost dispute of a top-up leaves no more practice money than the wallet still holds.
 * - No booking takes any, because the debit guard refuses to spend it.
 *
 * Where the journal cannot tell, it holds too much rather than too little. Null while no moment is set.
 */
export async function readWalletReserve(
  db: Pick<PrismaLike, "$queryRaw">,
  organizationId: string,
): Promise<WalletReserve | null> {
  const goLive = readGoLive();
  if (goLive.state !== "set") return null;
  const reserve: WalletReserve = { practicePaise: 0, grantedPaise: 0 };
  const at = goLive.at;
  const rows = await db.$queryRaw<unknown[]>`
    WITH moved AS (
      SELECT lt."id", lt."kind"::text AS "txn", lt."paymentId", lt."invoiceId", lt."idempotencyKey",
             MIN(le."createdAt") AS "at",
             SUM(CASE WHEN le."direction" = 'CREDIT' THEN le."amountPaise"
                      ELSE -le."amountPaise" END)::bigint AS "net"
      FROM "LedgerEntry" le
      JOIN "LedgerAccount" la     ON la."id" = le."accountId"
      JOIN "LedgerTransaction" lt ON lt."id" = le."transactionId"
      WHERE la."kind" = 'WALLET'
        AND la."organizationId" = ${organizationId}::uuid
      GROUP BY lt."id"
    ), read AS (
      SELECT m."id", m."at", m."net",
             SUM(m."net") OVER (ORDER BY m."at", m."id")::bigint AS "balance",
             CASE
               WHEN m."at" < ${at}::timestamptz THEN 'BEFORE'
               WHEN m."txn" = 'WALLET_ADJUSTMENT' THEN 'ADJUSTMENT'
               WHEN m."net" > 0
                AND (COALESCE(p."capturedAt", p."createdAt") < ${at}::timestamptz
                     OR i."createdAt" < ${at}::timestamptz
                     OR t."createdAt" < ${at}::timestamptz) THEN 'PRACTICE_IN'
               WHEN m."net" < 0 AND m."txn" IN ('TOPUP_REFUND', 'REFUND') THEN 'TAKEN'
             END AS "kind"
      FROM moved m
      LEFT JOIN "Payment" p     ON p."id" = m."paymentId"
      LEFT JOIN "OrganizationInvoice" i ON i."id" = m."invoiceId"
      LEFT JOIN "WalletTopUp" t ON m."txn" = 'TOPUP'
                               AND t."clientIdempotencyKey" = substr(m."idempotencyKey", length('topup:') + 1)
    )
    SELECT "kind", "net" AS "netPaise", "balance" AS "balancePaise"
    FROM read
    WHERE "kind" IS NOT NULL
    ORDER BY "at", "id"`;
  for (const row of rows) {
    const move = movementSchema.parse(row);
    const net = sumPaise(move.netPaise);
    const held = Math.max(0, sumPaise(move.balancePaise));
    switch (move.kind) {
      case "BEFORE":
        reserve.practicePaise = held;
        break;
      case "PRACTICE_IN":
        reserve.practicePaise += net;
        break;
      case "ADJUSTMENT":
        if (net > 0) reserve.grantedPaise += net;
        else {
          const practice = Math.min(-net, reserve.practicePaise);
          reserve.practicePaise -= practice;
          reserve.grantedPaise = Math.max(
            0,
            reserve.grantedPaise - (-net - practice),
          );
        }
        break;
      case "TAKEN":
        reserve.practicePaise = Math.min(reserve.practicePaise, held);
        break;
    }
  }
  return reserve;
}

/** The practice money of {@link readWalletReserve}, for the debit guard and the wallet page. */
export async function practiceWalletPaise(
  db: Pick<PrismaLike, "$queryRaw">,
  organizationId: string,
): Promise<number> {
  return (await readWalletReserve(db, organizationId))?.practicePaise ?? 0;
}
