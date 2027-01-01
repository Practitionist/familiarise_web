/**
 * The days people held places on a per-person licence, which is what it bills.
 * They are read from the place rows, which an ended place keeps, and not from
 * the billed count (`activeSeatCount`), which knows no dates.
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
   * `counted` goes on past its stored end, because the cycle job gives it its
   * next period. `lapsed` is past its end and waits for that job to close it.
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
    const from = new Date(Math.max(since.getTime(), row.periodStart.getTime()));
    const to = next && next < row.periodEnd ? next : row.periodEnd;
    // A place given and taken away on one day is billed for that day.
    const oneDay =
      !next && from < to && +istDayStart(from) === +istDayStart(to);
    return {
      orgMembershipId: row.orgMembershipId,
      programId: row.programId,
      state: stateOf(row),
      from,
      to: oneDay ? new Date(istDayStart(from).getTime() + DAY_MS) : to,
    };
  });
}

export interface HeldPlaces {
  /** Places held on every one of the days. */
  whole: number;
  /** Days of places held on only some of them, and by how many people. */
  partDays: number;
  partPeople: number;
  /** Everyone who held a place on any of the days. */
  people: string[];
}

/**
 * PURE. The places held on the days within `spans`, a day counted once for each
 * person and program however many rows cover it. Joining and leaving follow one
 * rule: the first day counts, the day a place ends does not.
 */
export function placesHeld(
  places: LicencePlace[],
  spans: { from: Date; to: Date }[],
): HeldPlaces {
  const byPerson = new Map<string, LicencePlace[]>();
  for (const place of places) {
    const own = byPerson.get(place.orgMembershipId);
    if (own) own.push(place);
    else byPerson.set(place.orgMembershipId, [place]);
  }
  const held: HeldPlaces = { whole: 0, partDays: 0, partPeople: 0, people: [] };
  for (const [person, own] of byPerson) {
    const runs = spans.flatMap((span) => runsOf(own, span));
    const days = runs.reduce((sum, run) => sum + run.days * run.programs, 0);
    if (days === 0) continue;
    const always = Math.min(...runs.map((run) => run.programs));
    const part =
      days - always * runs.reduce((sum, run) => sum + run.days, 0);
    held.people.push(person);
    held.whole += always;
    held.partDays += part;
    if (part > 0) held.partPeople += 1;
  }
  return held;
}

/** PURE. One person's span as runs of days on which they held a place on the same number of programs. */
function runsOf(
  own: LicencePlace[],
  span: { from: Date; to: Date },
): { days: number; programs: number }[] {
  const [first, end] = [span.from.getTime(), span.to.getTime()];
  const ranges = own.map(({ programId, state, from, to }) => ({
    programId,
    from: istDayStart(from).getTime(),
    // A counted place runs on past its stored end: the cycle job gives it its next period.
    to: state === "counted" ? Infinity : istDayStart(to).getTime(),
  }));
  const edges = [first, ...ranges.flatMap((r) => [r.from, r.to]), end]
    .filter((at) => at >= first && at <= end)
    .sort((a, b) => a - b);
  return edges.slice(1).flatMap((to, i) => {
    const at = edges[i];
    const days = Math.round((to - at) / DAY_MS);
    if (days === 0) return [];
    const programs = new Set(
      ranges
        .filter((r) => r.from <= at && at < r.to)
        .map(({ programId }) => programId),
    ).size;
    return [{ days, programs }];
  });
}
