/**
 * @vitest-environment node
 */

/**
 * The billed seat count (`BillingSubscription.activeSeatCount`), which a
 * per-person licence multiplies by its rate: a closed place leaves it once, and
 * it never goes below zero. A member's own exit is proved on Postgres in
 * `__tests__/db/enterprise/licence-endings.db.test.ts`.
 */

import { describe, expect, it, vi } from "vitest";
import type { Tx } from "@/lib/prisma";
import {
  releaseSeatsForClosedAssignments,
  adjustActiveSeatCount,
  SeatCountUnderflowError,
} from "@/lib/api/organizations/seat-count";

type ProgramRow = {
  type: string;
  contract: {
    subscription: { id: string; activeSeatCount: number } | null;
  };
};

/**
 * Minimal transaction double. `program.findUnique` resolves the program → subscription
 * chain; `billingSubscription.updateMany` models the underflow-guarded
 * conditional decrement (0 rows matched === guard tripped).
 */
function makeTx(opts: {
  programs: Record<string, ProgramRow>;
  seatCounts?: Record<string, number>;
}) {
  const counts: Record<string, number> = { ...(opts.seatCounts ?? {}) };

  type SeatUpdateArgs = {
    where: { id: string; activeSeatCount?: { gte: number } };
    data: { activeSeatCount: { increment: number } };
  };
  type ByIdArgs = { where: { id: string } };

  const updateMany = vi.fn(async ({ where, data }: SeatUpdateArgs) => {
    const current = counts[where.id] ?? 0;
    const min = where.activeSeatCount?.gte ?? 0;
    if (current < min) return { count: 0 };
    counts[where.id] = current + data.activeSeatCount.increment;
    return { count: 1 };
  });
  const update = vi.fn(async ({ where, data }: SeatUpdateArgs) => {
    counts[where.id] = (counts[where.id] ?? 0) + data.activeSeatCount.increment;
    return {};
  });
  const findUnique = vi.fn(
    async ({ where }: ByIdArgs) => opts.programs[where.id] ?? null,
  );

  // The helper only ever touches these two delegates, so a structural
  // double is enough; `Tx` itself is the full Prisma transaction client.
  const tx = {
    program: { findUnique },
    billingSubscription: {
      updateMany,
      update,
      findUniqueOrThrow: vi.fn(async function ({ where }: ByIdArgs) {
        return {
          activeSeatCount: counts[where.id] ?? 0,
        };
      }),
    },
  };

  return {
    counts,
    tx: tx as unknown as Tx,
    findUnique,
    updateMany,
    update,
  };
}

const licensedProgram = (subId: string, seats: number): ProgramRow => ({
  type: "LICENSED_SEAT",
  contract: { subscription: { id: subId, activeSeatCount: seats } },
});

// The three `updateMany` close sites (program cancel
// cascade, cycle CLOSE, contract expiry) all hand their closed count to one
// helper; two closed assignments free two seats at each of them.
describe("releaseSeatsForClosedAssignments", () => {
  it.each([
    ["program cancel cascade", 2],
    ["cycle CLOSE (one per claimed row, twice)", 1],
    ["contract expiry", 2],
  ])("%s: closing 2 assignments frees 2 seats", async (_site, perCall) => {
    const { tx, counts } = makeTx({
      programs: { "prog-a": licensedProgram("sub-1", 5) },
      seatCounts: { "sub-1": 5 },
    });

    let released = 0;
    for (let closed = 0; closed < 2; closed += perCall) {
      released += await releaseSeatsForClosedAssignments(tx, "prog-a", perCall);
    }

    expect(released).toBe(2);
    expect(counts["sub-1"]).toBe(3);
  });

  it("clamps at zero when the count had already drifted low", async () => {
    const { tx, counts } = makeTx({
      programs: { "prog-a": licensedProgram("sub-1", 1) },
      seatCounts: { "sub-1": 1 },
    });
    // The underflow re-read goes through findUnique on the subscription.
    (
      tx as unknown as { billingSubscription: Record<string, unknown> }
    ).billingSubscription.findUnique = vi.fn(async function () {
      return {
        activeSeatCount: counts["sub-1"],
      };
    });

    expect(await releaseSeatsForClosedAssignments(tx, "prog-a", 3)).toBe(1);
    expect(counts["sub-1"]).toBe(0);
  });
});

describe("adjustActiveSeatCount", () => {
  it("throws SeatCountUnderflowError when the guard refuses a decrement", async () => {
    // Direct callers (the per-assignment cancel routes) still see the error —
    // only the member-cascade helper swallows it.
    const { tx } = makeTx({
      programs: { "prog-a": licensedProgram("sub-1", 0) },
      seatCounts: { "sub-1": 0 },
    });

    await expect(
      adjustActiveSeatCount(tx, { programId: "prog-a", delta: -1 }),
    ).rejects.toBeInstanceOf(SeatCountUnderflowError);
  });

  it("increments without a guard (two racing +1s both land)", async () => {
    const { tx, counts } = makeTx({
      programs: { "prog-a": licensedProgram("sub-1", 2) },
      seatCounts: { "sub-1": 2 },
    });

    const res = await adjustActiveSeatCount(tx, {
      programId: "prog-a",
      delta: 1,
    });

    expect(res).toEqual({ applied: true, balanceAfter: 3 });
    expect(counts["sub-1"]).toBe(3);
  });

  it("treats a zero delta as a no-op", async () => {
    const { tx, findUnique } = makeTx({ programs: {} });
    expect(
      await adjustActiveSeatCount(tx, { programId: "prog-a", delta: 0 }),
    ).toEqual({ applied: false, balanceAfter: null });
    expect(findUnique).not.toHaveBeenCalled();
  });
});
