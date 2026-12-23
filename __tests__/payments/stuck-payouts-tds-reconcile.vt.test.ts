/**
 * @vitest-environment node
 */

/**
 * PM-15 (part 1 — reconciler delegation) — the stuck-payout reconciler must
 * record a gateway-confirmed payout through the canonical handlePayoutWebhook,
 * NOT a bare inline `status=COMPLETED` + `earnings PAID` flip. The old inline
 * path skipped TDS recording, the payout ledger postings (revenue/payable
 * counters), and the UTR.
 *
 * Here we mock handlePayoutWebhook (the same boundary every other webhook test
 * uses — the index drags in the Stream ESM graph that Jest can't transform) and
 * assert the reconciler DELEGATES with the mapped status and never performs the
 * bare flip. The money recording inside handlePayoutWebhook (TDS + ledger) is
 * pinned separately in stuck-payouts-money-handler.test.ts, which drives the
 * REAL handler.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const handlePayoutWebhook = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);

vi.mock("../../lib/cron/with-cron-lock", async () => ({
  __esModule: true,
  // The debit account these runs see is the one the job last recorded.
  readJobCheckpoint: vi.fn(async () =>
    (
      await vi.importActual<
        typeof import("../../lib/payments/payouts/razorpay-payouts")
      >("../../lib/payments/payouts/razorpay-payouts")
    ).debitAccountFingerprint(),
  ),
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
      "../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
  LONG_JOB_TTL_MS: 1000,
  CronLockHeldError: class extends Error {},
  CronLockUnavailableError: class extends Error {},
}));

const markOrgPayoutFailed = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);
vi.mock("../../lib/payments/payouts", () => ({
  __esModule: true,
  parkOrgPayoutForOperator: vi.fn(async () => "parked"),
  handlePayoutWebhook: (...a: unknown[]) => handlePayoutWebhook(...a),
  markOrgPayoutFailed: (...a: unknown[]) => markOrgPayoutFailed(...a),
  applyOrgGatewayStatus: vi.fn(async () => false),
}));
// The consultant park writes through a transaction these doubles do not model; the retry-ceiling suite covers it.
vi.mock("../../lib/payments/payouts/payout-service", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/payout-service")
  >("../../lib/payments/payouts/payout-service")),
  parkConsultantPayoutForOperator: vi.fn(async () => "parked"),
}));

// A held payout is reported once per run through the run failure reporter.
const reportSentryError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  __esModule: true,
  reportSentryMessage: vi.fn(),
  reportSentryError: (...a: unknown[]) => reportSentryError(...a),
}));

type Row = Record<string, unknown>;

const STUCK_PAYOUT: Row = {
  id: "po_stuck_1",
  expertProfileId: "cprof_1",
  provider: "RAZORPAY",
  providerPayoutId: "pout_live_1",
  amount: 100000,
  currency: "INR",
  status: "PROCESSING",
  retryCount: 0,
  // Claimed but never staged: the stuck job re-arms such a row.
  netAmountPaise: null,
  updatedAt: new Date(0),
  expertProfile: { user: { name: "Asha", email: "asha@x.com" } },
};

let payoutRow: Row;

// The stub is built inside the hoisted jest.mock factory (which runs before any
// `const` below is initialised) and read back through jest.requireMock after
// the imports, so no `var` hoisting trick is needed.
type PrismaStub = {
  expertPayout: {
    findMany: Mock;
    update: Mock;
    updateMany: Mock;
  };
  expertEarnings: { updateMany: Mock };
  organizationPayout: { findMany: Mock };
  $disconnect: Mock;
  $executeRaw: Mock;
};

vi.mock("../../lib/payments/payouts/payout-controls", async () =>
  (
    await vi.importActual<typeof import("../fixtures/payout-locks-open.vt")>(
      "../fixtures/payout-locks-open.vt",
    )
  ).payoutLocksOpen(),
);
vi.mock("../../lib/prisma", () => {
  const prismaStub: PrismaStub = {
    expertPayout: {
      findMany: vi.fn(async () => [payoutRow]),
      update: vi.fn(async ({ data }: { data: Row }) => {
        Object.assign(payoutRow, data);
        return payoutRow;
      }),
      // #1407 — the retry reset is a CAS updateMany now; the count is what
      // each test decides the race produced.
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    expertEarnings: {
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    organizationPayout: { findMany: vi.fn(async () => []) },
    $disconnect: vi.fn(async () => {}),
    $executeRaw: vi.fn(async () => 0),
  };
  return { __esModule: true, default: prismaStub };
});

import {
  configureDebitAccount,
  stubGatewayFetch,
} from "../fixtures/payout-reconcile-world.vt";
import { handleStuckPayouts } from "../../scripts/payouts/handle-stuck-payouts";

const prismaStub = await vi.hoisted(
  async () =>
    ((await import("../../lib/prisma")) as unknown as { default: PrismaStub })
      .default,
);

beforeEach(async () => {
  vi.clearAllMocks();
  // Sent under the debit account configured now.
  payoutRow = {
    ...STUCK_PAYOUT,
    debitAccountHash: await configureDebitAccount(),
  };
  stubGatewayFetch({
    ok: true,
    json: async () => ({ status: "processed", utr: "UTR1234567890" }),
  });
});

describe("PM-15 — stuck-payout reconcile delegates to handlePayoutWebhook", () => {
  it("processed payout → delegates COMPLETED to handlePayoutWebhook, not a bare status flip", async () => {
    const result = await handleStuckPayouts();

    expect(result.reconciledCount).toBe(1);

    // Delegated to the canonical engine with the mapped status, gateway id, and
    // the bank UTR (so the handler persists it on the COMPLETED branch).
    expect(handlePayoutWebhook).toHaveBeenCalledTimes(1);
    expect(handlePayoutWebhook).toHaveBeenCalledWith(
      "RAZORPAY",
      "pout_live_1",
      "COMPLETED",
      undefined,
      "UTR1234567890",
      undefined,
      undefined,
    );

    // The OLD inline money flip must be gone: no direct COMPLETED status write
    // and no direct earnings→PAID write on the reconciler.
    const directCompletedFlip = (
      prismaStub.expertPayout.update.mock.calls as [{ data?: Row }][]
    ).some(([arg]: [{ data?: Row }]) => arg?.data?.status === "COMPLETED");
    expect(directCompletedFlip).toBe(false);
    const directEarningsPaid = (
      prismaStub.expertEarnings.updateMany.mock.calls as [{ data?: Row }][]
    ).some(([arg]: [{ data?: Row }]) => arg?.data?.status === "PAID");
    expect(directEarningsPaid).toBe(false);
  });

  it("failed payout → delegates FAILED with the failure reason", async () => {
    stubGatewayFetch({
      ok: true,
      json: async () => ({ status: "reversed", failure_reason: "bounced" }),
    });

    await handleStuckPayouts();

    // Razorpay `reversed` maps to FAILED; the reconciler delegates the unlink +
    // TDS-reversal to the canonical handler instead of leaving earnings linked.
    // No UTR on a non-completing payout, so the trailing arg is undefined.
    expect(handlePayoutWebhook).toHaveBeenCalledWith(
      "RAZORPAY",
      "pout_live_1",
      "FAILED",
      "bounced",
      undefined,
      undefined,
      { code: null, source: null, gatewayStatus: "reversed" },
    );
  });

  // #1407 — RazorpayX `failed` (bank refused a queued payout) had no arm here
  // while Stripe's did, so the payout fell through as an unknown status and was
  // skipped: PROCESSING forever, earnings still linked to money that never left.
  it("gateway `failed` → delegates FAILED, not skipped as an unknown status", async () => {
    stubGatewayFetch({
      ok: true,
      json: async () => ({
        status: "failed",
        failure_reason: "account closed",
      }),
    });

    const result = await handleStuckPayouts();

    expect(handlePayoutWebhook).toHaveBeenCalledWith(
      "RAZORPAY",
      "pout_live_1",
      "FAILED",
      "account closed",
      undefined,
      undefined,
      { code: null, source: null, gatewayStatus: "failed" },
    );
    expect(result.skippedCount).toBe(0);
  });

  it("still-processing payout → no delegation (status unchanged)", async () => {
    stubGatewayFetch({
      ok: true,
      json: async () => ({ status: "processing" }),
    });

    await handleStuckPayouts();

    expect(handlePayoutWebhook).not.toHaveBeenCalled();
  });
});

/**
 * #1407 — the retry reset must be a CAS. The cohort is read once and each
 * payout then costs a gateway round-trip, so a concurrent process-payouts run
 * or a payout webhook can move a row while this job is out. A bare `update`
 * stamped it back to APPROVED and the next batch paid it twice.
 */
describe("#1407 — retry reset loses the CAS", () => {
  // #1846 N1 — a row with no provider id is only re-armed once RazorpayX
  // confirms it holds no payout under the row's reference id.
  beforeEach(() => {
    stubGatewayFetch({
      ok: true,
      json: async () => ({ entity: "collection", count: 0, items: [] }),
    });
  });

  it("count 0 → no second payout is armed and the row is reported skipped", async () => {
    // Never reached the gateway, so this is the retry branch.
    payoutRow = { ...STUCK_PAYOUT, providerPayoutId: null, retryCount: 0 };
    prismaStub.expertPayout.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await handleStuckPayouts();

    expect(prismaStub.expertPayout.updateMany).toHaveBeenCalledWith({
      where: {
        id: "po_stuck_1",
        status: "PROCESSING",
        providerPayoutId: null,
        netAmountPaise: null,
        needsReconciliationAt: null,
      },
      data: {
        status: "APPROVED",
        retryCount: { increment: 1 },
        dailyCapAdmittedAt: null,
      },
    });
    // Not re-armed for a second disbursement, and no bare write behind the CAS.
    expect(result.retriedCount).toBe(0);
    expect(payoutRow.status).toBe("PROCESSING");
    expect(prismaStub.expertPayout.update).not.toHaveBeenCalled();
    expect(result.skippedCount).toBe(1);
  });

  it("count 1 → the winner re-arms once and the increment rides the CAS", async () => {
    payoutRow = { ...STUCK_PAYOUT, providerPayoutId: null, retryCount: 0 };
    prismaStub.expertPayout.updateMany.mockResolvedValueOnce({ count: 1 });

    const result = await handleStuckPayouts();

    // Exactly one reset attempt for the one stuck row, and the retryCount bump
    // is part of the same guarded write rather than a follow-up update.
    expect(prismaStub.expertPayout.updateMany).toHaveBeenCalledTimes(1);
    expect(result.retriedCount).toBe(1);
    expect(result.skippedCount).toBe(0);
    const [url] = (global as unknown as { fetch: Mock }).fetch.mock
      .calls[0] as [string];
    expect(url).toContain("reference_id=po_stuck_1");
    expect(prismaStub.expertPayout.update).not.toHaveBeenCalled();
  });
});

// Invariant: an id the gateway does not know is doubt, not proof that no money
// moved. The row stays PROCESSING with its earnings linked and the run reports
// it once, naming the payout; a read error is a run error, as before.
describe("a status read never fails a payout", () => {
  it("an unknown id holds the row and reports it once per run", async () => {
    stubGatewayFetch({
      ok: false,
      status: 400,
      json: async () => ({
        error: {
          code: "BAD_REQUEST_ERROR",
          description: "The id provided does not exist",
        },
      }),
    });

    const first = await handleStuckPayouts();

    expect(handlePayoutWebhook).not.toHaveBeenCalled();
    expect(prismaStub.expertEarnings.updateMany).not.toHaveBeenCalled();
    expect(payoutRow.status).toBe("PROCESSING");
    expect(first.held).toEqual(["po_stuck_1"]);
    expect(first.errors).toEqual([]);
    expect(reportSentryError).toHaveBeenCalledTimes(1);
    expect(reportSentryError.mock.calls[0][1]).toMatchObject({
      level: "error",
      extra: {
        count: 1,
        sample: [expect.objectContaining({ payoutId: "po_stuck_1" })],
      },
    });

    // Still PROCESSING, so the next run reads it again and reports it again.
    const second = await handleStuckPayouts();
    expect(handlePayoutWebhook).not.toHaveBeenCalled();
    expect(second.held).toEqual(["po_stuck_1"]);
    expect(reportSentryError).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a 5xx", 503, { error: { code: "SERVER_ERROR" } }],
    [
      "a 400 that names no missing id",
      400,
      {
        error: {
          code: "BAD_REQUEST_ERROR",
          description: "Amount must be a positive integer",
        },
      },
    ],
  ])("%s is a run error and moves nothing", async (_label, status, body) => {
    stubGatewayFetch({ ok: false, status, json: async () => body });

    const result = await handleStuckPayouts();

    expect(handlePayoutWebhook).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.held).toEqual([]);
  });
});

it("an unknown id holds a stuck organisation payout too", async () => {
  prismaStub.expertPayout.findMany.mockResolvedValueOnce([]);
  prismaStub.organizationPayout.findMany.mockResolvedValueOnce([
    {
      id: "op_stuck_1",
      gatewayPayoutId: "pout_org_1",
      debitAccountHash: (
        await vi.importActual<
          typeof import("../../lib/payments/payouts/razorpay-payouts")
        >("../../lib/payments/payouts/razorpay-payouts")
      ).debitAccountFingerprint(),
      updatedAt: new Date(0),
    },
  ]);
  stubGatewayFetch({
    ok: false,
    status: 404,
    json: async () => ({ error: { description: "not found" } }),
  });

  const result = await handleStuckPayouts();

  expect(markOrgPayoutFailed).not.toHaveBeenCalled();
  expect(result.held).toEqual(["op_stuck_1"]);
  expect(reportSentryError).toHaveBeenCalledTimes(1);
});
