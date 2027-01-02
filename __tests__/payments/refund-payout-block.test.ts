/**
 * @vitest-environment node
 */

/**
 * #1020 sibling — refund guard at disbursement. A payout whose earnings sit on
 * a payment with an IN-FLIGHT (PENDING) or SUCCEEDED-BUT-UNCASCADED refund must
 * never reach the gateway: same pre-claim reject shape as the dispute guard
 * above it, and for a stronger reason, because a refund has no earnable HELD
 * status to fall back on.
 *
 * The state is reachable: reconcile-pending-refunds.ts settles a refund at the
 * 1h RECONCILIATION_THRESHOLD_MS without running the cascade, so until the
 * 15-minute cascade-refund-earnings backstop stamps `cascadedAt` the earning
 * reads READY with refundedSharePaise = 0 on an already-refunded booking.
 *
 * Unlike dispute-payout-block.test.ts, the two guards share one
 * `expertEarnings.findFirst` mock, so this file dispatches on the predicate
 * the implementation actually emits and EVALUATES it against fixture refund
 * rows. The FAILED / cascaded-SUCCEEDED exemptions are therefore asserted as
 * behaviour, not as whatever the mock was told to return.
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
      // The send boundary and the failed-payout notice read the payout again.
      findUnique: vi.fn(),
      updateMany: vi.fn(),
      update: vi.fn(),
      groupBy: async () => [],
    },
    expertEarnings: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(),
      findFirst: vi.fn(),
      aggregate: vi.fn().mockResolvedValue({
        _sum: {
          expertSharePaise: 500000,
          grossAmountPaise: null,
          refundedSharePaise: null,
        },
      }),
    },
    expertTaxInfo: { findUnique: vi.fn().mockResolvedValue(null) },
    ledgerTransaction: { findMany: vi.fn().mockResolvedValue([]) },
    overageEvent: { updateMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));
import { RefundStatus } from "@prisma/client";
import "../fixtures/payout-tds-stub";
import {
  APPROVED,
  stubRazorpayXGateway,
} from "../fixtures/payout-service-edges";
import prisma from "../../lib/prisma";
import { processApprovedPayouts } from "../../lib/payments/payouts/payout-service";
import { matchesWhere } from "../fixtures/mem-db";

/** The Prisma surface processApprovedPayouts touches in these tests. */
interface PayoutPrismaMock {
  expertPayout: {
    findMany: Mock;
    findUnique: Mock;
    updateMany: Mock;
    update: Mock;
  };
  $transaction: Mock;
  expertEarnings: {
    updateMany: Mock;
    findFirst: Mock;
    aggregate: Mock;
  };
  expertTaxInfo: { findUnique: Mock };
}

// One seam over the generated client (repo-wide mock idiom): everything
// downstream reads the fully-typed PayoutPrismaMock.
const mocks = prisma as unknown as PayoutPrismaMock;

type RefundRow = {
  status: RefundStatus;
  cascadedAt: Date | null;
  /** Defaults to a cash refund; a credit restoration is 0. */
  amountPaise?: number;
};

/**
 * Evaluates the guard's own payment predicate against one fixture payment, so
 * the exemptions are pinned against what the source really emits, whatever its
 * shape. A refund row defaults to a cash refund.
 */
function stubEarnings(
  refunds: RefundRow[],
  refundOwedKey: string | null = null,
): void {
  const payment = {
    refunds: refunds.map((row) => ({ amountPaise: 100, ...row })),
    disputes: [], // no live dispute in any case here
    capturedAt: new Date("2027-01-12T10:00:00+05:30"),
    refundOwedKey,
  };
  mocks.expertEarnings.findFirst.mockImplementation(
    (args: { where: { payment?: Record<string, unknown> } }) =>
      args?.where?.payment && matchesWhere(payment, args.where.payment)
        ? { id: "ce_refund_blocked" }
        : null,
  );
}

type RefundClause = { refunds?: { some: Record<string, unknown> } };
type GuardCall = {
  where: {
    payoutId?: string;
    payment?: RefundClause & { OR?: RefundClause[] };
  };
  select?: unknown;
};

/** The guard call that carries a `refunds.some` filter, alone or inside an `OR`. */
function refundGuardCall(): GuardCall | undefined {
  return (mocks.expertEarnings.findFirst.mock.calls as [GuardCall][])
    .map(([arg]: [GuardCall]) => arg)
    .find((arg: GuardCall) => refundClauseOf(arg) !== undefined);
}

function refundClauseOf(arg: GuardCall): RefundClause | undefined {
  const payment = arg?.where?.payment;
  return [payment, ...(payment?.OR ?? [])].find((c) => !!c?.refunds);
}

/** The `refunds.some` filter the guard actually sent, or undefined. */
function refundFilterSent(): Record<string, unknown> | undefined {
  const call = refundGuardCall();
  return call ? refundClauseOf(call)?.refunds?.some : undefined;
}

let gatewayFetch: Mock;

beforeEach(() => {
  vi.clearAllMocks();
  gatewayFetch = stubRazorpayXGateway();
  mocks.expertTaxInfo.findUnique.mockResolvedValue(null);
  mocks.expertPayout.updateMany.mockResolvedValue({ count: 1 });
  mocks.expertEarnings.updateMany.mockResolvedValue({ count: 0 });
  mocks.expertEarnings.aggregate.mockResolvedValue({
    _sum: {
      expertSharePaise: 500000,
      grossAmountPaise: null,
      refundedSharePaise: null,
    },
  });
  mocks.expertPayout.findMany.mockResolvedValue([APPROVED]);
  mocks.expertPayout.findUnique.mockResolvedValue(APPROVED);
  mocks.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
    fn(mocks),
  );
});

describe("expert rail — uncascaded-refund disbursement block", () => {
  it("a PENDING refund blocks submission BEFORE the CAS claim or any gateway call", async () => {
    stubEarnings([{ status: RefundStatus.PENDING, cascadedAt: null }]);

    const results = await processApprovedPayouts();

    // Guard fires pre-claim: no APPROVED→PROCESSING write, no gateway fetch.
    expect(mocks.expertPayout.updateMany).not.toHaveBeenCalled();
    expect(gatewayFetch).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ success: false, skipped: true });
    // Earnings stay linked + BATCHED — the cascade lands, then the normal
    // batch/release flow resumes.
    expect(mocks.expertEarnings.updateMany).not.toHaveBeenCalled();
  });

  it("a SUCCEEDED refund whose cascade has NOT run blocks the same way", async () => {
    // The state reconcile-pending-refunds.ts leaves behind: settled at the 1h
    // threshold, cascade-refund-earnings has not stamped `cascadedAt` yet.
    stubEarnings([{ status: RefundStatus.SUCCEEDED, cascadedAt: null }]);

    const results = await processApprovedPayouts();

    expect(mocks.expertPayout.updateMany).not.toHaveBeenCalled();
    expect(gatewayFetch).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ success: false, skipped: true });
  });

  it("a FAILED refund does NOT block — the gateway never returned the money", async () => {
    stubEarnings([{ status: RefundStatus.FAILED, cascadedAt: null }]);

    await processApprovedPayouts();

    expect(mocks.expertPayout.updateMany).toHaveBeenCalled();
    expect(gatewayFetch).toHaveBeenCalled();
  });

  it("a CANCELLED refund does NOT block either", async () => {
    stubEarnings([{ status: RefundStatus.CANCELLED, cascadedAt: null }]);

    await processApprovedPayouts();

    expect(mocks.expertPayout.updateMany).toHaveBeenCalled();
    expect(gatewayFetch).toHaveBeenCalled();
  });

  it("a SUCCEEDED refund whose cascade HAS run does NOT block", async () => {
    // The share is already deducted from the earning, so paying it is correct.
    stubEarnings([
      { status: RefundStatus.SUCCEEDED, cascadedAt: new Date("2026-09-01") },
    ]);

    await processApprovedPayouts();

    expect(mocks.expertPayout.updateMany).toHaveBeenCalled();
    expect(gatewayFetch).toHaveBeenCalled();
  });

  it("a credit-restoration row (SUCCEEDED, never cascaded) does NOT block", async () => {
    stubEarnings([
      { status: RefundStatus.SUCCEEDED, cascadedAt: null, amountPaise: 0 },
    ]);

    await processApprovedPayouts();

    expect(mocks.expertPayout.updateMany).toHaveBeenCalled();
    expect(gatewayFetch).toHaveBeenCalled();
  });

  it("a mixed set blocks if ANY refund is still in flight", async () => {
    stubEarnings([
      { status: RefundStatus.FAILED, cascadedAt: null },
      { status: RefundStatus.SUCCEEDED, cascadedAt: new Date("2026-09-01") },
      { status: RefundStatus.PENDING, cascadedAt: null },
    ]);

    const results = await processApprovedPayouts();

    expect(mocks.expertPayout.updateMany).not.toHaveBeenCalled();
    expect(gatewayFetch).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ success: false, skipped: true });
  });

  it("no refunds at all does NOT block", async () => {
    stubEarnings([]);

    await processApprovedPayouts();

    expect(mocks.expertPayout.updateMany).toHaveBeenCalled();
    expect(gatewayFetch).toHaveBeenCalled();
  });

  it("an owed-refund marker with no refund row blocks the same way", async () => {
    stubEarnings([], "cancel:appt_1");

    const results = await processApprovedPayouts();

    expect(mocks.expertPayout.updateMany).not.toHaveBeenCalled();
    expect(gatewayFetch).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ success: false, skipped: true });
    expect(mocks.expertEarnings.updateMany).not.toHaveBeenCalled();
  });
});

describe("expert rail — payout.amount vs what its earnings still owe", () => {
  it("a refund cascaded onto a BATCHED earning after batching fails the payout and releases BATCHED earnings back to READY", async () => {
    stubEarnings([
      { status: RefundStatus.SUCCEEDED, cascadedAt: new Date("2026-09-01") },
    ]);
    // Batched at 500000; a post-batch cascade lowered the owed amount by 1000.
    mocks.expertEarnings.aggregate.mockResolvedValue({
      _sum: { expertSharePaise: 500000, refundedSharePaise: 1000 },
    });

    const results = await processApprovedPayouts();

    expect(gatewayFetch).not.toHaveBeenCalled();
    expect(mocks.expertPayout.updateMany).toHaveBeenCalledWith({
      where: { id: "po_1", status: "APPROVED" },
      data: expect.objectContaining({
        status: "FAILED",
        failureReason: expect.stringContaining(
          "SHORTFALL_BEFORE_DISBURSEMENT:",
        ),
      }),
    });
    expect(mocks.expertEarnings.updateMany).toHaveBeenCalledWith({
      where: { payoutId: "po_1", status: "BATCHED" },
      data: {
        payoutId: null,
        status: "READY",
        releasedFromPayoutId: "po_1",
      },
    });
    expect(results[0]).toMatchObject({
      success: false,
      error: expect.stringContaining("SHORTFALL_BEFORE_DISBURSEMENT:"),
    });
  });
});

describe("the guard's predicate is scoped to the earnings in this payout", () => {
  beforeEach(() => {
    stubEarnings([]);
  });

  it("scopes the lookup to the earnings already linked to this payout", async () => {
    await processApprovedPayouts();

    const call = (
      mocks.expertEarnings.findFirst.mock.calls as [
        { where: { payoutId?: string } },
      ][]
    ).find(
      ([arg]: [{ where: { payoutId?: string } }]) =>
        arg.where.payoutId === "po_1",
    );
    expect(call).toBeDefined();
    expect(call![0].where.payoutId).toBe("po_1");
  });

  it("asks for id only — a cheap existence probe, like the dispute guard", async () => {
    await processApprovedPayouts();

    const call = refundGuardCall();
    expect(call).toBeDefined();
    expect(call!.select).toEqual({ id: true });
  });

  it("exempts exactly the two refund statuses where no money moved", async () => {
    await processApprovedPayouts();

    const filter = refundFilterSent();
    expect(filter).toBeDefined();
    expect((filter!.status as { notIn: RefundStatus[] }).notIn).toEqual([
      RefundStatus.FAILED,
      RefundStatus.CANCELLED,
    ]);
  });

  it("blocks on PENDING, and on SUCCEEDED with no cascade stamp", async () => {
    await processApprovedPayouts();

    expect(refundFilterSent()!.OR).toEqual([
      { status: RefundStatus.PENDING },
      { cascadedAt: null },
    ]);
  });
});
