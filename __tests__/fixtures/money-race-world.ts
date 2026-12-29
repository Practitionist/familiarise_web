/**
 * An in-memory world for racing money writers against each other: expert
 * earnings with their holds, payouts, payments with their disputes and refunds,
 * and wallet accounts. Writers interleave by awaiting the same shared rows, so
 * the only thing standing between them is the predicate each CAS repeats in its
 * `where` clause. A transaction that throws is rolled back to its snapshot.
 */

import { vi } from "vitest";
import { memTable, matchesWhere, type Row, type Where } from "./mem-db";
import {
  OPEN_CONTROLS_ROW,
  TRUSTED_EXPERT_PAYOUTS,
  UNPAUSED_EXPERT,
} from "./payout-controls-open";

export type { Row };

export const state = {
  earnings: [] as Row[],
  holds: [] as Row[],
  payouts: [] as Row[],
  payments: [] as Row[],
  disputes: [] as Row[],
  billing: [] as Row[],
};

/** One-shot callbacks that run after a specific read, to land a rival write mid-transaction. */
export const hooks: {
  afterReadyEarningsRead: (() => Promise<void>) | null;
  afterOpenPayoutEarningsRead: (() => Promise<void>) | null;
  afterApprovedPayoutsRead: (() => Promise<void>) | null;
} = {
  afterReadyEarningsRead: null,
  afterOpenPayoutEarningsRead: null,
  afterApprovedPayoutsRead: null,
};

async function runOnce(key: keyof typeof hooks): Promise<void> {
  const hook = hooks[key];
  hooks[key] = null;
  if (hook) await hook();
}

function sum(rows: Row[], key: string): number {
  return rows.reduce((acc, r) => acc + Number(r[key] ?? 0), 0);
}

const earningsBase = memTable(state.earnings, "ce");

export const earningsTable = {
  ...earningsBase,
  findMany: vi.fn(async (args: { where?: Where; select?: Row } = {}) => {
    const rows = await earningsBase.findMany(args);
    if (args.where?.status === "READY" && args.where?.payoutId === null) {
      await runOnce("afterReadyEarningsRead");
    }
    if (args.where?.status === "BATCHED" && args.where?.paymentId) {
      await runOnce("afterOpenPayoutEarningsRead");
    }
    return rows;
  }),
  groupBy: vi.fn(
    async (args: {
      where?: Where;
      having?: { expertSharePaise?: { _sum?: { gte?: number } } };
    }) => {
      const matched = state.earnings.filter((r) => matchesWhere(r, args.where));
      const byProfile = new Map<string, Row[]>();
      for (const r of matched) {
        const key = String(r.expertProfileId);
        byProfile.set(key, [...(byProfile.get(key) ?? []), r]);
      }
      const floor = args.having?.expertSharePaise?._sum?.gte ?? 0;
      return [...byProfile.entries()]
        .map(([expertProfileId, rows]) => ({
          expertProfileId,
          _sum: { expertSharePaise: sum(rows, "expertSharePaise") },
        }))
        .filter((g) => g._sum.expertSharePaise >= floor);
    },
  ),
  aggregate: vi.fn(async (args: { where?: Where }) => {
    const matched = state.earnings.filter((r) => matchesWhere(r, args.where));
    return {
      _sum: {
        expertSharePaise: sum(matched, "expertSharePaise"),
        refundedSharePaise: sum(matched, "refundedSharePaise"),
      },
    };
  }),
};

export const holdsTable = memTable(state.holds, "hold");
const payoutsBase = memTable(state.payouts, "po");
export const payoutsTable = {
  ...payoutsBase,
  // The mint's risk gates read the expert's completed payouts; this world's expert is trusted.
  aggregate: vi.fn(async () => TRUSTED_EXPERT_PAYOUTS),
  create: vi.fn(async (args: { data: Row }) =>
    payoutsBase.create({
      data: { retryCount: 0, createdAt: new Date(), ...args.data },
    }),
  ),
  findMany: vi.fn(async (args: { where?: Where } = {}) => {
    const rows = await payoutsBase.findMany(args);
    if (args.where?.status === "APPROVED")
      await runOnce("afterApprovedPayoutsRead");
    return rows.map((r) => ({
      ...r,
      payoutAccount: {
        razorpayFundAccId: "fa_1",
        accountType: "BANK_ACCOUNT",
        isVerified: true,
        payoutsAllowedFromAt: null,
        payoutsFrozenAt: null,
      },
      expertProfile: {
        payoutAccounts: [],
        user: { name: "E", email: "e@x.co" },
      },
    }));
  }),
};

export const paymentsTable = memTable(state.payments, "pay");

export const disputesTable = {
  ...memTable(state.disputes, "dsp"),
  create: vi.fn(async (args: { data: Row }) => {
    const row: Row = { id: `dsp-${state.disputes.length + 1}`, ...args.data };
    state.disputes.push(row);
    const payment = state.payments.find((p) => p.id === row.paymentId);
    if (payment && Array.isArray(payment.disputes)) payment.disputes.push(row);
    return { ...row };
  }),
};

export const billingTable = {
  ...memTable(state.billing, "ba"),
  findUniqueOrThrow: vi.fn(async (args: { where: Where; select?: Row }) => {
    const hit = state.billing.find((r) => matchesWhere(r, args.where));
    if (!hit) throw new Error("No BillingAccount found");
    return { ...hit };
  }),
};

const noop = {
  updateMany: vi.fn(async function () {
    return { count: 0 };
  }),
};

type Undo = () => void;

/** A table whose writes are journaled so a throwing transaction can undo only its own. */
function journaled<
  T extends {
    updateMany: (args: {
      where?: Where;
      data: Row;
    }) => Promise<{ count: number }>;
    create: (args: { data: Row }) => Promise<Row>;
    createMany: (args: { data: Row[] }) => Promise<{ count: number }>;
  },
>(table: T, rows: Row[], undo: Undo[]): T {
  return {
    ...table,
    updateMany: async (args: { where?: Where; data: Row }) => {
      const hits = rows
        .filter((r) => matchesWhere(r, args.where))
        .map((row) => ({
          row,
          prev: Object.fromEntries(
            Object.keys(args.data).map((k) => [k, row[k]]),
          ),
        }));
      // memTable writes synchronously, so the written values are readable before the await.
      const pending = table.updateMany(args);
      const written = hits.map(({ row }) =>
        Object.fromEntries(Object.keys(args.data).map((k) => [k, row[k]])),
      );
      const out = await pending;
      undo.push(() =>
        hits.forEach(({ row, prev }, i) => {
          for (const k of Object.keys(prev)) {
            if (Object.is(row[k], written[i][k])) row[k] = prev[k];
          }
        }),
      );
      return out;
    },
    create: async (args: { data: Row }) => {
      const start = rows.length;
      const pending = table.create(args);
      const added = rows.slice(start);
      const out = await pending;
      undo.push(() => removeRows(rows, added));
      return out;
    },
    createMany: async (args: { data: Row[] }) => {
      const start = rows.length;
      const pending = table.createMany(args);
      const added = rows.slice(start);
      const out = await pending;
      undo.push(() => removeRows(rows, added));
      return out;
    },
  };
}

/** Removes exactly these row objects, leaving rows a rival transaction added. */
function removeRows(rows: Row[], gone: Row[]) {
  for (const row of gone) {
    const i = rows.indexOf(row);
    if (i >= 0) rows.splice(i, 1);
  }
}

const expertProfileTable = {
  findUnique: vi.fn(async function () {
    return {
      userId: "u-expert",
      msmeStatus: "NONE",
      writtenAgreementWithFamiliarise: false,
      ...UNPAUSED_EXPERT,
    };
  }),
};

function buildTx(undo: Undo[]) {
  return {
    // The payout lock; this world runs one statement at a time.
    $queryRaw: vi.fn(async () => []),
    ledgerTransaction: { findMany: vi.fn(async () => []) },
    platformPayoutConfig: { findUnique: async () => OPEN_CONTROLS_ROW },
    expertProfile: expertProfileTable,
    expertEarnings: journaled(earningsTable, state.earnings, undo),
    organizationEarnings: memTable([], "oe"),
    earningsHold: journaled(holdsTable, state.holds, undo),
    expertPayout: journaled(payoutsTable, state.payouts, undo),
    organizationPayout: noop,
    payment: paymentsTable,
    dispute: disputesTable,
    billingAccount: billingTable,
    payoutAccount: payoutAccountTable,
  };
}

/** The expert's verified default account, which the mint reads in its transaction. */
const payoutAccountTable = {
  findFirst: vi.fn(async function () {
    return {
      id: "pa-1",
      provider: "RAZORPAY",
      accountType: "BANK_ACCOUNT",
      payoutsAllowedFromAt: null,
      payoutsFrozenAt: null,
    };
  }),
};

/** Commits as it goes; a throw undoes just the writes this transaction made. */
async function transaction<T>(
  fn: (t: ReturnType<typeof buildTx>) => Promise<T>,
): Promise<T> {
  const undo: Undo[] = [];
  try {
    return await fn(buildTx(undo));
  } catch (err) {
    undo.reverse().forEach((u) => u());
    throw err;
  }
}

export const prismaStub = {
  ...buildTx([]),
  $transaction: vi.fn(transaction),
};

export function resetRaceWorld() {
  Object.values(state).forEach((rows) => rows.splice(0, rows.length));
  hooks.afterReadyEarningsRead = null;
  hooks.afterOpenPayoutEarningsRead = null;
  hooks.afterApprovedPayoutsRead = null;
}

/** A payment with the relation arrays the payout gates filter on. */
export function seedPayment(id = "pay-1"): Row {
  const payment: Row = {
    id,
    appointment: null,
    userId: "u-buyer",
    paymentIntent: `order_${id}`,
    gatewayPaymentId: `gw_${id}`,
    amountPaise: 1_000_000,
    paymentStatus: "SUCCEEDED",
    organizationId: null,
    disputes: [] as Row[],
    refunds: [] as Row[],
  };
  state.payments.push(payment);
  return payment;
}

export function seedEarning(over: Row = {}): Row {
  const payment =
    state.payments.find((p) => p.id === (over.paymentId ?? "pay-1")) ??
    seedPayment(String(over.paymentId ?? "pay-1"));
  const row: Row = {
    id: `ce-${state.earnings.length + 1}`,
    expertProfileId: "cp-1",
    paymentId: payment.id,
    payment,
    // The batch leaves out a paused expert by this relation.
    expertProfile: UNPAUSED_EXPERT,
    status: "READY",
    payoutId: null,
    expertSharePaise: 400_000,
    refundedSharePaise: 0,
    preHoldStatus: null,
    cycleOrdinal: null,
    holdUntilAt: new Date(0),
    ...over,
  };
  // The payout relation reads live, so a relation filter sees the payout's current status.
  Object.defineProperty(row, "payout", {
    enumerable: true,
    get: () => state.payouts.find((p) => p.id === row.payoutId) ?? null,
  });
  state.earnings.push(row);
  return row;
}
