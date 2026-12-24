/**
 * @vitest-environment node
 */

// Invariant: a batch never claims an earning while money is owed back on its
// payment (a refund in flight, an active dispute, an owed-refund marker). The
// earning stays READY for a later batch, and the amount shown as available
// leaves it out.

import { beforeEach, expect, it, vi, type Mock } from "vitest";
import {
  matchesWhere,
  type memTable,
  type Row,
  type Where,
} from "../fixtures/mem-db.vt";

const CP = "cp_1";
const ORG = "org_1";
const CREATED = new Date("2026-11-01T00:00:00.000Z");

vi.mock("../../lib/payments/payouts/payout-controls", async () =>
  (
    await vi.importActual<typeof import("../fixtures/payout-locks-open.vt")>(
      "../fixtures/payout-locks-open.vt",
    )
  ).payoutLocksOpen(),
);
vi.mock("../../lib/prisma", async () => {
  const mem = await vi.importActual<typeof import("../fixtures/mem-db.vt")>(
    "../fixtures/mem-db.vt",
  );
  const sum = (rows: Row[], key: string) =>
    rows.reduce((s, r) => s + Number(r[key] ?? 0), 0);
  const consultantRows: Row[] = [];
  const hits = (where: Where) =>
    consultantRows.filter((r) => mem.matchesWhere(r, where));
  const expertEarnings = {
    ...mem.memTable(consultantRows, "ce"),
    groupBy: vi.fn(async ({ where }: { where: Where }) =>
      hits(where).length
        ? [
            {
              expertProfileId: "cp_1",
              _sum: {
                expertSharePaise: sum(hits(where), "expertSharePaise"),
              },
            },
          ]
        : [],
    ),
    aggregate: vi.fn(async function ({ where }: { where: Where }) {
      return {
        _sum: {
          expertSharePaise: sum(hits(where), "expertSharePaise"),
          refundedSharePaise: sum(hits(where), "refundedSharePaise"),
        },
      };
    }),
  };
  const controls = await vi.importActual<
    typeof import("../fixtures/payout-controls-open")
  >("../fixtures/payout-controls-open");
  const client = {
    platformPayoutConfig: {
      findUnique: async () => controls.OPEN_CONTROLS_ROW,
    },
    expertEarnings,
    organizationEarnings: mem.memTable([], "oe"),
    expertPayout: {
      aggregate: async () => controls.TRUSTED_EXPERT_PAYOUTS,
      create: vi.fn(async function ({ data }: { data: Row }) {
        return {
          id: "po_1",
          ...data,
        };
      }),
    },
    organizationPayout: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async function ({ data }: { data: Row }) {
        return {
          id: "op_1",
          ...data,
        };
      }),
      update: vi.fn(async function () {
        return {};
      }),
    },
    payoutAccount: {
      findFirst: vi.fn(async function () {
        return {
          id: "pa_1",
          provider: "RAZORPAY",
          accountType: "BANK_ACCOUNT",
          isVerified: true,
        };
      }),
    },
    organizationPayoutAccount: {
      findUnique: vi.fn(async function () {
        return { id: "opa_1", status: "VERIFIED" };
      }),
    },
    expertProfile: { findUnique: vi.fn(async () => null) },
    expertTaxInfo: { findUnique: vi.fn(async () => null) },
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
  isMockRedis: vi.fn(() => false),
  checkRedisHealth: vi.fn(async () => true),
  isRedisCircuitOpen: vi.fn(() => false),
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
  outstandingClawbackPaise: vi.fn(async () => 0),
  recoverClawbackOnPayout: vi.fn(async () => 0),
}));

import {
  checkPayoutEligibility,
  createPayoutBatch,
} from "@/lib/payments/payouts/payout-service";
import { createOrgPayoutBatch } from "@/lib/payments/payouts/org-payout-service";
import {
  DISPUTE_GATED_PAYMENT_WHERE,
  REFUND_GATED_PAYMENT_WHERE,
} from "@/lib/payments/payouts/shared-lifecycle";
import prisma from "@/lib/prisma";
import {
  MONEY_OWED_PAYMENT,
  NO_MONEY_OWED_PAYMENT,
} from "@/scripts/earnings/release-earnings";

type Table = ReturnType<typeof memTable>;
const consultantRows = await vi.hoisted(async () => {
  const { default: prisma } = await import("@/lib/prisma");
  return (prisma.expertEarnings as unknown as Table).rows;
});
const orgRows = (prisma.organizationEarnings as unknown as Table).rows;
const consultantPayoutCreate = prisma.expertPayout.create as Mock;
const orgPayoutUpdate = prisma.organizationPayout.update as Mock;

const clean = { refundOwedKey: null, refunds: [], disputes: [] };
const payments: Record<string, Row> = {
  ok: { id: "pay_ok", ...clean },
  marker: { id: "pay_marker", ...clean, refundOwedKey: "cancel:appt_1" },
  dispute: {
    id: "pay_dispute",
    ...clean,
    disputes: [{ status: "NEEDS_RESPONSE" }],
  },
  refund: {
    id: "pay_refund",
    ...clean,
    refunds: [{ amountPaise: 5_000, status: "SUCCEEDED", cascadedAt: null }],
  },
};

const GATED = ["marker", "dispute", "refund"] as const;

beforeEach(() => {
  vi.clearAllMocks();
  consultantRows.splice(
    0,
    consultantRows.length,
    ...Object.entries(payments).map(([key, payment]) => ({
      id: `ce_${key}`,
      expertProfileId: CP,
      expertProfile: { payoutsPausedAt: null },
      status: "READY",
      payoutId: null,
      expertSharePaise: 40_000,
      refundedSharePaise: 0,
      payment,
    })),
  );
  orgRows.splice(
    0,
    orgRows.length,
    ...Object.entries(payments).map(([key, payment]) => ({
      id: `oe_${key}`,
      organizationId: ORG,
      status: "READY",
      orgPayoutId: null,
      createdAt: CREATED,
      grossAmountPaise: 100_000,
      platformFeePaise: 10_000,
      orgSharePaise: 40_000,
      refundedAmountPaise: 0,
      currency: "INR",
      payment,
    })),
  );
});

it("the consultant batch pays the clean earning and leaves each money-owed one READY", async () => {
  const run = await createPayoutBatch();

  expect(run).toMatchObject({ minted: 1, failed: 0 });
  expect(consultantPayoutCreate.mock.calls[0][0].data.amountPaise).toBe(40_000);
  const byId = Object.fromEntries(consultantRows.map((r) => [r.id, r]));
  expect(byId.ce_ok).toMatchObject({ status: "BATCHED", payoutId: "po_1" });
  for (const key of GATED) {
    expect(byId[`ce_${key}`]).toMatchObject({
      status: "READY",
      payoutId: null,
    });
  }
});

it("the amount shown as available leaves the money-owed earnings out", async () => {
  const eligibility = await checkPayoutEligibility(CP);
  expect(eligibility.readyAmount).toBe(40_000);
});

it("the organisation batch pays the clean earning and leaves each money-owed one READY", async () => {
  const out = await createOrgPayoutBatch(
    ORG,
    new Date(CREATED.getTime() - 1_000),
    new Date(CREATED.getTime() + 1_000),
  );

  expect(out.earningsCount).toBe(1);
  expect(orgPayoutUpdate.mock.calls[0][0].data.netPayoutPaise).toBe(40_000);
  const byId = Object.fromEntries(orgRows.map((r) => [r.id, r]));
  expect(byId.oe_ok).toMatchObject({ status: "BATCHED", orgPayoutId: "op_1" });
  for (const key of GATED) {
    expect(byId[`oe_${key}`]).toMatchObject({
      status: "READY",
      orgPayoutId: null,
    });
  }
});

it("the batching form and the claim-gate forms are one set of clauses", () => {
  const cases: Row[] = [
    ...Object.values(payments),
    { ...clean, refunds: [{ amountPaise: 5_000, status: "PENDING" }] },
    { ...clean, refunds: [{ amountPaise: 5_000, status: "FAILED" }] },
    { ...clean, disputes: [{ status: "WON" }] },
  ];
  for (const payment of cases) {
    const owed = Object.values(MONEY_OWED_PAYMENT).some((clause) =>
      matchesWhere(payment, clause),
    );
    expect(matchesWhere(payment, NO_MONEY_OWED_PAYMENT)).toBe(!owed);
    expect(
      matchesWhere(payment, DISPUTE_GATED_PAYMENT_WHERE) ||
        matchesWhere(payment, REFUND_GATED_PAYMENT_WHERE),
    ).toBe(owed);
  }
});
