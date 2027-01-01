/**
 * @vitest-environment node
 *
 * Section 194-O at payout time for a PAN-bearing INDIVIDUAL. Each payout is
 * ₹20,000 gross (₹16,000 net share) unless a case says otherwise. Earlier
 * payouts live in an in-memory table so the history reads are what is tested;
 * prior FY gross is a base figure plus the gross of that FY's live payouts.
 */
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
type PayoutRow = {
  id: string;
  status: string;
  tdsFinancialYear: string;
  tdsRateAppliedBps: number;
  tdsAmountPaise: number;
  tdsCarryPaise: number;
  tdsCreditPaise: number;
  tdsCatchUpFy: string | null;
  gross: number;
};
type Where = Record<string, unknown> & {
  id?: { not?: string; in?: string[] };
  status?: unknown;
  payoutId?: unknown;
  OR?: Array<{ payout?: { tdsFinancialYear?: string | null } }>;
};

const mockPayoutFindMany = vi.hoisted(() => vi.fn());
const mockPayoutUpdateMany = vi.hoisted(() => vi.fn());
const mockZeroCashCompletion = vi.hoisted(() => vi.fn());
const mockTaxInfo = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    isIndianResident: true,
    taxEntityType: "INDIVIDUAL",
    panEncrypted: Buffer.from("pan"),
    isPanVerified: true,
  }),
);
let mockTable: PayoutRow[] = vi.hoisted(() => []);
let mockBasePriorGross: Record<string, number> = vi.hoisted(() => ({}));
let mockOwnGross = vi.hoisted(() => 2_000_000);
let mockReversalsPaise = vi.hoisted(() => 0);
let mockRaceWinner: PayoutRow | null = vi.hoisted(() => null);
let mockCurrentFy = vi.hoisted(() => "2026-27");

const live = vi.hoisted(
  () => (r: PayoutRow, where: Where) =>
    ["PROCESSING", "COMPLETED"].includes(r.status) && r.id !== where.id?.not,
);
const sums = vi.hoisted(() => (gross: number) => ({
  _sum: {
    grossAmountPaise: gross,
    expertSharePaise: (gross * 4) / 5,
    refundedSharePaise: 0,
  },
}));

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
vi.mock("../../lib/prisma", () => {
  const db = {
    platformPayoutConfig: {
      findUnique: async () =>
        (
          await vi.importActual<
            typeof import("../fixtures/payout-controls-open")
          >("../fixtures/payout-controls-open")
        ).OPEN_CONTROLS_ROW,
    },
    expertProfile: { findUnique: async () => ({ payoutsPausedAt: null }) },
    $transaction: (fn: (tx: unknown) => unknown) => fn(db),
    overageEvent: { updateMany: async () => ({ count: 0 }) },
    expertPayout: {
      findMany: (...a: unknown[]) => mockPayoutFindMany(...a),
      // The send boundary reads again the payout the run loaded.
      findUnique: async () => (await mockPayoutFindMany())?.[0] ?? null,
      findUniqueOrThrow: async () => {
        mockZeroCashCompletion();
        throw new Error("zero-cash completion reached");
      },
      update: vi.fn(),
      // The instant preview's risk gates: an established expert.
      aggregate: async () =>
        (
          await vi.importActual<
            typeof import("../fixtures/payout-controls-open")
          >("../fixtures/payout-controls-open")
        ).TRUSTED_EXPERT_PAYOUTS,
      updateMany: async (args: {
        where: { id: string };
        data: { tdsCatchUpFy?: string | null };
      }) => {
        mockPayoutUpdateMany(args);
        if (args.data.tdsCatchUpFy && mockRaceWinner) {
          mockTable.push(mockRaceWinner);
          mockRaceWinner = null;
          throw Object.assign(new Error("unique"), {
            code: "P2002",
            meta: { target: ["expertProfileId", "tdsCatchUpFy"] },
          });
        }
        return { count: 1 };
      },
      groupBy: async ({ where }: { where: Where }) =>
        mockTable
          .filter((r) => live(r, where))
          .map((r) => ({
            tdsFinancialYear: r.tdsFinancialYear,
            tdsRateAppliedBps: r.tdsRateAppliedBps,
            _sum: {
              tdsAmountPaise: r.tdsAmountPaise,
              tdsCarryPaise: r.tdsCarryPaise,
              tdsCreditPaise: r.tdsCreditPaise,
            },
          })),
    },
    tDSRecord: {
      aggregate: async () => ({ _sum: { tdsAmountPaise: mockReversalsPaise } }),
    },
    expertEarnings: {
      // The instant preview's selection: one READY earning of the ₹16,000 the send stages.
      findMany: async () => [
        {
          id: "ce_instant",
          expertSharePaise: 1_600_000,
          refundedSharePaise: 0,
        },
      ],
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      findFirst: vi.fn().mockResolvedValue(null),
      aggregate: async ({ where }: { where: Where }) => {
        // The payout's own earnings: by payout, READY, or the ones the instant preview picked.
        if (
          typeof where.payoutId === "string" ||
          where.status === "READY" ||
          where.id?.in !== undefined
        ) {
          return sums(mockOwnGross);
        }
        const fy = where.OR?.[0]?.payout?.tdsFinancialYear ?? "";
        const fromTable = mockTable
          .filter(
            (r) =>
              live(r, { id: where.payoutId as { not: string } }) &&
              r.tdsFinancialYear === fy,
          )
          .reduce((s, r) => s + r.gross, 0);
        return sums((mockBasePriorGross[fy] ?? 0) + fromTable);
      },
    },
    expertTaxInfo: { findUnique: (...a: unknown[]) => mockTaxInfo(...a) },
    payoutAccount: {
      findFirst: async () => ({
        id: "pa_1",
        provider: "RAZORPAY",
        isVerified: true,
      }),
    },
    ledgerTransaction: { findMany: vi.fn().mockResolvedValue([]) },
  };
  return { __esModule: true, default: db };
});
vi.mock("../../lib/payments/payouts/clawback-recovery", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/clawback-recovery")
  >("../../lib/payments/payouts/clawback-recovery")),
  outstandingClawbackPaise: async () => 0,
}));
vi.mock("../../lib/payments/tax/tds-service", async () => ({
  getCurrentFYCumulativePayments: vi.fn().mockResolvedValue(0),
  getFYDateRange: (
    await vi.importActual<typeof import("../../lib/payments/tax/tds-service")>(
      "../../lib/payments/tax/tds-service",
    )
  ).getFYDateRange,
  getIndianFinancialYear: () => mockCurrentFy,
  recordTDSDeduction: vi.fn(),
  TDS_THRESHOLD_PAISE: 5_000_000,
}));
import "../fixtures/payout-service-edges";
import {
  previewInstantPayout,
  processApprovedPayouts,
} from "../../lib/payments/payouts/payout-service";

const payout = (id: string, amount: number) => ({
  id,
  expertProfileId: "cprof_1",
  amountPaise: amount,
  currency: "INR",
  provider: "RAZORPAY",
  method: "BANK_TRANSFER",
  idempotencyKey: null,
  retryCount: 0,
  payoutAccount: {
    razorpayFundAccId: "fa_x",
    accountType: "BANK_ACCOUNT",
    isVerified: true,
    payoutsFrozenAt: null,
  },
  expertProfile: {
    user: { name: "Priya", email: "p@x.com" },
  },
});

type Staged = {
  tdsAmountPaise: number;
  netAmountPaise: number;
  tdsCarryPaise: number;
  tdsCreditPaise: number;
  tdsCatchUpFy: string | null;
};

/** Runs one payout and returns the TDS fields it finally staged. */
async function stage(id: string, amount = 1_600_000): Promise<Staged> {
  mockPayoutUpdateMany.mockClear();
  mockPayoutFindMany.mockResolvedValue([payout(id, amount)]);
  await processApprovedPayouts();
  const calls = mockPayoutUpdateMany.mock.calls.filter(
    ([args]) =>
      args.where.id === id &&
      "tdsCatchUpFy" in args.data &&
      !("status" in args.data),
  );
  return calls[calls.length - 1][0].data;
}

const row = (over: Partial<PayoutRow>): PayoutRow => ({
  id: "po_cross",
  status: "COMPLETED",
  tdsFinancialYear: "2026-27",
  tdsRateAppliedBps: 10,
  tdsAmountPaise: 51_000,
  tdsCarryPaise: 0,
  tdsCreditPaise: 0,
  tdsCatchUpFy: "2026-27",
  gross: 2_000_000,
  ...over,
});

beforeAll(() => {
  process.env.RAZORPAY_KEY_ID = "k";
  process.env.RAZORPAY_SECRET = "s";
  process.env.RAZORPAYX_KEY_SECRET = "x";
  process.env.RAZORPAYX_KEY_ID = "kx";
  process.env.RAZORPAYX_WEBHOOK_SECRET = "wh";
  process.env.RAZORPAYX_ACCOUNT_NUMBER = "acc";
  Object.defineProperty(globalThis, "fetch", {
    value: vi
      .fn()
      .mockResolvedValue({ ok: true, json: async () => ({ id: "pout_x" }) }),
    configurable: true,
    writable: true,
  });
});

beforeEach(() => {
  mockCurrentFy = "2026-27";
  mockTable = [];
  mockBasePriorGross = { "2026-27": 49_000_000 };
  mockOwnGross = 2_000_000;
  mockReversalsPaise = 0;
  mockRaceWinner = null;
  mockZeroCashCompletion.mockClear();
});

it("withholds nothing while the year stays at or below ₹5L", async () => {
  mockBasePriorGross["2026-27"] = 48_000_000;
  expect((await stage("po_next")).tdsAmountPaise).toBe(0);
});

// ₹4,90,000 + ₹20,000: 0.1 % × ₹5,10,000 = ₹510 (excess-only gave ₹10).
it("withholds on the whole YTD gross when crossing, and marks the FY catch-up", async () => {
  const s = await stage("po_cross");
  expect(s).toMatchObject({ tdsAmountPaise: 51_000, tdsCatchUpFy: "2026-27" });
  expect(s.netAmountPaise).toBe(1_549_000);
});

it("withholds on its own gross after the crossing", async () => {
  mockTable = [row({})];
  expect(await stage("po_next")).toMatchObject({
    tdsAmountPaise: 2_000,
    tdsCatchUpFy: null,
  });
});

it.each([
  ["unverified", { panEncrypted: Buffer.from("pan"), isPanVerified: false }],
  ["absent", { panEncrypted: null, isPanVerified: false }],
])("a %s PAN takes the no-PAN rate", async (_label, pan) => {
  mockTaxInfo.mockResolvedValueOnce({
    isIndianResident: true,
    taxEntityType: "INDIVIDUAL",
    ...pan,
  });
  mockTable = [row({})];
  expect((await stage("po_next")).tdsAmountPaise).toBe(100_000);
});

it("recomputes the same catch-up when the crossing payout is retried", async () => {
  expect((await stage("po_cross")).tdsAmountPaise).toBe(51_000);
  mockTable = [row({ status: "PROCESSING" })];
  expect((await stage("po_cross")).tdsAmountPaise).toBe(51_000);
});

it("loses the one-catch-up race and pays only the increment the winner left", async () => {
  mockRaceWinner = row({ id: "po_winner", status: "PROCESSING" });
  expect(await stage("po_loser")).toMatchObject({
    tdsAmountPaise: 2_000,
    tdsCatchUpFy: null,
  });
});

it("starts 1 April afresh after a 31 March crossing", async () => {
  mockTable = [row({})];
  mockCurrentFy = "2027-28";
  expect((await stage("po_april")).tdsAmountPaise).toBe(0);
});

it("credits back the year's TDS when refunds pull the year to ₹5L or below", async () => {
  // ₹4,70,000 left after refunds + ₹20,000 = ₹4,90,000; ₹510 withheld less ₹20 reversed.
  mockBasePriorGross["2026-27"] = 45_000_000;
  mockTable = [row({})];
  mockReversalsPaise = -2_000;
  expect(await stage("po_next")).toMatchObject({
    tdsAmountPaise: 0,
    tdsCreditPaise: 49_000,
    netAmountPaise: 1_649_000,
  });
});

it("withholds what fits, carries the rest, and collects it on the next payout", async () => {
  const first = await stage("po_small", 30_000);
  expect(first).toMatchObject({
    tdsAmountPaise: 30_000,
    tdsCarryPaise: 21_000,
    netAmountPaise: 0,
  });
  expect(mockZeroCashCompletion).toHaveBeenCalled();

  mockTable = [
    row({ id: "po_small", tdsAmountPaise: 30_000, tdsCarryPaise: 21_000 }),
  ];
  expect(await stage("po_next")).toMatchObject({
    tdsAmountPaise: 23_000,
    tdsCarryPaise: -21_000,
  });
});

it("still deducts an unpaid carry after the financial year rolls over", async () => {
  mockTable = [
    row({ id: "po_small", tdsAmountPaise: 30_000, tdsCarryPaise: 21_000 }),
  ];
  mockCurrentFy = "2027-28";
  expect((await stage("po_april")).tdsAmountPaise).toBe(21_000);
});

it("previews exactly what the instant payout then withholds", async () => {
  const preview = await previewInstantPayout(
    "cprof_1",
    new Date("2026-10-17T06:00:00Z"),
  );
  expect(preview.tdsEstimatePaise).toBe(51_000);
  expect((await stage("po_instant")).tdsAmountPaise).toBe(
    preview.tdsEstimatePaise,
  );
});
