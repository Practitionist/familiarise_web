/**
 * @jest-environment node
 */

/**
 * #1020 — dispute guard at disbursement. A payout whose earnings sit on a
 * payment with a LIVE dispute must never reach the gateway: pre-claim reject
 * (consultant rail) / in-tx reject before the claim (org rail), with the
 * residual window backstopped by the LOST-handler clawback.
 *
 * Also pins the payment-legs sum trigger's sidecar wiring: the database is
 * the only enforcer of the funding-sum identity, and the CI sidecar checker
 * reads the file.
 */
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    consultantPayout: {
      findMany: jest.fn(),
      // The send boundary reads the payout and its account again.
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
      groupBy: async () => [],
    },
    $transaction: jest.fn(),
    overageEvent: { updateMany: jest.fn() },
    consultantEarnings: {
      updateMany: jest.fn(),
      findFirst: jest.fn(),
      aggregate: jest.fn().mockResolvedValue({
        _sum: { consultantSharePaise: 500000, refundedShareAmount: 0 },
      }),
    },
    consultantTaxInfo: { findUnique: jest.fn().mockResolvedValue(null) },
    ledgerTransaction: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));
jest.mock("../../lib/feature-flags", () => ({
  ...jest.requireActual("../../lib/feature-flags"),
  ENABLE_LIVE_PAYOUTS: true,
}));
jest.mock("../../lib/payments/payouts/balance-preflight", () => ({
  assertPayoutBalance: jest.fn().mockResolvedValue({ ok: true }),
}));
jest.mock("../../lib/redis", () => ({
  acquireLock: jest.fn().mockResolvedValue("tok"),
  releaseLock: jest.fn().mockResolvedValue(undefined),
  isMockRedis: jest.fn().mockReturnValue(false),
  checkRedisHealth: jest.fn().mockResolvedValue(true),
  isRedisCircuitOpen: jest.fn().mockReturnValue(false),
}));
jest.mock("../../lib/payments/tax/tds-service", () => ({
  getCurrentFYCumulativePayments: jest.fn().mockResolvedValue(0),
  getFYDateRange: jest.fn().mockReturnValue({
    start: new Date("2026-04-01T00:00:00+05:30"),
    end: new Date("2027-04-01T00:00:00+05:30"),
  }),
  getIndianFinancialYear: jest.fn().mockReturnValue("2026-27"),
  recordTDSDeduction: jest.fn(),
  TDS_THRESHOLD_PAISE: 5_000_000,
}));
jest.mock("../../lib/novu/service", () => ({
  notifyPayoutProcessed: jest.fn(),
}));

import { readFileSync } from "fs";
import path from "path";
import prisma from "../../lib/prisma";
import { processApprovedPayouts } from "../../lib/payments/payouts/payout-service";

/** The Prisma surface processApprovedPayouts touches in these tests. */
interface PayoutPrismaMock {
  consultantPayout: {
    findMany: jest.Mock;
    findUnique: jest.Mock;
    updateMany: jest.Mock;
    update: jest.Mock;
  };
  $transaction: jest.Mock;
  consultantEarnings: { updateMany: jest.Mock; findFirst: jest.Mock };
  consultantTaxInfo: { findUnique: jest.Mock };
}

// One seam over the generated client (repo-wide mock idiom): everything
// downstream reads the fully-typed PayoutPrismaMock.
const mocks = prisma as unknown as PayoutPrismaMock;

/** Swap the global fetch for a mock WITHOUT any-casting through globals. */
function stubGlobalFetch(mock: jest.Mock): void {
  Object.defineProperty(globalThis, "fetch", {
    value: mock,
    configurable: true,
    writable: true,
  });
}

const APPROVED = {
  id: "po_1",
  consultantProfileId: "cprof_1",
  amount: 500000,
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
  consultantProfile: {
    user: { name: "Priya", email: "p@x.com" },
  },
};

let gatewayFetch: jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  process.env.RAZORPAY_KEY_ID = "k";
  process.env.RAZORPAY_SECRET = "s";
  process.env.RAZORPAYX_KEY_SECRET = "x";
  process.env.RAZORPAYX_ACCOUNT_NUMBER = "acc";
  // Same env + fetch stub as process-payouts-false-failed.test.ts: the
  // RazorpayX client goes through global fetch.
  gatewayFetch = jest
    .fn()
    .mockResolvedValue({ ok: true, json: async () => ({ id: "pout_x" }) });
  stubGlobalFetch(gatewayFetch);
  mocks.consultantTaxInfo.findUnique.mockResolvedValue(null);
  mocks.consultantPayout.findUnique.mockResolvedValue(APPROVED);
  mocks.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
    fn(mocks),
  );
  mocks.consultantPayout.updateMany.mockResolvedValue({ count: 1 });
  mocks.consultantEarnings.updateMany.mockResolvedValue({ count: 0 });
});

describe("consultant rail — live-dispute disbursement block (#1020)", () => {
  it("a disputed earning blocks submission BEFORE the CAS claim or any gateway call", async () => {
    mocks.consultantPayout.findMany.mockResolvedValue([APPROVED]);
    mocks.consultantEarnings.findFirst.mockResolvedValue({ id: "ce_1" });

    const results = await processApprovedPayouts();

    // Guard fires pre-claim: no APPROVED→PROCESSING write, no gateway fetch.
    expect(mocks.consultantEarnings.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ payoutId: "po_1" }),
      }),
    );
    expect(mocks.consultantPayout.updateMany).not.toHaveBeenCalled();
    expect(gatewayFetch).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ success: false, skipped: true });

    // Earnings stay linked + BATCHED — the dispute resolves first, then the
    // normal batch/release flow resumes.
    expect(mocks.consultantEarnings.updateMany).not.toHaveBeenCalled();
  });

  it("no live dispute → the normal claim + submit path runs", async () => {
    mocks.consultantPayout.findMany.mockResolvedValue([APPROVED]);
    mocks.consultantEarnings.findFirst.mockResolvedValue(null);

    await processApprovedPayouts();

    // Reached the claim (gateway call happens past it).
    expect(mocks.consultantPayout.updateMany).toHaveBeenCalled();
    expect(gatewayFetch).toHaveBeenCalled();
  });
});

describe("consultant rail: the sends of a run stay within what the balance preflight summed", () => {
  const { assertPayoutBalance } = jest.requireMock(
    "../../lib/payments/payouts/balance-preflight",
  ) as { assertPayoutBalance: jest.Mock };
  /** Approved payouts, oldest first; the ones named in `held` sit on a disputed payment. */
  const queue = (rows: [id: string, amount: number][], held: string[]) => {
    const payouts = rows.map(([id, amount]) => ({ ...APPROVED, id, amount }));
    mocks.consultantPayout.findMany.mockResolvedValue(payouts);
    mocks.consultantPayout.findUnique.mockImplementation(
      async ({ where }: { where: { id: string } }) =>
        payouts.find((p) => p.id === where.id) ?? null,
    );
    mocks.consultantEarnings.findFirst.mockImplementation(
      async ({ where }: { where: { payoutId: string } }) =>
        held.includes(where.payoutId) ? { id: "ce_disputed" } : null,
    );
  };
  const started = async (limit: number) =>
    (await processApprovedPayouts({ limit }))
      .filter((r) => !r.skipped)
      .map((r) => r.payoutId);

  it("a held payout at the head is passed, and no payout starts that would take the run past the total the preflight summed", async () => {
    queue(
      [
        ["po_held", 100_000],
        ["po_b", 100_000],
        ["po_big", 900_000],
        ["po_d", 100_000],
      ],
      ["po_held"],
    );

    // The preflight summed the oldest two: ₹2,000. ₹9,000 does not fit beside ₹1,000; the next ₹1,000 does.
    expect(await started(2)).toEqual(["po_b", "po_d"]);
    expect(assertPayoutBalance).toHaveBeenCalledWith(200_000);
  });

  it("never starts more than the limit, and five held payouts at the head do not stop the ones behind them", async () => {
    const held = ["po_h1", "po_h2", "po_h3", "po_h4", "po_h5"];
    queue(
      [
        ...held.map((id): [string, number] => [id, 100_000]),
        ["po_f", 100_000],
        ["po_g", 100_000],
      ],
      held,
    );

    expect(await started(1)).toEqual(["po_f"]);
  });
});

// #1582 (owner decision Q4) — 194-O is the default engine; LEGACY (the ₹50K
// gate) applies only when TDS_ENGINE is set to it explicitly.
describe("consultant rail — TDS_ENGINE defaults to 194O", () => {
  it("an unset TDS_ENGINE withholds 194-O on the full payout instead of the LEGACY gate", async () => {
    delete process.env.TDS_ENGINE;
    mocks.consultantPayout.findMany.mockResolvedValue([APPROVED]);
    mocks.consultantEarnings.findFirst.mockResolvedValue(null);

    await processApprovedPayouts();

    // ₹5,000 payout under the ₹50K LEGACY gate would withhold nothing; pure
    // 194-O taxes the full amount — at the 5 % no-PAN rate here, since the
    // fixture has no ConsultantTaxInfo on file.
    // #1846 — the TDS outcome is staged by CAS before the gateway call.
    const processingWrite = mocks.consultantPayout.updateMany.mock.calls.find(
      ([arg]: [{ data: { tdsDeducted?: number } }]) =>
        arg.data.tdsDeducted !== undefined && arg.data.tdsDeducted > 0,
    );
    expect(processingWrite).toBeDefined();
    expect(processingWrite![0].data.tdsDeducted).toBe(25_000);
  });
});

describe("payment-legs sum trigger — sidecar wiring (source contract)", () => {
  const sqlPath = path.join(
    process.cwd(),
    "prisma",
    "sql",
    "payment-legs-triggers.sql",
  );

  it("the trigger exists, is deferred, and guards all three write shapes", () => {
    const sql = readFileSync(sqlPath, "utf8");
    expect(sql).toMatch(/CREATE CONSTRAINT TRIGGER payment_legs_sum_to_amount/);
    expect(sql).toMatch(/DEFERRABLE INITIALLY DEFERRED/);
    expect(sql).toMatch(/AFTER INSERT OR UPDATE OR DELETE ON "PaymentLeg"/);
    // The funding sum covers non-reversal legs only.
    expect(sql).toMatch(/'_REVERSAL'/);
    // Reversal pair semantics: negative + capped by the sibling sum.
    expect(sql).toMatch(/amountPaise" >= 0/);
  });

  it("the apply script targets this file and is chained into db:sidecars", () => {
    const script = readFileSync(
      path.join(process.cwd(), "scripts", "db", "apply-sidecars.ts"),
      "utf8",
    );
    expect(script).toContain("payment-legs-triggers.sql");

    const pkg = JSON.parse(
      readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
    );
    expect(pkg.scripts["db:sidecars"]).toBeDefined();

    // The CI sidecar checker parses trigger declarations from every
    // SIDECAR_FILES entry into expected live-catalog objects; verify ours
    // matches the exact shape that regex is built for.
    const checker = readFileSync(
      // #1319 — the parser moved to the shared module both entry points use.
      path.join(process.cwd(), "scripts", "db", "sidecar-objects.ts"),
      "utf8",
    );
    expect(checker).toContain("TRIGGER\\s+(\\w+)"); // parser exists
    const sidecarSql = readFileSync(sqlPath, "utf8");
    const declared = sidecarSql.match(/CREATE CONSTRAINT TRIGGER (\w+)/);
    expect(declared).not.toBeNull();
    expect(declared![1]).toBe("payment_legs_sum_to_amount");
  });
});
