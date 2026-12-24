/**
 * The send gate's read of refunds left to a person, for a payout claimed before the item was written: its earnings
 * are batched, so the item's own hold never took them.
 */
import { topUpStatuses } from "@/lib/backoffice/needs-human";
import { holdsOfUnansweredShares } from "@/lib/backoffice/unrecorded-share";
import type { PrismaLike, Tx } from "@/lib/prisma";
import { openCreditItemsOn } from "@/lib/payments/operations/partial-credit";

type Rail = "consultant" | "org";

/** The payments behind a payout's earnings. */
async function paymentsOf(
  db: PrismaLike,
  rail: Rail,
  payoutId: string,
): Promise<string[]> {
  const earnings =
    rail === "consultant"
      ? await db.expertEarnings.findMany({
          where: { payoutId },
          select: { paymentId: true },
        })
      : await db.organizationEarnings.findMany({
          where: { orgPayoutId: payoutId },
          select: { paymentId: true },
        });
  return [...new Set(earnings.map((e) => e.paymentId))];
}

/**
 * Whether a person still answers a refund on one of the payout's payments: a seat's, a class end's or a missed
 * session's share, a seat's credit return, or a held top-up with money left to send. A refund answers one once it settles.
 */
export async function awaitsPersonsAnswer(
  db: PrismaLike,
  rail: Rail,
  payoutId: string,
): Promise<boolean> {
  const paymentIds = await paymentsOf(db, rail, payoutId);
  if ((await holdsOfUnansweredShares(db, paymentIds)).length > 0) return true;
  if ((await openCreditItemsOn(db, paymentIds)).length > 0) return true;
  const topUps = await topUpStatuses(db, paymentIds);
  return [...topUps.values()].some((t) => t.owed > 0 || t.awaitsFigure);
}

/**
 * Locks a payout's earnings in its send's transaction. A door that leaves a refund to a person writes the batched
 * ones in its commit (`holdForPersonsAnswer`), so one that commits during the send aborts it for a fresh read.
 */
export async function lockEarningsForSend(
  tx: Pick<Tx, "$queryRaw">,
  rail: Rail,
  payoutId: string,
): Promise<void> {
  await (rail === "consultant"
    ? tx.$queryRaw`SELECT id FROM "ExpertEarnings" WHERE "payoutId" = ${payoutId}::uuid ORDER BY id FOR SHARE`
    : tx.$queryRaw`SELECT id FROM "OrganizationEarnings" WHERE "orgPayoutId" = ${payoutId}::uuid ORDER BY id FOR SHARE`);
}
