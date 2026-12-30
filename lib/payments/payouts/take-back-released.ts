/**
 * A share released for a session that no longer stands returns to PENDING while it is not at the bank: READY,
 * frozen from READY, or in a payout whose send has not started, which is cancelled. A share already sent stays with its payee.
 * Every writer here acts on rows its caller locked with {@link lockShares}.
 */
import type { Prisma } from "@prisma/client";

import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import type { Tx } from "@/lib/prisma";

import { cancelOpenPayoutsForPayments } from "./cancel-open-payouts";
import {
  EXPERT_SEND_SELECT,
  isUnsentPayout,
  lockPayoutsOf,
  UNSENT_EXPERT_PAYOUT,
  UNSENT_ORG_PAYOUT,
} from "./unsent-payout";
import { withNewExpertHold } from "./earnings-hold";
import { shareIdsEverKept } from "./kept-pay";
import { sharesGivenBackApart } from "./session-pay";

const PAYOUT_CANCEL_REASON =
  "Cancelled: a session it paid for no longer counts as held";

const RELEASED = [
  { status: "READY" },
  { status: "HELD", preHoldStatus: "READY" },
] satisfies (Prisma.ExpertEarningsWhereInput &
  Prisma.OrganizationEarningsWhereInput)[];

/** Released expert shares that no bank has yet. */
export const RELEASED_UNSENT_EXPERT = [
  ...RELEASED,
  { status: "BATCHED", payout: UNSENT_EXPERT_PAYOUT },
] satisfies Prisma.ExpertEarningsWhereInput[];

/** The same for the organisation's shares. */
export const RELEASED_UNSENT_ORG = [
  ...RELEASED,
  { status: "BATCHED", orgPayout: UNSENT_ORG_PAYOUT },
] satisfies Prisma.OrganizationEarningsWhereInput[];

/**
 * Locks the unsettled payouts holding the payments' shares, then every standing share of the payments and of those
 * payouts, each in id order. A batch's claim, a release, a hold or a send's start either committed before this and
 * is read next, or waits and finds the row as this transaction leaves it.
 */
export async function lockShares(
  tx: Parameters<typeof lockPayoutsOf>[0],
  paymentIds: readonly string[],
): Promise<void> {
  if (paymentIds.length === 0) return;
  const ids = [...new Set(paymentIds)];
  const payouts = await lockPayoutsOf(tx, ids);
  const experts = await tx.$queryRaw<{ payoutId: string | null }[]>`
    SELECT CASE WHEN "status" = 'BATCHED' THEN "payoutId" END AS "payoutId" FROM "ExpertEarnings"
    WHERE ("paymentId" = ANY(${ids}::uuid[]) OR "payoutId" = ANY(${payouts.expert}::uuid[])) AND "status" <> 'REFUNDED'
    ORDER BY id FOR UPDATE`;
  const orgs = await tx.$queryRaw<{ payoutId: string | null }[]>`
    SELECT CASE WHEN "status" = 'BATCHED' THEN "orgPayoutId" END AS "payoutId" FROM "OrganizationEarnings"
    WHERE ("paymentId" = ANY(${ids}::uuid[]) OR "orgPayoutId" = ANY(${payouts.org}::uuid[])) AND "status" <> 'REFUNDED'
    ORDER BY id FOR UPDATE`;
  // A batch that claimed a share in between made a payout this has not locked: taken only while nobody else has it.
  const late = (rows: typeof experts, locked: readonly string[]) =>
    [...new Set(rows.flatMap((r) => r.payoutId ?? []))].filter(
      (id) => !locked.includes(id),
    );
  const [lateExpert, lateOrg] = [
    late(experts, payouts.expert),
    late(orgs, payouts.org),
  ];
  if (lateExpert.length + lateOrg.length === 0) return;
  const taken = [
    ...(await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM "ExpertPayout" WHERE id = ANY(${lateExpert}::uuid[]) FOR NO KEY UPDATE SKIP LOCKED`),
    ...(await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM "OrganizationPayout" WHERE id = ANY(${lateOrg}::uuid[]) FOR NO KEY UPDATE SKIP LOCKED`),
  ];
  if (taken.length < lateExpert.length + lateOrg.length) {
    throw new BookingRuleError(
      "PAYMENT_BUSY",
      "Another update is in progress on this payment — try again.",
    );
  }
}

export interface PlacedShare {
  id: string;
  paymentId: string;
  holdUntilAt: Date | null;
  /** The bank has it, or its request has started. */
  sent: boolean;
  /** A refund took part of it, as after a late cancellation. */
  partlyRefunded: boolean;
  payee: string;
  /** Which of the payee's standing sessions it pays, from 0; null for one that pays a lost session the platform bears. */
  place: number | null;
}

/**
 * Every per-session or per-week share of these payments, placed per payee: the shares already sent take the first
 * places whatever their number, and the unsent ones follow in order. So a share paid out of turn counts, and only
 * as many unsent ones stay due as sessions stand beyond it.
 */
export async function placeShares(
  tx: Pick<
    Tx,
    "expertEarnings" | "ledgerTransaction" | "refund" | "systemEvent"
  >,
  paymentIds: readonly string[],
): Promise<PlacedShare[]> {
  const rows = await tx.expertEarnings.findMany({
    relationLoadStrategy: "join",
    where: {
      paymentId: { in: [...paymentIds] },
      cycleOrdinal: { not: null },
      status: { not: "REFUNDED" },
    },
    select: {
      id: true,
      paymentId: true,
      expertProfileId: true,
      cycleOrdinal: true,
      holdUntilAt: true,
      refundedSharePaise: true,
      status: true,
      payout: { select: EXPERT_SEND_SELECT },
    },
  });
  const isSent = (r: (typeof rows)[number]) =>
    r.status === "PAID" ||
    (r.status === "BATCHED" && !(r.payout && isUnsentPayout(r.payout)));
  // Only a share that was sent can have been kept, and one handed back since carries a reversal.
  const kept = rows.some((r) => isSent(r) || r.refundedSharePaise > 0)
    ? new Set([
        ...(await shareIdsEverKept(tx, paymentIds)),
        ...(await sharesGivenBackApart(tx, paymentIds)).keys(),
      ])
    : new Set<string>();
  const placed: PlacedShare[] = [];
  const next = new Map<string, number>();
  const inOrder = [...rows].sort(
    (a, b) =>
      Number(isSent(b)) - Number(isSent(a)) ||
      (a.cycleOrdinal ?? 0) - (b.cycleOrdinal ?? 0),
  );
  for (const row of inOrder) {
    const payee = `${row.paymentId}:${row.expertProfileId}`;
    const share = {
      id: row.id,
      paymentId: row.paymentId,
      holdUntilAt: row.holdUntilAt,
      sent: isSent(row),
      partlyRefunded: row.refundedSharePaise > 0,
      payee,
    };
    if (kept.has(row.id)) {
      placed.push({ ...share, place: null });
      continue;
    }
    const place = next.get(payee) ?? 0;
    next.set(payee, place + 1);
    placed.push({ ...share, place });
  }
  return placed;
}

/** A left seat's sessions that wait for their refund, and how many sessions it keeps for certain when more is still to come off. */
export interface OpenVoids {
  count: number;
  kept?: number;
}

/**
 * The shares a seat that left does not keep while `count` of the sessions it had wait for their refund. The sent ones
 * count first, and what a late cancellation left the class is kept before a whole share. While the refund the seat left
 * with is still to be sent, its rows are here too, so no more than `kept` shares stay. Pure.
 */
export function sharesOfOpenVoids(
  placed: readonly PlacedShare[],
  { count, kept = Infinity }: OpenVoids,
): string[] {
  const payees = new Set(placed.map((s) => s.payee));
  return [...payees].flatMap((payee) => {
    const own = placed.filter((s) => s.payee === payee && s.place !== null);
    return own
      .sort(
        (a, b) =>
          Number(b.sent) - Number(a.sent) ||
          Number(b.partlyRefunded) - Number(a.partlyRefunded) ||
          (a.place ?? 0) - (b.place ?? 0),
      )
      .slice(Math.max(0, Math.min(own.length - count, kept)))
      .map((s) => s.id);
  });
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
