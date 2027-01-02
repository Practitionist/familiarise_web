/**
 * @vitest-environment node
 */

/**
 * #1020 — dispute guard at disbursement. A payout whose earnings sit on a
 * payment with a LIVE dispute must never reach the gateway: pre-claim reject
 * (expert rail) / in-tx reject before the claim (org rail), with the
 * residual window backstopped by the LOST-handler clawback.
 *
 * Also pins the payment-legs sum trigger's sidecar wiring: the database is
 * the only enforcer of the funding-sum identity, and the CI sidecar checker
 * reads the file.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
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
  default: {
    platformPayoutConfig: {
      findUnique: async () =>
        (
          await vi.importActual<
            typeof import("../fixtures/payout-controls-open")
          >("../fixtures/payout-controls-open")
        ).OPEN_CONTROLS_ROW,
    },
    expertProfile: { findUnique: async () => ({ payoutsPausedAt: null }) },
    expertPayout: {
      findMany: vi.fn(),
      // The send boundary reads the payout and its account again.
      findUnique: vi.fn(),
      updateMany: vi.fn(),
      update: vi.fn(),
      groupBy: async () => [],
    },
    $transaction: vi.fn(),
    overageEvent: { updateMany: vi.fn() },
    expertEarnings: {
      updateMany: vi.fn(),
      findFirst: vi.fn(),
      aggregate: vi.fn().mockResolvedValue({
        _sum: { expertSharePaise: 500000, refundedSharePaise: 0 },
      }),
    },
    expertTaxInfo: { findUnique: vi.fn().mockResolvedValue(null) },
    ledgerTransaction: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));
import { readFileSync } from "fs";
import path from "path";
import "../fixtures/payout-tds-stub";
import {
  APPROVED,
  stubRazorpayXGateway,
} from "../fixtures/payout-service-edges";
import prisma from "../../lib/prisma";
import { historyObjects } from "../../scripts/ci/check-db-sidecars";
import { processApprovedPayouts } from "../../lib/payments/payouts/payout-service";

/** The Prisma surface processApprovedPayouts touches in these tests. */
interface PayoutPrismaMock {
  expertPayout: {
    findMany: Mock;
    findUnique: Mock;
    updateMany: Mock;
    update: Mock;
  };
  $transaction: Mock;
  expertEarnings: { updateMany: Mock; findFirst: Mock };
  expertTaxInfo: { findUnique: Mock };
}

// One seam over the generated client (repo-wide mock idiom): everything
// downstream reads the fully-typed PayoutPrismaMock.
const mocks = prisma as unknown as PayoutPrismaMock;

let gatewayFetch: Mock;

beforeEach(() => {
  vi.clearAllMocks();
  gatewayFetch = stubRazorpayXGateway();
  mocks.expertTaxInfo.findUnique.mockResolvedValue(null);
  mocks.expertPayout.findUnique.mockResolvedValue(APPROVED);
  mocks.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
    fn(mocks),
  );
  mocks.expertPayout.updateMany.mockResolvedValue({ count: 1 });
  mocks.expertEarnings.updateMany.mockResolvedValue({ count: 0 });
});

/** The gate asks for a dispute on the earning's payment, or on one charged beside it. */
type GateClause = { OR?: { disputes?: unknown }[] };
const asksForDisputes = (clause?: GateClause) =>
  clause?.OR?.some((c) => c.disputes) ?? false;

describe("expert rail — live-dispute disbursement block (#1020)", () => {
  it("a disputed earning blocks submission BEFORE the CAS claim or any gateway call", async () => {
    mocks.expertPayout.findMany.mockResolvedValue([APPROVED]);
    mocks.expertEarnings.findFirst.mockImplementation(
      async (args: { where: { payment?: GateClause } }) =>
        asksForDisputes(args.where.payment) ? { id: "ce_1" } : null,
    );

    const results = await processApprovedPayouts();

    // Guard fires pre-claim: no APPROVED→PROCESSING write, no gateway fetch.
    expect(mocks.expertEarnings.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ payoutId: "po_1" }),
      }),
    );
    expect(mocks.expertPayout.updateMany).not.toHaveBeenCalled();
    expect(gatewayFetch).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ success: false, skipped: true });

    // Earnings stay linked + BATCHED — the dispute resolves first, then the
    // normal batch/release flow resumes.
    expect(mocks.expertEarnings.updateMany).not.toHaveBeenCalled();
  });

  it("no live dispute → the normal claim + submit path runs", async () => {
    mocks.expertPayout.findMany.mockResolvedValue([APPROVED]);
    mocks.expertEarnings.findFirst.mockResolvedValue(null);

    await processApprovedPayouts();

    // Reached the claim (gateway call happens past it).
    expect(mocks.expertPayout.updateMany).toHaveBeenCalled();
    expect(gatewayFetch).toHaveBeenCalled();
  });
});

describe("expert rail: the sends of a run stay within what the balance preflight summed", async () => {
  const { assertPayoutBalance } =
    (await import("../../lib/payments/payouts/balance-preflight")) as unknown as {
      assertPayoutBalance: Mock;
    };
  /** Approved payouts, oldest first; the ones named in `held` sit on a disputed payment. */
  const queue = (rows: [id: string, amount: number][], held: string[]) => {
    const payouts = rows.map(([id, amount]) => ({
      ...APPROVED,
      id,
      amountPaise: amount,
    }));
    // None of them holds practice money.
    mocks.expertPayout.findMany.mockImplementation(
      async ({ where }: { where: { earnings?: unknown } }) =>
        where.earnings ? [] : payouts,
    );
    mocks.expertPayout.findUnique.mockImplementation(
      async ({ where }: { where: { id: string } }) =>
        payouts.find((p) => p.id === where.id) ?? null,
    );
    mocks.expertEarnings.findFirst.mockImplementation(
      async ({
        where,
      }: {
        where: { payoutId: string; payment?: GateClause };
      }) =>
        asksForDisputes(where.payment) && held.includes(where.payoutId)
          ? { id: "ce_disputed" }
          : null,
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
describe("expert rail — TDS_ENGINE defaults to 194O", () => {
  it("an unset TDS_ENGINE withholds 194-O on the full payout instead of the LEGACY gate", async () => {
    delete process.env.TDS_ENGINE;
    mocks.expertPayout.findMany.mockResolvedValue([APPROVED]);
    mocks.expertEarnings.findFirst.mockResolvedValue(null);

    await processApprovedPayouts();

    // ₹5,000 payout under the ₹50K LEGACY gate would withhold nothing; pure
    // 194-O taxes the full amount — at the 5 % no-PAN rate here, since the
    // fixture has no ExpertTaxInfo on file.
    // #1846 — the TDS outcome is staged by CAS before the gateway call.
    const processingWrite = (
      mocks.expertPayout.updateMany.mock.calls as [
        { data: { tdsAmountPaise?: number } },
      ][]
    ).find(
      ([arg]: [{ data: { tdsAmountPaise?: number } }]) =>
        arg.data.tdsAmountPaise !== undefined && arg.data.tdsAmountPaise > 0,
    );
    expect(processingWrite).toBeDefined();
    expect(processingWrite![0].data.tdsAmountPaise).toBe(25_000);
  });
});

describe("payment-legs sum trigger — migration history (source contract)", () => {
  const sqlPath = path.join(
    process.cwd(),
    "prisma",
    "migrations",
    "0_baseline_05_payment_guards",
    "migration.sql",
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

  it("the post-deploy object check expects it on PaymentLeg", () => {
    expect(historyObjects()).toContainEqual(
      expect.objectContaining({
        kind: "trigger",
        name: "payment_legs_sum_to_amount",
        table: "PaymentLeg",
      }),
    );
  });
});
