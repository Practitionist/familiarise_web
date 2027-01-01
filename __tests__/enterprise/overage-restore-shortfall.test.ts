/**
 * @vitest-environment node
 */

/**
 * A timed-out member overage on a wallet parent whose org has spent the wallet
 * below the base: the claim commits, the wallet gives what it holds, the rest
 * books as ORG_RECEIVABLE, and the run carries on past any row that throws.
 */
import { describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    overageEvent: { findMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
vi.mock("../../lib/email/senders/money", () => ({
  sendOrgOperationalEmail: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/novu/org-workflows", () => ({
  notifyMemberOverageTimedOut: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));

import prisma from "../../lib/prisma";
import { recordSystemErrorSafe } from "../../lib/enterprise/system-events";
import { FINANCIAL_JOB_NAMES } from "../../lib/cron/financial-jobs";
import { runTimeoutMemberOverages } from "../../jobs/billing/timeout-member-overages";
import { jobOutcome } from "../../lib/cron/job-outcome";

type Entry = { key: string; accountId: string; dir: string; paise: number };

/** Parent pN is wallet-funded off billing account baN; every overage carved 40,000 paise. */
function world(balances: Record<string, number>) {
  const amount: Record<string, number> = { p1: 60_000, p2: 60_000 };
  const walletLeg: Record<string, number> = { ...amount };
  const entries: Entry[] = [];
  const posted = new Set<string>();
  const n = (id: string) => id.replace(/\D/g, "");
  const tx = {
    overageEvent: {
      updateMany: async () => ({ count: 1 }),
      findFirst: async ({
        where,
      }: {
        where: { id: string; batchKey?: unknown };
      }) =>
        // No part of a charge was given back for a session never held.
        where.batchKey
          ? null
          : {
              id: where.id,
              basePaise: 40_000,
              overageBehavior: "CHARGE_MEMBER",
              payment: {
                id: `side${n(where.id)}`,
                parentPaymentId: `p${n(where.id)}`,
              },
            },
      count: async () => 0,
    },
    payment: {
      findUnique: async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        billableToOrgInvoiceId: null,
        billingAccountId: `ba${n(where.id)}`,
      }),
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) => ({
        amountPaise: amount[where.id],
        refunds: [],
        disputes: [],
      }),
      updateMany: async (a: {
        where: { id: string };
        data: { amountPaise: { increment: number } };
      }) => {
        amount[a.where.id] += a.data.amountPaise.increment;
        return { count: 1 };
      },
    },
    paymentLeg: {
      findUnique: async (a: {
        where: { paymentId_source: { paymentId: string; source: string } };
      }) =>
        a.where.paymentId_source.source === "WALLET"
          ? { amountPaise: walletLeg[a.where.paymentId_source.paymentId] }
          : null,
      update: async (a: {
        where: { paymentId_source: { paymentId: string } };
        data: { amountPaise: { increment: number } };
      }) => {
        walletLeg[a.where.paymentId_source.paymentId] +=
          a.data.amountPaise.increment;
      },
    },
    billingAccount: {
      updateMany: async (a: {
        where: { id: string; walletBalancePaise: null | { gte: number } };
        data: { walletBalancePaise: number | { decrement: number } };
      }) => {
        const gte = a.where.walletBalancePaise?.gte;
        if (gte === undefined || balances[a.where.id] < gte) {
          return { count: 0 };
        }
        balances[a.where.id] -= (
          a.data.walletBalancePaise as { decrement: number }
        ).decrement;
        return { count: 1 };
      },
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) => ({
        walletBalancePaise: balances[where.id],
        ownerOrgId: "org1",
      }),
    },
    // No open dispute holds any of the wallet.
    dispute: { findMany: async () => [] },
    ledgerTransaction: {
      count: async () => 0,
      findFirst: async () => null,
      findUnique: async ({ where }: { where: { idempotencyKey: string } }) =>
        where.idempotencyKey.startsWith("booking:") ||
        posted.has(where.idempotencyKey)
          ? { id: "t" }
          : null,
      create: async ({
        data,
      }: {
        data: {
          idempotencyKey: string;
          entries: {
            create: {
              accountId: string;
              direction: string;
              amountPaise: bigint;
            }[];
          };
        };
      }) => {
        posted.add(data.idempotencyKey);
        for (const e of data.entries.create) {
          entries.push({
            key: data.idempotencyKey,
            accountId: e.accountId.split("|")[0],
            dir: e.direction,
            paise: Number(e.amountPaise),
          });
        }
        return { id: data.idempotencyKey };
      },
    },
    ledgerAccount: { createMany: async () => ({ count: 0 }) },
    expertEarnings: { findMany: async () => [] },
    organizationEarnings: { findMany: async () => [] },
  };
  return { tx, amount, walletLeg, entries };
}

describe("timed-out member overage on a short wallet", () => {
  it("books the shortfall as ORG_RECEIVABLE and processes every other row", async () => {
    const balances = { ba1: 15_000, ba2: 100_000 };
    const w = world(balances);
    const assignment = {
      orgMembership: { userId: "u1" },
      program: {
        name: "P",
        contract: { organization: { id: "org1", name: "Org" } },
      },
    };
    const mocked = prisma as unknown as {
      overageEvent: { findMany: Mock };
      $transaction: Mock;
    };
    mocked.overageEvent.findMany.mockResolvedValue(
      ["ov1", "ov3", "ov2"].map((id) => ({
        id,
        marginalPaise: 47_200,
        currency: "INR",
        programAssignment: assignment,
      })),
    );
    mocked.$transaction.mockImplementation(
      async (fn: (tx: unknown) => Promise<unknown>) => {
        const next = mocked.$transaction.mock.calls.length;
        if (next === 2) throw new Error("serialization failure");
        return fn(w.tx);
      },
    );

    const stats = await runTimeoutMemberOverages({ limit: 10 });

    expect(stats).toEqual({ scanned: 3, timedOut: 2, failed: 1 });
    // A row that threw reads the run as partial, never as a plain success.
    expect(jobOutcome(stats)).toBe("partial_failure");
    expect(balances).toEqual({ ba1: 0, ba2: 60_000 });
    // Only the wallet-covered part joins the leg, so the legs still sum to the amount.
    expect(w.amount).toEqual({ p1: 75_000, p2: 100_000 });
    expect(w.walletLeg).toEqual(w.amount);
    const shortfall = w.entries
      .filter((e) => e.key === "overage-restore:ov1")
      .map(({ accountId, dir, paise }) => [accountId, dir, paise]);
    expect(shortfall).toEqual([
      ["WALLET", "DEBIT", 15_000],
      ["ORG_RECEIVABLE", "DEBIT", 25_000],
      ["DISCOUNT", "CREDIT", 40_000],
    ]);
    expect(recordSystemErrorSafe).toHaveBeenCalledTimes(1);
    expect((recordSystemErrorSafe as Mock).mock.calls[0][0].context).toEqual({
      receivableOverageEventIds: ["ov1"],
      errors: [{ overageEventId: "ov3", error: "serialization failure" }],
    });
  });

  it("holds the abandoned-overage sweep in DEGRADED maintenance", () => {
    expect(FINANCIAL_JOB_NAMES.has("sweep-abandoned-overage-charges")).toBe(
      true,
    );
  });
});
