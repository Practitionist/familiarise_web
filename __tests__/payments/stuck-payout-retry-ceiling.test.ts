/**
 * @jest-environment node
 */

/**
 * Consultant retry in place: a staged payout the gateway confirms it never
 * received is sent again from PROCESSING with the body it was staged with,
 * through the send gate, until PAYOUT_CONSTANTS.MAX_RETRY_ATTEMPTS or six days
 * after its first submission. Past either it is parked for a person: still
 * PROCESSING with its earnings linked, marked NEEDS_RECONCILIATION, reported
 * and the expert told once. A job never fails a payout that may have been sent,
 * and it never goes back to APPROVED. Any answer short of a confirmed "none"
 * leaves it PROCESSING with its earnings linked. The real stuck-payout job and the real disbursement run share one
 * in-memory row; RazorpayX is the faked transport.
 */

import { OPEN_CONTROLS_ROW } from "../fixtures/payout-controls-open";
import {
  DISPUTE_GATED_PAYMENT_WHERE,
  MEMBER_OVERAGE_GATED_PAYMENT_WHERE,
  REFUND_GATED_PAYMENT_WHERE,
} from "../../lib/payments/payouts/shared-lifecycle";

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

/** Enough of Prisma's WHERE and update data to drive the rows below. */
function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === "OR") return (v as Where[]).some((w) => matches(row, w));
    if (v === null) return (row[k] ?? null) === null;
    if (v instanceof Date) return (row[k] as Date)?.getTime() === v.getTime();
    if (v && typeof v === "object") {
      const op = v as {
        in?: unknown[];
        notIn?: unknown[];
        lt?: number | Date;
        startsWith?: string;
      };
      if (op.startsWith !== undefined) {
        return String(row[k] ?? "").startsWith(op.startsWith);
      }
      if ("not" in op) return (row[k] ?? null) !== (op as { not: unknown }).not;
      if (op.in) return op.in.includes(row[k]);
      if (op.notIn) return !op.notIn.includes(row[k]);
      if (op.lt !== undefined) {
        const actual = row[k] ?? null;
        return actual !== null && (actual as number) < (op.lt as number);
      }
      throw new Error(`matches: unsupported filter on ${k}`);
    }
    return row[k] === v;
  });
}
function apply(row: Row, data: Row): void {
  for (const [k, v] of Object.entries(data)) {
    // Prisma leaves a column alone when its value is undefined.
    if (v === undefined) continue;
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
const mockCopy = (r: Row): Row => ({
  ...r,
  payoutAccount: r.payoutAccount ? { ...(r.payoutAccount as Row) } : null,
});
let mockEarnings: Row[];
let mockOrgPayouts: Row[];
let mockLive: boolean;
let mockGated: "dispute" | "refund" | "member_overage" | null;
/** Every status the consultant payout has held, in order. */
let mockTrail: string[];
const mockPlanTds = jest.fn();

const mockDb = strict("prisma", {
  platformPayoutConfig: strict("prisma.platformPayoutConfig", {
    findUnique: async () => OPEN_CONTROLS_ROW,
  }),
  expertPayout: strict("prisma.expertPayout", {
    // Copies, as Prisma returns: a later write never changes what a reader saw.
    findMany: jest.fn(async ({ where }: { where: Where }) =>
      [mockPayout].filter((r) => matches(r, where)).map(mockCopy),
    ),
    findUnique: jest.fn(async ({ where }: { where: Where }) =>
      matches(mockPayout, where) ? mockCopy(mockPayout) : null,
    ),
    findFirst: jest.fn(async ({ where }: { where: Where }) =>
      matches(mockPayout, where) ? mockCopy(mockPayout) : null,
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
  expertEarnings: strict("prisma.expertEarnings", {
    findFirst: jest.fn(async ({ where }: { where: { payment: unknown } }) => {
      const gate =
        where.payment === DISPUTE_GATED_PAYMENT_WHERE
          ? "dispute"
          : where.payment === REFUND_GATED_PAYMENT_WHERE
            ? "refund"
            : where.payment === MEMBER_OVERAGE_GATED_PAYMENT_WHERE
              ? "member_overage"
              : null;
      return gate !== null && gate === mockGated ? { id: "ce_1" } : null;
    }),
    aggregate: jest.fn(async ({ where }: { where: Where }) => {
      const rows = mockEarnings.filter((e) => matches(e, where));
      const sum = (k: string) => rows.reduce((s, e) => s + (e[k] as number), 0);
      return {
        _sum: {
          expertSharePaise: sum("expertSharePaise"),
          refundedSharePaise: sum("refundedSharePaise"),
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
  expertTaxInfo: strict("prisma.expertTaxInfo", {
    findUnique: jest.fn(async () => ({ isIndianResident: true })),
  }),
  // The failed-payout notice resolves the payee; no bell or email table is modelled.
  expertProfile: strict("prisma.expertProfile", {
    findUnique: jest.fn(async () => ({ userId: "user_1" })),
  }),
  notificationOutbox: {},
  // Two administrators, so maker-checker applies.
  user: { count: jest.fn(async () => 2) },
  emailOutbox: {},
  organizationPayout: strict("prisma.organizationPayout", {
    findFirst: jest.fn(
      async ({ where }: { where: Where }) =>
        mockOrgPayouts.find((r) => matches(r, where)) ?? null,
    ),
    // Copies, as Prisma returns: a later write never changes what a reader saw.
    // Oldest write first, then `take`, as every page the job reads is ordered.
    findMany: jest.fn(
      async ({ where, take }: { where: Where; take?: number }) =>
        mockOrgPayouts
          .filter((r) => matches(r, where))
          .sort(
            (a, b) =>
              (a.updatedAt as Date).getTime() - (b.updatedAt as Date).getTime(),
          )
          .slice(0, take)
          .map((r) => ({ ...r })),
    ),
    updateMany: jest.fn(
      async ({ where, data }: { where: Where; data: Row }) => {
        const rows = mockOrgPayouts.filter((r) => matches(r, where));
        for (const r of rows) apply(r, data);
        return { count: rows.length };
      },
    ),
  }),
  overageEvent: strict("prisma.overageEvent", {
    updateMany: jest.fn(async () => ({ count: 0 })),
  }),
  $transaction: jest.fn(
    async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(mockDb),
  ),
  $executeRaw: jest.fn(async () => 0),
});

jest.mock("../../lib/payments/payouts/payout-controls", () =>
  jest.requireActual("../fixtures/payout-locks-open").payoutLocksOpen(),
);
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
const mockReadCheckpoint = jest.fn();
const mockLease = { controller: new AbortController() };
jest.mock("../../lib/cron/with-cron-lock", () => ({
  readJobCheckpoint: (...a: unknown[]) => mockReadCheckpoint(...a),
  withCronLock: (
    _job: string,
    _opts: unknown,
    fn: (lease: { signal: AbortSignal }) => unknown,
  ) => fn({ signal: mockLease.controller.signal }),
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
const mockParkOrg = jest.fn();
jest.mock("../../lib/payments/payouts", () => ({
  applyOrgGatewayStatus: jest.fn(),
  handlePayoutWebhook: jest.fn(),
  parkOrgPayoutForOperator: (...a: unknown[]) => mockParkOrg(...a),
  retryStagedOrgPayout: (...a: unknown[]) => mockRetryOrg(...a),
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
    await mockPlanTds(...a);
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
  getIndianFinancialYear: (at?: Date) =>
    jest
      .requireActual("../../lib/payments/tax/tds-service")
      .getIndianFinancialYear(at),
  recordTDSDeduction: jest.fn(),
  recordTdsReversal: jest.fn(),
}));
const listPayouts = jest.fn();
const fetchPayout = jest.fn();
const createPayout = jest.fn();
jest.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  ...jest.requireActual("../../lib/payments/payouts/razorpay-payouts"),
  isRazorpayPayoutsConfigured: () => true,
  resolveRazorpayXCredentials: () => ({ keyId: "k", keySecret: "s" }),
  getRazorpayPayoutsService: () => ({
    listPayouts: (...a: unknown[]) => listPayouts(...a),
    fetchPayout: (...a: unknown[]) => fetchPayout(...a),
    createPayout: (...a: unknown[]) => createPayout(...a),
    determinePayoutMode: () => "IMPS",
    generateIdempotencyKey: (id: string) => `idem_${id}`,
  }),
}));

import {
  debitAccountFingerprint,
  RazorpayXHttpError,
} from "../../lib/payments/payouts/razorpay-payouts";
import {
  failConsultantPayoutNeverSent,
  handlePayoutWebhook,
  parkConsultantPayoutForOperator,
  processApprovedPayouts,
  resolveParkedConsultantPayout,
} from "../../lib/payments/payouts/payout-service";
import {
  PayoutMakerCheckerError,
  PayoutNotParkedError,
} from "../../lib/payments/payouts/shared-lifecycle";
import {
  handleStuckPayouts,
  hasStuckPayoutWork,
} from "../../scripts/payouts/handle-stuck-payouts";

/** A day passes, so the job sees the row as stuck. */
const age = () => {
  mockPayout.updatedAt = new Date(0);
};

/** First submitted two days ago: inside the six days a retry in place may be sent. */
const SUBMITTED_AT = new Date(Date.now() - 2 * 86_400_000);

/** The debit account this deploy is configured with; the staged payout recorded it at its first send. */
const DEBIT_ACCOUNT = "2323230099990001";
const savedDebitAccount = process.env.RAZORPAYX_ACCOUNT_NUMBER;
afterAll(() => {
  process.env.RAZORPAYX_ACCOUNT_NUMBER = savedDebitAccount;
});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.RAZORPAYX_ACCOUNT_NUMBER = DEBIT_ACCOUNT;
  mockLive = true;
  mockGated = null;
  mockTrail = ["PROCESSING"];
  // ₹12,000 batched on Monday and staged with ₹100 withheld; the first send's reply was lost.
  mockPayout = {
    id: "0190a000-0000-7000-8000-000000000001",
    expertProfileId: "cprof_1",
    provider: "RAZORPAY",
    providerPayoutId: null,
    amountPaise: 1_200_000,
    netAmountPaise: 1_190_000,
    tdsAmountPaise: 10_000,
    tdsDeductedAt: SUBMITTED_AT,
    currency: "INR",
    method: "BANK_TRANSFER",
    idempotencyKey: "batch_po_1",
    status: "PROCESSING",
    retryCount: 0,
    approvedBy: "admin_1",
    failureReason: null,
    needsReconciliationAt: null,
    debitAccountHash: debitAccountFingerprint(),
    sentFundAccountId: "fa_1",
    updatedAt: new Date(0),
    payoutAccount: {
      razorpayFundAccId: "fa_1",
      accountType: "BANK_ACCOUNT",
      isVerified: true,
      payoutsAllowedFromAt: null,
      payoutsFrozenAt: null,
      updatedAt: new Date(SUBMITTED_AT.getTime() - 86_400_000),
    },
    expertProfile: { payoutAccounts: [], user: { name: "Asha" } },
  };
  mockEarnings = ["ce_1", "ce_2"].map((id) => ({
    id,
    payoutId: "0190a000-0000-7000-8000-000000000001",
    status: "BATCHED",
    expertSharePaise: 600_000,
    refundedSharePaise: 0,
    releasedFromPayoutId: null,
  }));
  mockOrgPayouts = [];
  mockReadCheckpoint.mockResolvedValue(null);
  mockParkOrg.mockResolvedValue("parked");
  // The gateway does not know any payout id it is asked about.
  fetchPayout.mockRejectedValue(
    new RazorpayXHttpError(
      "The id provided does not exist",
      "BAD_REQUEST_ERROR",
      404,
    ),
  );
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
  ["BATCHED", "0190a000-0000-7000-8000-000000000001"],
  ["BATCHED", "0190a000-0000-7000-8000-000000000001"],
];
const RELEASED = [
  ["READY", null],
  ["READY", null],
];

const systemEvents = jest.requireMock("../../lib/enterprise/system-events") as {
  recordSystemEventSafe: jest.Mock;
};
const novu = jest.requireMock("../../lib/novu/service") as {
  notifyPayoutFailed: jest.Mock;
};
/** Parked for a person: nothing failed, nothing released, marked once. */
const expectParked = (cause: string) => {
  expect(mockTrail).toEqual(["PROCESSING"]);
  expect(mockPayout.status).toBe("PROCESSING");
  expect(mockPayout.netAmountPaise).toBe(1_190_000);
  expect(mockPayout.needsReconciliationAt).toBeInstanceOf(Date);
  expect(mockPayout.failureReason).toMatch(
    new RegExp(`^NEEDS_RECONCILIATION ${cause}`),
  );
  expect(linked()).toEqual(STILL_LINKED);
};

it("re-sends the staged body until the ceiling, then parks the payout for a person and says so once", async () => {
  for (let day = 0; day < 5; day++) {
    age();
    await handleStuckPayouts();
    // Nothing is ever APPROVED again, so the disbursement run finds nothing.
    expect(await processApprovedPayouts()).toEqual([]);
  }

  // Two retries, each the staged amount under the first send's key; TDS is never planned again.
  expect(createPayout).toHaveBeenCalledTimes(2);
  for (const [body] of createPayout.mock.calls) {
    expect(body).toMatchObject({
      amount: 1_190_000,
      fundAccountId: "fa_1",
      referenceId: "0190a000-0000-7000-8000-000000000001",
      idempotencyKey: "batch_po_1",
    });
  }
  expect(mockPlanTds).not.toHaveBeenCalled();
  expectParked("RETRY_CEILING");
  expect(mockPayout.retryCount).toBe(2);
  // The last attempt's words are kept behind the marker.
  expect(mockPayout.failureReason).toContain("HTTP 503");
  // Three more runs met the parked row: one finding and one notice in all.
  expect(systemEvents.recordSystemEventSafe).toHaveBeenCalledTimes(1);
  expect(systemEvents.recordSystemEventSafe.mock.calls[0][0]).toMatchObject({
    category: "PAYOUT",
    severity: "ERROR",
    context: expect.objectContaining({
      payoutId: "0190a000-0000-7000-8000-000000000001",
    }),
  });
  expect(novu.notifyPayoutFailed).toHaveBeenCalledTimes(1);
  expect(novu.notifyPayoutFailed).toHaveBeenCalledWith(
    "user_1",
    expect.objectContaining({
      payoutId: "0190a000-0000-7000-8000-000000000001",
      delayed: true,
    }),
    expect.objectContaining({
      entityRef:
        "consultantPayout:0190a000-0000-7000-8000-000000000001:DELAYED",
    }),
  );
});

it("sends nothing later than six days after the first submission: the gateway's key may have lapsed", async () => {
  mockPayout.tdsDeductedAt = new Date(Date.now() - 6 * 86_400_000 - 60_000);
  (mockPayout.payoutAccount as Row).updatedAt = new Date(0);

  const run = await handleStuckPayouts();

  expect(createPayout).not.toHaveBeenCalled();
  expectParked("KEY_WINDOW_PASSED");
  expect(mockPayout.retryCount).toBe(0);
  expect(run).toMatchObject({ failedCount: 0, retriedCount: 0 });
  expect(run.parked).toEqual(["0190a000-0000-7000-8000-000000000001"]);
});

it("a retry the gateway accepts binds its payout id and stays PROCESSING", async () => {
  createPayout.mockResolvedValue({ id: "pout_retry" });

  const run = await handleStuckPayouts();

  expect(mockPayout).toMatchObject({
    status: "PROCESSING",
    providerPayoutId: "pout_retry",
    retryCount: 1,
    netAmountPaise: 1_190_000,
  });
  expect(run.retriedCount).toBe(1);
});

/** RazorpayX statuses written onto the payout row, as [status, payout id]. */
const gatewayStatusWrites = () =>
  (mockDb.$executeRaw as jest.Mock).mock.calls
    .filter(([sql]: [TemplateStringsArray]) =>
      sql.join("").includes('"gatewayStatus"'),
    )
    .map(([, status, id]: unknown[]) => [status, id]);

it("a retry records RazorpayX's status from its reply on the payout row", async () => {
  createPayout.mockResolvedValue({ id: "pout_retry", status: "queued" });

  await handleStuckPayouts();

  expect(gatewayStatusWrites()).toEqual([
    ["QUEUED", "0190a000-0000-7000-8000-000000000001"],
  ]);
});

it("a first send records RazorpayX's status from its reply on the payout row", async () => {
  Object.assign(mockPayout, { netAmountPaise: null, tdsDeductedAt: null });
  createPayout.mockResolvedValue({ id: "pout_first", status: "processing" });

  await handleStuckPayouts();
  await processApprovedPayouts();

  expect(gatewayStatusWrites()).toEqual([
    ["PROCESSING", "0190a000-0000-7000-8000-000000000001"],
  ]);
});

it("the job's status read of a payout RazorpayX holds records that status on the row", async () => {
  mockPayout.providerPayoutId = "pout_bound";
  fetchPayout.mockResolvedValue({
    id: "pout_bound",
    status: "processing",
    amount: 1_190_000,
    currency: "INR",
    reference_id: "0190a000-0000-7000-8000-000000000001",
  });

  await handleStuckPayouts();

  expect(gatewayStatusWrites()).toEqual([
    ["PROCESSING", "0190a000-0000-7000-8000-000000000001"],
  ]);
});

it("a staged payout whose lease is lost during the reference lookup is not re-sent, and stays as it was", async () => {
  const before = mockCopy(mockPayout);
  mockLease.controller = new AbortController();
  listPayouts.mockImplementationOnce(async () => {
    mockLease.controller.abort();
    return { entity: "collection", items: [] };
  });

  await handleStuckPayouts();
  mockLease.controller = new AbortController();

  expect(createPayout).not.toHaveBeenCalled();
  expect(mockPayout).toEqual(before);
});

/** A takeover found by the transport after its egress setup: it throws the lease's reason and sends nothing. */
const refuseAtTransport = (onRefuse: () => void = () => {}) =>
  createPayout.mockImplementationOnce(
    async (body: { signal?: AbortSignal }) => {
      onRefuse();
      mockLease.controller.abort();
      body.signal?.throwIfAborted();
      return { id: "pout_late" };
    },
  );

it("a retry the transport refuses after a takeover keeps its attempt: at the last attempt it is sent next run, not parked", async () => {
  mockPayout.retryCount = 1;
  mockLease.controller = new AbortController();
  refuseAtTransport();

  await handleStuckPayouts();
  mockLease.controller = new AbortController();

  expect(mockPayout).toMatchObject({ providerPayoutId: null, retryCount: 1 });
  age();
  createPayout.mockResolvedValueOnce({ id: "pout_retry" });
  await handleStuckPayouts();
  expect(mockPayout).toMatchObject({
    status: "PROCESSING",
    providerPayoutId: "pout_retry",
    retryCount: 2,
    needsReconciliationAt: null,
  });
});

it("a refused retry hands back only its own attempt: a retry that took the next one keeps it", async () => {
  mockLease.controller = new AbortController();
  // Another retry took the next attempt while this one was at the transport.
  refuseAtTransport(() => (mockPayout.retryCount = 2));

  await handleStuckPayouts();
  mockLease.controller = new AbortController();

  expect(mockPayout).toMatchObject({ providerPayoutId: null, retryCount: 2 });
});

describe("the retry passes the send gate", () => {
  it.each<[string, () => void]>([
    ["live payouts switched off", () => (mockLive = false)],
    ["an open dispute on one of its payments", () => (mockGated = "dispute")],
    ["a refund in flight or owed", () => (mockGated = "refund")],
    ["a member overage still unpaid", () => (mockGated = "member_overage")],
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
      () => (mockEarnings[0].refundedSharePaise = 50_000),
    ],
    [
      "a frozen account",
      () => ((mockPayout.payoutAccount as Row).payoutsFrozenAt = new Date()),
    ],
    [
      "an account written since the first submission",
      () => {
        (mockPayout.payoutAccount as Row).updatedAt = new Date(
          SUBMITTED_AT.getTime() + 1,
        );
      },
    ],
    [
      "an account whose last write is unknown",
      () => {
        delete (mockPayout.payoutAccount as Row).updatedAt;
      },
    ],
    [
      "an account that now names another fund account than the first send went to",
      () => {
        (mockPayout.payoutAccount as Row).razorpayFundAccId = "fa_2";
      },
    ],
  ])(
    "%s parks it: a none never releases the earnings of a payout that may have been sent",
    async (_l, arrange) => {
      arrange();

      const run = await handleStuckPayouts();

      expect(createPayout).not.toHaveBeenCalled();
      expectParked("(SHORTFALL|DESTINATION_REFUSED|DESTINATION_CHANGED)");
      expect(run.failedCount).toBe(0);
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
  Object.assign(mockPayout, { netAmountPaise: null, tdsDeductedAt: null });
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
    netAmountPaise: null,
  });
  listPayouts.mockResolvedValue({
    items: [
      {
        id: "pout_found",
        reference_id: "0190a000-0000-7000-8000-000000000001",
      },
    ],
  });

  await processApprovedPayouts();

  expect(createPayout).not.toHaveBeenCalled();
  expect(mockPayout).toMatchObject({
    status: "PROCESSING",
    providerPayoutId: "pout_found",
  });
  expect(linked()).toEqual(STILL_LINKED);
});

it.each<[string, unknown]>([
  ["a body with no item list", {}],
  [
    "payouts under other references, so the filter was not applied",
    { entity: "collection", items: [{ id: "pout_x", reference_id: "po_9" }] },
  ],
])(
  "a list answer that is %s proves nothing: nothing is sent and nothing is parked",
  async (_l, page) => {
    listPayouts.mockResolvedValue(page);

    const run = await handleStuckPayouts();

    expect(createPayout).not.toHaveBeenCalled();
    expect(mockPayout).toMatchObject({
      status: "PROCESSING",
      retryCount: 0,
      failureReason: null,
    });
    expect(run.errors).toHaveLength(1);
  },
);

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
            {
              id: "pout_a",
              reference_id: "0190a000-0000-7000-8000-000000000001",
            },
            {
              id: "pout_b",
              reference_id: "0190a000-0000-7000-8000-000000000001",
            },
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
      needsReconciliationAt: null,
      status: "PROCESSING",
      gatewayPayoutId: null,
      debitAccountHash: debitAccountFingerprint(),
      retryCount,
      updatedAt: new Date(0),
    });
  };

  it("below the ceiling it is retried in place, never re-armed", async () => {
    stuckOrg(1);
    mockRetryOrg.mockResolvedValue({ kind: "sent", providerPayoutId: "p" });

    const run = await handleStuckPayouts();

    expect(mockRetryOrg).toHaveBeenCalledWith("op_1", expect.anything());
    expect(mockOrgPayouts[0].status).toBe("PROCESSING");
    expect(run).toMatchObject({ retriedCount: 1, failedCount: 0 });
  });

  it("at the ceiling the job never fails it: the retry parks it and the run lists it", async () => {
    stuckOrg(2);
    mockRetryOrg.mockResolvedValue({
      kind: "parked",
      cause: "RETRY_CEILING",
      first: true,
    });

    const run = await handleStuckPayouts();

    expect(mockRetryOrg).toHaveBeenCalledWith("op_1", expect.anything());
    expect(mockOrgPayouts[0].status).toBe("PROCESSING");
    expect(run).toMatchObject({ retriedCount: 0, failedCount: 0 });
    expect(run.parked).toEqual(["op_1"]);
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
      netAmountPaise: null,
      tdsDeductedAt: null,
    });

  it("a payout claimed but never staged was never sent: at the ceiling it fails, keeping the last attempt's words", async () => {
    Object.assign(mockPayout, {
      retryCount: 2,
      netAmountPaise: null,
      tdsDeductedAt: null,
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
        payoutId: "0190a000-0000-7000-8000-000000000001",
        kind: "FAILED",
        reason: expect.stringContaining("3 attempts"),
      }),
      expect.anything(),
    );
  });

  it("a lease lost while the send is staged sends nothing and returns the payout to APPROVED for the next run", async () => {
    approvedUnsent();
    const lease = new AbortController();
    // The takeover lands while the run awaits the TDS plan, between the claim and the send.
    mockPlanTds.mockImplementationOnce(async () => lease.abort());

    const results = await processApprovedPayouts({ signal: lease.signal });

    expect(createPayout).not.toHaveBeenCalled();
    expect(results).toEqual([
      {
        payoutId: "0190a000-0000-7000-8000-000000000001",
        success: false,
        skipped: true,
      },
    ]);
    expect(mockPayout).toMatchObject({
      status: "APPROVED",
      providerPayoutId: null,
      netAmountPaise: null,
    });
    expect(linked()).toEqual(STILL_LINKED);
  });

  it("a shortfall found at the first send fails the payout and notifies", async () => {
    approvedUnsent();
    mockEarnings[0].refundedSharePaise = 50_000;

    await processApprovedPayouts();

    expect(mockPayout.status).toBe("FAILED");
    expect(linked()).toEqual(RELEASED);
    expect(notifyPayoutFailed).toHaveBeenCalledWith(
      "user_1",
      expect.objectContaining({
        payoutId: "0190a000-0000-7000-8000-000000000001",
        reason: expect.stringContaining("SHORTFALL_BEFORE_DISBURSEMENT"),
      }),
      expect.anything(),
    );
  });

  it("an account paused after the batch read it is seen before the send: nothing is sent", async () => {
    approvedUnsent();
    const { assertPayoutBalance } = jest.requireMock(
      "../../lib/payments/payouts/balance-preflight",
    ) as { assertPayoutBalance: jest.Mock };
    // A bank return freezes the account while the run is between its read and this payout.
    assertPayoutBalance.mockImplementationOnce(async () => {
      (mockPayout.payoutAccount as Row).payoutsFrozenAt = new Date();
      return { ok: true };
    });

    await processApprovedPayouts();

    expect(createPayout).not.toHaveBeenCalled();
    expect(mockPayout.status).toBe("FAILED");
    expect(linked()).toEqual(RELEASED);
  });

  it("a refund that becomes owed after the claim stops the send: the payout is held APPROVED with nothing staged", async () => {
    approvedUnsent();
    const taxInfo = (mockDb.expertTaxInfo as Row).findUnique as jest.Mock;
    // Read after the claim and before the send.
    taxInfo.mockImplementationOnce(async () => {
      mockGated = "refund";
      return { isIndianResident: true };
    });

    const results = await processApprovedPayouts();

    expect(createPayout).not.toHaveBeenCalled();
    expect(mockPayout).toMatchObject({
      status: "APPROVED",
      netAmountPaise: null,
      providerPayoutId: null,
    });
    expect(linked()).toEqual(STILL_LINKED);
    expect(results[0]).toMatchObject({ success: false, skipped: true });
  });

  it("a member overage unpaid when the payout is claimed holds it APPROVED with its earnings, under its own reason", async () => {
    approvedUnsent();
    mockGated = "member_overage";

    await processApprovedPayouts();

    expect(createPayout).not.toHaveBeenCalled();
    expect(mockPayout.status).toBe("APPROVED");
    expect(linked()).toEqual(STILL_LINKED);
    expect(report.reportSentryError.mock.calls[0][1]).toMatchObject({
      op: "payout.held-by-member-overage",
      expected: true,
    });
  });

  it("a member overage that becomes unpaid after the claim stops the send: held APPROVED with nothing staged", async () => {
    approvedUnsent();
    const taxInfo = (mockDb.expertTaxInfo as Row).findUnique as jest.Mock;
    taxInfo.mockImplementationOnce(async () => {
      mockGated = "member_overage";
      return { isIndianResident: true };
    });

    await processApprovedPayouts();

    expect(createPayout).not.toHaveBeenCalled();
    expect(mockPayout).toMatchObject({
      status: "APPROVED",
      netAmountPaise: null,
      providerPayoutId: null,
    });
    expect(linked()).toEqual(STILL_LINKED);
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
      extra: {
        count: 1,
        sample: [{ payoutId: "0190a000-0000-7000-8000-000000000001" }],
      },
    });
  });
});

describe("an operator resolves a parked payout", () => {
  const park = async () => {
    mockPayout.retryCount = 2;
    await handleStuckPayouts();
    expectParked("RETRY_CEILING");
    novu.notifyPayoutFailed.mockClear();
  };

  it("not paid: the payout fails, its earnings return and the expert is told", async () => {
    await park();
    const outbox = mockDb.notificationOutbox as Row;
    outbox.upsert = jest.fn();

    const out = await resolveParkedConsultantPayout(
      "0190a000-0000-7000-8000-000000000001",
      "admin_2",
      {
        outcome: "NOT_PAID",
        reason: "no debit under this reference",
      },
    );
    delete outbox.upsert;

    expect(out.status).toBe("FAILED");
    expect(mockPayout).toMatchObject({
      status: "FAILED",
      netAmountPaise: 1_190_000,
    });
    expect(mockPayout.failureReason).toMatch(
      /^Operator confirmed not paid: no debit under this reference/,
    );
    expect(linked()).toEqual(RELEASED);
    expect(novu.notifyPayoutFailed).toHaveBeenCalledWith(
      "user_1",
      expect.objectContaining({
        payoutId: "0190a000-0000-7000-8000-000000000001",
        kind: "FAILED",
      }),
      expect.anything(),
    );
  });

  it("paid: the gateway payout id is bound, nothing is released, and the row is no longer parked", async () => {
    await park();
    // Our reference, the staged amount, to the fund account of the first send.
    fetchPayout.mockResolvedValue({
      id: "pout_real",
      status: "processing",
      amount: 1_190_000,
      currency: "INR",
      reference_id: "0190a000-0000-7000-8000-000000000001",
      fund_account_id: "fa_1",
    });

    const out = await resolveParkedConsultantPayout(
      "0190a000-0000-7000-8000-000000000001",
      "admin_2",
      {
        outcome: "PAID",
        gatewayPayoutId: "pout_real",
        reason: "statement shows the transfer",
      },
    );

    expect(out.status).toBe("PROCESSING");
    expect(mockPayout).toMatchObject({
      status: "PROCESSING",
      providerPayoutId: "pout_real",
      netAmountPaise: 1_190_000,
    });
    expect(mockPayout.failureReason).toMatch(/^Operator bound gateway payout/);
    expect(mockPayout.needsReconciliationAt).toBeNull();
    expect(linked()).toEqual(STILL_LINKED);
    await expect(
      resolveParkedConsultantPayout(
        "0190a000-0000-7000-8000-000000000001",
        "admin_2",
        {
          outcome: "NOT_PAID",
          reason: "second thoughts",
        },
      ),
    ).rejects.toBeInstanceOf(PayoutNotParkedError);
  });

  it.each<[string, Row, string]>([
    ["another amount", { amount: 1_200_000 }, "GATEWAY_PAYOUT_AMOUNT_MISMATCH"],
    [
      "another currency",
      { currency: "USD" },
      "GATEWAY_PAYOUT_CURRENCY_MISMATCH",
    ],
    [
      "another payout's reference",
      { reference_id: "po_other" },
      "GATEWAY_PAYOUT_REFERENCE_MISMATCH",
    ],
    [
      "another fund account",
      { fund_account_id: "fa_other" },
      "GATEWAY_PAYOUT_DESTINATION_MISMATCH",
    ],
  ])(
    "paid: refuses a known, processed gateway payout with %s, and writes nothing",
    async (_l, differs, code) => {
      await park();
      const before = { ...mockPayout };
      fetchPayout.mockResolvedValue({
        id: "pout_real",
        status: "processed",
        amount: 1_190_000,
        currency: "INR",
        reference_id: "0190a000-0000-7000-8000-000000000001",
        fund_account_id: "fa_1",
        ...differs,
      });

      await expect(
        resolveParkedConsultantPayout(
          "0190a000-0000-7000-8000-000000000001",
          "admin_2",
          {
            outcome: "PAID",
            gatewayPayoutId: "pout_real",
            reason: "statement shows the transfer",
          },
        ),
      ).rejects.toMatchObject({ code });

      expect(mockPayout).toEqual(before);
    },
  );

  // An unrelated ₹11,900 transfer to the same fund account, or ours with no destination, is no evidence.
  it.each<[string, Row, () => void, string]>([
    [
      "no reference at the same amount and fund account",
      { reference_id: undefined },
      () => undefined,
      "GATEWAY_PAYOUT_REFERENCE_MISSING",
    ],
    [
      "our reference but no fund account",
      { fund_account_id: undefined },
      () => undefined,
      "GATEWAY_PAYOUT_DESTINATION_MISSING",
    ],
    [
      "our reference, sent before the destination was recorded, while the account was written after the first submission",
      {},
      () => {
        mockPayout.sentFundAccountId = null;
        (mockPayout.payoutAccount as Row).updatedAt = new Date();
      },
      "GATEWAY_PAYOUT_DESTINATION_UNKNOWN",
    ],
  ])(
    "paid: refuses a known gateway payout with %s, and writes nothing",
    async (_l, differs, arrange, code) => {
      await park();
      arrange();
      const before = mockCopy(mockPayout);
      fetchPayout.mockResolvedValue({
        id: "pout_real",
        status: "processed",
        amount: 1_190_000,
        currency: "INR",
        reference_id: "0190a000-0000-7000-8000-000000000001",
        fund_account_id: "fa_1",
        ...differs,
      });

      await expect(
        resolveParkedConsultantPayout(
          "0190a000-0000-7000-8000-000000000001",
          "admin_2",
          {
            outcome: "PAID",
            gatewayPayoutId: "pout_real",
            reason: "statement shows the transfer",
          },
        ),
      ).rejects.toMatchObject({ code });

      expect(mockPayout).toEqual(before);
      expect(mockPayout.needsReconciliationAt).toBeInstanceOf(Date);
    },
  );

  it("paid: refuses a gateway payout already bound to an organisation payout, and writes nothing", async () => {
    await park();
    const before = { ...mockPayout };
    fetchPayout.mockResolvedValue({
      id: "pout_real",
      status: "processed",
      amount: 1_190_000,
      currency: "INR",
      reference_id: "0190a000-0000-7000-8000-000000000001",
      fund_account_id: "fa_1",
    });
    mockOrgPayouts.push({
      id: "op_9",
      status: "COMPLETED",
      gatewayPayoutId: "pout_real",
      needsReconciliationAt: null,
      updatedAt: new Date(),
    });

    await expect(
      resolveParkedConsultantPayout(
        "0190a000-0000-7000-8000-000000000001",
        "admin_2",
        {
          outcome: "PAID",
          gatewayPayoutId: "pout_real",
          reason: "statement shows the transfer",
        },
      ),
    ).rejects.toMatchObject({ code: "GATEWAY_PAYOUT_ALREADY_BOUND" });

    expect(mockPayout).toEqual(before);
    // An id an operator typed is not ours until bound, so its status is not recorded.
    expect(gatewayStatusWrites()).toEqual([]);
  });

  it("refuses a payout that is not parked, and the admin who created it", async () => {
    await expect(
      resolveParkedConsultantPayout(
        "0190a000-0000-7000-8000-000000000001",
        "admin_2",
        {
          outcome: "NOT_PAID",
          reason: "not parked yet",
        },
      ),
    ).rejects.toBeInstanceOf(PayoutNotParkedError);

    await park();
    mockPayout.createdBy = "admin_2";
    await expect(
      resolveParkedConsultantPayout(
        "0190a000-0000-7000-8000-000000000001",
        "admin_2",
        {
          outcome: "NOT_PAID",
          reason: "my own payout",
        },
      ),
    ).rejects.toBeInstanceOf(PayoutMakerCheckerError);
    expect(mockPayout.status).toBe("PROCESSING");
  });
});
describe("each rail has its own share of a run's time", () => {
  afterEach(() => jest.restoreAllMocks());

  it("a consultant backlog never starves an organisation payout: it is retried on every run, whichever rail goes first", async () => {
    const SLOT = 2 * 3_600_000;
    const base = Math.floor(Date.now() / SLOT) * SLOT;
    let now = base;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    mockOrgPayouts.push({
      id: "op_1",
      needsReconciliationAt: null,
      status: "PROCESSING",
      gatewayPayoutId: null,
      debitAccountHash: debitAccountFingerprint(),
      retryCount: 0,
      updatedAt: new Date(0),
    });
    // Five stuck consultant payouts, each lookup five seconds of a slow gateway.
    const backlog = [1, 2, 3, 4, 5].map((n) => ({
      ...mockCopy(mockPayout),
      id: `po_slow_${n}`,
    }));
    listPayouts.mockImplementation(
      async ({ referenceId }: { referenceId: string }) => {
        if (referenceId === "op_1") return { entity: "collection", items: [] };
        now += 5_000;
        throw new Error("503");
      },
    );
    mockRetryOrg.mockResolvedValue({
      kind: "held",
      reason: "an earning's payment has a live dispute",
      hold: "DISPUTE",
    });

    // Two consecutive runs: the rails swap who goes first.
    for (const startedAt of [base, base + SLOT]) {
      now = startedAt;
      (mockDb.expertPayout.findMany as jest.Mock).mockResolvedValueOnce(
        backlog,
      );
      await handleStuckPayouts({ startedAt });
    }

    expect(mockRetryOrg).toHaveBeenCalledTimes(2);
    // The retry is told when the run must be done, so its transaction and gateway call end by then.
    for (const [id, opts] of mockRetryOrg.mock.calls) {
      expect(id).toBe("op_1");
      expect((opts as { deadlineAt: number }).deadlineAt).toBeGreaterThan(base);
    }
  });
});

describe("a parked payout leaves PROCESSING only through the door or on the gateway's own outcome", () => {
  const { notifyPayoutFailed } = novu;
  const park = async () => {
    mockPayout.retryCount = 2;
    await handleStuckPayouts();
    expectParked("RETRY_CEILING");
  };
  /** Claimed and never staged, yet marked: no job may judge it. */
  const parkedNeverStaged = () =>
    Object.assign(mockPayout, {
      netAmountPaise: null,
      tdsDeductedAt: null,
      needsReconciliationAt: new Date(),
    });

  it("the job asks the gateway nothing about a parked payout with no gateway id, and never sends it", async () => {
    await park();
    listPayouts.mockClear();
    age();

    const run = await handleStuckPayouts();

    expect(listPayouts).not.toHaveBeenCalled();
    expect(createPayout).not.toHaveBeenCalled();
    expect(run).toMatchObject({ totalProcessed: 0, parked: [] });
    expectParked("RETRY_CEILING");
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      "the never-sent failure",
      () =>
        failConsultantPayoutNeverSent(
          "0190a000-0000-7000-8000-000000000001",
          "never reached the gateway",
        ),
    ],
    ["the stuck-payout job's reset or ceiling", () => handleStuckPayouts()],
    [
      "the stuck-payout job at the ceiling",
      () => {
        mockPayout.retryCount = 2;
        return handleStuckPayouts();
      },
    ],
  ])(
    "%s leaves a marked payout that was never staged as it is",
    async (_l, act) => {
      parkedNeverStaged();

      await act();

      expect(mockTrail).toEqual(["PROCESSING"]);
      expect(mockPayout.needsReconciliationAt).toBeInstanceOf(Date);
      expect(linked()).toEqual(STILL_LINKED);
    },
  );

  it.each<[string, Error]>([
    [
      "a definitive rejection",
      new RazorpayXHttpError("Invalid fund account", "BAD_REQUEST_ERROR", 400),
    ],
    ["a lost reply", new Error("ETIMEDOUT")],
  ])(
    "a park that lands while the first send is in flight survives the send's own answer: %s",
    async (_l, answer) => {
      Object.assign(mockPayout, {
        status: "APPROVED",
        netAmountPaise: null,
        tdsDeductedAt: null,
      });
      mockTrail = ["APPROVED"];
      // The stuck-payout job, under its own lock, parks the staged row while the request is out.
      createPayout.mockImplementationOnce(async () => {
        await expect(
          parkConsultantPayoutForOperator(
            "0190a000-0000-7000-8000-000000000001",
            "DEBIT_ACCOUNT_CHANGED",
            "the RazorpayX debit account changed",
          ),
        ).resolves.toBe("parked");
        throw answer;
      });

      await processApprovedPayouts();

      expect(mockTrail).toEqual(["APPROVED", "PROCESSING"]);
      expect(mockPayout).toMatchObject({
        status: "PROCESSING",
        providerPayoutId: null,
      });
      expect(mockPayout.netAmountPaise).not.toBeNull();
      expect(mockPayout.needsReconciliationAt).toBeInstanceOf(Date);
      expect(linked()).toEqual(STILL_LINKED);
      expect(notifyPayoutFailed).toHaveBeenCalledTimes(1);

      // Days later the job still neither looks it up nor sends it again.
      age();
      const run = await handleStuckPayouts();
      expect(listPayouts).not.toHaveBeenCalled();
      expect(createPayout).toHaveBeenCalledTimes(1);
      expect(run.totalProcessed).toBe(0);
      expect(mockPayout.status).toBe("PROCESSING");
    },
  );

  it("a gateway event that is not an outcome binds its id and leaves the mark and the reason", async () => {
    await park();
    const reason = mockPayout.failureReason;

    await handlePayoutWebhook(
      "RAZORPAY",
      "pout_late",
      "PENDING",
      "Payout is queued as the balance is low",
      undefined,
      "0190a000-0000-7000-8000-000000000001",
    );

    expect(mockPayout).toMatchObject({
      status: "PROCESSING",
      providerPayoutId: "pout_late",
      failureReason: reason,
    });
    expect(mockPayout.needsReconciliationAt).toBeInstanceOf(Date);
    expect(linked()).toEqual(STILL_LINKED);
  });

  it("the gateway's own failure of a parked payout it holds settles it and clears the mark", async () => {
    await park();
    // What a gateway failure touches beyond the rows above.
    const db = mockDb as Row;
    const payouts = mockDb.expertPayout as Row;
    const outbox = mockDb.notificationOutbox as Row;
    outbox.upsert = jest.fn();
    db.tDSRecord = { deleteMany: jest.fn() };
    payouts.update = jest.fn(async ({ data }: { data: Row }) =>
      apply(mockPayout, data),
    );

    await handlePayoutWebhook(
      "RAZORPAY",
      "pout_late",
      "FAILED",
      "Beneficiary bank is down",
      undefined,
      "0190a000-0000-7000-8000-000000000001",
    );
    delete outbox.upsert;
    delete db.tDSRecord;
    delete payouts.update;

    expect(mockPayout).toMatchObject({
      status: "FAILED",
      providerPayoutId: "pout_late",
      needsReconciliationAt: null,
    });
    expect(linked()).toEqual(RELEASED);
  });
});

describe("a payout held on a gateway id the gateway does not know", () => {
  const heldOnUnknownId = async () => {
    mockPayout.providerPayoutId = "pout_wrong";
    const run = await handleStuckPayouts();
    expect(run.held).toEqual(["0190a000-0000-7000-8000-000000000001"]);
    novu.notifyPayoutFailed.mockClear();
  };

  it("is marked for an operator once by the stuck-payout job, keeping its id and its earnings", async () => {
    await heldOnUnknownId();
    await handleStuckPayouts();

    expect(mockPayout).toMatchObject({
      status: "PROCESSING",
      providerPayoutId: "pout_wrong",
    });
    expect(mockPayout.failureReason).toMatch(
      /^NEEDS_RECONCILIATION UNKNOWN_GATEWAY_ID/,
    );
    const markedAt = mockPayout.needsReconciliationAt;
    expect(markedAt).toBeInstanceOf(Date);
    expect(linked()).toEqual(STILL_LINKED);
    await expect(
      parkConsultantPayoutForOperator(
        "0190a000-0000-7000-8000-000000000001",
        "UNKNOWN_GATEWAY_ID",
        "again",
      ),
    ).resolves.toBe("already");
    // Parked once: one finding, one bell, and the first mark kept.
    expect(mockPayout.needsReconciliationAt).toBe(markedAt);
    expect(systemEvents.recordSystemEventSafe).toHaveBeenCalledTimes(1);
  });

  it("an organisation payout held the same way is marked through its rail", async () => {
    mockPayout.status = "COMPLETED";
    mockOrgPayouts.push({
      id: "op_1",
      needsReconciliationAt: null,
      status: "PROCESSING",
      gatewayPayoutId: "pout_org_wrong",
      debitAccountHash: debitAccountFingerprint(),
      retryCount: 0,
      updatedAt: new Date(0),
    });

    const run = await handleStuckPayouts();

    expect(run.held).toEqual(["op_1"]);
    expect(mockParkOrg).toHaveBeenCalledWith(
      "op_1",
      "UNKNOWN_GATEWAY_ID",
      expect.any(String),
    );
  });

  it("not paid: an operator fails it and its earnings return", async () => {
    await heldOnUnknownId();

    const out = await resolveParkedConsultantPayout(
      "0190a000-0000-7000-8000-000000000001",
      "admin_2",
      {
        outcome: "NOT_PAID",
        reason: "no such payout on the RazorpayX statement",
      },
    );

    expect(out.status).toBe("FAILED");
    expect(mockPayout.status).toBe("FAILED");
    expect(linked()).toEqual(RELEASED);
  });

  it("paid under another id: the operator binds the id the gateway knows", async () => {
    await heldOnUnknownId();
    fetchPayout.mockImplementation(async (id: string) => {
      if (id === "pout_real") {
        return {
          id,
          status: "processing",
          amount: 1_190_000,
          currency: "INR",
          reference_id: "0190a000-0000-7000-8000-000000000001",
          fund_account_id: "fa_1",
        };
      }
      throw new RazorpayXHttpError("not found", "BAD_REQUEST_ERROR", 404);
    });

    await resolveParkedConsultantPayout(
      "0190a000-0000-7000-8000-000000000001",
      "admin_2",
      {
        outcome: "PAID",
        gatewayPayoutId: "pout_real",
        reason: "the statement shows it under this id",
      },
    );

    expect(mockPayout).toMatchObject({
      status: "PROCESSING",
      providerPayoutId: "pout_real",
    });
    expect(mockPayout.failureReason).toMatch(/^Operator bound gateway payout/);
    expect(linked()).toEqual(STILL_LINKED);
  });

  it.each<[string, () => void, "NOT_PAID" | "PAID", string]>([
    [
      "the gateway now knows the id on the row",
      () => fetchPayout.mockResolvedValue({ id: "x", status: "processing" }),
      "NOT_PAID",
      "GATEWAY_KNOWS_PAYOUT",
    ],
    [
      "the gateway does not know the id the operator gives",
      () => undefined,
      "PAID",
      "GATEWAY_PAYOUT_UNKNOWN",
    ],
    [
      "the gateway cannot be read",
      () => fetchPayout.mockRejectedValue(new Error("ECONNRESET")),
      "NOT_PAID",
      "GATEWAY_UNREADABLE",
    ],
  ])(
    "refuses when %s, and changes nothing",
    async (_l, arrange, outcome, code) => {
      await heldOnUnknownId();
      const before = { ...mockPayout };
      arrange();

      await expect(
        resolveParkedConsultantPayout(
          "0190a000-0000-7000-8000-000000000001",
          "admin_2",
          outcome === "PAID"
            ? { outcome, gatewayPayoutId: "pout_typo", reason: "typed it" }
            : { outcome, reason: "looked" },
        ),
      ).rejects.toMatchObject({ code });
      expect(mockPayout).toMatchObject({
        status: before.status,
        providerPayoutId: before.providerPayoutId,
        failureReason: before.failureReason,
      });
      expect(linked()).toEqual(STILL_LINKED);
    },
  );
});

describe("the RazorpayX debit account changed since the job last ran", () => {
  const CHECKPOINT = /^debit-account:[0-9a-f]{16}$/;
  /** Staged before the first send recorded its debit account. */
  const unrecorded = () => {
    mockPayout.debitAccountHash = null;
  };

  it("parks every staged payout that records no debit account, however fresh, asks the gateway nothing about them, and only then keeps the new fingerprint", async () => {
    mockReadCheckpoint.mockResolvedValue("debit-account:0000000000000000");
    unrecorded();
    // Staged an hour ago from the old account: not yet stuck, and never to be retried from the new one.
    mockPayout.updatedAt = new Date(Date.now() - 3_600_000);
    mockOrgPayouts.push({
      id: "op_1",
      needsReconciliationAt: null,
      status: "PROCESSING",
      gatewayPayoutId: null,
      retryCount: 0,
      failureReason: null,
      updatedAt: new Date(),
    });

    const run = await handleStuckPayouts();

    expect(listPayouts).not.toHaveBeenCalled();
    expect(createPayout).not.toHaveBeenCalled();
    expectParked("DEBIT_ACCOUNT_CHANGED");
    expect(mockParkOrg).toHaveBeenCalledWith(
      "op_1",
      "DEBIT_ACCOUNT_CHANGED",
      expect.any(String),
    );
    expect(run.parked).toEqual([
      "0190a000-0000-7000-8000-000000000001",
      "op_1",
    ]);
    expect(run.checkpoint).toMatch(CHECKPOINT);
    expect(run.checkpoint).not.toBe("debit-account:0000000000000000");
  });

  it("a full page of payouts already parked never hides one that is not: it is parked and the fingerprint advances", async () => {
    mockReadCheckpoint.mockResolvedValue("debit-account:0000000000000000");
    mockPayout.status = "COMPLETED";
    for (let n = 0; n < 200; n++) {
      mockOrgPayouts.push({
        id: `op_parked_${n}`,
        status: "PROCESSING",
        gatewayPayoutId: null,
        retryCount: 0,
        needsReconciliationAt: new Date(0),
        updatedAt: new Date(0),
      });
    }
    mockOrgPayouts.push({
      id: "op_staged",
      status: "PROCESSING",
      gatewayPayoutId: null,
      retryCount: 0,
      needsReconciliationAt: null,
      updatedAt: new Date(),
    });

    const run = await handleStuckPayouts();

    expect(mockParkOrg.mock.calls.map(([id]) => id)).toEqual(["op_staged"]);
    expect(run.parked).toEqual(["op_staged"]);
    expect(run.checkpoint).toMatch(CHECKPOINT);
    expect(run.checkpoint).not.toBe("debit-account:0000000000000000");
  });

  it("keeps the old fingerprint when the run is out of time before all are parked, and starts nothing", async () => {
    mockReadCheckpoint.mockResolvedValue("debit-account:0000000000000000");
    unrecorded();

    const run = await handleStuckPayouts({ startedAt: Date.now() - 60_000 });

    expect(run.checkpoint).toBe("debit-account:0000000000000000");
    expect(listPayouts).not.toHaveBeenCalled();
    expect(createPayout).not.toHaveBeenCalled();
    expect(mockPayout.failureReason).toBeNull();
  });

  const { reportSentryError } = jest.requireMock(
    "../../lib/observability/report",
  ) as { reportSentryError: jest.Mock };
  /** A run with nothing staged and nothing stored records the account and finds nothing to report. */
  const recordedFingerprint = async () => {
    Object.assign(mockPayout, { status: "COMPLETED" });
    mockReadCheckpoint.mockResolvedValue(null);
    const run = await handleStuckPayouts();
    expect(run).toMatchObject({ success: true, parked: [], errors: [] });
    expect(run.checkpoint).toMatch(CHECKPOINT);
    expect(reportSentryError).not.toHaveBeenCalled();
    mockPayout.status = "PROCESSING";
    return run.checkpoint as string;
  };

  it("with no fingerprint stored, a payout staged before the run that records no debit account is parked as unverifiable: not looked up, not retried", async () => {
    mockReadCheckpoint.mockResolvedValue(null);
    unrecorded();

    const run = await handleStuckPayouts();

    expect(listPayouts).not.toHaveBeenCalled();
    expect(createPayout).not.toHaveBeenCalled();
    expectParked("DEBIT_ACCOUNT_UNVERIFIED");
    expect(run).toMatchObject({
      parked: ["0190a000-0000-7000-8000-000000000001"],
      totalProcessed: 0,
    });
    // None is left unparked, so the account is recorded for the next run.
    expect(run.checkpoint).toMatch(CHECKPOINT);
  });

  it("with no fingerprint stored, a payout staged after the run began is left to its own send", async () => {
    mockReadCheckpoint.mockResolvedValue(null);
    unrecorded();
    mockPayout.tdsDeductedAt = new Date(Date.now() + 1_000);
    mockPayout.updatedAt = new Date();

    const run = await handleStuckPayouts();

    expect(run.parked).toEqual([]);
    expect(mockPayout.needsReconciliationAt).toBeNull();
    expect(createPayout).not.toHaveBeenCalled();
    expect(run.checkpoint).toMatch(CHECKPOINT);
  });

  it("an unchanged account parks nothing, retries as usual and keeps the fingerprint", async () => {
    const fingerprint = await recordedFingerprint();
    age();
    mockReadCheckpoint.mockResolvedValue(fingerprint);

    const run = await handleStuckPayouts();

    expect(run.checkpoint).toBe(fingerprint);
    expect(run.parked).toEqual([]);
    expect(createPayout).toHaveBeenCalledTimes(1);
    // The retry leaves the account the first send recorded as it was.
    expect(mockPayout.debitAccountHash).toBe(debitAccountFingerprint());
  });

  it("a payout that recorded the configured account is judged on its own evidence when the fingerprint on record changes: retried, not parked", async () => {
    mockReadCheckpoint.mockResolvedValue("debit-account:0000000000000000");
    age();

    const run = await handleStuckPayouts();

    expect(run.parked).toEqual([]);
    expect(listPayouts).toHaveBeenCalledTimes(1);
    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(run.checkpoint).toBe(debitAccountFingerprint());
  });

  it.each<[string, string | null, string]>([
    [
      "another account",
      "debit-account:ffffffffffffffff",
      "DEBIT_ACCOUNT_CHANGED",
    ],
    ["no account", null, "DEBIT_ACCOUNT_UNVERIFIED"],
  ])(
    "a stuck payout that recorded %s is parked at its lookup: never looked up, never sent again",
    async (_l, recorded, cause) => {
      mockReadCheckpoint.mockResolvedValue(debitAccountFingerprint());
      mockPayout.debitAccountHash = recorded;
      age();

      const run = await handleStuckPayouts();

      expect(listPayouts).not.toHaveBeenCalled();
      expect(createPayout).not.toHaveBeenCalled();
      expectParked(cause);
      expect(run.parked).toEqual(["0190a000-0000-7000-8000-000000000001"]);
    },
  );

  it.each<[string, string | null, boolean]>([
    ["no fingerprint is stored", null, true],
    [
      "another account's fingerprint is stored",
      "debit-account:0000000000000000",
      true,
    ],
    ["this account's fingerprint is stored", "same", false],
  ])(
    "the job has work when %s, with no payout stuck",
    async (_l, stored, work) => {
      const fingerprint = await recordedFingerprint();
      mockPayout.status = "COMPLETED";
      const db = {
        ...mockDb,
        expertPayout: { findFirst: async () => null },
        organizationPayout: { findFirst: async () => null },
      } as unknown as Parameters<typeof hasStuckPayoutWork>[0];
      mockReadCheckpoint.mockResolvedValue(
        stored === "same" ? fingerprint : stored,
      );

      await expect(
        hasStuckPayoutWork(db, new Date(), () => false),
      ).resolves.toBe(work);
      expect(mockReadCheckpoint).toHaveBeenLastCalledWith(
        "handle-stuck-payouts",
        db,
      );
    },
  );
});

describe("two deploys configured with different debit accounts", () => {
  const ACCOUNT_A = "2323230000000001";
  const ACCOUNT_B = "2323230000000002";
  let savedAccount: string | undefined;
  beforeEach(() => {
    savedAccount = process.env.RAZORPAYX_ACCOUNT_NUMBER;
  });
  afterEach(() => {
    process.env.RAZORPAYX_ACCOUNT_NUMBER = savedAccount;
  });
  /** One run of the stuck-payout job on a deploy configured with `account`. */
  const runOn = async (account: string, stored: string | null) => {
    process.env.RAZORPAYX_ACCOUNT_NUMBER = account;
    mockReadCheckpoint.mockResolvedValueOnce(stored);
    return handleStuckPayouts();
  };

  it("B finishes its scan before A stages and sends under A; a day later B parks the payout and never sends it", async () => {
    // What each deploy records as its account: a run with nothing staged.
    mockPayout.status = "COMPLETED";
    const recordedA = (await runOn(ACCOUNT_A, null)).checkpoint;
    Object.assign(mockPayout, {
      status: "APPROVED",
      netAmountPaise: null,
      tdsDeductedAt: null,
      debitAccountHash: null,
      sentFundAccountId: null,
    });
    mockTrail = ["APPROVED"];

    // Worker A claims; worker B's whole run, scan included, falls between A's claim and A's stage.
    let recordedB: string | null = null;
    mockPlanTds.mockImplementationOnce(async () => {
      const scan = await runOn(ACCOUNT_B, recordedA);
      expect(scan.parked).toEqual([]);
      recordedB = scan.checkpoint;
      process.env.RAZORPAYX_ACCOUNT_NUMBER = ACCOUNT_A;
    });
    // A's request leaves under A and its reply is lost.
    createPayout.mockRejectedValueOnce(new Error("ETIMEDOUT"));
    process.env.RAZORPAYX_ACCOUNT_NUMBER = ACCOUNT_A;
    await processApprovedPayouts();
    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(mockPayout).toMatchObject({
      status: "PROCESSING",
      providerPayoutId: null,
    });
    expect(mockPayout.netAmountPaise).not.toBeNull();
    // The stage recorded the account the send went out under.
    expect(mockPayout.debitAccountHash).toBe(recordedA);
    expect(recordedB).not.toBe(recordedA);

    // A day later, B's recovery.
    age();
    createPayout.mockClear();
    listPayouts.mockClear();
    const run = await runOn(ACCOUNT_B, recordedB);

    expect(createPayout).not.toHaveBeenCalled();
    expect(listPayouts).not.toHaveBeenCalled();
    expect(run.parked).toEqual(["0190a000-0000-7000-8000-000000000001"]);
    expect(mockPayout.status).toBe("PROCESSING");
    expect(mockPayout.needsReconciliationAt).toBeInstanceOf(Date);
    expect(mockPayout.failureReason).toMatch(
      /^NEEDS_RECONCILIATION DEBIT_ACCOUNT_CHANGED/,
    );
    expect(linked()).toEqual(STILL_LINKED);
  });
});

describe("a gateway read runs only under the debit account the payout's first send recorded", () => {
  const OTHER = "debit-account:aaaaaaaaaaaaaaaa";
  /** ₹11,900 sent as pout_G1 under another debit account, queued there; the account configured now is a different one. */
  const sentUnderAnotherAccount = () =>
    Object.assign(mockPayout, {
      providerPayoutId: "pout_G1",
      debitAccountHash: OTHER,
    });
  const parkedBy = (cause: string) =>
    Object.assign(mockPayout, {
      needsReconciliationAt: new Date(),
      failureReason: `NEEDS_RECONCILIATION ${cause}: earlier pass`,
    });

  it("the stuck job never reads its gateway id under the account configured now: it parks it as sent under another account", async () => {
    sentUnderAnotherAccount();

    const run = await handleStuckPayouts();

    expect(fetchPayout).not.toHaveBeenCalled();
    expect(run.parked).toEqual(["0190a000-0000-7000-8000-000000000001"]);
    expect(mockPayout.failureReason).toMatch(
      /^NEEDS_RECONCILIATION DEBIT_ACCOUNT_CHANGED/,
    );
    expect(mockPayout.providerPayoutId).toBe("pout_G1");
    expect(linked()).toEqual(STILL_LINKED);
  });

  it.each<["NOT_PAID" | "PAID"]>([["NOT_PAID"], ["PAID"]])(
    "the door refuses %s: it cannot ask RazorpayX about this payout under the account configured now",
    async (outcome) => {
      sentUnderAnotherAccount();
      parkedBy("UNKNOWN_GATEWAY_ID");
      const before = mockCopy(mockPayout);

      await expect(
        resolveParkedConsultantPayout(
          "0190a000-0000-7000-8000-000000000001",
          "admin_2",
          outcome === "PAID"
            ? { outcome, gatewayPayoutId: "pout_G2", reason: "statement" }
            : { outcome, reason: "the gateway does not know pout_G1" },
        ),
      ).rejects.toMatchObject({
        code: "PAYOUT_SENT_UNDER_ANOTHER_DEBIT_ACCOUNT",
      });
      expect(fetchPayout).not.toHaveBeenCalled();
      expect(mockPayout).toEqual(before);
      expect(linked()).toEqual(STILL_LINKED);
    },
  );

  it("the door refuses both outcomes for a payout that recorded no debit account: it predates recorded send evidence", async () => {
    Object.assign(mockPayout, {
      debitAccountHash: null,
      sentFundAccountId: null,
    });
    parkedBy("DEBIT_ACCOUNT_UNVERIFIED");

    for (const resolution of [
      { outcome: "NOT_PAID" as const, reason: "looked" },
      {
        outcome: "PAID" as const,
        gatewayPayoutId: "pout_G1",
        reason: "statement",
      },
    ]) {
      await expect(
        resolveParkedConsultantPayout(
          "0190a000-0000-7000-8000-000000000001",
          "admin_2",
          resolution,
        ),
      ).rejects.toMatchObject({ code: "PAYOUT_PREDATES_SEND_EVIDENCE" });
    }
    expect(listPayouts).not.toHaveBeenCalled();
    expect(fetchPayout).not.toHaveBeenCalled();
    expect(mockPayout.status).toBe("PROCESSING");
    expect(linked()).toEqual(STILL_LINKED);
  });
});

describe("not paid asks the gateway by reference first", () => {
  it("is refused while RazorpayX holds a payout under this payout's reference; the earnings stay linked", async () => {
    Object.assign(mockPayout, {
      needsReconciliationAt: new Date(),
      failureReason: "NEEDS_RECONCILIATION RETRY_CEILING: three nones",
    });
    // The list caught up after the third "none".
    listPayouts.mockResolvedValue({
      entity: "collection",
      items: [
        { id: "pout_G1", reference_id: "0190a000-0000-7000-8000-000000000001" },
      ],
    });

    await expect(
      resolveParkedConsultantPayout(
        "0190a000-0000-7000-8000-000000000001",
        "admin_2",
        {
          outcome: "NOT_PAID",
          reason: "no debit on the statement",
        },
      ),
    ).rejects.toMatchObject({ code: "GATEWAY_KNOWS_PAYOUT" });
    expect(listPayouts).toHaveBeenCalledWith(
      expect.objectContaining({
        referenceId: "0190a000-0000-7000-8000-000000000001",
      }),
    );
    expect(mockPayout.status).toBe("PROCESSING");
    expect(linked()).toEqual(STILL_LINKED);
  });
});

it("the stuck job never reads an organisation payout's gateway id under another debit account: it parks it", async () => {
  mockPayout.status = "COMPLETED";
  mockOrgPayouts.push({
    id: "op_1",
    needsReconciliationAt: null,
    status: "PROCESSING",
    gatewayPayoutId: "pout_org_G1",
    debitAccountHash: "debit-account:aaaaaaaaaaaaaaaa",
    retryCount: 0,
    updatedAt: new Date(0),
  });

  const run = await handleStuckPayouts();

  expect(fetchPayout).not.toHaveBeenCalled();
  expect(mockParkOrg).toHaveBeenCalledWith(
    "op_1",
    "DEBIT_ACCOUNT_CHANGED",
    expect.any(String),
  );
  expect(run.parked).toEqual(["op_1"]);
});

describe("the staging step at the send", () => {
  const approvedUnsent = () => {
    Object.assign(mockPayout, {
      status: "APPROVED",
      netAmountPaise: null,
      tdsDeductedAt: null,
      debitAccountHash: null,
      sentFundAccountId: null,
    });
    mockTrail = ["APPROVED"];
  };
  afterEach(() => jest.useRealTimers());

  it("takes the planning year and the deduction date from one instant, across midnight on 31 March", async () => {
    jest.useFakeTimers({
      advanceTimers: true,
      now: new Date("2027-03-31T18:29:59Z"),
    });
    approvedUnsent();
    createPayout.mockResolvedValue({ id: "pout_first" });
    // The claim lands on 31 March IST; the staging write after midnight.
    mockPlanTds.mockImplementationOnce(async () => {
      jest.setSystemTime(new Date("2027-03-31T18:30:01Z"));
    });

    await processApprovedPayouts();

    const { getIndianFinancialYear } = jest.requireActual(
      "../../lib/payments/tax/tds-service",
    );
    expect(mockPayout.tdsFinancialYear).toBe(
      getIndianFinancialYear(mockPayout.tdsDeductedAt),
    );
  });

  it("a serialization conflict that outlasts the retries returns the payout to APPROVED unsent, never failed", async () => {
    approvedUnsent();
    const { Prisma } = jest.requireActual("@prisma/client");
    const conflict = () =>
      new Prisma.PrismaClientKnownRequestError("write conflict", {
        code: "P2034",
        clientVersion: "test",
      });
    // Every staging transaction is aborted; the claim before it is not.
    mockPlanTds.mockImplementationOnce(async () => {
      (mockDb.$transaction as jest.Mock).mockImplementation(async () => {
        throw conflict();
      });
    });

    await processApprovedPayouts();
    (mockDb.$transaction as jest.Mock).mockImplementation(
      async (fn: (tx: unknown) => unknown) => fn(mockDb),
    );

    expect(createPayout).not.toHaveBeenCalled();
    expect(mockTrail).toEqual(["APPROVED", "PROCESSING", "APPROVED"]);
    expect(mockPayout).toMatchObject({
      status: "APPROVED",
      netAmountPaise: null,
      providerPayoutId: null,
      dailyCapAdmittedAt: null,
    });
    expect(linked()).toEqual(STILL_LINKED);
    expect(novu.notifyPayoutFailed).not.toHaveBeenCalled();
  });
});

it("the never-staged reset leaves a payout staged while the lookup was out", async () => {
  Object.assign(mockPayout, {
    netAmountPaise: null,
    tdsDeductedAt: null,
    debitAccountHash: null,
  });
  listPayouts.mockImplementation(async () => {
    // A stager writes the body while the job is out on the gateway.
    mockPayout.netAmountPaise = 1_190_000;
    return { entity: "collection", items: [] };
  });

  const run = await handleStuckPayouts();

  expect(mockPayout.status).toBe("PROCESSING");
  expect(mockTrail).toEqual(["PROCESSING"]);
  expect(run).toMatchObject({ retriedCount: 0, skippedCount: 1 });
});
