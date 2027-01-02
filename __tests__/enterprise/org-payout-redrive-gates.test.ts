/**
 * @vitest-environment node
 */

/**
 * Organisation payouts are sent only by processOrgPayout, after every gate. The
 * re-drive reconciles: a stale PROCESSING payout the gateway confirms it never
 * received goes back to APPROVED. Before its claim, processOrgPayout fails a
 * payout whose account check refuses and holds one the balance cannot cover, so
 * neither sits PROCESSING with nothing sent, and the run reports each once.
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { PAYOUT_ACCOUNT_COOLING_OFF_MS } from "../../lib/payments/payouts/payout-requirements";
import { sanitizePayoutFailure } from "../../lib/dashboard/earnings-state";
import { AUDIT_ACTIONS } from "../../lib/enterprise/audit-actions";

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

/** Enough of Prisma's WHERE to drive the rows below. */
function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === "OR") return (v as Where[]).some((w) => matches(row, w));
    if (v === null) return (row[k] ?? null) === null;
    if (v instanceof Date) return (row[k] as Date)?.getTime() === v.getTime();
    if (v && typeof v === "object") {
      const op = v as {
        in?: unknown[];
        lt?: Date;
        not?: unknown;
        startsWith?: string;
      };
      if (op.startsWith !== undefined) {
        return String(row[k] ?? "").startsWith(op.startsWith);
      }
      if (op.in) return op.in.includes(row[k]);
      if ("not" in op) return (row[k] ?? null) !== op.not;
      if (op.lt) return (row[k] as Date) < op.lt;
      throw new Error(`matches: unsupported filter on ${k}`);
    }
    return row[k] === v;
  });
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

let mockPayouts: Row[];
let mockEarnings: Row[];
let mockDisputedPayments: Set<string>;
/** Payments carrying an owed-refund marker and no refund row. */
let mockOwedRefundPayments: Set<string>;
/** Parent payments whose member overage is still unpaid. */
let mockMemberOveragePayments: Set<string>;
/** Every status each payout has held, in order. */
let mockStatusTrail: Record<string, string[]>;

const byId = vi.hoisted(() => (id: unknown) => {
  const row = mockPayouts.find((p) => p.id === id);
  if (!row) throw new Error(`no payout ${String(id)}`);
  return row;
});
const write = vi.hoisted(() => (row: Row, data: Row) => {
  for (const [k, v] of Object.entries(data)) {
    const inc = v as { increment?: number } | null;
    row[k] =
      inc && typeof inc === "object" && "increment" in inc
        ? (row[k] as number) + (inc.increment ?? 0)
        : v;
  }
  row.updatedAt = new Date();
  if (typeof data.status === "string") {
    mockStatusTrail[row.id as string].push(data.status);
  }
});
type OrderBy = Record<string, "asc" | "desc">;
/** Prisma's orderBy over Date columns, then `take`. */
function ordered(rows: Row[], orderBy?: OrderBy | OrderBy[], take?: number) {
  const keys = orderBy ? (Array.isArray(orderBy) ? orderBy : [orderBy]) : [];
  const sorted = [...rows].sort((a, b) => {
    for (const o of keys) {
      const [k, dir] = Object.entries(o)[0];
      const d = (a[k] as Date).getTime() - (b[k] as Date).getTime();
      if (d !== 0) return dir === "desc" ? -d : d;
    }
    return 0;
  });
  return take === undefined ? sorted : sorted.slice(0, take);
}
const mockAuditCreate = vi.hoisted(() =>
  vi.fn(async function (_a: { data: Row }) {
    return {};
  }),
);
/** No expert payout carries the gateway id an operator names, unless a test says so. */
const mockExpertPayoutFindFirst = vi.hoisted(() =>
  vi.fn(async (_a: { where: Where }): Promise<Row | null> => null),
);
const mockDb = await vi.hoisted(async () => {
  const { OPEN_CONTROLS_ROW } =
    await import("../fixtures/payout-controls-open");
  const { DISPUTE_GATED_PAYMENT_WHERE } =
    await import("../../lib/payments/payouts/shared-lifecycle");
  const { REFUND_GATED_PAYMENT_WHERE } =
    await import("../../lib/payments/payouts/shared-lifecycle");
  const { matchesWhere } = await import("../fixtures/mem-db");
  const { MEMBER_OVERAGE_GATED_PAYMENT_WHERE } =
    await import("../../lib/payments/payouts/shared-lifecycle");
  return strict("prisma", {
    platformPayoutConfig: strict("prisma.platformPayoutConfig", {
      findUnique: async () => OPEN_CONTROLS_ROW,
    }),
    expertPayout: strict("prisma.expertPayout", {
      findFirst: (a: { where: Where }) => mockExpertPayoutFindFirst(a),
    }),
    organizationPayout: strict("prisma.organizationPayout", {
      // Copies, as Prisma returns: a later write never changes what a reader saw.
      findMany: vi.fn(
        async (a: {
          where: Where;
          orderBy?: OrderBy | OrderBy[];
          take?: number;
        }) =>
          ordered(
            mockPayouts.filter((r) => matches(r, a.where)),
            a.orderBy,
            a.take,
          ).map((r) => ({ ...r })),
      ),
      findUnique: vi.fn(async ({ where }: { where: Where }) => byId(where.id)),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: Where }) =>
        byId(where.id),
      ),
      updateMany: vi.fn(
        async ({ where, data }: { where: Where; data: Row }) => {
          const rows = mockPayouts.filter((r) => matches(r, where));
          for (const r of rows) write(r, data);
          return { count: rows.length };
        },
      ),
      update: vi.fn(async ({ where, data }: { where: Where; data: Row }) => {
        const row = byId(where.id);
        write(row, data);
        return row;
      }),
    }),
    ledgerTransaction: { findMany: vi.fn(async () => []) },
    organizationEarnings: strict("prisma.organizationEarnings", {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: { orgPayoutId: string; payment: unknown };
        }) => {
          const batch = mockEarnings.filter(
            (e) => e.orgPayoutId === where.orgPayoutId,
          );
          if (where.payment === DISPUTE_GATED_PAYMENT_WHERE) {
            return (
              batch.find((e) =>
                mockDisputedPayments.has(e.paymentId as string),
              ) ?? null
            );
          }
          if (where.payment === REFUND_GATED_PAYMENT_WHERE) {
            const paymentOf = (e: Row) => ({
              refunds: [],
              refundOwedKey: mockOwedRefundPayments.has(e.paymentId as string)
                ? "cancel:appt_1"
                : null,
            });
            return (
              batch.find((e) =>
                matchesWhere(paymentOf(e), REFUND_GATED_PAYMENT_WHERE),
              ) ?? null
            );
          }
          if (where.payment === MEMBER_OVERAGE_GATED_PAYMENT_WHERE) {
            return (
              batch.find((e) =>
                mockMemberOveragePayments.has(e.paymentId as string),
              ) ?? null
            );
          }
          throw new Error(
            "organizationEarnings.findFirst: unmodelled predicate",
          );
        },
      ),
      aggregate: vi.fn(async ({ where }: { where: Where }) => {
        const rows = mockEarnings.filter((e) => matches(e, where));
        const sum = (k: string) =>
          rows.reduce((s, e) => s + (e[k] as number), 0);
        return {
          _sum: {
            orgSharePaise: sum("orgSharePaise"),
            refundedAmountPaise: sum("refundedAmountPaise"),
          },
        };
      }),
      updateMany: vi.fn(
        async ({ where, data }: { where: Where; data: Row }) => {
          const rows = mockEarnings.filter((e) => matches(e, where));
          for (const e of rows) Object.assign(e, data);
          return { count: rows.length };
        },
      ),
    }),
    // The fail-and-release path drops the payout's TDS rows and emails the roster.
    tDSRecord: strict("prisma.tDSRecord", {
      deleteMany: vi.fn(async function () {
        return { count: 0 };
      }),
    }),
    orgMembership: strict("prisma.orgMembership", {
      findMany: vi.fn(async () => []),
    }),
    // Nothing on this rail counts the ADMIN rows.
    user: strict("prisma.user", {}),
    emailOutbox: strict("prisma.emailOutbox", {}),
    orgAuditLog: strict("prisma.orgAuditLog", {
      create: (a: { data: Row }) => mockAuditCreate(a),
    }),
    overageEvent: strict("prisma.overageEvent", {
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
    }),
    $transaction: vi.fn(
      async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(mockDb),
    ),
  });
});

// The items a person answers are read on real Postgres in payout-person-answer.db.test.ts.
vi.mock("../../lib/payments/payouts/person-answer-gate", () => ({
  awaitsPersonsAnswer: async () => false,
  lockEarningsForSend: async () => undefined,
}));
/** The hold plan is proved on real rows (db/booking/payout-queue-head); here each claim's own gate decides. */
vi.mock("../../lib/payments/payouts/held-payouts", () => ({
  moneyHeldPayouts: async () => new Map(),
}));
vi.mock("../../lib/payments/payouts/payout-controls", async () =>
  (
    await vi.importActual<typeof import("../fixtures/payout-locks-open")>(
      "../fixtures/payout-locks-open",
    )
  ).payoutLocksOpen(),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default(): unknown {
    return mockDb;
  },
}));
vi.mock("../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../lib/feature-flags")>(
    "../../lib/feature-flags",
  )),
  ENABLE_LIVE_PAYOUTS: true,
}));
const reportSentryError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...a: unknown[]) => reportSentryError(...a),
  reportSentryMessage: vi.fn(),
}));
const recordSystemErrorSafe = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
const recordSystemEventSafe = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: (...a: unknown[]) => recordSystemErrorSafe(...a),
  recordSystemEventSafe: (...a: unknown[]) => recordSystemEventSafe(...a),
}));
vi.mock("../../lib/novu/org-workflows", () => ({
  VISIBILITY_ROLES: ["OWNER", "ADMIN"],
  rosterForOrg: vi.fn(async () => []),
  notifyOrgPayoutCompleted: vi.fn(),
  notifyOrgPayoutFailed: vi.fn(async () => []),
}));
vi.mock("../../lib/email", () => ({
  sendOrgPayoutFailedEmail: vi.fn(async () => undefined),
}));
vi.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: vi.fn(async () => undefined),
}));
vi.mock("../../lib/payments/payouts/clawback-recovery", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/clawback-recovery")
  >("../../lib/payments/payouts/clawback-recovery")),
  releaseClawbackRecovery: vi.fn(async () => undefined),
}));
const listPayouts = vi.hoisted(() => vi.fn());
const fetchPayout = vi.hoisted(() => vi.fn());
const createPayout = vi.hoisted(() => vi.fn());
const getAccountBalance = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/payouts/razorpay-payouts", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/razorpay-payouts")
  >("../../lib/payments/payouts/razorpay-payouts")),
  isRazorpayPayoutsConfigured: () => true,
  missingLivePayoutSettings: () => [],
  getRazorpayPayoutsService: () => ({
    listPayouts: (...a: unknown[]) => listPayouts(...a),
    fetchPayout: (...a: unknown[]) => fetchPayout(...a),
    createPayout: (...a: unknown[]) => createPayout(...a),
    getAccountBalance: (...a: unknown[]) => getAccountBalance(...a),
    generateIdempotencyKey: (id: string) => `idem_${id}`,
    determinePayoutMode: () => "IMPS",
  }),
}));

import {
  markOrgPayoutFailed,
  parkOrgPayoutForOperator,
  processOrgPayout,
  processPendingOrgPayouts,
  resolveParkedOrgPayout,
  retryStagedOrgPayout,
} from "../../lib/payments/payouts/org-payout-service";
import { PayoutNotParkedError } from "../../lib/payments/payouts/shared-lifecycle";
import {
  debitAccountFingerprint,
  RazorpayXHttpError,
} from "../../lib/payments/payouts/razorpay-payouts";

const HOUR = 60 * 60 * 1000;

/** ₹40,000 of organisation share in two ₹20,000 earnings. */
function addPayout(id: string, over: Row = {}): Row {
  const row: Row = {
    id,
    organizationId: "org_1",
    organization: { name: "Acme" },
    status: "APPROVED",
    gatewayPayoutId: null,
    amountPaise: 4_000_000,
    netPayoutPaise: 4_000_000,
    currency: "INR",
    paymentGateway: "RAZORPAY",
    platformHeldAt: null,
    approvedBy: "admin_1",
    orgApprovedBy: "user_owner",
    failureReason: null,
    needsReconciliationAt: null,
    createdAt: new Date(Date.now() - 24 * HOUR),
    updatedAt: new Date(),
    retryCount: 0,
    tdsDeductedAt: null,
    // A claimed payout recorded the debit account its first send went out under.
    debitAccountHash:
      over.status === "PROCESSING" ? debitAccountFingerprint() : null,
    sentFundAccountId: over.status === "PROCESSING" ? "fa_org" : null,
    orgPayoutAccount: {
      status: "VERIFIED",
      razorpayFundAccountId: "fa_org",
      payoutsAllowedFromAt: null,
      payoutsFrozenAt: null,
      updatedAt: new Date(Date.now() - 72 * HOUR),
    },
    ...over,
  };
  mockPayouts.push(row);
  mockStatusTrail[id] = [row.status as string];
  for (const n of [1, 2]) {
    mockEarnings.push({
      id: `${id}_oe_${n}`,
      orgPayoutId: id,
      paymentId: `${id}_pay_${n}`,
      status: "BATCHED",
      orgSharePaise: 2_000_000,
      refundedAmountPaise: 0,
    });
  }
  return row;
}
const earningsOf = (id: string) =>
  mockEarnings.filter((e) => String(e.id).startsWith(`${id}_`));

const savedDebitAccount = process.env.RAZORPAYX_ACCOUNT_NUMBER;
beforeEach(() => {
  process.env.ENABLE_LIVE_PAYOUTS = "true";
  process.env.RAZORPAYX_ACCOUNT_NUMBER = "2323230099990001";
  // The key is part of the debit account's fingerprint, so it is set before any payout records one.
  process.env.RAZORPAYX_KEY_ID = "kx";
  process.env.RAZORPAYX_KEY_SECRET = "sx";
  mockPayouts = [];
  mockEarnings = [];
  mockStatusTrail = {};
  mockDisputedPayments = new Set();
  mockOwedRefundPayments = new Set();
  mockMemberOveragePayments = new Set();
  getAccountBalance.mockResolvedValue(100_000_000);
  listPayouts.mockResolvedValue({ entity: "collection", items: [] });
  createPayout.mockResolvedValue({ id: "pout_1", status: "queued" });
  mockAuditCreate.mockImplementation(async function () {
    return {};
  });
});

afterAll(() => {
  delete process.env.ENABLE_LIVE_PAYOUTS;
  process.env.RAZORPAYX_ACCOUNT_NUMBER = savedDebitAccount;
});

describe("a stale payout the gateway never received", () => {
  /** Claimed and first submitted two hours ago; nothing reached the gateway. */
  const stale = () =>
    addPayout("op_1", {
      status: "PROCESSING",
      tdsDeductedAt: new Date(Date.now() - 2 * HOUR),
      updatedAt: new Date(Date.now() - 2 * HOUR),
    });
  const linked = () => earningsOf("op_1").map((e) => [e.status, e.orgPayoutId]);
  const STILL_LINKED = [
    ["BATCHED", "op_1"],
    ["BATCHED", "op_1"],
  ];

  it("is left PROCESSING by the hourly re-drive, which neither sends nor re-arms", async () => {
    stale();

    await processPendingOrgPayouts();
    await processPendingOrgPayouts();

    expect(createPayout).not.toHaveBeenCalled();
    expect(mockStatusTrail.op_1).toEqual(["PROCESSING"]);
    expect(linked()).toEqual(STILL_LINKED);
  });

  it("is sent again in place: the same body under the same key, one attempt recorded", async () => {
    const payout = stale();

    const out = await retryStagedOrgPayout("op_1");

    expect(out).toMatchObject({ kind: "sent", providerPayoutId: "pout_1" });
    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(createPayout).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 4_000_000,
        fundAccountId: "fa_org",
        referenceId: "op_1",
        idempotencyKey: "idem_op_1",
      }),
    );
    expect(payout).toMatchObject({
      status: "PROCESSING",
      gatewayPayoutId: "pout_1",
      retryCount: 1,
    });
    expect(mockStatusTrail.op_1).toEqual(["PROCESSING"]);
  });

  it.each<[string, (p: Row) => void]>([
    [
      "live payouts switched off",
      () => {
        delete process.env.ENABLE_LIVE_PAYOUTS;
      },
    ],
    [
      "an open dispute on one of its payments",
      () => {
        mockDisputedPayments.add("op_1_pay_2");
      },
    ],
    [
      "an owed refund on one of its payments",
      () => {
        mockOwedRefundPayments.add("op_1_pay_2");
      },
    ],
    [
      "a member overage still unpaid on one of its payments",
      () => {
        mockMemberOveragePayments.add("op_1_pay_2");
      },
    ],
    [
      "a platform hold",
      (p) => {
        p.platformHeldAt = new Date();
      },
    ],
  ])(
    "%s holds the retry: nothing sent, no attempt spent",
    async (_label, arrange) => {
      const payout = stale();
      arrange(payout);

      const out = await retryStagedOrgPayout("op_1");

      expect(out.kind).toBe("held");
      expect(createPayout).not.toHaveBeenCalled();
      expect(payout).toMatchObject({ status: "PROCESSING", retryCount: 0 });
      expect(linked()).toEqual(STILL_LINKED);
    },
  );

  it.each<[string, (p: Row) => void]>([
    [
      "a refund that left the batch short",
      () => {
        mockEarnings[0].refundedAmountPaise = 500_000;
      },
    ],
    [
      "a frozen account",
      (p) => {
        (p.orgPayoutAccount as Row).payoutsFrozenAt = new Date();
      },
    ],
    [
      "an account written since the first submission",
      (p) => {
        (p.orgPayoutAccount as Row).updatedAt = new Date();
      },
    ],
    [
      "an account that now names another fund account than the first send went to",
      (p) => {
        (p.orgPayoutAccount as Row).razorpayFundAccountId = "fa_new";
      },
    ],
  ])(
    "%s parks it for a person: a none never releases a payout that may have been sent",
    async (_label, arrange) => {
      const payout = stale();
      arrange(payout);

      const out = await retryStagedOrgPayout("op_1");

      expect(out).toMatchObject({ kind: "parked", first: true });
      expect(createPayout).not.toHaveBeenCalled();
      expect(payout).toMatchObject({ status: "PROCESSING", retryCount: 0 });
      expect(payout.failureReason).toMatch(/^NEEDS_RECONCILIATION /);
      expect(linked()).toEqual(STILL_LINKED);
    },
  );

  it.each<[string, string, (p: Row) => void]>([
    [
      "at the retry ceiling",
      "RETRY_CEILING",
      (p) => {
        p.retryCount = 2;
      },
    ],
    [
      "six days after its first submission",
      "KEY_WINDOW_PASSED",
      (p) => {
        p.tdsDeductedAt = new Date(Date.now() - 6 * 24 * HOUR - 60_000);
      },
    ],
  ])(
    "%s it is parked once: still PROCESSING, earnings linked, one finding, the organisation told once",
    async (_label, cause, arrange) => {
      const payout = stale();
      arrange(payout);
      const { notifyOrgPayoutFailed } =
        (await import("../../lib/novu/org-workflows")) as unknown as {
          notifyOrgPayoutFailed: Mock;
        };
      notifyOrgPayoutFailed.mockClear();
      recordSystemEventSafe.mockClear();

      const first = await retryStagedOrgPayout("op_1");
      const again = await retryStagedOrgPayout("op_1");

      expect(first).toMatchObject({ kind: "parked", cause, first: true });
      expect(again).toMatchObject({ kind: "parked", first: false });
      expect(createPayout).not.toHaveBeenCalled();
      expect(mockStatusTrail.op_1).toEqual(["PROCESSING"]);
      expect(payout.failureReason).toMatch(
        new RegExp(`^NEEDS_RECONCILIATION ${cause}`),
      );
      expect(linked()).toEqual(STILL_LINKED);
      expect(recordSystemEventSafe).toHaveBeenCalledTimes(1);
      expect(notifyOrgPayoutFailed).toHaveBeenCalledTimes(1);
      expect(notifyOrgPayoutFailed).toHaveBeenCalledWith(
        "org_1",
        expect.objectContaining({ payoutId: "op_1", delayed: true }),
        expect.objectContaining({ entityRef: "orgPayout:op_1:DELAYED" }),
      );
    },
  );

  it("a 4xx on the re-send holds the row: it is never proof that nothing was sent", async () => {
    const payout = stale();
    createPayout.mockRejectedValue(
      new RazorpayXHttpError("BAD_REQUEST", "BAD_REQUEST_ERROR", 400),
    );

    const out = await retryStagedOrgPayout("op_1");

    expect(out.kind).toBe("held");
    expect(payout).toMatchObject({ status: "PROCESSING", retryCount: 1 });
    expect(linked()).toEqual(STILL_LINKED);
  });
  it.each<[string, string | null, string]>([
    [
      "under another debit account",
      "debit-account:ffffffffffffffff",
      "DEBIT_ACCOUNT_CHANGED",
    ],
    ["with no debit account recorded", null, "DEBIT_ACCOUNT_UNVERIFIED"],
  ])(
    "first sent %s, it is parked: never sent again under the account configured now",
    async (_l, recorded, cause) => {
      const payout = stale();
      payout.debitAccountHash = recorded;

      const out = await retryStagedOrgPayout("op_1");

      expect(out).toMatchObject({ kind: "parked", cause, first: true });
      expect(createPayout).not.toHaveBeenCalled();
      expect(payout).toMatchObject({ status: "PROCESSING", retryCount: 0 });
      expect(payout.debitAccountHash).toBe(recorded);
      expect(linked()).toEqual(STILL_LINKED);
    },
  );

  it("the hourly re-drive never looks up a payout first sent under another debit account: it parks it", async () => {
    const payout = stale();
    payout.debitAccountHash = "debit-account:ffffffffffffffff";

    await processPendingOrgPayouts();

    expect(listPayouts).not.toHaveBeenCalled();
    expect(createPayout).not.toHaveBeenCalled();
    expect(payout.needsReconciliationAt).toBeInstanceOf(Date);
    expect(payout.failureReason).toMatch(
      /^NEEDS_RECONCILIATION DEBIT_ACCOUNT_CHANGED/,
    );
    expect(linked()).toEqual(STILL_LINKED);
  });

  it("a retry keeps the debit account the first send recorded", async () => {
    const payout = stale();
    const recorded = payout.debitAccountHash;

    await retryStagedOrgPayout("op_1");

    expect(payout).toMatchObject({ gatewayPayoutId: "pout_1", retryCount: 1 });
    expect(payout.debitAccountHash).toBe(recorded);
  });
});

describe("the first send records its debit account", () => {
  it("the claim stamps the configured account's fingerprint", async () => {
    const payout = addPayout("op_1");
    expect(payout.debitAccountHash).toBeNull();

    await processOrgPayout("op_1");

    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(payout.debitAccountHash).toBe(debitAccountFingerprint());
    expect(payout.sentFundAccountId).toBe("fa_org");
  });
});

describe("money that becomes owed after the claim, before the send", () => {
  it.each<[string, () => void]>([
    ["an owed refund", () => mockOwedRefundPayments.add("op_1_pay_2")],
    ["an open dispute", () => mockDisputedPayments.add("op_1_pay_2")],
    [
      "a member overage still unpaid",
      () => mockMemberOveragePayments.add("op_1_pay_2"),
    ],
  ])(
    "%s committed between the claim and the send stops it: zero gateway calls, the payout held",
    async (_label, commit) => {
      const payout = addPayout("op_1");
      // The audit row is the claim transaction's last write.
      mockAuditCreate.mockImplementationOnce(async () => {
        commit();
        return {};
      });

      const out = await processOrgPayout("op_1");

      expect(createPayout).not.toHaveBeenCalled();
      expect(out).toMatchObject({
        status: "PROCESSING",
        submittedToGateway: false,
      });
      expect(payout).toMatchObject({
        status: "PROCESSING",
        gatewayPayoutId: null,
      });
      expect(earningsOf("op_1").map((e) => e.status)).toEqual([
        "BATCHED",
        "BATCHED",
      ]);
    },
  );

  it("a refund cascaded after the claim that leaves the batch short fails the payout before anything is sent", async () => {
    const payout = addPayout("op_1");
    mockAuditCreate.mockImplementationOnce(async () => {
      mockEarnings[0].refundedAmountPaise = 500_000;
      return {};
    });

    await processOrgPayout("op_1");

    expect(createPayout).not.toHaveBeenCalled();
    expect(payout.status).toBe("FAILED");
    expect(earningsOf("op_1").map((e) => e.status)).toEqual(["READY", "READY"]);
  });
});

describe("an operator resolves a parked organisation payout", () => {
  const parked = async () => {
    const payout = addPayout("op_1", {
      status: "PROCESSING",
      retryCount: 2,
      tdsDeductedAt: new Date(Date.now() - 2 * HOUR),
    });
    await retryStagedOrgPayout("op_1");
    expect(payout.needsReconciliationAt).toBeInstanceOf(Date);
    return payout;
  };
  const linked = () => earningsOf("op_1").map((e) => [e.status, e.orgPayoutId]);

  it("not paid: the payout fails and its earnings return", async () => {
    const payout = await parked();

    const out = await resolveParkedOrgPayout("op_1", {
      outcome: "NOT_PAID",
      reason: "no debit under this reference",
    });

    expect(out.status).toBe("FAILED");
    expect(payout.status).toBe("FAILED");
    expect(payout.failureReason).toMatch(/^Operator confirmed not paid/);
    expect(linked()).toEqual([
      ["READY", null],
      ["READY", null],
    ]);
  });

  it("paid: the gateway payout id is bound, nothing is released, and the row is no longer parked", async () => {
    const payout = await parked();
    process.env.RAZORPAYX_KEY_ID = "kx";
    process.env.RAZORPAYX_KEY_SECRET = "sx";
    // Our reference, the amount the payout would send, to the fund account of the first send.
    fetchPayout.mockResolvedValue({
      id: "pout_real",
      status: "processing",
      amount: 4_000_000,
      currency: "INR",
      reference_id: "op_1",
      fund_account_id: "fa_org",
    });

    await resolveParkedOrgPayout("op_1", {
      outcome: "PAID",
      gatewayPayoutId: "pout_real",
      reason: "statement shows the transfer",
    });

    expect(payout).toMatchObject({
      status: "PROCESSING",
      gatewayPayoutId: "pout_real",
      needsReconciliationAt: null,
    });
    expect(linked()).toEqual([
      ["BATCHED", "op_1"],
      ["BATCHED", "op_1"],
    ]);
    await expect(
      resolveParkedOrgPayout("op_1", {
        outcome: "NOT_PAID",
        reason: "second thoughts",
      }),
    ).rejects.toBeInstanceOf(PayoutNotParkedError);
  });

  it.each<[string, Row, string]>([
    ["another amount", { amount: 3_900_000 }, "GATEWAY_PAYOUT_AMOUNT_MISMATCH"],
    [
      "another currency",
      { currency: "USD" },
      "GATEWAY_PAYOUT_CURRENCY_MISMATCH",
    ],
    [
      "another payout's reference",
      { reference_id: "op_other" },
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
      const payout = await parked();
      process.env.RAZORPAYX_KEY_ID = "kx";
      process.env.RAZORPAYX_KEY_SECRET = "sx";
      const before = { ...payout };
      fetchPayout.mockResolvedValue({
        id: "pout_real",
        status: "processed",
        amount: 4_000_000,
        currency: "INR",
        reference_id: "op_1",
        fund_account_id: "fa_org",
        ...differs,
      });

      await expect(
        resolveParkedOrgPayout("op_1", {
          outcome: "PAID",
          gatewayPayoutId: "pout_real",
          reason: "statement shows the transfer",
        }),
      ).rejects.toMatchObject({ code });

      expect(payout).toEqual(before);
    },
  );

  // An unrelated ₹40,000 transfer to the same fund account, or ours with no destination, is no evidence.
  it.each<[string, Row, (p: Row) => void, string]>([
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
      (p) => {
        p.sentFundAccountId = null;
        (p.orgPayoutAccount as Row).updatedAt = new Date();
      },
      "GATEWAY_PAYOUT_DESTINATION_UNKNOWN",
    ],
  ])(
    "paid: refuses a known gateway payout with %s, and writes nothing",
    async (_l, differs, arrange, code) => {
      const payout = await parked();
      arrange(payout);
      process.env.RAZORPAYX_KEY_ID = "kx";
      process.env.RAZORPAYX_KEY_SECRET = "sx";
      const before = {
        ...payout,
        orgPayoutAccount: { ...(payout.orgPayoutAccount as Row) },
      };
      fetchPayout.mockResolvedValue({
        id: "pout_real",
        status: "processed",
        amount: 4_000_000,
        currency: "INR",
        reference_id: "op_1",
        fund_account_id: "fa_org",
        ...differs,
      });

      await expect(
        resolveParkedOrgPayout("op_1", {
          outcome: "PAID",
          gatewayPayoutId: "pout_real",
          reason: "statement shows the transfer",
        }),
      ).rejects.toMatchObject({ code });

      expect(payout).toEqual(before);
      expect(payout.needsReconciliationAt).toBeInstanceOf(Date);
    },
  );

  it("paid: refuses a gateway payout already bound to an expert payout, and writes nothing", async () => {
    const payout = await parked();
    process.env.RAZORPAYX_KEY_ID = "kx";
    process.env.RAZORPAYX_KEY_SECRET = "sx";
    const before = { ...payout };
    fetchPayout.mockResolvedValue({
      id: "pout_real",
      status: "processed",
      amount: 4_000_000,
      currency: "INR",
      reference_id: "op_1",
      fund_account_id: "fa_org",
    });
    mockExpertPayoutFindFirst.mockResolvedValueOnce({ id: "po_9" });

    await expect(
      resolveParkedOrgPayout("op_1", {
        outcome: "PAID",
        gatewayPayoutId: "pout_real",
        reason: "statement shows the transfer",
      }),
    ).rejects.toMatchObject({ code: "GATEWAY_PAYOUT_ALREADY_BOUND" });

    expect(payout).toEqual(before);
    expect(mockExpertPayoutFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { providerPayoutId: "pout_real" } }),
    );
  });

  it("refuses a payout that is not parked; its own creator resolves it, and no ADMIN row is read", async () => {
    addPayout("op_2", { status: "PROCESSING" });
    await expect(
      resolveParkedOrgPayout("op_2", {
        outcome: "NOT_PAID",
        reason: "not parked",
      }),
    ).rejects.toBeInstanceOf(PayoutNotParkedError);

    const payout = await parked();
    payout.createdBy = "admin_2";
    const out = await resolveParkedOrgPayout("op_1", {
      outcome: "NOT_PAID",
      reason: "my own payout",
    });
    expect(out.status).toBe("FAILED");
  });
});

describe("an organisation payout held on a gateway id the gateway does not know", () => {
  const notFound = () =>
    new RazorpayXHttpError("not found", "BAD_REQUEST_ERROR", 404);
  const held = async () => {
    process.env.RAZORPAYX_KEY_ID = "kx";
    process.env.RAZORPAYX_KEY_SECRET = "sx";
    fetchPayout.mockRejectedValue(notFound());
    const payout = addPayout("op_1", {
      status: "PROCESSING",
      gatewayPayoutId: "pout_wrong",
      tdsDeductedAt: new Date(Date.now() - 2 * HOUR),
    });
    recordSystemEventSafe.mockClear();
    await expect(
      parkOrgPayoutForOperator("op_1", "UNKNOWN_GATEWAY_ID", "not found"),
    ).resolves.toBe("parked");
    return payout;
  };
  const linked = () => earningsOf("op_1").map((e) => [e.status, e.orgPayoutId]);

  it("is marked once for an operator, keeping its id and its earnings", async () => {
    const payout = await held();

    await expect(
      parkOrgPayoutForOperator("op_1", "UNKNOWN_GATEWAY_ID", "again"),
    ).resolves.toBe("already");
    expect(payout).toMatchObject({
      status: "PROCESSING",
      gatewayPayoutId: "pout_wrong",
    });
    expect(payout.failureReason).toMatch(
      /^NEEDS_RECONCILIATION UNKNOWN_GATEWAY_ID/,
    );
    expect(payout.needsReconciliationAt).toBeInstanceOf(Date);
    expect(recordSystemEventSafe).toHaveBeenCalledTimes(1);
    expect(linked()).toEqual([
      ["BATCHED", "op_1"],
      ["BATCHED", "op_1"],
    ]);
  });

  it("not paid: an operator fails it and its earnings return", async () => {
    const payout = await held();

    await resolveParkedOrgPayout("op_1", {
      outcome: "NOT_PAID",
      reason: "no such payout on the statement",
    });

    expect(payout.status).toBe("FAILED");
    expect(linked()).toEqual([
      ["READY", null],
      ["READY", null],
    ]);
  });

  it("paid under another id: the operator binds the id the gateway knows", async () => {
    const payout = await held();
    fetchPayout.mockImplementation(async (id: string) => {
      if (id === "pout_real") {
        return {
          id,
          status: "processing",
          amount: 4_000_000,
          currency: "INR",
          reference_id: "op_1",
          fund_account_id: "fa_org",
        };
      }
      throw notFound();
    });

    await resolveParkedOrgPayout("op_1", {
      outcome: "PAID",
      gatewayPayoutId: "pout_real",
      reason: "the statement shows it under this id",
    });

    expect(payout).toMatchObject({
      status: "PROCESSING",
      gatewayPayoutId: "pout_real",
    });
    expect(payout.failureReason).toMatch(/^Operator bound gateway payout/);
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
  ])(
    "refuses when %s, and changes nothing",
    async (_l, arrange, outcome, code) => {
      const payout = await held();
      const reasonBefore = payout.failureReason;
      arrange();

      await expect(
        resolveParkedOrgPayout(
          "op_1",
          outcome === "PAID"
            ? { outcome, gatewayPayoutId: "pout_typo", reason: "typed it" }
            : { outcome, reason: "looked" },
        ),
      ).rejects.toMatchObject({ code });
      expect(payout).toMatchObject({
        status: "PROCESSING",
        gatewayPayoutId: "pout_wrong",
        failureReason: reasonBefore,
      });
    },
  );
});

describe("a parked organisation payout leaves PROCESSING only through the door or on the gateway's own outcome", () => {
  const linked = () => earningsOf("op_1").map((e) => [e.status, e.orgPayoutId]);
  const STILL_LINKED = [
    ["BATCHED", "op_1"],
    ["BATCHED", "op_1"],
  ];
  /** The stuck-payout job, under its own lock, parks the claimed row while its first send is under way. */
  const parkMeanwhile = () =>
    expect(
      parkOrgPayoutForOperator(
        "op_1",
        "DEBIT_ACCOUNT_CHANGED",
        "the RazorpayX debit account changed",
      ),
    ).resolves.toBe("parked");

  it("a failure found at the send boundary leaves a payout parked meanwhile as it is", async () => {
    const payout = addPayout("op_1");
    // Lands at the claim transaction's last write, after its account read.
    mockAuditCreate.mockImplementation(async ({ data }) => {
      if (data.action === AUDIT_ACTIONS.PAYOUT.PAYOUT_PROCESSED) {
        (payout.orgPayoutAccount as Row).payoutsFrozenAt = new Date();
        await parkMeanwhile();
      }
      return {};
    });

    await processPendingOrgPayouts();

    expect(createPayout).not.toHaveBeenCalled();
    expect(mockStatusTrail.op_1).toEqual(["APPROVED", "PROCESSING"]);
    expect(payout.needsReconciliationAt).toBeInstanceOf(Date);
    expect(linked()).toEqual(STILL_LINKED);
  });

  it("the first send's definitive rejection leaves a payout parked meanwhile as it is", async () => {
    const payout = addPayout("op_1");
    createPayout.mockImplementationOnce(async () => {
      await parkMeanwhile();
      throw new RazorpayXHttpError(
        "Invalid fund account",
        "BAD_REQUEST_ERROR",
        400,
      );
    });

    await processPendingOrgPayouts();

    expect(mockStatusTrail.op_1).toEqual(["APPROVED", "PROCESSING"]);
    expect(payout.needsReconciliationAt).toBeInstanceOf(Date);
    expect(linked()).toEqual(STILL_LINKED);
  });

  it("neither the retry nor the hourly re-drive asks the gateway about a parked payout with no gateway id", async () => {
    const payout = addPayout("op_1", {
      status: "PROCESSING",
      retryCount: 2,
      tdsDeductedAt: new Date(Date.now() - 2 * HOUR),
      updatedAt: new Date(Date.now() - 2 * HOUR),
    });
    await retryStagedOrgPayout("op_1");
    expect(payout.needsReconciliationAt).toBeInstanceOf(Date);
    payout.updatedAt = new Date(Date.now() - 2 * HOUR);
    listPayouts.mockClear();

    await processPendingOrgPayouts();
    const again = await retryStagedOrgPayout("op_1");

    expect(listPayouts).not.toHaveBeenCalled();
    expect(createPayout).not.toHaveBeenCalled();
    expect(again).toMatchObject({ kind: "parked", first: false });
    expect(mockStatusTrail.op_1).toEqual(["PROCESSING"]);
  });

  it("the gateway's own failure of a parked payout it holds settles it and clears the mark", async () => {
    const payout = addPayout("op_1", {
      status: "PROCESSING",
      gatewayPayoutId: "pout_wrong",
      tdsDeductedAt: new Date(Date.now() - 2 * HOUR),
    });
    await expect(
      parkOrgPayoutForOperator("op_1", "UNKNOWN_GATEWAY_ID", "not found"),
    ).resolves.toBe("parked");

    await markOrgPayoutFailed("op_1", "Beneficiary bank is down");

    expect(payout).toMatchObject({
      status: "FAILED",
      needsReconciliationAt: null,
    });
    expect(linked()).toEqual([
      ["READY", null],
      ["READY", null],
    ]);
  });
});

describe("before the claim, a refusing account check fails the payout", () => {
  it.each([
    [
      "frozen",
      { payoutsFrozenAt: new Date() },
      "PAYOUT_ACCOUNT_PAYOUTS_FROZEN",
    ],
    [
      "unverified",
      { status: "PENDING_VERIFICATION" },
      "PAYOUT_ACCOUNT_NOT_VERIFIED",
    ],
    [
      "changed after mint",
      {
        payoutsAllowedFromAt: new Date(
          Date.now() - 2 * HOUR + PAYOUT_ACCOUNT_COOLING_OFF_MS,
        ),
      },
      "PAYOUT_ACCOUNT_CHANGED",
    ],
    [
      "missing a fund account",
      { razorpayFundAccountId: null },
      "PAYOUT_ACCOUNT_NO_FUND_ACCOUNT",
    ],
  ])(
    "an account %s ends FAILED with its earnings READY, never PROCESSING",
    async (_label, account, code) => {
      const payout = addPayout("op_1");
      Object.assign(payout.orgPayoutAccount as Row, account);

      const out = await processOrgPayout("op_1");

      expect(out).toMatchObject({ status: "FAILED", claimed: false });
      expect(payout.failureReason).toEqual(expect.stringContaining(code));
      expect(mockStatusTrail.op_1).toEqual(["APPROVED", "FAILED"]);
      expect(earningsOf("op_1")).toEqual([
        expect.objectContaining({ status: "READY", orgPayoutId: null }),
        expect.objectContaining({ status: "READY", orgPayoutId: null }),
      ]);
      expect(createPayout).not.toHaveBeenCalled();
      // The organisation is told the existing generic line, not a bank-details mismatch.
      expect(sanitizePayoutFailure(payout.failureReason as string)).toBe(
        "we couldn't send this payout",
      );
    },
  );

  it.each([
    [
      "a freeze",
      (a: Row) => {
        a.payoutsFrozenAt = new Date();
      },
    ],
    [
      "a suspension",
      (a: Row) => {
        a.status = "SUSPENDED";
      },
    ],
    [
      "an account change",
      (a: Row) => {
        a.payoutsAllowedFromAt = new Date(
          Date.now() + PAYOUT_ACCOUNT_COOLING_OFF_MS,
        );
      },
    ],
  ])(
    "%s landing after the first read, during the balance read, still stops the claim",
    async (_label, change) => {
      const payout = addPayout("op_1");
      getAccountBalance.mockImplementation(async () => {
        change(payout.orgPayoutAccount as Row);
        return 100_000_000;
      });

      const out = await processOrgPayout("op_1");

      expect(out).toMatchObject({ status: "FAILED", claimed: false });
      expect(mockStatusTrail.op_1).toEqual(["APPROVED", "FAILED"]);
      expect(earningsOf("op_1").map((e) => e.status)).toEqual([
        "READY",
        "READY",
      ]);
      expect(createPayout).not.toHaveBeenCalled();
    },
  );

  it("leaves nothing PROCESSING for the hourly re-drive to look up", async () => {
    const payout = addPayout("op_1");
    (payout.orgPayoutAccount as Row).payoutsFrozenAt = new Date();

    await processPendingOrgPayouts();
    payout.updatedAt = new Date(Date.now() - 2 * HOUR);
    await processPendingOrgPayouts();

    expect(payout.status).toBe("FAILED");
    expect(listPayouts).not.toHaveBeenCalled();
    expect(mockStatusTrail.op_1).toEqual(["APPROVED", "FAILED"]);
  });
});

describe("a status read never fails an organisation payout", () => {
  it.each([
    ["a 401 from a wrong key", 401, "Authentication failed"],
    ["an id the gateway does not know", 404, "The id provided does not exist"],
  ])(
    "%s leaves the stale payout PROCESSING with its earnings, reported once",
    async (_label, httpStatus, message) => {
      process.env.RAZORPAYX_KEY_ID = "kx";
      process.env.RAZORPAYX_KEY_SECRET = "sx";
      const payout = addPayout("op_1", {
        status: "PROCESSING",
        gatewayPayoutId: "pout_1",
        updatedAt: new Date(Date.now() - 2 * HOUR),
      });
      fetchPayout.mockRejectedValue(
        new RazorpayXHttpError(message, "BAD_REQUEST_ERROR", httpStatus),
      );

      const run = await processPendingOrgPayouts();

      expect(payout).toMatchObject({
        status: "PROCESSING",
        failureReason: null,
      });
      expect(earningsOf("op_1").map((e) => e.status)).toEqual([
        "BATCHED",
        "BATCHED",
      ]);
      expect(run.errors).toEqual([expect.stringContaining("op_1")]);
      expect(reportSentryError).toHaveBeenCalledTimes(1);
      expect(reportSentryError.mock.calls[0][1]).toMatchObject({
        extra: {
          count: 1,
          sample: [expect.objectContaining({ payoutId: "op_1" })],
        },
      });
    },
  );
});

it("a shortfall found at the first send fails the payout, tells the organisation and is reported once for the run", async () => {
  const payout = addPayout("op_1");
  mockEarnings[0].refundedAmountPaise = 500_000;
  const { notifyOrgPayoutFailed } =
    (await import("../../lib/novu/org-workflows")) as unknown as {
      notifyOrgPayoutFailed: Mock;
    };
  const { reportSentryMessage } =
    (await import("../../lib/observability/report")) as unknown as {
      reportSentryMessage: Mock;
    };

  await processPendingOrgPayouts();

  expect(createPayout).not.toHaveBeenCalled();
  expect(payout.status).toBe("FAILED");
  expect(earningsOf("op_1").map((e) => [e.status, e.orgPayoutId])).toEqual([
    ["READY", null],
    ["READY", null],
  ]);
  expect(notifyOrgPayoutFailed).toHaveBeenCalledWith(
    "org_1",
    expect.objectContaining({
      payoutId: "op_1",
      reason: expect.stringContaining("SHORTFALL_BEFORE_DISBURSEMENT"),
    }),
    expect.anything(),
  );
  expect(reportSentryMessage).not.toHaveBeenCalled();
  expect(reportSentryError).toHaveBeenCalledTimes(1);
  expect(reportSentryError.mock.calls[0][1]).toMatchObject({
    op: "org-payout.shortfall-before-send",
    extra: {
      count: 1,
      sample: [expect.objectContaining({ payoutId: "op_1" })],
    },
  });
});

describe("one report per run, however many payouts", () => {
  it("two refused payouts produce one report", async () => {
    for (const id of ["op_1", "op_2"]) {
      (addPayout(id).orgPayoutAccount as Row).payoutsFrozenAt = new Date();
    }

    await processPendingOrgPayouts();

    expect(mockPayouts.map((p) => p.status)).toEqual(["FAILED", "FAILED"]);
    expect(reportSentryError).toHaveBeenCalledTimes(1);
    expect(reportSentryError.mock.calls[0][1]).toMatchObject({
      extra: { count: 2 },
    });
  });

  it.each([
    [
      "short",
      1_000_000,
      ["APPROVED", "APPROVED"],
      "RAZORPAYX_BALANCE_INSUFFICIENT",
    ],
    ["unknown", null, ["APPROVED", "APPROVED"], "RAZORPAYX_BALANCE_UNKNOWN"],
  ])(
    "a %s balance on two payouts produces one report",
    async (_label, balance, statuses, summary) => {
      addPayout("op_1");
      addPayout("op_2");
      getAccountBalance.mockResolvedValue(balance);

      await processPendingOrgPayouts();

      expect(mockPayouts.map((p) => p.status)).toEqual(statuses);
      expect(createPayout).not.toHaveBeenCalled();
      expect(recordSystemErrorSafe).toHaveBeenCalledTimes(1);
      expect(recordSystemErrorSafe.mock.calls[0][0]).toMatchObject({
        summary: expect.stringContaining(summary),
      });
    },
  );
});

const changes: Array<[string, (a: Row) => void]> = [
  [
    "a freeze",
    (a) => {
      a.payoutsFrozenAt = new Date();
    },
  ],
  [
    "a suspension",
    (a) => {
      a.status = "SUSPENDED";
    },
  ],
  [
    "an account change",
    (a) => {
      a.payoutsAllowedFromAt = new Date(
        Date.now() + PAYOUT_ACCOUNT_COOLING_OFF_MS,
      );
    },
  ],
];

describe("a destination change after the claim transaction read the account", () => {
  it.each(changes)(
    "%s committing before the send fails the claimed payout, sends nothing and is reported once",
    async (_label, change) => {
      const payout = addPayout("op_1");
      // Lands at the claim transaction's last write, after its account read.
      mockAuditCreate.mockImplementation(async ({ data }) => {
        if (data.action === AUDIT_ACTIONS.PAYOUT.PAYOUT_PROCESSED) {
          change(payout.orgPayoutAccount as Row);
        }
        return {};
      });

      await processPendingOrgPayouts();

      expect(createPayout).not.toHaveBeenCalled();
      expect(mockStatusTrail.op_1).toEqual([
        "APPROVED",
        "PROCESSING",
        "FAILED",
      ]);
      expect(earningsOf("op_1").map((e) => [e.status, e.orgPayoutId])).toEqual([
        ["READY", null],
        ["READY", null],
      ]);
      expect(reportSentryError).toHaveBeenCalledTimes(1);
    },
  );
});

describe("an approved payout already bound to a gateway payout", () => {
  it.each([
    ["a frozen account", { payoutsFrozenAt: new Date() }],
    ["an allowed account", {}],
  ])(
    "with %s goes to reconciliation: no release and no new send",
    async (_label, account) => {
      const payout = addPayout("op_1", { gatewayPayoutId: "pout_late" });
      Object.assign(payout.orgPayoutAccount as Row, account);

      await processPendingOrgPayouts();

      expect(createPayout).not.toHaveBeenCalled();
      expect(payout).toMatchObject({
        status: "PROCESSING",
        gatewayPayoutId: "pout_late",
        failureReason: null,
      });
      expect(earningsOf("op_1").map((e) => [e.status, e.orgPayoutId])).toEqual([
        ["BATCHED", "op_1"],
        ["BATCHED", "op_1"],
      ]);
    },
  );
});

describe("the re-drive binds a payout found by its reference", () => {
  const mismatchReports = () =>
    reportSentryError.mock.calls.filter(
      ([, opts]) =>
        (opts as { op?: string }).op === "org-payout.reference-bind-mismatch",
    );

  const mismatch = {
    payoutId: "op_1",
    boundGatewayPayoutId: "pout_bound_meanwhile",
    foundGatewayPayoutId: "pout_found",
  };
  it.each([
    [
      "another id, reported once and kept",
      "pout_bound_meanwhile",
      [[mismatch]],
    ],
    ["the same id, not reported", "pout_found", []],
  ])(
    "only while the row still has no gateway id: one bound while the lookup was out (%s)",
    async (_label, boundMeanwhile, samples) => {
      reportSentryError.mockClear();
      const payout = addPayout("op_1", {
        status: "PROCESSING",
        updatedAt: new Date(Date.now() - 2 * HOUR),
      });
      listPayouts.mockImplementation(async () => {
        payout.gatewayPayoutId = boundMeanwhile;
        return {
          entity: "collection",
          items: [{ id: "pout_found", reference_id: "op_1" }],
        };
      });

      await processPendingOrgPayouts();

      expect(payout.gatewayPayoutId).toBe(boundMeanwhile);
      expect(createPayout).not.toHaveBeenCalled();
      // One report per run, carrying every mismatch as a sample.
      expect(
        mismatchReports().map(
          ([, opts]) => (opts as { extra: { sample: unknown } }).extra.sample,
        ),
      ).toEqual(samples);
    },
  );
});

describe("one run, bounded gateway reads and a fair queue", () => {
  it("reads the RazorpayX balance once per run, however many payouts", async () => {
    addPayout("op_1");
    addPayout("op_2");
    addPayout("op_3");
    mockDisputedPayments.add("op_2_pay_1");

    await processPendingOrgPayouts();

    expect(getAccountBalance).toHaveBeenCalledTimes(1);
    expect(createPayout).toHaveBeenCalledTimes(2);
  });

  it.each([
    // The check summed the held ₹10,000 and the next one. The held row gives its share back, and ₹50,000 is read.
    [
      "a balance read of ₹50,000 lets the ₹40,000 go behind it",
      5_000_000,
      ["op_b", "op_big"],
    ],
    // ₹20,000 read: ₹40,000 does not fit beside ₹10,000, and the next ₹10,000 does.
    ["a balance read of ₹20,000 keeps to ₹20,000", 2_000_000, ["op_b", "op_d"]],
  ])(
    "a held payout is passed and gives its share of the balance check back, never past the balance read (%s)",
    async (_label, balance, sent) => {
      getAccountBalance.mockResolvedValue(balance);
      const at = (h: number) => ({
        updatedAt: new Date(Date.now() - h * HOUR),
      });
      addPayout("op_held", { amountPaise: 1_000_000, ...at(40) });
      addPayout("op_b", { amountPaise: 1_000_000, ...at(30) });
      addPayout("op_big", { amountPaise: 4_000_000, ...at(20) });
      addPayout("op_d", { amountPaise: 1_000_000, ...at(10) });
      mockDisputedPayments.add("op_held_pay_1");

      await processPendingOrgPayouts({ limit: 2 });

      expect(
        createPayout.mock.calls.map(([body]) => (body as Row).referenceId),
      ).toEqual(sent);
      expect(getAccountBalance).toHaveBeenCalledTimes(1);
    },
  );

  it("gives a payout never attempted its turn ahead of ones written more recently", async () => {
    const older = new Date(Date.now() - 48 * HOUR);
    for (const n of [1, 2, 3, 4, 5]) {
      // Written just now, so they sort behind the one waiting longest.
      addPayout(`op_r${n}`, { createdAt: older, updatedAt: new Date() });
    }
    const fresh = addPayout("op_new", {
      updatedAt: new Date(Date.now() - 12 * HOUR),
    });
    createPayout.mockImplementation(async ({ referenceId }: Row) => {
      if (referenceId === "op_new") return { id: "pout_new", status: "queued" };
      throw new RazorpayXHttpError(
        "RazorpayX API error (HTTP 503)",
        "SERVER_ERROR",
        503,
      );
    });

    await processPendingOrgPayouts({ limit: 5 });

    expect(fresh).toMatchObject({
      status: "PROCESSING",
      gatewayPayoutId: "pout_new",
    });
  });
});

describe("a gateway read runs only under the debit account the payout's first send recorded", () => {
  const OTHER = "debit-account:aaaaaaaaaaaaaaaa";
  const linked = () => earningsOf("op_1").map((e) => [e.status, e.orgPayoutId]);
  /** Sent as pout_org_G1 under another debit account; the account configured now is a different one. */
  const sentUnderAnotherAccount = (over: Row = {}) =>
    addPayout("op_1", {
      status: "PROCESSING",
      gatewayPayoutId: "pout_org_G1",
      tdsDeductedAt: new Date(Date.now() - 2 * HOUR),
      updatedAt: new Date(Date.now() - 2 * HOUR),
      ...over,
      debitAccountHash:
        "debitAccountHash" in over ? over.debitAccountHash : OTHER,
    });

  it("the hourly re-drive never reads its gateway id under the account configured now: it parks it", async () => {
    const payout = sentUnderAnotherAccount();

    await processPendingOrgPayouts();

    expect(fetchPayout).not.toHaveBeenCalled();
    expect(payout.failureReason).toMatch(
      /^NEEDS_RECONCILIATION DEBIT_ACCOUNT_CHANGED/,
    );
    expect(payout).toMatchObject({
      status: "PROCESSING",
      gatewayPayoutId: "pout_org_G1",
    });
    expect(linked()).toEqual([
      ["BATCHED", "op_1"],
      ["BATCHED", "op_1"],
    ]);
  });

  it.each<["NOT_PAID" | "PAID"]>([["NOT_PAID"], ["PAID"]])(
    "the door refuses %s for a payout sent under another debit account",
    async (outcome) => {
      const payout = sentUnderAnotherAccount({
        needsReconciliationAt: new Date(),
      });
      const before = { ...payout };

      await expect(
        resolveParkedOrgPayout(
          "op_1",
          outcome === "PAID"
            ? { outcome, gatewayPayoutId: "pout_org_G2", reason: "statement" }
            : { outcome, reason: "the gateway does not know it" },
        ),
      ).rejects.toMatchObject({
        code: "PAYOUT_SENT_UNDER_ANOTHER_DEBIT_ACCOUNT",
      });
      expect(fetchPayout).not.toHaveBeenCalled();
      expect(payout).toEqual(before);
    },
  );

  it("the door refuses both outcomes for a payout that recorded no debit account: it predates recorded send evidence", async () => {
    const payout = sentUnderAnotherAccount({
      gatewayPayoutId: null,
      debitAccountHash: null,
      needsReconciliationAt: new Date(),
    });

    for (const resolution of [
      { outcome: "NOT_PAID" as const, reason: "looked" },
      {
        outcome: "PAID" as const,
        gatewayPayoutId: "pout_org_G1",
        reason: "statement",
      },
    ]) {
      await expect(
        resolveParkedOrgPayout("op_1", resolution),
      ).rejects.toMatchObject({ code: "PAYOUT_PREDATES_SEND_EVIDENCE" });
    }
    expect(fetchPayout).not.toHaveBeenCalled();
    expect(listPayouts).not.toHaveBeenCalled();
    expect(payout.status).toBe("PROCESSING");
  });

  it("not paid is refused while RazorpayX holds a payout under this payout's reference", async () => {
    const payout = sentUnderAnotherAccount({
      gatewayPayoutId: null,
      debitAccountHash: debitAccountFingerprint(),
      needsReconciliationAt: new Date(),
    });
    listPayouts.mockResolvedValue({
      entity: "collection",
      items: [{ id: "pout_org_G1", reference_id: "op_1" }],
    });

    await expect(
      resolveParkedOrgPayout("op_1", {
        outcome: "NOT_PAID",
        reason: "no debit on the statement",
      }),
    ).rejects.toMatchObject({ code: "GATEWAY_KNOWS_PAYOUT" });
    expect(payout.status).toBe("PROCESSING");
    expect(linked()).toEqual([
      ["BATCHED", "op_1"],
      ["BATCHED", "op_1"],
    ]);
  });
});

describe("the TDS date is the first submission, not the claim", () => {
  afterEach(() => vi.useRealTimers());

  it("a payout claimed at 23:50 IST on 31 March, held at the send and first sent on 2 April, is dated 2 April", async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      now: new Date("2027-03-31T18:20:00Z"),
    });
    const payout = addPayout("op_1");
    // A refund becomes owed between the claim and the send.
    mockAuditCreate.mockImplementationOnce(async () => {
      mockOwedRefundPayments.add("op_1_pay_2");
      return {};
    });

    await processOrgPayout("op_1");

    expect(createPayout).not.toHaveBeenCalled();
    expect(payout).toMatchObject({ status: "PROCESSING", tdsDeductedAt: null });

    mockOwedRefundPayments.clear();
    const firstSend = new Date("2027-04-02T05:00:00Z");
    vi.setSystemTime(firstSend);
    const out = await retryStagedOrgPayout("op_1");

    expect(out).toMatchObject({ kind: "sent" });
    expect(payout.tdsDeductedAt).toEqual(firstSend);
  });

  it("a payout sent at its claim is dated just before that send", async () => {
    const payout = addPayout("op_1");
    let datedBeforeSend: unknown = "unset";
    createPayout.mockImplementationOnce(async () => {
      datedBeforeSend = payout.tdsDeductedAt;
      return { id: "pout_1", status: "queued" };
    });

    await processOrgPayout("op_1");

    expect(datedBeforeSend).toBeInstanceOf(Date);
    expect(payout.gatewayPayoutId).toBe("pout_1");
  });
});

it("a serialization conflict that outlasts the claim's retries leaves the payout APPROVED with its earnings batched", async () => {
  const payout = addPayout("op_1");
  const { Prisma } =
    await vi.importActual<typeof import("@prisma/client")>("@prisma/client");
  // Postgres rolls every attempt back, so nothing the claim wrote commits.
  (mockDb.$transaction as Mock).mockImplementation(async () => {
    throw new Prisma.PrismaClientKnownRequestError("write conflict", {
      code: "P2034",
      clientVersion: "test",
    });
  });

  const run = await processPendingOrgPayouts();
  (mockDb.$transaction as Mock).mockImplementation(
    async (fn: (tx: unknown) => unknown) => fn(mockDb),
  );

  expect(createPayout).not.toHaveBeenCalled();
  expect(payout).toMatchObject({ status: "APPROVED", tdsDeductedAt: null });
  expect(mockStatusTrail.op_1).toEqual(["APPROVED"]);
  expect(earningsOf("op_1").map((e) => e.status)).toEqual([
    "BATCHED",
    "BATCHED",
  ]);
  expect(run.errors).toEqual([expect.stringContaining("op_1")]);
});
