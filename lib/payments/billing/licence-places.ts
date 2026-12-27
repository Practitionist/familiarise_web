/**
 * The days of people whose place on a per-person licence ended before the period
 * was billed. The billed count (`activeSeatCount`) charges only the places still
 * held, for the whole period, so these days are read from the place rows, which
 * an ended place keeps.
 */
import { istDayStart } from "@/lib/compliance/ist-period";
import {
  chainAnchorDay,
  decideCycleTransition,
  nextPeriodEnd,
} from "@/lib/enterprise/cycle-engine";
import { isBillable } from "@/lib/enterprise/org-status";
import type { LicenceTerms } from "@/lib/payments/billing/licence-invoice";
import type { PrismaLike } from "@/lib/prisma";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface LicencePlace {
  orgMembershipId: string;
  programId: string;
  /**
   * `counted` is in the billed count and charged for the whole period. `lapsed`
   * is still in that count only until the cycle job closes it, so its held days
   * are charged instead.
   */
  state: "counted" | "lapsed" | "ended";
  from: Date;
  /** Its end; the India day it falls on is not one of its days. */
  to: Date;
}

const contractFacts = {
  select: {
    status: true,
    autoRenew: true,
    effectiveTo: true,
    organization: { select: { status: true } },
  },
} as const;

/** When each of these places was first given, through every roll and replacement before it. */
async function firstGiven(
  db: PrismaLike,
  ids: string[],
): Promise<Map<string, Date>> {
  if (ids.length === 0) return new Map();
  const rows = await db.$queryRaw<{ id: string; at: Date }[]>`
    WITH RECURSIVE chain AS (
      SELECT "id" AS "of", "id", "createdAt" FROM "ProgramAssignment"
      WHERE "id" = ANY(${ids}::uuid[])
      UNION ALL
      SELECT chain."of", before."id", before."createdAt" FROM chain
      JOIN "ProgramAssignment" before ON before."rolledToAssignmentId" = chain."id"
    )
    SELECT "of" AS "id", min("createdAt") AS "at" FROM chain GROUP BY "of"`;
  return new Map(rows.map(({ id, at }) => [id, at]));
}

/** Every place that is counted, or ended after the running period began, as at `until`. None on a flat fee. */
export async function licencePlaces(
  db: PrismaLike,
  sub: Pick<LicenceTerms, "model" | "contractId" | "currentCycleStart">,
  until: Date,
): Promise<LicencePlace[]> {
  if (sub.model !== "PER_SEAT") return [];
  const rows = await db.programAssignment.findMany({
    relationLoadStrategy: "join",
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
      id: true,
      orgMembershipId: true,
      programId: true,
      status: true,
      periodStart: true,
      periodEnd: true,
      createdAt: true,
      rolledToAssignment: { select: { periodStart: true } },
      rolledFromAssignment: { select: { periodStart: true } },
      program: {
        select: {
          archivedAt: true,
          licensedSeatConfig: { select: { cycle: true } },
        },
      },
    },
  });
  type Row = (typeof rows)[number];
  const endedBefore = (row: Row) =>
    istDayStart(row.periodEnd) < istDayStart(until);
  const contract = rows.some(
    (row) => row.status === "ACTIVE" && endedBefore(row),
  )
    ? await db.contract.findUnique({
        where: { id: sub.contractId },
        select: {
          ...contractFacts.select,
          supersededByContract: contractFacts,
        },
      })
    : null;
  // A renewal takes the places with it, so its terms decide what carries on.
  const governing = contract?.supersededByContract ?? contract;

  /** Whether the cycle job will give an ended place its next period. */
  const carriesOn = (row: Row) => {
    const cycle = row.program.licensedSeatConfig?.cycle;
    // With no cycle length the job leaves the place as it is.
    if (!governing || !cycle) return true;
    if (row.program.archivedAt || !isBillable(governing.organization.status)) {
      return false;
    }
    return (
      decideCycleTransition({
        successorPeriodStart: row.periodEnd,
        successorPeriodEnd: nextPeriodEnd(
          row.periodEnd,
          cycle,
          chainAnchorDay(
            row.periodStart,
            row.rolledFromAssignment?.periodStart,
          ),
        ),
        contractStatus: governing.status,
        contractAutoRenew: governing.autoRenew,
        contractEffectiveTo: governing.effectiveTo,
      }).action === "ROLL"
    );
  };
  const stateOf = (row: Row): LicencePlace["state"] => {
    if (row.status !== "ACTIVE") return "ended";
    return endedBefore(row) && !carriesOn(row) ? "lapsed" : "counted";
  };

  // Made after its own first day: a late roll and a replacement carry a place on
  // from when it was first given, and a new place with a past start does not.
  const madeLate = rows.filter(
    (row) => istDayStart(row.createdAt) > istDayStart(row.periodStart),
  );
  const given = await firstGiven(
    db,
    madeLate.filter((row) => row.rolledFromAssignment).map((row) => row.id),
  );

  return rows.map((row) => {
    // The place that carries this one on takes over its days from its own start.
    const next = row.rolledToAssignment?.periodStart;
    // A place given a start in the past was held only since it was given.
    const since = given.get(row.id) ?? row.createdAt;
    return {
      orgMembershipId: row.orgMembershipId,
      programId: row.programId,
      state: stateOf(row),
      from: new Date(Math.max(since.getTime(), row.periodStart.getTime())),
      to: next && next < row.periodEnd ? next : row.periodEnd,
    };
  });
}

/**
 * PURE. Whether anyone held a place on a day from `first` up to `end`. A counted
 * place runs on past its stored end: the cycle job gives it its next period.
 */
export function anyoneHeld(
  places: LicencePlace[],
  first: Date,
  end: Date,
): boolean {
  return places.some((place) => {
    const from = istDayStart(place.from);
    if (from >= istDayStart(end)) return false;
    const to = istDayStart(place.to);
    return place.state === "counted" || (from < to && to > istDayStart(first));
  });
}

/**
 * PURE. The days within `spans` that people held places on more programs than
 * the billed count charges them for. So a person who still has a place, or got a
 * new one, never pays for the same days twice, and one program charges a day once.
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
    const counted = held.filter((place) => place.state === "counted").length;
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
  const ranges = held.map(({ programId, from, to }) => ({
    programId,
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
    const programs = new Set(
      ranges
        .filter((r) => r.from <= at && at < r.to)
        .map(({ programId }) => programId),
    );
    total +=
      Math.max(0, programs.size - counted) *
      Math.round((edges[i] - at) / DAY_MS);
  }
  return total;
}
