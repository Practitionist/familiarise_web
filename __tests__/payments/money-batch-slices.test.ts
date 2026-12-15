/**
 * @jest-environment node
 */

/**
 * The ticker runs money batch jobs in bounded slices: two slices of N cover 2N
 * units, and a third slice in the same window finds nothing left to do.
 */

import { runAsRegisteredPlatform } from "../fixtures/gst-registered";
const earnings = new Map<string, { status: string; payoutId: string | null }>();
const payouts: { expertProfileId: string; createdAt: Date }[] = [];
const billedOrgs = new Set<string>();
const ORGS = ["org-a", "org-b", "org-c", "org-d"];

jest.mock("../../lib/payments/payouts/payout-controls", () =>
  jest.requireActual("../fixtures/payout-locks-open").payoutLocksOpen(),
);
jest.mock("../../lib/prisma", () => {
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
  const controls = jest.requireActual("../fixtures/payout-controls-open");
  const platformPayoutConfig = {
    findUnique: async () => controls.OPEN_CONTROLS_ROW,
  };
  const expertProfile = {
    findUnique: jest.fn(async () => ({
      msmeStatus: "NONE",
      writtenAgreementWithFamiliarise: false,
      payoutsPausedAt: null,
    })),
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
      findMany: jest.fn(
        async ({ where }: { where: { expertProfileId: string } }) =>
          readyFor(where.expertProfileId),
      ),
      updateMany: jest.fn(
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
      create: jest.fn(
        async ({ data }: { data: { expertProfileId: string } }) => {
          payouts.push({
            expertProfileId: data.expertProfileId,
            createdAt: new Date(),
          });
          return { id: `payout-${payouts.length}`, ...data };
        },
      ),
    },
    ledgerTransaction: { findMany: jest.fn(async () => []) },
    ledgerEntry: { groupBy: jest.fn(async () => []) },
  };
  return {
    __esModule: true,
    default: {
      platformPayoutConfig,
      expertEarnings: {
        groupBy: jest.fn(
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
        findFirst: jest.fn(async () => ({
          id: "pa-1",
          provider: "RAZORPAY",
          accountType: "BANK_ACCOUNT",
        })),
      },
      expertProfile,
      organization: {
        findMany: jest.fn(async ({ take }: { take: number }) =>
          ORGS.filter((o) => !billedOrgs.has(o))
            .slice(0, take)
            .map((id) => ({ id })),
        ),
      },
      $executeRaw: jest.fn(async () => 1),
      $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) =>
        fn(tx),
      ),
    },
  };
});
jest.mock("../../lib/redis", () => ({
  acquireLock: jest.fn(async () => "tok"),
  releaseLock: jest.fn(async () => undefined),
  isMockRedis: jest.fn(() => false),
  checkRedisHealth: jest.fn(async () => true),
  isRedisCircuitOpen: jest.fn(() => false),
}));
jest.mock("../../lib/payments/tax/tds-service", () => ({
  getCurrentFYCumulativePayments: jest.fn(),
  getFYDateRange: jest.fn(),
  getIndianFinancialYear: jest.fn(() => "2026-27"),
  recordTDSDeduction: jest.fn(),
  TDS_THRESHOLD_PAISE: 5_000_000,
}));
jest.mock("../../lib/novu/service", () => ({
  notifyPayoutProcessed: jest.fn(),
}));
jest.mock("../../lib/payments/billing/invoice-rollup", () => ({
  rollupOrgInvoiceAccruals: jest.fn(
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
jest.mock("../../lib/enterprise/system-events", () => ({
  recordSystemError: jest.fn(),
  recordSystemErrorSafe: jest.fn(),
  recordSystemEvent: jest.fn(),
  recordSystemEventSafe: jest.fn(),
}));

import { createPayoutBatchSlice } from "../../lib/payments/payouts/payout-service";
import { settleInvoiceAccruals } from "@/jobs/billing/settle-invoice-accruals";

beforeEach(() => {
  earnings.clear();
  payouts.length = 0;
  billedOrgs.clear();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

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
