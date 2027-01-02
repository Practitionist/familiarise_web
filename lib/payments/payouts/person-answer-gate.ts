/**
 * The send gate's read of refunds left to a person, for a payout claimed before the item was written: its earnings
 * are batched, so the item's own hold never took them.
 */
import { topUpStatuses } from "@/lib/backoffice/needs-human";
import { holdsOfUnansweredShares } from "@/lib/backoffice/unrecorded-share";
import type { PrismaLike, Tx } from "@/lib/prisma";
import { openCreditItemsOn } from "@/lib/payments/operations/partial-credit";

type Rail = "expert" | "org";

/**
 * Which of these payouts a person still answers a refund for, on one of their payments: a seat's, a class end's or a
 * missed session's share, a seat's credit return, or a held top-up with money left to send. A refund answers one once it settles.
 */
export async function payoutsAwaitingAnswer(
  db: PrismaLike,
  rail: Rail,
  payoutIds: readonly string[],
): Promise<Set<string>> {
  const ids = [...payoutIds];
  const earnings =
    rail === "expert"
      ? await db.expertEarnings.findMany({
          where: { payoutId: { in: ids } },
          select: { paymentId: true, payoutId: true },
        })
      : (
          await db.organizationEarnings.findMany({
            where: { orgPayoutId: { in: ids } },
            select: { paymentId: true, orgPayoutId: true },
          })
        ).map((e) => ({ paymentId: e.paymentId, payoutId: e.orgPayoutId }));
  const paymentIds = [...new Set(earnings.map((e) => e.paymentId))];
  const topUps = await topUpStatuses(db, paymentIds);
  const awaiting = new Set<string | null>([
    ...(await holdsOfUnansweredShares(db, paymentIds)).map((h) => h.paymentId),
    ...(await openCreditItemsOn(db, paymentIds)).map((i) => i.paymentId),
    ...[...topUps.values()]
      .filter((t) => t.owed > 0 || t.awaitsFigure)
      .map((t) => t.paymentId),
  ]);
  return new Set(
    earnings.flatMap((e) =>
      e.payoutId && awaiting.has(e.paymentId) ? [e.payoutId] : [],
    ),
  );
}

/** {@link payoutsAwaitingAnswer} for the one payout the send gate asks about. */
export async function awaitsPersonsAnswer(
  db: PrismaLike,
  rail: Rail,
  payoutId: string,
): Promise<boolean> {
  return (await payoutsAwaitingAnswer(db, rail, [payoutId])).size > 0;
}

/**
 * Locks a payout and then its earnings in its send's transaction, the order every payout door takes. A door that leaves a refund to a person writes the batched
 * ones in its commit (`holdForPersonsAnswer`), so one that commits during the send aborts it for a fresh read.
 */
export async function lockEarningsForSend(
  tx: Pick<Tx, "$queryRaw">,
  rail: Rail,
  payoutId: string,
): Promise<void> {
  await (rail === "expert"
    ? tx.$queryRaw`SELECT id FROM "ExpertPayout" WHERE id = ${payoutId}::uuid FOR NO KEY UPDATE`
    : tx.$queryRaw`SELECT id FROM "OrganizationPayout" WHERE id = ${payoutId}::uuid FOR NO KEY UPDATE`);
  await (rail === "expert"
    ? tx.$queryRaw`SELECT id FROM "ExpertEarnings" WHERE "payoutId" = ${payoutId}::uuid ORDER BY id FOR SHARE`
    : tx.$queryRaw`SELECT id FROM "OrganizationEarnings" WHERE "orgPayoutId" = ${payoutId}::uuid ORDER BY id FOR SHARE`);
}
