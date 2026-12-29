/**
 * The allocation idempotency key rides on the booking's one wrapper and names
 * its latest batch, the one a lost answer is retried for: week 2 of a plan takes
 * over from week 1. A batch sent with no key leaves the stored one alone.
 */

import { expect, it, vi } from "vitest";
import "./setup";

vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("../../lib/payments/payouts/earnings-hold", () => ({
  recomputeEarningsHold: vi.fn(async () => undefined),
}));

import { createAppointments } from "@/lib/booking/allocation/commit/create-appointments";
import type { Tx } from "@/lib/prisma";

const at = (days: number, minutes = 0) =>
  new Date(Date.UTC(2031, 2, 3 + days, 10, minutes));

function wrapperWorld(stampedKey: string | null) {
  const wrapper = {
    id: "apt-1",
    classId: "class-1",
    allocationIdempotencyKey: stampedKey,
    occurrences: [] as Record<string, unknown>[],
  };
  const updateMany = vi.fn(
    async ({
      where,
      data,
    }: {
      where: { id: string; allocationIdempotencyKey?: null };
      data: { allocationIdempotencyKey: string };
    }) => {
      if (
        where.id !== wrapper.id ||
        ("allocationIdempotencyKey" in where &&
          wrapper.allocationIdempotencyKey !== null)
      )
        return { count: 0 };
      wrapper.allocationIdempotencyKey = data.allocationIdempotencyKey;
      return { count: 1 };
    },
  );
  const update = vi.fn(
    async ({
      data,
    }: {
      data: {
        allocationIdempotencyKey?: string;
        occurrences: { create: Record<string, unknown>[] };
      };
    }) => {
      if (data.allocationIdempotencyKey !== undefined)
        wrapper.allocationIdempotencyKey = data.allocationIdempotencyKey;
      wrapper.occurrences.push(
        ...data.occurrences.create.map((o, i) => ({ ...o, id: `occ-${i}` })),
      );
      return wrapper;
    },
  );
  const tx = {
    expertProfile: { findFirst: async () => ({ id: "cp-1" }) },
    appointment: { updateMany, update },
    appointmentOccurrence: {
      aggregate: async () => ({ _max: { ordinal: 4 } }),
    },
    appointmentParticipant: {
      createMany: async () => ({ count: 0 }),
      updateMany: async () => ({ count: 0 }),
    },
  };
  return { wrapper, updateMany, update, tx: tx as unknown as Tx };
}

const allocate = (tx: Tx, key?: string) =>
  createAppointments(
    tx,
    "class",
    "class-1",
    [at(9), at(9, 30)],
    "host-user",
    undefined,
    undefined,
    null,
    "apt-1",
    key,
  );

it("stamps a later batch's key over the first's, so its retry replays", async () => {
  const world = wrapperWorld("batch-1-key");

  await allocate(world.tx, "batch-2-key");

  expect(world.wrapper.allocationIdempotencyKey).toBe("batch-2-key");
  expect(world.wrapper.occurrences).toHaveLength(1);
});

it("keeps the stored key when a batch carries none", async () => {
  const world = wrapperWorld("batch-1-key");

  await allocate(world.tx);

  expect(world.wrapper.allocationIdempotencyKey).toBe("batch-1-key");
});

it("stamps the key on a reused wrapper that has none yet", async () => {
  const world = wrapperWorld(null);

  await allocate(world.tx, "batch-1-key");

  expect(world.updateMany).toHaveBeenCalledWith({
    where: { id: "apt-1" },
    data: { allocationIdempotencyKey: "batch-1-key" },
  });
  expect(world.wrapper.allocationIdempotencyKey).toBe("batch-1-key");
});
