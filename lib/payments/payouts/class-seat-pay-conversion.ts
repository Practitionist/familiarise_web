/**
 * A class seat sold before pay per session carries one earning per payee, dated after the whole class.
 * The first verdict on a session of its class splits it, in the verdict's own transaction. A row a payout,
 * a hold or a refund already points at stays whole, and so does every other row of its payment.
 */
import type { Prisma } from "@prisma/client";

import { recordSystemEvent } from "@/lib/enterprise/system-events";
import type { Tx } from "@/lib/prisma";
import { NO_MONEY_OWED_PAYMENT } from "@/scripts/earnings/release-earnings";

import { amountsPerTranche, sessionTranches } from "./tranche-amounts";

const CONVERTIBLE_STATUS = ["PENDING", "PENDING_TRUST"] as const;

const EXPERT_SELECT = {
  id: true,
  expertProfileId: true,
  paymentId: true,
  role: true,
  shareBps: true,
  status: true,
  grossAmountPaise: true,
  platformFeePaise: true,
  expertSharePaise: true,
  refundedSharePaise: true,
  payoutId: true,
  releasedFromPayoutId: true,
  createdAt: true,
  holds: { select: { id: true }, take: 1 },
  reversals: { select: { id: true }, take: 1 },
} satisfies Prisma.ExpertEarningsSelect;

const ORG_SELECT = {
  id: true,
  paymentId: true,
  status: true,
  refundedAmountPaise: true,
  orgPayoutId: true,
  releasedFromPayoutId: true,
  holds: { select: { id: true }, take: 1 },
} satisfies Prisma.OrganizationEarningsSelect;

const readExpertRows = (tx: Tx, paymentIds: string[]) =>
  tx.expertEarnings.findMany({
    where: { paymentId: { in: paymentIds } },
    select: EXPERT_SELECT,
  });
const readOrgRows = (tx: Tx, paymentIds: string[]) =>
  tx.organizationEarnings.findMany({
    where: { paymentId: { in: paymentIds } },
    select: ORG_SELECT,
  });

type ExpertRow = Awaited<ReturnType<typeof readExpertRows>>[number];
type OrgRow = Awaited<ReturnType<typeof readOrgRows>>[number];

/** Why a seat keeps its one row, as staff read it on the event. */
export type LeftReason =
  | "every session already held"
  | "no list of the sessions sold"
  | "money owed on the payment"
  | "refunded in part"
  | "on hold"
  | "released or in a payout";

function reasonToLeave(
  expert: readonly ExpertRow[],
  org: readonly OrgRow[],
  owed: boolean,
): LeftReason | null {
  const rows = [...expert, ...org];
  if (rows.some((r) => r.holds.length > 0)) return "on hold";
  if (
    rows.some((r) => !CONVERTIBLE_STATUS.some((s) => s === r.status)) ||
    expert.some((r) => r.payoutId !== null) ||
    org.some((r) => r.orgPayoutId !== null) ||
    rows.some((r) => r.releasedFromPayoutId !== null)
  ) {
    return "released or in a payout";
  }
  if (
    expert.some((r) => r.refundedSharePaise > 0 || r.reversals.length > 0) ||
    org.some((r) => r.refundedAmountPaise > 0)
  ) {
    return "refunded in part";
  }
  return owed ? "money owed on the payment" : null;
}

/** Splits one payee's row: it becomes the first session's share, and the rest are written beside it. */
async function splitRow(tx: Tx, row: ExpertRow, sessions: number) {
  const [first, ...rest] = amountsPerTranche(sessionTranches(sessions), {
    gross: row.grossAmountPaise,
    fee: row.platformFeePaise,
    share: row.expertSharePaise,
  }).map((amounts) => ({
    grossAmountPaise: amounts.gross,
    platformFeePaise: amounts.fee,
    expertSharePaise: amounts.share,
    holdUntilAt: null,
  }));
  const claimed = await tx.expertEarnings.updateMany({
    where: {
      id: row.id,
      status: row.status,
      cycleOrdinal: null,
      expertSharePaise: row.expertSharePaise,
      refundedSharePaise: 0,
      payoutId: null,
    },
    data: { ...first, cycleOrdinal: 0 },
  });
  if (claimed.count !== 1) {
    throw new Error(`Earning ${row.id} changed while it was being split`);
  }
  if (rest.length === 0) return;
  await tx.expertEarnings.createMany({
    data: rest.map((amounts, i) => ({
      ...amounts,
      expertProfileId: row.expertProfileId,
      paymentId: row.paymentId,
      role: row.role,
      shareBps: row.shareBps,
      status: row.status,
      cycleOrdinal: i + 1,
      // The payout takes the oldest earnings first; these were earned with the sale.
      createdAt: row.createdAt,
    })),
  });
}

/** A live seat whose earnings are still whole. */
export interface WholeSeat {
  paymentId: string;
  sessionsSold: readonly number[];
  /** With every session it keeps held, its one date stands for finished work and is left alone. */
  held: { ends: Date[]; allHeld: boolean };
}

/** One line for staff: how many seats of the class were split, and why the others were not. Once per change. */
async function recordConversion(
  tx: Tx,
  appointmentId: string,
  converted: number,
  left: ReadonlyMap<LeftReason, number>,
): Promise<void> {
  const correlationId = `class-pay-per-session:${appointmentId}`;
  if (converted === 0) {
    const told = await tx.systemEvent.findFirst({
      where: { correlationId },
      select: { id: true },
    });
    if (told) return;
  }
  const kept = [...left].map(([reason, count]) => `${count} ${reason}`);
  await recordSystemEvent({
    db: tx,
    category: "PAYMENT",
    severity: "INFO",
    message: `Class pay: ${converted} seats now paid per session; ${kept.length > 0 ? `left on one payment: ${kept.join(", ")}` : "none left on one payment"}`,
    context: { appointmentId, converted, left: Object.fromEntries(left) },
    correlationId,
  });
}

/**
 * Splits the whole seats that can be split and answers their payments. The
 * unique index on (payment, payee, role, ordinal) makes a second split impossible.
 */
export async function convertWholeSeats(
  tx: Tx,
  args: { appointmentId: string; seats: readonly WholeSeat[] },
): Promise<ReadonlySet<string>> {
  const converted = new Set<string>();
  if (args.seats.length === 0) return converted;
  const ids = args.seats.map((s) => s.paymentId);
  // A refund, a hold or a release of these rows either committed before this lock or waits for it.
  await tx.$queryRaw`SELECT id FROM "ExpertEarnings" WHERE "paymentId" = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
  const expert = await readExpertRows(tx, ids);
  const org = await readOrgRows(tx, ids);
  const clear = new Set(
    (
      await tx.payment.findMany({
        where: { id: { in: ids }, ...NO_MONEY_OWED_PAYMENT },
        select: { id: true },
      })
    ).map((p) => p.id),
  );
  const left = new Map<LeftReason, number>();
  for (const seat of args.seats) {
    const mine = expert.filter((r) => r.paymentId === seat.paymentId);
    if (mine.length === 0) continue;
    const sessions = new Set(seat.sessionsSold).size;
    let reason: LeftReason | null = null;
    if (sessions === 0) reason = "no list of the sessions sold";
    else if (seat.held.allHeld) reason = "every session already held";
    else {
      reason = reasonToLeave(
        mine,
        org.filter((r) => r.paymentId === seat.paymentId),
        !clear.has(seat.paymentId),
      );
    }
    if (reason) {
      left.set(reason, (left.get(reason) ?? 0) + 1);
      continue;
    }
    for (const row of mine) await splitRow(tx, row, sessions);
    converted.add(seat.paymentId);
  }
  if (converted.size > 0 || left.size > 0) {
    await recordConversion(tx, args.appointmentId, converted.size, left);
  }
  return converted;
}
