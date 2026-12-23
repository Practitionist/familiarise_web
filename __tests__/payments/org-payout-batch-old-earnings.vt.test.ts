/**
 * @vitest-environment node
 */

/**
 * The scheduled org batch starts each org's period at its oldest READY,
 * unbatched earning, so an earning that turned READY late is still paid.
 */
import { expect, it, vi } from "vitest";
const WINDOW = vi.hoisted(() => new Date("2026-11-02T20:00:00.000Z"));
const OLD = vi.hoisted(
  () => new Date(WINDOW.getTime() - 20 * 24 * 60 * 60 * 1000),
);
const earning = vi.hoisted(() => ({
  id: "oe-1",
  organizationId: "org-a",
  createdAt: OLD,
  grossAmountPaise: 100_000,
  platformFeePaise: 10_000,
  orgSharePaise: 90_000,
  refundedAmountPaise: 0,
  currency: "INR",
}));
type Range = { gte?: Date; lt: Date };
const inRange = vi.hoisted(
  () => (at: Date, r: Range) => (!r.gte || at >= r.gte) && at < r.lt,
);

vi.mock("../../lib/payments/payouts/payout-controls", async () =>
  (
    await vi.importActual<typeof import("../fixtures/payout-locks-open.vt")>(
      "../fixtures/payout-locks-open.vt",
    )
  ).payoutLocksOpen(),
);
vi.mock("../../lib/prisma", () => {
  const client = {
    platformPayoutConfig: {
      findUnique: async () =>
        (
          await vi.importActual<
            typeof import("../fixtures/payout-controls-open")
          >("../fixtures/payout-controls-open")
        ).OPEN_CONTROLS_ROW,
    },
    organizationEarnings: {
      groupBy: vi.fn(async ({ where }: { where: { createdAt: Range } }) =>
        inRange(earning.createdAt, where.createdAt)
          ? [
              {
                organizationId: earning.organizationId,
                _count: 1,
                _min: { createdAt: earning.createdAt },
              },
            ]
          : [],
      ),
      updateMany: vi.fn(async function ({
        where,
      }: {
        where: { createdAt?: Range };
      }) {
        return {
          count:
            !where.createdAt || inRange(earning.createdAt, where.createdAt)
              ? 1
              : 0,
        };
      }),
      findMany: vi.fn(async () => [earning]),
    },
    organizationPayoutAccount: {
      findUnique: vi.fn(async function () {
        return { status: "VERIFIED" };
      }),
    },
    organizationPayout: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async function ({ data }: { data: object }) {
        return {
          id: "op-1",
          ...data,
        };
      }),
      update: vi.fn(async function () {
        return {};
      }),
    },
    organization: { findUnique: vi.fn(async () => null) },
    orgAuditLog: {
      create: vi.fn(async function () {
        return {};
      }),
    },
    $transaction: vi.fn(
      async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(client),
    ),
  };
  return { __esModule: true, default: client };
});
vi.mock("../../lib/redis", () => ({
  acquireLock: vi.fn(async () => "tok"),
  releaseLock: vi.fn(async () => undefined),
}));
vi.mock("../../lib/maintenance", () => ({
  getActiveOrgMaintenanceWindow: vi.fn(async () => null),
}));
vi.mock("../../lib/compliance/tds", async () => ({
  ...(await vi.importActual<typeof import("../../lib/compliance/tds")>(
    "../../lib/compliance/tds",
  )),
  resolveEffectiveTdsRate: vi.fn(async () => 0.001),
}));
vi.mock("../../lib/payments/payouts/clawback-recovery", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/clawback-recovery")
  >("../../lib/payments/payouts/clawback-recovery")),
  recoverClawbackOnPayout: vi.fn(async () => 0),
}));

import { createOrgPayoutBatches } from "@/lib/payments/payouts/org-payout-service";

it("starts no organisation once the run is out of time and reports it as remaining", async () => {
  const r = await createOrgPayoutBatches({
    periodEnd: WINDOW,
    limit: 10,
    pastDeadline: () => true,
  });
  expect(r).toMatchObject({ payoutsCreated: 0, failed: 0, remaining: 1 });
});

it("batches an org READY earning created 20 days before the window", async () => {
  const r = await createOrgPayoutBatches({ periodEnd: WINDOW, limit: 10 });
  expect(r).toMatchObject({ payoutsCreated: 1, failed: 0, remaining: 0 });
  expect(r.errors).toEqual([]);
});
