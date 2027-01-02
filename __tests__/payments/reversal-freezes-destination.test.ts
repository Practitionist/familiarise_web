/**
 * @vitest-environment node
 */

/**
 * A payout the bank returns after it completed freezes the account it was sent
 * to, and only that account: the batch refuses a frozen account, so the same
 * destination is not paid again until an admin lifts the freeze, while another
 * verified account of the same expert stays payable. The expert is told the
 * account is paused and how to resume.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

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
const matches = vi.hoisted(
  () => (row: Row, where: Where) =>
    Object.entries(where).every(([k, v]) => {
      if (v === null) return (row[k] ?? null) === null;
      const op = v as { in?: unknown[] };
      return Array.isArray(op.in) ? op.in.includes(row[k]) : row[k] === v;
    }),
);

let mockPayout: Row;
let mockAccounts: Row[];
let mockEarnings: Row[];

const mockDb = vi.hoisted(() =>
  strict("prisma", {
    expertPayout: strict("prisma.expertPayout", {
      findFirst: vi.fn(async ({ where }: { where: Where }) =>
        matches(mockPayout, where) ? { ...mockPayout } : null,
      ),
      updateMany: vi.fn(
        async ({ where, data }: { where: Where; data: Row }) => {
          if (!matches(mockPayout, where)) return { count: 0 };
          Object.assign(mockPayout, data);
          return { count: 1 };
        },
      ),
    }),
    expertEarnings: strict("prisma.expertEarnings", {
      findMany: vi.fn(async ({ where }: { where: Where }) =>
        mockEarnings.filter((e) => matches(e, where)).map((e) => ({ ...e })),
      ),
      updateMany: vi.fn(
        async ({ where, data }: { where: Where; data: Row }) => {
          const rows = mockEarnings.filter((e) => matches(e, where));
          for (const e of rows) Object.assign(e, data);
          return { count: rows.length };
        },
      ),
    }),
    // No refund left pay of these shares with the expert.
    ledgerTransaction: strict("prisma.ledgerTransaction", {
      // No RazorpayX fee was booked on it.
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    }),
    payoutAccount: strict("prisma.payoutAccount", {
      updateMany: vi.fn(
        async ({ where, data }: { where: Where; data: Row }) => {
          const rows = mockAccounts.filter((a) => matches(a, where));
          for (const a of rows) Object.assign(a, data);
          return { count: rows.length };
        },
      ),
    }),
    expertProfile: strict("prisma.expertProfile", {
      findUnique: vi.fn(async function () {
        return { userId: "user_1" };
      }),
    }),
    // The bell outbox exists, so the notice is staged in the reversing transaction.
    notificationOutbox: { upsert: vi.fn() },
    user: {},
    emailOutbox: {},
    $transaction: vi.fn(
      async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(mockDb),
    ),
  }),
);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default(): unknown {
    return mockDb;
  },
}));
vi.mock("../../lib/redis", () => ({
  acquireLock: vi.fn(async () => "tok"),
  releaseLock: vi.fn(async () => undefined),
  isMockRedis: () => false,
  checkRedisHealth: async () => true,
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemEventSafe: vi.fn(async () => undefined),
  recordSystemErrorSafe: vi.fn(async () => undefined),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));
vi.mock("../../lib/novu/service", () => ({
  notifyPayoutFailed: vi.fn(),
  notifyPayoutProcessed: vi.fn(),
}));
vi.mock("../../lib/payments/ledger/post", () => ({
  postLedgerTxn: vi.fn(async function () {
    return { id: "ltx_1" };
  }),
}));
vi.mock("../../lib/payments/payouts/clawback-recovery", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/clawback-recovery")
  >("../../lib/payments/payouts/clawback-recovery")),
  clawbackRecoveredPaise: vi.fn(async () => 0),
  releaseClawbackRecovery: vi.fn(async () => undefined),
  voidClawbacksRaisedOnPayout: vi.fn(async function () {
    return {
      alreadyRecoveredPaise: 0,
    };
  }),
}));

import {
  PAYOUT_ACCOUNT_PAUSED_NOTICE,
  payoutNoticeReason,
} from "../../lib/dashboard/earnings-state";
import { payoutAccountHold } from "../../lib/payments/payouts/payout-requirements";
import { markExpertPayoutReversed } from "../../lib/payments/payouts/payout-service";

const { notifyPayoutFailed } =
  (await import("../../lib/novu/service")) as unknown as {
    notifyPayoutFailed: Mock;
  };

beforeEach(() => {
  vi.clearAllMocks();
  // ₹1,000 paid to the old account on Monday; the expert has since made another account the default.
  mockAccounts = ["pa_sent", "pa_other"].map((id) => ({
    id,
    expertProfileId: "cprof_1",
    isVerified: true,
    isDefault: id === "pa_other",
    payoutsAllowedFromAt: null,
    payoutsFrozenAt: null,
  }));
  mockPayout = {
    id: "po_1",
    expertProfileId: "cprof_1",
    providerPayoutId: "pout_1",
    payoutAccountId: "pa_sent",
    status: "COMPLETED",
    amountPaise: 100_000,
    tdsAmountPaise: 0,
    tdsCreditPaise: 0,
    tdsRateAppliedBps: null,
    tdsFinancialYear: null,
    currency: "INR",
    method: "BANK_TRANSFER",
    failureReason: null,
  };
  mockEarnings = [
    {
      id: "ce_1",
      paymentId: "pay_1",
      payoutId: "po_1",
      status: "PAID",
      cycleOrdinal: 0,
      holdUntilAt: new Date("2026-01-01T00:00:00.000Z"),
      expertProfileId: "cprof_1",
      payment: { appointment: { occurrences: [] } },
    },
  ];
});

it("freezes the account the returned payout was sent to, and no other account of the expert", async () => {
  await markExpertPayoutReversed("pout_1", "beneficiary account closed");

  expect(mockPayout).toMatchObject({
    status: "REVERSED",
    failureReason: "beneficiary account closed",
  });
  expect(mockEarnings[0]).toMatchObject({ status: "READY", payoutId: null });
  const [sent, other] = mockAccounts;
  expect(sent.payoutsFrozenAt).toBeInstanceOf(Date);
  expect(other.payoutsFrozenAt).toBeNull();
  // What the batch reads before it mints: the returned account is refused, the other is payable.
  expect(payoutAccountHold(sent)).toBe("PAYOUT_ACCOUNT_FROZEN");
  expect(payoutAccountHold(other)).toBeNull();
});

it("hands back a share whose session no longer stands as pending, not available", async () => {
  mockEarnings[0].holdUntilAt = null;
  await markExpertPayoutReversed("pout_1", "beneficiary account closed");
  expect(mockEarnings[0]).toMatchObject({ status: "PENDING", payoutId: null });
});

it("tells the expert the account is paused and how to resume, never the bank's words", async () => {
  await markExpertPayoutReversed("pout_1", "beneficiary account closed");

  expect(notifyPayoutFailed).toHaveBeenCalledWith(
    "user_1",
    expect.objectContaining({
      payoutId: "po_1",
      kind: "REVERSED",
      accountPaused: true,
      reason: PAYOUT_ACCOUNT_PAUSED_NOTICE.EXPERT,
    }),
    expect.anything(),
  );
  expect(
    payoutNoticeReason("REVERSED", PAYOUT_ACCOUNT_PAUSED_NOTICE.EXPERT),
  ).toBe(PAYOUT_ACCOUNT_PAUSED_NOTICE.EXPERT);
  expect(payoutNoticeReason("REVERSED", "beneficiary account closed")).toBe(
    "the amount is back in your balance",
  );
});

it("a second reversal event for the same payout changes nothing", async () => {
  await markExpertPayoutReversed("pout_1", "beneficiary account closed");
  const frozenAt = mockAccounts[0].payoutsFrozenAt;

  const again = await markExpertPayoutReversed("pout_1", "duplicate");

  expect(again.wasNoOp).toBe(true);
  expect(mockAccounts[0].payoutsFrozenAt).toBe(frozenAt);
  expect(notifyPayoutFailed).toHaveBeenCalledTimes(1);
});
