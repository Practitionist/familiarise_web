/**
 * The days of people whose place on a per-person licence ended before the period
 * was billed. The billed count (`activeSeatCount`) charges only the places still
 * held, for the whole period, so these days are read from the place rows, which
 * an ended place keeps.
 */
import { istDayStart } from "@/lib/compliance/ist-period";
import type { LicenceTerms } from "@/lib/payments/billing/licence-invoice";
import type { PrismaLike } from "@/lib/prisma";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface LicencePlace {
  orgMembershipId: string;
  /** In the billed count, which already charges it for the whole period. */
  counted: boolean;
  from: Date;
  /** Its end; the India day it falls on is not one of its days. */
  to: Date;
}

/** Every place that is counted, or ended after the running period began. None on a flat fee. */
export async function licencePlaces(
  db: PrismaLike,
  sub: Pick<LicenceTerms, "model" | "contractId" | "currentCycleStart">,
): Promise<LicencePlace[]> {
  if (sub.model !== "PER_SEAT") return [];
  const rows = await db.programAssignment.findMany({
    where: {
      program: { contractId: sub.contractId, type: "LICENSED_SEAT" },
      OR: [
        { status: "ACTIVE" },
        {
          status: { in: ["ROLLED", "CLOSED", "CANCELLED"] },
          periodEnd: { gt: sub.currentCycleStart },
        },
      ],
    },
    select: {
      orgMembershipId: true,
      status: true,
      periodStart: true,
      periodEnd: true,
      rolledToAssignment: { select: { periodStart: true } },
    },
  });
  return rows.map((row) => {
    // The place that carries this one on takes over its days from its own start.
    const next = row.rolledToAssignment?.periodStart;
    return {
      orgMembershipId: row.orgMembershipId,
      counted: row.status === "ACTIVE",
      from: row.periodStart,
      to: next && next < row.periodEnd ? next : row.periodEnd,
    };
  });
}

/**
 * PURE. The days within `spans` that people held more places than the billed
 * count charges them for, so a person who still has a place, or got a new one,
 * never pays for the same days twice.
 */
export function endedPlaceDays(
  places: LicencePlace[],
  spans: { from: Date; to: Date }[],
): { days: number; people: string[] } {
  const byPerson = new Map<string, LicencePlace[]>();
  for (const place of places) {
    const held = byPerson.get(place.orgMembershipId);
    if (held) held.push(place);
    else byPerson.set(place.orgMembershipId, [place]);
  }
  let days = 0;
  const people: string[] = [];
  for (const [person, held] of byPerson) {
    const counted = held.filter((place) => place.counted).length;
    if (counted === held.length) continue;
    const own = spans.reduce(
      (sum, span) => sum + daysAbove(held, counted, span),
      0,
    );
    if (own > 0) people.push(person);
    days += own;
  }
  return { days, people };
}

function daysAbove(
  held: LicencePlace[],
  counted: number,
  span: { from: Date; to: Date },
): number {
  const ranges = held.map(({ from, to }) => ({
    from: istDayStart(from).getTime(),
    to: istDayStart(to).getTime(),
  }));
  const [first, end] = [span.from.getTime(), span.to.getTime()];
  const edges = [first, ...ranges.flatMap((r) => [r.from, r.to]), end]
    .filter((at) => at >= first && at <= end)
    .sort((a, b) => a - b);
  let total = 0;
  for (let i = 1; i < edges.length; i += 1) {
    const at = edges[i - 1];
    const holding = ranges.filter((r) => r.from <= at && at < r.to).length;
    total +=
      Math.max(0, holding - counted) * Math.round((edges[i] - at) / DAY_MS);
  }
  return total;
}
