/**
 * @jest-environment node
 */

/**
 * Consultant retry in place: a staged payout the gateway confirms it never
 * received is sent again from PROCESSING with the body it was staged with,
 * through the send gate, until PAYOUT_CONSTANTS.MAX_RETRY_ATTEMPTS; then it
 * fails and returns its earnings to READY. It never goes back to APPROVED. Any
 * answer short of a confirmed "none" leaves it PROCESSING with its earnings
 * linked. The real stuck-payout job and the real disbursement run share one
 * in-memory row; RazorpayX is the faked transport.
 */

import {
  DISPUTE_GATED_PAYMENT_WHERE,
  REFUND_GATED_PAYMENT_WHERE,
} from "../../lib/payments/payouts/shared-lifecycle";

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

/** Enough of Prisma's WHERE and update data to drive the rows below. */
function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v === null) return (row[k] ?? null) === null;
    if (v instanceof Date) return (row[k] as Date)?.getTime() === v.getTime();
    if (v && typeof v === "object") {
      const op = v as { in?: unknown[]; lt?: number | Date };
      if (op.in) return op.in.includes(row[k]);
      if (op.lt !== undefined) return (row[k] as number) < (op.lt as number);
      throw new Error(`matches: unsupported filter on ${k}`);
    }
    return row[k] === v;
  });
}
function apply(row: Row, data: Row): void {
  for (const [k, v] of Object.entries(data)) {
    const inc = v as { increment?: number } | null;
    row[k] =
      inc && typeof inc === "object" && "increment" in inc
        ? (row[k] as number) + (inc.increment ?? 0)
        : v;
  }
  row.updatedAt = new Date();
}

/** A Prisma double whose unstubbed members throw instead of reading undefined. */
function strict<T extends object>(name: string, target: T): T {
  return new Proxy(target, {
    get(obj, key, receiver) {
      if (typeof key !== "symbol" && key !== "then" && !(key in obj)) {
        throw new Error(`${name}.${String(key)} is not stubbed`);
      }
      return Reflect.get(obj, key, receiver);
    },
  });
}

let mockPayout: Row;
let mockEarnings: Row[];
let mockOrgPayouts: Row[];
let mockLive: boolean;
let mockGated: "dispute" | "refund" | null;
/** Every status the consultant payout has held, in order. */
let mockTrail: string[];
const mockPlanTds = jest.fn();

const mockDb = strict("prisma", {
  consultantPayout: strict("prisma.consultantPayout", {
    findMany: jest.fn(async ({ where }: { where: Where }) =>
      [mockPayout].filter((r) => matches(r, where)),
    ),
    findUnique: jest.fn(async ({ where }: { where: Where }) =>
      matches(mockPayout, where) ? { ...mockPayout } : null,
    ),
    updateMany: jest.fn(
      async ({ where, data }: { where: Where; data: Row }) => {
        if (!matches(mockPayout, where)) return { count: 0 };
        apply(mockPayout, data);
        if (typeof data.status === "string") mockTrail.push(data.status);
        return { count: 1 };
      },
    ),
  }),
  consultantEarnings: strict("prisma.consultantEarnings", {
    findFirst: jest.fn(async ({ where }: { where: { payment: unknown } }) => {
      const gate =
        where.payment === DISPUTE_GATED_PAYMENT_WHERE
          ? "dispute"
          : where.payment === REFUND_GATED_PAYMENT_WHERE
            ? "refund"
            : null;
      return gate !== null && gate === mockGated ? { id: "ce_1" } : null;
    }),
    aggregate: jest.fn(async ({ where }: { where: Where }) => {
      const rows = mockEarnings.filter((e) => matches(e, where));
      const sum = (k: string) => rows.reduce((s, e) => s + (e[k] as number), 0);
      return {
        _sum: {
          consultantSharePaise: sum("consultantSharePaise"),
          refundedShareAmount: sum("refundedShareAmount"),
        },
      };
    }),
    updateMany: jest.fn(
      async ({ where, data }: { where: Where; data: Row }) => {
        const rows = mockEarnings.filter((e) => matches(e, where));
        for (const e of rows) Object.assign(e, data);
        return { count: rows.length };
      },
    ),
  }),
  consultantTaxInfo: strict("prisma.consultantTaxInfo", {
    findUnique: jest.fn(async () => ({ isIndianResident: true })),
  }),
  // The failed-payout notice resolves the payee; no bell or email table is modelled.
  consultantProfile: strict("prisma.consultantProfile", {
    findUnique: jest.fn(async () => ({ userId: "user_1" })),
  }),
  notificationOutbox: {},
  user: {},
  failedEmail: {},
  organizationPayout: strict("prisma.organizationPayout", {
    // Copies, as Prisma returns: a later write never changes what a reader saw.
    findMany: jest.fn(async ({ where }: { where: Where }) =>
      mockOrgPayouts.filter((r) => matches(r, where)).map((r) => ({ ...r })),
    ),
    updateMany: jest.fn(
      async ({ where, data }: { where: Where; data: Row }) => {
        const rows = mockOrgPayouts.filter((r) => matches(r, where));
        for (const r of rows) apply(r, data);
        return { count: rows.length };
      },
    ),
  }),
  $transaction: jest.fn(
    async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(mockDb),
  ),
  $executeRaw: jest.fn(async () => 0),
});

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default(): unknown {
    return mockDb;
  },
}));
jest.mock("../../lib/feature-flags", () => ({
  ...jest.requireActual("../../lib/feature-flags"),
  get ENABLE_LIVE_PAYOUTS() {
    return mockLive;
  },
}));
jest.mock("../../lib/redis", () => ({
  acquireLock: jest.fn(async () => "tok"),
  releaseLock: jest.fn(async () => undefined),
  isMockRedis: () => false,
  checkRedisHealth: async () => true,
}));
jest.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (_n: string, _o: unknown, fn: () => unknown) => fn(),
  LONG_JOB_TTL_MS: 1000,
  CronLockHeldError: class extends Error {},
  CronLockUnavailableError: class extends Error {},
}));
jest.mock("../../lib/enterprise/system-events", () => ({
  recordSystemEvent: jest.fn(async () => undefined),
  recordSystemEventSafe: jest.fn(async () => undefined),
  recordSystemError: jest.fn(async () => undefined),
  recordSystemErrorSafe: jest.fn(async () => undefined),
}));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
  reportSentryMessage: jest.fn(),
}));
jest.mock("../../lib/novu/service", () => ({
  notifyPayoutFailed: jest.fn(),
  notifyPayoutProcessed: jest.fn(),
}));
// The stuck job reaches the webhook handlers only for a payout the gateway holds.
const mockRetryOrg = jest.fn();
const mockFailOrg = jest.fn();
jest.mock("../../lib/payments/payouts", () => ({
  applyOrgGatewayStatus: jest.fn(),
  handlePayoutWebhook: jest.fn(),
  retryStagedOrgPayout: (...a: unknown[]) => mockRetryOrg(...a),
  failOrgPayoutNeverSent: (...a: unknown[]) => mockFailOrg(...a),
}));
jest.mock("../../lib/payments/payouts/balance-preflight", () => ({
  assertPayoutBalance: jest.fn(async () => ({ ok: true })),
}));
jest.mock("../../lib/payments/payouts/clawback-recovery", () => ({
  ...jest.requireActual("../../lib/payments/payouts/clawback-recovery"),
  clawbackRecoveredPaise: jest.fn(async () => 0),
  releaseClawbackRecovery: jest.fn(async () => undefined),
}));
jest.mock("../../lib/payments/payouts/consultant-tds", () => ({
  earningsGrossPaise: async (_db: unknown, _w: unknown, fallback: number) =>
    fallback,
  planConsultantPayoutTds: async (...a: unknown[]) => {
    mockPlanTds(...a);
    return {
      withholdPaise: 0,
      creditPaise: 0,
      carryPaise: 0,
      catchUpFy: null,
      rateAppliedBps: 0,
      taxablePaise: 0,
      tdsSection: "194O",
      reason: "below threshold",
    };
  },
}));
jest.mock("../../lib/compliance/tds", () => ({
  ...jest.requireActual("../../lib/compliance/tds"),
  resolveEffectiveTdsRate: jest.fn(async () => 0.001),
}));
jest.mock("../../lib/payments/tax/tds-service", () => ({
  getCurrentFYCumulativePayments: jest.fn(async () => 0),
  getIndianFinancialYear: () => "2026-27",
  recordTDSDeduction: jest.fn(),
  recordTdsReversal: jest.fn(),
}));
const listPayouts = jest.fn();
const createPayout = jest.fn();
jest.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  ...jest.requireActual("../../lib/payments/payouts/razorpay-payouts"),
  isRazorpayPayoutsConfigured: () => true,
  resolveRazorpayXCredentials: () => ({ keyId: "k", keySecret: "s" }),
  getRazorpayPayoutsService: () => ({
    listPayouts: (...a: unknown[]) => listPayouts(...a),
    createPayout: (...a: unknown[]) => createPayout(...a),
    determinePayoutMode: () => "IMPS",
    generateIdempotencyKey: (id: string) => `idem_${id}`,
  }),
}));

import { RazorpayXHttpError } from "../../lib/payments/payouts/razorpay-payouts";
import { processApprovedPayouts } from "../../lib/payments/payouts/payout-service";
import { handleStuckPayouts } from "../../scripts/payouts/handle-stuck-payouts";

/** A day passes, so the job sees the row as stuck. */
const age = () => {
  mockPayout.updatedAt = new Date(0);
};

const SUBMITTED_AT = new Date("2026-11-02T20:30:00.000Z");

beforeEach(() => {
  jest.clearAllMocks();
  mockLive = true;
  mockGated = null;
  mockTrail = ["PROCESSING"];
  // ₹12,000 batched on Monday and staged with ₹100 withheld; the first send's reply was lost.
  mockPayout = {
    id: "po_1",
    consultantProfileId: "cprof_1",
    provider: "RAZORPAY",
    providerPayoutId: null,
    amount: 1_200_000,
    netAmount: 1_190_000,
    tdsDeducted: 10_000,
    tdsDeductedAt: SUBMITTED_AT,
    currency: "INR",
    method: "BANK_TRANSFER",
    idempotencyKey: "batch_po_1",
    status: "PROCESSING",
    retryCount: 0,
    approvedBy: "admin_1",
    failureReason: null,
    updatedAt: new Date(0),
    payoutAccount: {
      razorpayFundAccId: "fa_1",
      accountType: "BANK_ACCOUNT",
      isVerified: true,
      payoutsAllowedAfter: null,
      payoutsFrozenAt: null,
      updatedAt: new Date(SUBMITTED_AT.getTime() - 86_400_000),
    },
    consultantProfile: { payoutAccounts: [], user: { name: "Asha" } },
  };
  mockEarnings = ["ce_1", "ce_2"].map((id) => ({
    id,
    payoutId: "po_1",
    status: "BATCHED",
    consultantSharePaise: 600_000,
    refundedShareAmount: 0,
    releasedFromPayoutId: null,
  }));
  mockOrgPayouts = [];
  listPayouts.mockResolvedValue({ entity: "collection", items: [] });
  // Every retry meets a gateway 5xx, so its outcome is unknown again.
  createPayout.mockRejectedValue(
    new RazorpayXHttpError(
      "RazorpayX API error (HTTP 503)",
      "SERVER_ERROR",
      503,
    ),
  );
});

const linked = () => mockEarnings.map((e) => [e.status, e.payoutId]);
const STILL_LINKED = [
  ["BATCHED", "po_1"],
  ["BATCHED", "po_1"],
];
const RELEASED = [
  ["READY", null],
  ["READY", null],
];

it("re-sends the staged body from PROCESSING until the ceiling, then fails and returns the earnings", async () => {
  let last;
  for (let day = 0; day < 3; day++) {
    age();
    last = await handleStuckPayouts();
    // Nothing is ever APPROVED again, so the disbursement run finds nothing.
    expect(await processApprovedPayouts()).toEqual([]);
  }

  // Two retries, each the staged amount under the first send's key; TDS is never planned again.
  expect(createPayout).toHaveBeenCalledTimes(2);
  for (const [body] of createPayout.mock.calls) {
    expect(body).toMatchObject({
      amount: 1_190_000,
      fundAccountId: "fa_1",
      referenceId: "po_1",
      idempotencyKey: "batch_po_1",
    });
  }
  expect(mockPlanTds).not.toHaveBeenCalled();
  expect(mockTrail).toEqual(["PROCESSING", "FAILED"]);
  expect(mockPayout).toMatchObject({ status: "FAILED", retryCount: 2 });
  expect(linked()).toEqual(RELEASED);
  expect(last).toMatchObject({ failedCount: 1, retriedCount: 0 });
});

it("a retry the gateway accepts binds its payout id and stays PROCESSING", async () => {
  createPayout.mockResolvedValue({ id: "pout_retry" });

  const run = await handleStuckPayouts();

  expect(mockPayout).toMatchObject({
    status: "PROCESSING",
    providerPayoutId: "pout_retry",
    retryCount: 1,
    netAmount: 1_190_000,
  });
  expect(run.retriedCount).toBe(1);
});

describe("the retry passes the send gate", () => {
  it.each<[string, () => void]>([
    ["live payouts switched off", () => (mockLive = false)],
    ["an open dispute on one of its payments", () => (mockGated = "dispute")],
    ["a refund in flight or owed", () => (mockGated = "refund")],
    [
      "an account written since the first submission",
      () => {
        (mockPayout.payoutAccount as Row).updatedAt = new Date(
          SUBMITTED_AT.getTime() + 1,
        );
      },
    ],
  ])(
    "%s holds it PROCESSING: nothing sent, no attempt spent",
    async (_l, arrange) => {
      arrange();

      await handleStuckPayouts();

      expect(createPayout).not.toHaveBeenCalled();
      expect(mockPayout).toMatchObject({ status: "PROCESSING", retryCount: 0 });
      expect(linked()).toEqual(STILL_LINKED);
    },
  );

  it.each<[string, () => void]>([
    [
      "a refund that left the batch short",
      () => (mockEarnings[0].refundedShareAmount = 50_000),
    ],
    [
      "a frozen account",
      () => ((mockPayout.payoutAccount as Row).payoutsFrozenAt = new Date()),
    ],
  ])(
    "%s fails it on the fresh none and returns the earnings",
    async (_l, arrange) => {
      arrange();

      const run = await handleStuckPayouts();

      expect(createPayout).not.toHaveBeenCalled();
      expect(mockPayout).toMatchObject({ status: "FAILED", netAmount: null });
      expect(linked()).toEqual(RELEASED);
      expect(run.failedCount).toBe(1);
    },
  );

  it("a 4xx on the re-send holds the row: it is never proof that nothing was sent", async () => {
    createPayout.mockRejectedValue(
      new RazorpayXHttpError("BAD_REQUEST", "BAD_REQUEST_ERROR", 400),
    );

    await handleStuckPayouts();

    expect(mockPayout).toMatchObject({ status: "PROCESSING", retryCount: 1 });
    expect(linked()).toEqual(STILL_LINKED);
  });
});

it("a row claimed but never staged is re-armed and sent by the disbursement run", async () => {
  Object.assign(mockPayout, { netAmount: null, tdsDeductedAt: null });
  createPayout.mockResolvedValue({ id: "pout_first" });

  await handleStuckPayouts();
  expect(mockPayout).toMatchObject({ status: "APPROVED", retryCount: 1 });

  await processApprovedPayouts();
  expect(mockPlanTds).toHaveBeenCalledTimes(1);
  expect(mockPayout).toMatchObject({
    status: "PROCESSING",
    providerPayoutId: "pout_first",
  });
});

it("a retried row the gateway turns out to hold is never sent again by the disbursement run", async () => {
  Object.assign(mockPayout, {
    status: "APPROVED",
    retryCount: 1,
    netAmount: null,
  });
  listPayouts.mockResolvedValue({
    items: [{ id: "pout_found", reference_id: "po_1" }],
  });

  await processApprovedPayouts();

  expect(createPayout).not.toHaveBeenCalled();
  expect(mockPayout).toMatchObject({
    status: "PROCESSING",
    providerPayoutId: "pout_found",
  });
  expect(linked()).toEqual(STILL_LINKED);
});

describe("at the ceiling, an answer that is not a confirmed none", () => {
  beforeEach(() => {
    mockPayout.retryCount = 2;
  });

  it.each([
    ["a lookup error", () => listPayouts.mockRejectedValue(new Error("503"))],
    [
      "two payouts on one reference",
      () =>
        listPayouts.mockResolvedValue({
          items: [
            { id: "pout_a", reference_id: "po_1" },
            { id: "pout_b", reference_id: "po_1" },
          ],
        }),
    ],
    [
      "a gateway id bound while the lookup was out",
      () =>
        listPayouts.mockImplementation(async () => {
          mockPayout.providerPayoutId = "pout_late";
          return { items: [] };
        }),
    ],
  ])(
    "%s leaves it PROCESSING with its earnings linked",
    async (_l, arrange) => {
      arrange();

      await handleStuckPayouts();

      expect(mockPayout.status).toBe("PROCESSING");
      expect(linked()).toEqual(STILL_LINKED);
    },
  );
});

describe("an organisation payout the gateway never received shares the ceiling", () => {
  const stuckOrg = (retryCount: number) => {
    mockPayout.status = "COMPLETED";
    mockOrgPayouts.push({
      id: "op_1",
      status: "PROCESSING",
      gatewayPayoutId: null,
      retryCount,
      updatedAt: new Date(0),
    });
  };

  it("below the ceiling it is retried in place, never re-armed", async () => {
    stuckOrg(1);
    mockRetryOrg.mockResolvedValue({ kind: "sent", providerPayoutId: "p" });

    const run = await handleStuckPayouts();

    expect(mockRetryOrg).toHaveBeenCalledWith("op_1");
    expect(mockFailOrg).not.toHaveBeenCalled();
    expect(mockOrgPayouts[0].status).toBe("PROCESSING");
    expect(run).toMatchObject({ retriedCount: 1, failedCount: 0 });
  });

  it("at the ceiling it fails on the fresh none, keeping what the last attempt recorded, and is not sent again", async () => {
    stuckOrg(2);
    mockOrgPayouts[0].failureReason = "Retry outcome unknown: bank offline";
    mockFailOrg.mockResolvedValue({ wasNoOp: false, status: "FAILED" });

    const run = await handleStuckPayouts();

    expect(mockRetryOrg).not.toHaveBeenCalled();
    expect(mockFailOrg).toHaveBeenCalledWith(
      "op_1",
      expect.stringMatching(/bank offline.*3 attempts/),
    );
    expect(run).toMatchObject({ retriedCount: 0, failedCount: 1 });
  });
});

it("counts a failure CAS lost to a gateway id bound mid-lookup as skipped, not failed", async () => {
  mockPayout.retryCount = 2;
  listPayouts.mockImplementation(async () => {
    mockPayout.providerPayoutId = "pout_late";
    return { items: [] };
  });
  const { recordSystemEvent } = jest.requireMock(
    "../../lib/enterprise/system-events",
  ) as { recordSystemEvent: jest.Mock };

  const run = await handleStuckPayouts();

  expect(run).toMatchObject({ failedCount: 0, skippedCount: 1 });
  expect(recordSystemEvent).not.toHaveBeenCalled();
});

describe("a payout that fails before anything was sent tells the expert why", () => {
  const { notifyPayoutFailed } = jest.requireMock("../../lib/novu/service") as {
    notifyPayoutFailed: jest.Mock;
  };
  const report = jest.requireMock("../../lib/observability/report") as {
    reportSentryError: jest.Mock;
    reportSentryMessage: jest.Mock;
  };
  const outbox = mockDb.notificationOutbox as Row;
  beforeEach(() => {
    // The bell outbox exists, so the notice is staged in the failing transaction.
    outbox.upsert = jest.fn();
  });
  afterEach(() => {
    delete outbox.upsert;
  });
  const approvedUnsent = () =>
    Object.assign(mockPayout, {
      status: "APPROVED",
      netAmount: null,
      tdsDeductedAt: null,
    });

  it("at the ceiling the reason keeps the last attempt's words and adds the ceiling", async () => {
    Object.assign(mockPayout, {
      retryCount: 2,
      failureReason:
        "Retry outcome unknown; awaiting reconcile by reference id: RazorpayX API error (HTTP 503)",
    });

    await handleStuckPayouts();

    expect(mockPayout.status).toBe("FAILED");
    expect(mockPayout.failureReason).toMatch(
      /HTTP 503.*never reached the gateway after 3 attempts/,
    );
    expect(notifyPayoutFailed).toHaveBeenCalledWith(
      "user_1",
      expect.objectContaining({
        payoutId: "po_1",
        kind: "FAILED",
        reason: expect.stringContaining("3 attempts"),
      }),
      expect.anything(),
    );
  });

  it("a shortfall found at the first send fails the payout and notifies", async () => {
    approvedUnsent();
    mockEarnings[0].refundedShareAmount = 50_000;

    await processApprovedPayouts();

    expect(mockPayout.status).toBe("FAILED");
    expect(linked()).toEqual(RELEASED);
    expect(notifyPayoutFailed).toHaveBeenCalledWith(
      "user_1",
      expect.objectContaining({
        payoutId: "po_1",
        reason: expect.stringContaining("SHORTFALL_BEFORE_DISBURSEMENT"),
      }),
      expect.anything(),
    );
  });

  it("a blocked payout is reported once for the run, not once for the row", async () => {
    approvedUnsent();
    mockGated = "dispute";

    await processApprovedPayouts();

    expect(mockPayout.status).toBe("APPROVED");
    expect(report.reportSentryMessage).not.toHaveBeenCalled();
    expect(report.reportSentryError).toHaveBeenCalledTimes(1);
    expect(report.reportSentryError.mock.calls[0][1]).toMatchObject({
      op: "payout.held-by-dispute",
      expected: true,
      extra: { count: 1, sample: [{ payoutId: "po_1" }] },
    });
  });
});
