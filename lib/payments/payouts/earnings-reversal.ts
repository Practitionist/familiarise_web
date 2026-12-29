/**
 * #1766 — which earnings tranche a refund claws back from.
 *
 * A mentorship's earnings are one row per cycle and a class seat's one per session (`cycleOrdinal`), so a
 * partial refund is no longer a flat proportion of every row: the money comes
 * back out of the sessions that were NOT delivered, which are the newest
 * tranches. The order is (a) undelivered tranches (`holdUntilAt` NULL), newest
 * first, (b) tranches whose hold is running or released, newest first, then
 * (c) rows already batched into a payout and (d) rows already PAID, so a
 * matured cycle is touched only once the undelivered ones are exhausted. Each
 * row absorbs at most what it still holds (share − already refunded).
 *
 * Pure on purpose: the refund cascade, the credit return and the lost-dispute
 * settlement call it with the total they computed once for the plan, and it
 * is unit-tested with no mocks. Rows with no `cycleOrdinal` are not for this
 * module — the writers keep the per-row proportion for them.
 */
import { prorate } from "@/lib/payments/utils/money";

export interface ClawbackRow {
  id: string;
  cycleOrdinal: number | null;
  expertSharePaise: number;
  refundedSharePaise: number;
  status: string;
  holdUntilAt: Date | null;
}

export interface ClawbackAllocation {
  id: string;
  absorbPaise: number;
}

function rank(row: ClawbackRow): number {
  if (row.status === "PAID") return 3;
  if (row.status === "BATCHED") return 2;
  return row.holdUntilAt === null ? 0 : 1;
}

export function allocateCycleClawback(
  rows: ClawbackRow[],
  clawbackPaise: number,
): ClawbackAllocation[] {
  const ordered = rows
    .filter((r) => r.status !== "REFUNDED")
    .sort(
      (a, b) =>
        rank(a) - rank(b) || (b.cycleOrdinal ?? -1) - (a.cycleOrdinal ?? -1),
    );
  const out: ClawbackAllocation[] = [];
  let left = Math.max(0, clawbackPaise);
  for (const row of ordered) {
    if (left <= 0) break;
    const capacity = Math.max(0, row.expertSharePaise - row.refundedSharePaise);
    const absorbPaise = Math.min(left, capacity);
    if (absorbPaise <= 0) continue;
    out.push({ id: row.id, absorbPaise });
    left -= absorbPaise;
  }
  return out;
}

/**
 * {@link allocateCycleClawback} for each payee on their own rows, so two people sharing a class each bear
 * exactly their own share of a refund. `targetOf` answers what one payee's rows still have to bear;
 * only rows `takes` accepts bear any of it.
 */
export function allocateClawbackByPayee<
  T extends ClawbackRow & { expertProfileId: string },
>(
  rows: readonly T[],
  targetOf: (payeeRows: readonly T[]) => number,
  takes: (row: T) => boolean = () => true,
): Map<string, number> {
  const byPayee = new Map<string, T[]>();
  for (const row of rows) {
    if (typeof row.cycleOrdinal !== "number") continue;
    byPayee.set(row.expertProfileId, [
      ...(byPayee.get(row.expertProfileId) ?? []),
      row,
    ]);
  }
  return new Map(
    [...byPayee.values()].flatMap((payeeRows) =>
      allocateCycleClawback(payeeRows.filter(takes), targetOf(payeeRows)).map(
        (a) => [a.id, a.absorbPaise] as const,
      ),
    ),
  );
}

/** The gross a payout withholds on for an earning: its sale gross less the part its refunded share carries. */
export function grossStandingPaise(
  grossPaise: number,
  sharePaise: number,
  refundedSharePaise: number,
): number {
  if (grossPaise <= 0 || refundedSharePaise <= 0) {
    return Math.max(0, grossPaise);
  }
  if (sharePaise > 0) {
    return Math.max(
      0,
      grossPaise - prorate(grossPaise, refundedSharePaise, sharePaise, "round"),
    );
  }
  return Math.max(0, grossPaise - refundedSharePaise);
}
