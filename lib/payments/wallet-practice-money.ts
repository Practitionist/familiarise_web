/**
 * Wallet money from before the go-live moment. It was topped up on test keys, so a booking it paid for would send
 * real money to an expert: nothing spends it, and staff take it out with a wallet adjustment.
 */
import type { PrismaLike } from "@/lib/prisma";
import { readGoLive } from "@/lib/payments/go-live";
import { sumPaise } from "@/lib/payments/utils/money";

/**
 * What is left of the organisation's practice money: its WALLET journal at the moment, then only what still moves
 * that money, which is the refund of a practice booking and an administrator's debit. 0 while no moment is set.
 */
export async function practiceWalletPaise(
  db: Pick<PrismaLike, "$queryRaw">,
  organizationId: string,
): Promise<number> {
  const goLive = readGoLive();
  if (goLive.state !== "set") return 0;
  const [row] = await db.$queryRaw<Array<{ paise: bigint }>>`
    SELECT COALESCE(SUM(CASE WHEN le."direction" = 'CREDIT' THEN le."amountPaise"
                             ELSE -le."amountPaise" END), 0)::bigint AS "paise"
    FROM "LedgerEntry" le
    JOIN "LedgerAccount" la     ON la."id" = le."accountId"
    JOIN "LedgerTransaction" lt ON lt."id" = le."transactionId"
    LEFT JOIN "Payment" p       ON p."id" = lt."paymentId"
    WHERE la."kind" = 'WALLET'
      AND la."organizationId" = ${organizationId}::uuid
      AND (le."createdAt" < ${goLive.at}::timestamptz
           OR (lt."kind" = 'WALLET_ADJUSTMENT' AND le."direction" = 'DEBIT')
           OR COALESCE(p."capturedAt", p."createdAt") < ${goLive.at}::timestamptz)`;
  return Math.max(0, sumPaise(row?.paise ?? null));
}
