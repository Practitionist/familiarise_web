/**
 * @vitest-environment node
 *
 * The bounded payout reconcilers rotate on `lastReconciledAt`: with a limit of
 * N, repeated runs visit every row of a cohort before revisiting one, a row is
 * stamped only once its poll ends, the stamp is raw SQL that leaves `updatedAt`
 * alone, and the aging predicates are the same 24 h / 48 h-30 d windows as before.
 */

import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  readJobCheckpoint: vi.fn(async () => null),
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
  LONG_JOB_TTL_MS: 1000,
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemEvent: vi.fn(),
  recordSystemError: vi.fn(),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryMessage: vi.fn(),
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/payments/payouts", () => ({
  parkOrgPayoutForOperator: vi.fn(async () => "parked"),
  applyOrgGatewayStatus: vi.fn(async () => false),
  handlePayoutWebhook: vi.fn(),
  markOrgPayoutFailed: vi.fn(),
  markExpertPayoutReversed: vi.fn(),
  markOrgPayoutReversed: vi.fn(),
}));
vi.mock("../../lib/payments/payouts/clawback-recovery", () => ({
  CLAWBACK_VOID_KEY_PREFIX: "clawback-void:",
  DISPUTE_FEE_KEY_FAMILY: "dispute-fee",
  DISPUTE_FEE_SENT_KEY_PREFIX: "dispute-fee-sent:",
  ORG_CLAWBACK_KEY_PREFIX: "clawback:",
  releaseClawbackRecovery: vi.fn(),
}));
vi.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  resolveRazorpayXCredentials: () => ({ keyId: "k", keySecret: "s" }),
  // Every row here carries a gateway id, which no debit-account check reads.
  debitAccountFingerprint: () => null,
}));
vi.mock("../../lib/payments/payouts/payout-gateway-lookup", () => ({
  getRazorpayPayoutStatus: vi.fn(async function () {
    return {
      kind: "status",
      status: "processing",
    };
  }),
  findRazorpayPayoutByReference: vi.fn(),
}));

type Row = {
  id: string;
  status: string;
  updatedAt: Date;
  lastReconciledAt: Date | null;
  [k: string]: unknown;
};
type Where = {
  status?: string | { in: string[] };
  updatedAt?: { lt?: Date; gte?: Date };
};
type FindArgs = {
  where: Where;
  take?: number;
  orderBy: Record<string, unknown>[];
};

const tables: Record<"ExpertPayout" | "OrganizationPayout", Row[]> = vi.hoisted(
  () => ({
    ExpertPayout: [],
    OrganizationPayout: [],
  }),
);
/** Per cohort, the ids each run stamped, indexed by `runNo`. */
const visits: Record<string, string[][]> = vi.hoisted(() => ({}));
let clock = vi.hoisted(() => 0);
let runNo = vi.hoisted(() => 0);

/** Applies the status filter, then each orderBy key in turn, then `take`. */
function find(rows: Row[], { where, take, orderBy }: FindArgs): Row[] {
  const statusOk = (r: Row) =>
    typeof where.status === "string"
      ? r.status === where.status
      : !where.status || where.status.in.includes(r.status);
  const key = (r: Row, k: string) =>
    r[k] instanceof Date ? (r[k] as Date).getTime() : -1;
  return rows
    .filter(statusOk)
    .sort((a, b) => {
      for (const o of orderBy) {
        const [k, dir] = Object.entries(o)[0];
        const sign = dir === "desc" ? -1 : 1;
        const d = sign * (key(a, k) - key(b, k));
        if (d !== 0) return d;
      }
      return 0;
    })
    .slice(0, take);
}

const db = vi.hoisted(() => ({
  expertPayout: {
    findMany: vi.fn(async (a: FindArgs) => find(tables.ExpertPayout, a)),
  },
  organizationPayout: {
    findMany: vi.fn(async (a: FindArgs) => find(tables.OrganizationPayout, a)),
  },
  $executeRaw: vi.fn(
    async (sql: TemplateStringsArray, ids: string[]): Promise<number> => {
      const table = sql.join("").includes('"OrganizationPayout"')
        ? "OrganizationPayout"
        : "ExpertPayout";
      clock += 1;
      const batch = tables[table].filter((r) => ids.includes(r.id));
      for (const row of batch) row.lastReconciledAt = new Date(clock);
      if (batch.length > 0) {
        ((visits[`${table}:${batch[0].status}`] ??= [])[runNo] ??= []).push(
          ...ids,
        );
      }
      return ids.length;
    },
  ),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return db;
  },
}));

import { handleStuckPayouts } from "../../scripts/payouts/handle-stuck-payouts";
import { reconcilePayoutStatus } from "../../scripts/payouts/reconcile-payout-status";
import { getRazorpayPayoutStatus } from "../../lib/payments/payouts/payout-gateway-lookup";

const NOW = Date.UTC(2026, 9, 20, 12, 0);
const HOUR = 60 * 60 * 1000;

function rows(prefix: string, status: string, n: number): Row[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`,
    status,
    updatedAt: new Date(NOW - (100 - i) * HOUR),
    processedAt: new Date(NOW - (100 - i) * HOUR),
    lastReconciledAt: null,
    providerPayoutId: `pout_${prefix}${i}`,
    gatewayPayoutId: `pout_${prefix}${i}`,
    provider: "RAZORPAY",
    retryCount: 0,
    amount: 1000,
    currency: "INR",
    expertProfile: { user: { name: "A" } },
  }));
}

/** No row is revisited before every row was visited, and every ceil(n/limit) runs cover the cohort. */
function expectFullRotation(runs: string[][], ids: string[], limit: number) {
  expect(new Set(runs.flat().slice(0, ids.length))).toEqual(new Set(ids));
  const span = Math.ceil(ids.length / limit);
  for (let i = 0; i + span <= runs.length; i++) {
    expect(new Set(runs.slice(i, i + span).flat())).toEqual(new Set(ids));
  }
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  for (const k of Object.keys(visits)) delete visits[k];
  runNo = 0;
  db.expertPayout.findMany.mockClear();
  db.organizationPayout.findMany.mockClear();
});

it("handle-stuck-payouts visits every stuck row before revisiting one, and keeps the 24 h aging", async () => {
  tables.ExpertPayout = rows("c", "PROCESSING", 5);
  tables.OrganizationPayout = rows("o", "PROCESSING", 3);
  const before = tables.ExpertPayout.map((r) => r.updatedAt.getTime());

  for (runNo = 0; runNo < 5; runNo++) await handleStuckPayouts({ limit: 2 });

  expectFullRotation(
    visits["ExpertPayout:PROCESSING"],
    ["c0", "c1", "c2", "c3", "c4"],
    2,
  );
  expectFullRotation(
    visits["OrganizationPayout:PROCESSING"],
    ["o0", "o1", "o2"],
    2,
  );
  for (const [{ where, take }] of [
    ...db.expertPayout.findMany.mock.calls,
    ...db.organizationPayout.findMany.mock.calls,
  ]) {
    expect(take).toBe(2);
    expect(where.updatedAt).toEqual({ lt: new Date(NOW - 24 * HOUR) });
  }
  expect(tables.ExpertPayout.map((r) => r.updatedAt.getTime())).toEqual(before);
  for (const [sql] of db.$executeRaw.mock.calls) {
    expect(sql.join("")).not.toContain("updatedAt");
  }
});

it("reconcile-payout-status rotates the stale cohort and both reversal sweeps, and keeps the 48 h-30 d aging", async () => {
  tables.ExpertPayout = [
    ...rows("s", "PROCESSING", 3),
    ...rows("k", "COMPLETED", 3),
  ];
  tables.OrganizationPayout = rows("g", "COMPLETED", 3);

  for (runNo = 0; runNo < 4; runNo++) {
    await reconcilePayoutStatus({ limit: 2 });
  }

  expectFullRotation(visits["ExpertPayout:PROCESSING"], ["s0", "s1", "s2"], 2);
  expectFullRotation(visits["ExpertPayout:COMPLETED"], ["k0", "k1", "k2"], 2);
  expectFullRotation(
    visits["OrganizationPayout:COMPLETED"],
    ["g0", "g1", "g2"],
    2,
  );
  const stale = db.expertPayout.findMany.mock.calls.find(
    ([a]) => typeof a.where.status !== "string",
  );
  expect(stale?.[0].where.updatedAt).toEqual({
    lt: new Date(NOW - 48 * HOUR),
    gte: new Date(NOW - 30 * 24 * HOUR),
  });
});

it("a run killed mid-poll stamps only the rows it finished, so the next run starts at the first unfinished row", async () => {
  tables.ExpertPayout = rows("c", "PROCESSING", 3);
  tables.OrganizationPayout = [];
  vi.mocked(getRazorpayPayoutStatus, { deep: true })
    .mockImplementationOnce(async function () {
      return {
        kind: "status",
        status: "processing",
      };
    })
    .mockImplementationOnce(() => new Promise(() => {}));

  void handleStuckPayouts({ limit: 3 });
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  expect(visits["ExpertPayout:PROCESSING"]).toEqual([["c0"]]);

  runNo = 1;
  await handleStuckPayouts({ limit: 2 });
  expect(visits["ExpertPayout:PROCESSING"][1]).toEqual(["c1", "c2"]);
});

it("the stale cohort starts no row past half the run's budget, and no cohort starts one past 16 s", async () => {
  tables.ExpertPayout = rows("s", "PROCESSING", 3);
  tables.OrganizationPayout = rows("g", "COMPLETED", 2);
  let now = NOW;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.mocked(getRazorpayPayoutStatus, { deep: true }).mockImplementation(
    async () => {
      now += 10_000;
      return { kind: "status", status: "processing" };
    },
  );

  const result = await reconcilePayoutStatus({ limit: 3, startedAt: NOW });

  // s0 ends at 10 s, past the stale cohort's half; the newest completed payout starts at 10 s and ends at 20 s, past the run's 16 s.
  expect(result.totalProcessed).toBe(1);
  expect(visits["ExpertPayout:PROCESSING"]).toEqual([["s0"]]);
  expect(visits["OrganizationPayout:COMPLETED"]).toEqual([["g1"]]);
});

it("bounds every cohort at 100 rows when the caller passes no limit", async () => {
  tables.ExpertPayout = [];
  tables.OrganizationPayout = [];

  await reconcilePayoutStatus();
  await handleStuckPayouts();

  const takes = [
    ...db.expertPayout.findMany.mock.calls,
    ...db.organizationPayout.findMany.mock.calls,
  ].map(([a]) => a.take);
  expect(takes).toHaveLength(5);
  expect(new Set(takes)).toEqual(new Set([100]));
});

it("one row's thrown poll is recorded, stamped, and never stops the rows or the org pass behind it", async () => {
  tables.ExpertPayout = rows("e", "PROCESSING", 2);
  tables.OrganizationPayout = rows("f", "PROCESSING", 1);
  vi.mocked(getRazorpayPayoutStatus, { deep: true })
    .mockRejectedValueOnce(new Error("gateway down"))
    .mockImplementation(async function () {
      return { kind: "status", status: "processing" };
    });

  const result = await handleStuckPayouts({ limit: 2 });

  expect(visits["ExpertPayout:PROCESSING"]).toEqual([["e0", "e1"]]);
  expect(visits["OrganizationPayout:PROCESSING"]).toEqual([["f0"]]);
  expect(result.success).toBe(false);
  expect(result.errors).toEqual(
    expect.arrayContaining([expect.stringContaining("e0: gateway down")]),
  );
});

it("reconcile-payout-status keeps half of a run for the completed-payout checks, and lists a completed payout whose read proved nothing", async () => {
  tables.ExpertPayout = [
    ...rows("s", "PROCESSING", 8),
    ...rows("k", "COMPLETED", 2),
  ];
  tables.OrganizationPayout = rows("g", "COMPLETED", 2);
  let now = NOW;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const read = vi.mocked(getRazorpayPayoutStatus, { deep: true });
  // Every stale read takes five seconds; the gateway does not know a completed payout's id.
  read.mockImplementation(async (id: string) => {
    if (!id.startsWith("pout_s")) {
      return { kind: "unknown_id", detail: "not found" };
    }
    now += 5_000;
    return { kind: "status", status: "processing" };
  });

  const run = await reconcilePayoutStatus({ limit: 8, startedAt: NOW });
  read.mockImplementation(async function () {
    return {
      kind: "status",
      status: "processing",
    };
  });

  expect(visits["ExpertPayout:COMPLETED"]?.[0]?.sort()).toEqual(["k0", "k1"]);
  expect(visits["OrganizationPayout:COMPLETED"]?.[0]?.sort()).toEqual([
    "g0",
    "g1",
  ]);
  expect([...run.held].sort()).toEqual(["g0", "g1", "k0", "k1"]);
});
