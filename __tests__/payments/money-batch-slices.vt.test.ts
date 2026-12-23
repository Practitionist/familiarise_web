/**
 * @vitest-environment node
 */

/**
 * The ticker runs money batch jobs in bounded slices: two slices of N cover 2N
 * units, and a third slice in the same window finds nothing left to do.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runAsRegisteredPlatform } from "../fixtures/gst-registered";
const earnings = vi.hoisted(
  () => new Map<string, { status: string; payoutId: string | null }>(),
);
const payouts: { expertProfileId: string; createdAt: Date }[] = vi.hoisted(
  () => [],
);
const billedOrgs = vi.hoisted(() => new Set<string>());
const ORGS = vi.hoisted(() => ["org-a", "org-b", "org-c", "org-d"]);

vi.mock("../../lib/payments/payouts/payout-controls", async () =>
  (
    await vi.importActual<typeof import("../fixtures/payout-locks-open.vt")>(
      "../fixtures/payout-locks-open.vt",
    )
  ).payoutLocksOpen(),
);
vi.mock("../../lib/prisma", async () => {
  const readyFor = (consultantProfileId: string) =>
    [...earnings.entries()]
      .filter(
        ([id, e]) =>
          id.startsWith(consultantProfileId) &&
          e.status === "READY" &&
          e.payoutId === null,
      )
      .map(([id]) => ({
        id,
        expertSharePaise: 100_000,
        refundedSharePaise: 0,
      }));
  const controls = await vi.importActual<
    typeof import("../fixtures/payout-controls-open")
  >("../fixtures/payout-controls-open");
  const platformPayoutConfig = {
    findUnique: async () => controls.OPEN_CONTROLS_ROW,
  };
  const expertProfile = {
    findUnique: vi.fn(async function () {
      return {
        msmeStatus: "NONE",
        writtenAgreementWithFamiliarise: false,
        payoutsPausedAt: null,
      };
    }),
  };
  const tx = {
    platformPayoutConfig,
    expertProfile,
    payoutAccount: {
      findFirst: async () => ({
        id: "pa-1",
        provider: "RAZORPAY",
        accountType: "BANK_ACCOUNT",
      }),
    },
    expertEarnings: {
      findMany: vi.fn(
        async ({ where }: { where: { expertProfileId: string } }) =>
          readyFor(where.expertProfileId),
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: { in: string[] } };
          data: { payoutId: string; status: string };
        }) => {
          for (const id of where.id.in) earnings.set(id, data);
          return { count: where.id.in.length };
        },
      ),
    },
    expertPayout: {
      aggregate: async () => controls.TRUSTED_EXPERT_PAYOUTS,
      create: vi.fn(async ({ data }: { data: { expertProfileId: string } }) => {
        payouts.push({
          expertProfileId: data.expertProfileId,
          createdAt: new Date(),
        });
        return { id: `payout-${payouts.length}`, ...data };
      }),
    },
    ledgerTransaction: { findMany: vi.fn(async () => []) },
    ledgerEntry: { groupBy: vi.fn(async () => []) },
  };
  return {
    __esModule: true,
    default: {
      platformPayoutConfig,
      expertEarnings: {
        groupBy: vi.fn(
          async ({
            where,
          }: {
            where: {
              expertProfile?: {
                payouts?: { none: { createdAt: { gte: Date } } };
              };
            };
          }) => {
            const since = where.expertProfile?.payouts?.none.createdAt.gte;
            return ["cp-1", "cp-2", "cp-3", "cp-4"]
              .filter((cp) => readyFor(cp).length > 0)
              .filter(
                (cp) =>
                  !since ||
                  !payouts.some(
                    (p) => p.expertProfileId === cp && p.createdAt >= since,
                  ),
              )
              .map((consultantProfileId) => ({
                expertProfileId: consultantProfileId,
                _sum: { expertSharePaise: 100_000 },
              }));
          },
        ),
      },
      payoutAccount: {
        findFirst: vi.fn(async function () {
          return {
            id: "pa-1",
            provider: "RAZORPAY",
            accountType: "BANK_ACCOUNT",
          };
        }),
      },
      expertProfile,
      organization: {
        findMany: vi.fn(async ({ take }: { take: number }) =>
          ORGS.filter((o) => !billedOrgs.has(o))
            .slice(0, take)
            .map((id) => ({ id })),
        ),
      },
      $executeRaw: vi.fn(async () => 1),
      $transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) =>
        fn(tx),
      ),
    },
  };
});
vi.mock("../../lib/redis", () => ({
  acquireLock: vi.fn(async () => "tok"),
  releaseLock: vi.fn(async () => undefined),
  isMockRedis: vi.fn(() => false),
  checkRedisHealth: vi.fn(async () => true),
  isRedisCircuitOpen: vi.fn(() => false),
}));
vi.mock("../../lib/payments/tax/tds-service", () => ({
  getCurrentFYCumulativePayments: vi.fn(),
  getFYDateRange: vi.fn(),
  getIndianFinancialYear: vi.fn(() => "2026-27"),
  recordTDSDeduction: vi.fn(),
  TDS_THRESHOLD_PAISE: 5_000_000,
}));
vi.mock("../../lib/novu/service", () => ({
  notifyPayoutProcessed: vi.fn(),
}));
vi.mock("../../lib/payments/billing/invoice-rollup", () => ({
  rollupOrgInvoiceAccruals: vi.fn(
    async ({ organizationId }: { organizationId: string }) => {
      billedOrgs.add(organizationId);
      return {
        invoiceId: `inv-${organizationId}`,
        invoiceNumber: "N",
        billedPaymentCount: 1,
        totalPaise: 100,
      };
    },
  ),
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemError: vi.fn(),
  recordSystemErrorSafe: vi.fn(),
  recordSystemEvent: vi.fn(),
  recordSystemEventSafe: vi.fn(),
}));

import { createPayoutBatchSlice } from "../../lib/payments/payouts/payout-service";
import { settleInvoiceAccruals } from "@/jobs/billing/settle-invoice-accruals";

beforeEach(() => {
  earnings.clear();
  payouts.length = 0;
  billedOrgs.clear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it("batches each consultant once per window across slices of two", async () => {
  for (const cp of ["cp-1", "cp-2", "cp-3", "cp-4"]) {
    earnings.set(`${cp}-e1`, { status: "READY", payoutId: null });
  }
  const windowStart = new Date(Date.now() - 60_000);

  const runs = [];
  for (let i = 0; i < 3; i++)
    runs.push(await createPayoutBatchSlice({ limit: 2, windowStart }));
  expect(runs.map((r) => [r.minted, r.remaining])).toEqual([
    [2, 2],
    [2, 0],
    [0, 0],
  ]);

  // A READY earning released mid-window waits for the next window.
  earnings.set("cp-1-e2", { status: "READY", payoutId: null });
  expect((await createPayoutBatchSlice({ limit: 2, windowStart })).minted).toBe(
    0,
  );
  expect(payouts).toHaveLength(4);
});

it("starts no further consultant once the run is out of time and reports the rest as remaining", async () => {
  for (const cp of ["cp-1", "cp-2", "cp-3", "cp-4"]) {
    earnings.set(`${cp}-e1`, { status: "READY", payoutId: null });
  }
  let asked = 0;
  // In time for the first consultant, out of time from the second.
  const pastDeadline = () => ++asked > 1;

  const run = await createPayoutBatchSlice({ limit: 10, pastDeadline });

  expect([run.minted, run.remaining]).toEqual([1, 3]);
  expect(payouts).toHaveLength(1);
});

it("invoices each org once across slices of two", async () => {
  const runs = [];
  for (let i = 0; i < 3; i++)
    runs.push(await settleInvoiceAccruals({ limit: 2 }));
  // `remaining` peeks one row past the slice, so it is a lower bound.
  expect(runs.map((r) => [r.invoicesCreated, r.remaining])).toEqual([
    [2, 1],
    [2, 0],
    [0, 0],
  ]);
});

// The accrual rollup issues GST invoices only for a GST-registered platform.
runAsRegisteredPlatform();
