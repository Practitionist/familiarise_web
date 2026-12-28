/**
 * A share released for a session that no longer stands returns to PENDING while it is not at the bank: READY,
 * frozen from READY, or in a payout never sent, which is cancelled. A share already sent stays with its payee.
 * Every writer here acts on rows its caller locked with {@link lockUnsentEarnings}.
 */
import type { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";

import {
  cancelOpenPayoutsForPayments,
  OPEN_PAYOUT_STATUSES,
} from "./cancel-open-payouts";
import { withNewExpertHold } from "./earnings-hold";

const PAYOUT_CANCEL_REASON =
  "Cancelled: a session it paid for no longer counts as held";

const RELEASED = [
  { status: "READY" },
  { status: "HELD", preHoldStatus: "READY" },
] satisfies (Prisma.ExpertEarningsWhereInput &
  Prisma.OrganizationEarningsWhereInput)[];

const IN_OPEN_PAYOUT = { status: { in: [...OPEN_PAYOUT_STATUSES] } };

/** Released expert shares that no bank has yet. */
export const RELEASED_UNSENT_EXPERT = [
  ...RELEASED,
  { status: "BATCHED", payout: IN_OPEN_PAYOUT },
] satisfies Prisma.ExpertEarningsWhereInput[];

/** The same for the organisation's shares. */
export const RELEASED_UNSENT_ORG = [
  ...RELEASED,
  { status: "BATCHED", orgPayout: IN_OPEN_PAYOUT },
] satisfies Prisma.OrganizationEarningsWhereInput[];

/**
 * Locks the payments' unsent shares in id order. A batch's claim, a release or a hold of one either committed
 * before this and is read next, or waits and finds the share as this transaction leaves it.
 */
export async function lockUnsentEarnings(
  tx: Pick<Tx, "$queryRaw">,
  paymentIds: readonly string[],
): Promise<void> {
  if (paymentIds.length === 0) return;
  const ids = [...new Set(paymentIds)];
  await tx.$queryRaw`SELECT id FROM "ExpertEarnings" WHERE "paymentId" = ANY(${ids}::uuid[]) AND "status" NOT IN ('PAID', 'REFUNDED') ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "OrganizationEarnings" WHERE "paymentId" = ANY(${ids}::uuid[]) AND "status" NOT IN ('PAID', 'REFUNDED') ORDER BY id FOR UPDATE`;
}

interface ReleasedRow {
  paymentId: string;
  status: string;
}

/** Cancels the unsent payouts these shares sit in; every share of a cancelled payout is READY again. */
async function leaveOpenPayouts(
  tx: Tx,
  rows: readonly ReleasedRow[],
): Promise<void> {
  const batched = rows.filter((r) => r.status === "BATCHED");
  await cancelOpenPayoutsForPayments(
    tx,
    [...new Set(batched.map((r) => r.paymentId))],
    PAYOUT_CANCEL_REASON,
  );
}

/**
 * Takes back the released expert shares `where` selects whose new date is gone (null) or still ahead for their
 * payee; one whose new date has passed stays released. The date itself is the caller's to write.
 */
export async function takeBackExpertShares(
  tx: Tx,
  where: Prisma.ExpertEarningsWhereInput,
  newDate: Date | null,
  now: Date,
): Promise<void> {
  const rows = await tx.expertEarnings.findMany({
    where: { AND: [where, { OR: RELEASED_UNSENT_EXPERT }] },
    select: { id: true, expertProfileId: true, paymentId: true, status: true },
  });
  const stays = new Set<string>();
  for (const payee of new Set(rows.map((r) => r.expertProfileId))) {
    const date = await withNewExpertHold(tx, payee, newDate, now);
    if (date && date <= now) stays.add(payee);
  }
  const back = rows.filter((r) => !stays.has(r.expertProfileId));
  if (back.length === 0) return;
  await leaveOpenPayouts(tx, back);
  const id = { in: back.map((r) => r.id) };
  await tx.expertEarnings.updateMany({
    where: { id, status: "READY", payoutId: null },
    data: { status: "PENDING" },
  });
  await tx.expertEarnings.updateMany({
    where: { id, status: "HELD", preHoldStatus: "READY" },
    data: { preHoldStatus: "PENDING" },
  });
}

/** {@link takeBackExpertShares} for the organisation's shares, which carry no new-expert days. */
export async function takeBackOrgShares(
  tx: Tx,
  where: Prisma.OrganizationEarningsWhereInput,
  newDate: Date | null,
  now: Date,
): Promise<void> {
  if (newDate && newDate <= now) return;
  const back = await tx.organizationEarnings.findMany({
    where: { AND: [where, { OR: RELEASED_UNSENT_ORG }] },
    select: { id: true, paymentId: true, status: true },
  });
  if (back.length === 0) return;
  await leaveOpenPayouts(tx, back);
  const id = { in: back.map((r) => r.id) };
  await tx.organizationEarnings.updateMany({
    where: { id, status: "READY", orgPayoutId: null },
    data: { status: "PENDING" },
  });
  await tx.organizationEarnings.updateMany({
    where: { id, status: "HELD", preHoldStatus: "READY" },
    data: { preHoldStatus: "PENDING" },
  });
}
