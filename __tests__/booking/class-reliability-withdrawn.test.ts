/**
 * @vitest-environment node
 */

/**
 * A confirmed class void that stops being the host's (an outage declared or
 * ruled over it) withdraws the reliability flag the platform raised for it,
 * once the host misses left no longer meet the threshold.
 */
import { expect, it, vi } from "vitest";

vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { withdrawReliabilityFlag } from "@/lib/booking/class-sessions";
import type { Tx } from "@/lib/prisma";

const DAY = 86_400_000;
const NOW = new Date("2026-12-28T10:00:00.000Z");
const RAISED = { misses: 3, N: 8 };

/** The rows as the ledger's own select returns them: `outcomes` are the class's voids, a day apart. */
function txWith(flag: object | null, outcomes: string[]) {
  const create = vi.fn(async (_args: { data: object }) => ({ id: "e1" }));
  const tx = {
    appointment: {
      findUnique: vi.fn(async () => ({
        organizationId: null,
        class: { id: "c1", classPlan: { totalSessions: 8 } },
      })),
    },
    appointmentOccurrence: {
      findMany: vi.fn(async () =>
        outcomes.map((outcome, i) => {
          const at = new Date(NOW.getTime() - (i + 1) * DAY);
          return {
            id: `occ-${i}`,
            ordinal: i + 1,
            startsAt: at,
            endsAt: at,
            completionStatus: "VOIDED",
            movedAt: null,
            hostCancelledAt: null,
            voidedAt: at,
            outcome,
            outcomeConfirmedAt: outcome === "PLATFORM_OUTAGE" ? null : at,
          };
        }),
      ),
    },
    systemEvent: {
      findFirst: vi.fn(async () => flag && { context: flag }),
      create,
    },
  };
  return { tx: tx as unknown as Tx, create };
}

it("clears the flag when the relabel leaves two host misses of the three it was raised for", async () => {
  const { tx, create } = txWith(RAISED, [
    "PLATFORM_OUTAGE",
    "HOST_ABSENT",
    "HOST_ABSENT",
  ]);

  await withdrawReliabilityFlag(tx, "appt-1", NOW);

  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0].data).toMatchObject({
    correlationId: "class-reliability:c1",
    context: { cleared: true },
  });
});

it.each([
  [
    "three host misses are left",
    RAISED,
    ["PLATFORM_OUTAGE", "HOST_ABSENT", "CUT_SHORT", "HOST_ABSENT"],
  ],
  ["no flag was raised", null, ["PLATFORM_OUTAGE", "HOST_ABSENT"]],
  ["it was cleared already", { cleared: true }, ["PLATFORM_OUTAGE"]],
  [
    "an operator applied it",
    { applied: true, opsActionId: "o1" },
    ["PLATFORM_OUTAGE"],
  ],
])("writes nothing when %s", async (_why, flag, outcomes) => {
  const { tx, create } = txWith(flag, outcomes);

  await withdrawReliabilityFlag(tx, "appt-1", NOW);

  expect(create).not.toHaveBeenCalled();
});
