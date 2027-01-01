/**
 * @vitest-environment node
 */

// The free instant payout: flag gate, the approval limit, once per
// IST day, and a READY row claimed by exactly one of instant and Monday batch.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
type Earning = {
  id: string;
  expertProfileId: string;
  status: string;
  payoutId: string | null;
  expertSharePaise: number;
  refundedSharePaise: number;
};
type Payout = { id: string; idempotencyKey: string; status: string };

const CP = vi.hoisted(() => "cp_1");
/** A stored ₹5,000 automatic-approval limit with no cap; the expert has a large completed payout, so only the limit can hold. */
const mockControls = vi.hoisted(() => ({
  id: "singleton",
  payoutsStopped: false,
  autoApproveLimitPaise: 500_000,
  perPayoutCapPaise: null,
  platformDailyCapPaise: null,
  expertDailyCapPaise: null,
  updatedAt: new Date(0),
}));
const mockCompleted = {
  _count: { _all: 1 },
  _max: { amountPaise: 10_000_000 },
};
const store = vi.hoisted(() => ({
  earnings: [] as Earning[],
  payouts: [] as Payout[],
}));
const flags = vi.hoisted(() => ({ live: true }));
// When set, both transactions read READY rows before either claims them.
let barrier: { arrived: number; open: () => void; gate: Promise<void> } | null =
  null;

const ready = vi.hoisted(
  () => () =>
    store.earnings.filter((e) => e.status === "READY" && e.payoutId === null),
);
const earning = (id: string, share: number): Earning => ({
  id,
  expertProfileId: CP,
  status: "READY",
  payoutId: null,
  expertSharePaise: share,
  refundedSharePaise: 0,
});

const ACCOUNT = vi.hoisted(() => ({
  id: "pa_1",
  provider: "RAZORPAY",
  accountType: "BANK_ACCOUNT",
  isVerified: true,
}));

function makeTx() {
  const created: Payout[] = [];
  const tx = {
    platformPayoutConfig: { findUnique: async () => mockControls },
    expertProfile: { findUnique: async () => null },
    payoutAccount: { findFirst: async () => ACCOUNT },
    expertEarnings: {
      findMany: async () => {
        const rows = ready();
        if (barrier && ++barrier.arrived === 2) barrier.open();
        if (barrier) await barrier.gate;
        return rows;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: { in: string[] } };
        data: { payoutId: string; status: string };
      }) => {
        const hits = ready().filter((e) => where.id.in.includes(e.id));
        hits.forEach((e) => Object.assign(e, data));
        return { count: hits.length };
      },
    },
    ledgerTransaction: { findMany: async () => [] },
    ledgerEntry: { groupBy: async () => [] },
    expertPayout: {
      aggregate: async () => mockCompleted,
      create: async ({ data }: { data: Payout }) => {
        const keys = [...store.payouts, ...created].map(
          (p) => p.idempotencyKey,
        );
        if (keys.includes(data.idempotencyKey)) {
          throw Object.assign(new Error("Unique constraint"), {
            code: "P2002",
          });
        }
        const row = {
          ...data,
          id: `po_${store.payouts.length + created.length}`,
        };
        created.push(row);
        return row;
      },
    },
  };
  return { tx, commit: () => store.payouts.push(...created) };
}

vi.mock("../../lib/payments/payouts/payout-controls", async () =>
  (
    await vi.importActual<typeof import("../fixtures/payout-locks-open")>(
      "../fixtures/payout-locks-open",
    )
  ).payoutLocksOpen(),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    platformPayoutConfig: { findUnique: async () => mockControls },
    expertEarnings: {
      aggregate: async () => ({
        _sum: {
          expertSharePaise: ready().reduce((s, e) => s + e.expertSharePaise, 0),
          refundedSharePaise: 0,
        },
      }),
      groupBy: async () => {
        const sum = ready().reduce((s, e) => s + e.expertSharePaise, 0);
        return sum
          ? [{ expertProfileId: CP, _sum: { expertSharePaise: sum } }]
          : [];
      },
    },
    payoutAccount: { findFirst: async () => ACCOUNT },
    expertTaxInfo: { findUnique: async () => null },
    ledgerTransaction: { findMany: async () => [] },
    ledgerEntry: { groupBy: async () => [] },
    expertProfile: { findUnique: async () => null },
    expertPayout: {
      findFirst: async () => null,
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = store.payouts.find((p) => p.id === where.id);
        return row
          ? { ...row, sendStartedAt: null, providerPayoutId: null }
          : null;
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const { tx, commit } = makeTx();
      const result = await fn(tx);
      commit();
      return result;
    },
  },
}));
vi.mock("../../lib/feature-flags", () => ({
  get ENABLE_LIVE_PAYOUTS() {
    return flags.live;
  },
  ENABLE_TDS_194O_GROSS: false,
}));
// Always granted: the interleave pin models a lost lock, so the CAS count
// check alone must keep a READY row out of two payouts.
vi.mock("../../lib/redis", () => ({
  acquireLock: async () => "tok",
  releaseLock: async () => undefined,
  isMockRedis: () => false,
  checkRedisHealth: async () => true,
  isRedisCircuitOpen: () => false,
}));
vi.mock("../../lib/payments/payouts/balance-preflight", () => ({
  assertPayoutBalance: async () => ({ ok: true }),
}));
vi.mock("../../lib/novu/service", () => ({
  notifyPayoutFailed: vi.fn(),
  notifyPayoutProcessed: vi.fn(),
}));

import {
  createInstantPayout,
  createPayoutBatch,
} from "../../lib/payments/payouts/payout-service";

beforeEach(() => {
  store.earnings = [];
  store.payouts = [];
  flags.live = true;
  barrier = null;
  vi.stubEnv("PAYMENTS_LIVE_FROM", "2026-12-31T00:00:00+05:30");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("refuses with a typed 503 while live payouts are off", async () => {
  flags.live = false;
  store.earnings = [earning("e1", 100_000)];
  await expect(createInstantPayout(CP)).rejects.toMatchObject({
    code: "PAYOUTS_DISABLED",
    httpStatus: 503,
  });
});

it("above the automatic-approval limit the payout waits in the approval queue", async () => {
  store.earnings = [earning("e1", 3_000_000)];
  const outcome = await createInstantPayout(CP);
  expect(outcome).toMatchObject({
    awaitingApproval: true,
    status: "AWAITING_APPROVAL",
  });
  expect(store.payouts[0]).toMatchObject({
    status: "PENDING",
    isInstant: true,
  });
});

it("a second instant payout the same IST day is a typed 409", async () => {
  const now = new Date("2026-09-25T10:00:00Z");
  store.earnings = [earning("e1", 100_000)];
  await createInstantPayout(CP, now);
  store.earnings.push(earning("e2", 100_000));
  await expect(createInstantPayout(CP, now)).rejects.toMatchObject({
    code: "INSTANT_ALREADY_TODAY",
    httpStatus: 409,
  });
});

it("interleaved with the Monday batch, every READY row is claimed once", async () => {
  store.earnings = [earning("e1", 40_000), earning("e2", 40_000)];
  let open = () => undefined as void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  barrier = { arrived: 0, open: () => open(), gate };

  const outcomes = await Promise.allSettled([
    createPayoutBatch([CP]),
    createInstantPayout(CP),
  ]);

  expect(outcomes.filter((o) => o.status === "rejected")).toHaveLength(1);
  expect(store.payouts).toHaveLength(1);
  const [winner] = store.payouts;
  expect(store.earnings.every((e) => e.payoutId === winner.id)).toBe(true);
});
