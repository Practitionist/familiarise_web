/**
 * @vitest-environment node
 */

/**
 * PR-3 (live payout submission, RazorpayX) — `processOrgPayout` wires
 * the actual gateway call after flipping the row PENDING → PROCESSING.
 *
 * What we cover:
 *   - ENABLE_LIVE_PAYOUTS=false → does NOT advance (stays PENDING), no gateway
 *     call. #785: claiming PENDING→PROCESSING with no live submission would
 *     zombie the row in PROCESSING (no webhook to advance/rollback it).
 *   - ENABLE_LIVE_PAYOUTS=true + 200 OK → gateway response persisted on
 *     the row (gatewayPayoutId, gatewayResponseRaw); status stays
 *     PROCESSING (UTR + COMPLETED come from the webhook later).
 *   - ENABLE_LIVE_PAYOUTS=true + 4xx → row rolled to FAILED, failedAt
 *     stamped, failureReason populated, earnings released back to READY
 *     (status=READY + orgPayoutId=null).
 *   - Idempotency at the state-machine layer: a second processOrgPayout
 *     call against the now-PROCESSING row is a no-op AND does not
 *     re-submit to the gateway.
 *
 * What we don't cover here (lives in the integration smoke):
 *   - Real RazorpayX HTTP semantics; we mock the SDK wrapper.
 *   - Real Postgres serializable isolation; we mock $transaction.
 *   - The webhook reconciler (PR-3 also adds
 *     payout-webhook-reconciler.test.ts for that surface).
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
    organizationPayout: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
    },
    organizationPayoutAccount: {
      findUnique: vi.fn(),
    },
    organizationEarnings: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(),
      // #1020 — the disbursement dispute guard probes for live disputes.
      findFirst: vi.fn().mockResolvedValue(null),
      aggregate: vi.fn(),
    },
    orgAuditLog: {
      create: vi.fn().mockResolvedValue({}),
    },
    ledgerTransaction: { findMany: vi.fn().mockResolvedValue([]) },
    overageEvent: { updateMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));

// Only the transport is faked. `isDefinitiveGatewayRejection` and
// `RazorpayXHttpError` stay REAL: the org rail's error classification is an
// HTTP-status comparison, so a mock that returned a stub would make the
// "definitive 4xx releases earnings" contract untestable — and would silently
// pass if the classifier regressed back to sniffing prose.
vi.mock("../../lib/payments/payouts/razorpay-payouts", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/razorpay-payouts")
  >("../../lib/payments/payouts/razorpay-payouts")),
  __esModule: true,
  getRazorpayPayoutsService: vi.fn(),
}));

vi.mock("../../lib/novu/org-workflows", () => ({
  __esModule: true,
  notifyOrgPayoutCompleted: vi.fn().mockResolvedValue(undefined),
  notifyOrgPayoutFailed: vi.fn().mockResolvedValue([]),
}));

import prisma from "@/lib/prisma";
import {
  getRazorpayPayoutsService,
  RazorpayXHttpError,
} from "@/lib/payments/payouts/razorpay-payouts";
import {
  processOrgPayout,
  processPendingOrgPayouts,
} from "@/lib/payments/payouts/org-payout-service";

const mockedPrisma = prisma as unknown as {
  organizationPayout: {
    findMany: Mock;
    updateMany: Mock;
    findUnique: Mock;
    findUniqueOrThrow: Mock;
    update: Mock;
  };
  organizationPayoutAccount: { findUnique: Mock };
  organizationEarnings: { updateMany: Mock; aggregate: Mock };
  orgAuditLog: { create: Mock };
  $transaction: Mock;
};
const mockedGetService = getRazorpayPayoutsService as Mock;

const PAYOUT_ID = "po_test_123";
const ORG_ID = "org-1";
const FUND_ACCT = "fa_test_xyz";
const RAZORPAY_PAYOUT_ID = "pout_NXXXX";

function wireTxAsPassthrough() {
  // The service runs `prisma.$transaction(async (tx) => ...)` — we
  // swap `tx` for the same mocked client so all calls land on our
  // vi.fn() spies. Inner-tx returns whatever the callback returns.
  mockedPrisma.$transaction.mockImplementation(async (fn: unknown) => {
    if (typeof fn === "function") {
      return (fn as (tx: typeof mockedPrisma) => Promise<unknown>)(
        mockedPrisma,
      );
    }
    return undefined;
  });
}

const SNAPSHOT_ACCOUNT = {
  status: "VERIFIED",
  razorpayFundAccountId: FUND_ACCT,
  payoutsFrozenAt: null,
};

function setupHappyClaim() {
  // The pre-claim read: an APPROVED payout whose account and balance pass.
  mockedPrisma.organizationPayout.findUnique.mockResolvedValue({
    status: "APPROVED",
    platformHeldAt: null,
    organizationId: ORG_ID,
    amountPaise: 250000,
    currency: "INR",
    paymentGateway: "RAZORPAY",
    createdAt: new Date(),
    // As the send boundary reads it: the claim recorded the fund account it sends to, under no configured debit account.
    sentFundAccountId: FUND_ACCT,
    debitAccountHash: null,
    orgPayoutAccount: SNAPSHOT_ACCOUNT,
  });
  // The batched earnings still owe what the payout was minted for.
  mockedPrisma.organizationEarnings.aggregate.mockResolvedValue({
    _sum: { orgSharePaise: 250000, refundedAmountPaise: 0 },
  });
  // The claim succeeds.
  mockedPrisma.organizationPayout.updateMany.mockResolvedValue({ count: 1 });
  mockedPrisma.organizationPayout.findUniqueOrThrow.mockResolvedValue({
    id: PAYOUT_ID,
    organizationId: ORG_ID,
    amountPaise: 250000, // ₹2,500
    currency: "INR",
    paymentGateway: "RAZORPAY",
    orgPayoutAccount: SNAPSHOT_ACCOUNT,
  });
}

function setupVerifiedAccount() {
  mockedPrisma.organizationPayoutAccount.findUnique.mockResolvedValue({
    status: "VERIFIED",
    razorpayContactId: "cont_xxx",
    razorpayFundAccountId: FUND_ACCT,
  });
}

function setupGatewayService(opts: { createPayout: Mock }) {
  mockedGetService.mockReturnValue({
    generateIdempotencyKey: (id: string) => `payout_${id}`,
    determinePayoutMode: () => "IMPS" as const,
    createPayout: opts.createPayout,
  });
}

describe("processOrgPayout — live submission gating", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.ENABLE_LIVE_PAYOUTS;
    wireTxAsPassthrough();
  });

  it("ENABLE_LIVE_PAYOUTS=false → does NOT advance (stays PENDING), no claim, no gateway call (#785)", async () => {
    // #785 — flag off must NOT claim PENDING→PROCESSING: with no gateway
    // submission and no webhook to advance/rollback, a PROCESSING row would
    // zombie forever. It stays PENDING for a later live run.
    mockedPrisma.organizationPayout.findUnique.mockResolvedValue({
      status: "PENDING",
    });
    const createPayout = vi.fn();
    setupGatewayService({ createPayout });

    const result = await processOrgPayout(PAYOUT_ID);

    expect(result).toEqual({
      status: "PENDING",
      submittedToGateway: false,
      claimed: false,
    });
    // The row was NOT advanced — no PENDING→PROCESSING claim happened.
    expect(mockedPrisma.organizationPayout.updateMany).not.toHaveBeenCalled();
    expect(createPayout).not.toHaveBeenCalled();
    expect(mockedGetService).not.toHaveBeenCalled();
    expect(mockedPrisma.organizationPayout.update).not.toHaveBeenCalled();
  });

  it("ENABLE_LIVE_PAYOUTS=true + 200 OK → persists gatewayPayoutId + gatewayResponseRaw, status stays PROCESSING", async () => {
    process.env.ENABLE_LIVE_PAYOUTS = "true";
    setupHappyClaim();
    setupVerifiedAccount();
    const createPayout = vi.fn().mockResolvedValue({
      id: RAZORPAY_PAYOUT_ID,
      status: "queued",
      amount: 250000,
      currency: "INR",
      mode: "IMPS",
      utr: undefined,
    });
    setupGatewayService({ createPayout });

    const result = await processOrgPayout(PAYOUT_ID);

    expect(result).toEqual({
      status: "PROCESSING",
      submittedToGateway: true,
      claimed: true,
    });
    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(createPayout).toHaveBeenCalledWith(
      expect.objectContaining({
        fundAccountId: FUND_ACCT,
        amount: 250000,
        currency: "INR",
        idempotencyKey: `payout_${PAYOUT_ID}`,
        purpose: "payout",
      }),
    );
    // The gateway response must land on the row.
    expect(mockedPrisma.organizationPayout.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: PAYOUT_ID },
        data: expect.objectContaining({
          gatewayPayoutId: RAZORPAY_PAYOUT_ID,
          gatewayResponseRaw: expect.objectContaining({
            id: RAZORPAY_PAYOUT_ID,
          }),
        }),
      }),
    );
    // Status must NOT be flipped to COMPLETED here — that's the
    // webhook reconciler's job.
    const updateCalls = mockedPrisma.organizationPayout.update.mock.calls;
    for (const [arg] of updateCalls) {
      expect(arg.data.status).toBeUndefined();
    }
  });

  it("ENABLE_LIVE_PAYOUTS=true + definitive 4xx (validation) → status=FAILED, failureReason+failedAt populated, earnings released to READY", async () => {
    process.env.ENABLE_LIVE_PAYOUTS = "true";
    setupHappyClaim();
    setupVerifiedAccount();
    // A real 400: classification is by `httpStatus`, never by message prose,
    // so the test states the status the gateway would actually return.
    const createPayout = vi
      .fn()
      .mockRejectedValue(
        new RazorpayXHttpError(
          "RazorpayX API error: Invalid fund_account_id",
          "BAD_REQUEST_ERROR",
          400,
        ),
      );
    setupGatewayService({ createPayout });

    // After the 4xx, the helper opens a tx and conditionally rolls
    // PROCESSING → FAILED. Re-arm the spies for that second pass:
    //   - first updateMany was the PENDING → PROCESSING claim
    //   - second updateMany is the PROCESSING → FAILED roll
    //   - third updateMany is the earnings release (PAID → READY)
    // We keep the same spies; assert via call args afterwards.
    mockedPrisma.organizationPayout.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim PENDING → PROCESSING
      .mockResolvedValueOnce({ count: 1 }); // claim PROCESSING → FAILED
    mockedPrisma.organizationEarnings.updateMany.mockResolvedValue({
      count: 3,
    });
    mockedPrisma.organizationPayout.findUniqueOrThrow
      // first call: inside processOrgPayout claim tx
      .mockResolvedValueOnce({
        id: PAYOUT_ID,
        organizationId: ORG_ID,
        amountPaise: 250000,
        currency: "INR",
        paymentGateway: "RAZORPAY",
        orgPayoutAccount: SNAPSHOT_ACCOUNT,
      })
      // second call: inside markPayoutFailedFromSubmission
      .mockResolvedValueOnce({ organizationId: ORG_ID });

    const result = await processOrgPayout(PAYOUT_ID);

    // We don't strictly care what `processOrgPayout` returns on the
    // 4xx path because the failure is recorded out-of-band; the
    // contract is "no throw, side effects observable on the row".
    expect(result.submittedToGateway).toBe(true);

    // Find the FAILED roll updateMany call.
    const updateManyCalls =
      mockedPrisma.organizationPayout.updateMany.mock.calls;
    const failedRoll = updateManyCalls.find(
      ([arg]) => arg.data?.status === "FAILED",
    );
    expect(failedRoll).toBeDefined();
    expect(failedRoll![0]).toEqual(
      expect.objectContaining({
        where: {
          id: PAYOUT_ID,
          status: "PROCESSING",
          needsReconciliationAt: null,
        },
        data: expect.objectContaining({
          status: "FAILED",
          failureReason: expect.stringContaining("Invalid fund_account_id"),
          failedAt: expect.any(Date),
        }),
      }),
    );

    // #993 — a PROCESSING→FAILED submission never reached PAID: batch creation
    // staged the earnings READY→BATCHED, so the failure release is BATCHED→READY
    // (orgPayoutId nulled), not PAID→READY.
    expect(mockedPrisma.organizationEarnings.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgPayoutId: PAYOUT_ID, status: "BATCHED" },
        data: {
          status: "READY",
          orgPayoutId: null,
          releasedFromPayoutId: PAYOUT_ID,
        },
      }),
    );
  });

  it("a debit account at the send other than the one the claim recorded holds the payout: nothing dated, sent or released", async () => {
    process.env.ENABLE_LIVE_PAYOUTS = "true";
    setupHappyClaim();
    setupVerifiedAccount();
    mockedPrisma.organizationPayout.findUnique.mockResolvedValue({
      ...(await mockedPrisma.organizationPayout.findUnique()),
      debitAccountHash: "fingerprint-of-another-account",
    });
    const createPayout = vi.fn();
    setupGatewayService({ createPayout });

    const result = await processOrgPayout(PAYOUT_ID);

    expect(result).toEqual({
      status: "PROCESSING",
      submittedToGateway: false,
      claimed: true,
      heldAtSend: expect.stringContaining("PAYOUT_DEBIT_ACCOUNT_CHANGED"),
    });
    expect(createPayout).not.toHaveBeenCalled();
    const writes = mockedPrisma.organizationPayout.updateMany.mock.calls.map(
      ([arg]) => arg.data,
    );
    expect(writes).not.toContainEqual(
      expect.objectContaining({ tdsDeductedAt: expect.any(Date) }),
    );
    expect(writes).not.toContainEqual(
      expect.objectContaining({ status: "FAILED" }),
    );
  });

  // #1846 N1 — the regression guard. Before the fix this row was released
  // because the message happened to contain "invalid".
  it.each([
    ["a 5xx whose description contains the word invalid", 502],
    ["a 429 throttle", 429],
    ["a 409 conflict", 409],
    ["a 408 timeout", 408],
  ])(
    "ENABLE_LIVE_PAYOUTS=true + %s → earnings are NOT released (no double payment)",
    async (_label, httpStatus) => {
      process.env.ENABLE_LIVE_PAYOUTS = "true";
      setupHappyClaim();
      setupVerifiedAccount();
      const createPayout = vi
        .fn()
        .mockRejectedValue(
          new RazorpayXHttpError(
            "RazorpayX API error (HTTP 502): invalid_request",
            "GATEWAY_ERROR",
            httpStatus,
          ),
        );
      setupGatewayService({ createPayout });

      mockedPrisma.organizationPayout.updateMany.mockResolvedValue({
        count: 1,
      }); // the PENDING → PROCESSING claim still wins
      mockedPrisma.organizationEarnings.updateMany.mockClear();

      // The transient path deliberately re-throws so the cron owns the retry.
      await expect(processOrgPayout(PAYOUT_ID)).rejects.toThrow();

      // The load-bearing assertion: a submission whose outcome is unknown
      // must leave the earnings BATCHED under the SAME payout row, so the
      // cron re-submits under the SAME idempotency key. Releasing them here
      // is what let RazorpayX pay the org twice.
      expect(
        mockedPrisma.organizationEarnings.updateMany,
      ).not.toHaveBeenCalled();
      const payoutRolls =
        mockedPrisma.organizationPayout.updateMany.mock.calls.filter(
          ([arg]) => arg.data?.status === "FAILED",
        );
      expect(payoutRolls).toHaveLength(0);
    },
  );

  it("idempotency — second processOrgPayout against PROCESSING row is a no-op AND does not call gateway", async () => {
    process.env.ENABLE_LIVE_PAYOUTS = "true";

    // Claim returns 0: row is no longer PENDING (already PROCESSING).
    mockedPrisma.organizationPayout.updateMany.mockResolvedValue({ count: 0 });
    mockedPrisma.organizationPayout.findUnique.mockResolvedValue({
      status: "PROCESSING",
    });
    const createPayout = vi.fn();
    setupGatewayService({ createPayout });

    const result = await processOrgPayout(PAYOUT_ID);

    expect(result).toEqual({
      status: "PROCESSING",
      submittedToGateway: false,
      claimed: false,
    });
    expect(createPayout).not.toHaveBeenCalled();
    // The factory should also not be touched on the no-op path —
    // confirms we early-returned BEFORE the submission helper.
    expect(mockedGetService).not.toHaveBeenCalled();
  });

  it("#1851 — the payout run scans and claims APPROVED org payouts only, never PENDING", async () => {
    process.env.ENABLE_LIVE_PAYOUTS = "true";
    // First scan is the payable set; the second is the stale-PROCESSING redrive.
    mockedPrisma.organizationPayout.findMany
      .mockResolvedValueOnce([{ id: PAYOUT_ID }])
      .mockResolvedValueOnce([]);
    setupHappyClaim();
    // The row is APPROVED: the claim lands only if its WHERE admits APPROVED; the deduction date is then written on the PROCESSING row before the send.
    mockedPrisma.organizationPayout.updateMany.mockImplementation(
      async function (args: { where: { status?: string | { in: string[] } } }) {
        return {
          count:
            args.where.status === "PROCESSING" ||
            (typeof args.where.status === "object" &&
              args.where.status.in.includes("APPROVED"))
              ? 1
              : 0,
        };
      },
    );
    setupVerifiedAccount();
    const createPayout = vi
      .fn()
      .mockResolvedValue({ id: RAZORPAY_PAYOUT_ID, status: "queued" });
    setupGatewayService({ createPayout });

    const run = await processPendingOrgPayouts();

    // #1851 owner decision — tightens #1846 SM-B12: approval comes first.
    const payable = { in: ["APPROVED"] };
    expect(
      mockedPrisma.organizationPayout.findMany.mock.calls[0][0].where,
    ).toEqual({
      status: payable,
      platformHeldAt: null,
    });
    expect(mockedPrisma.organizationPayout.updateMany).toHaveBeenCalledWith({
      where: { id: PAYOUT_ID, status: payable, platformHeldAt: null },
      data: { status: "PROCESSING" },
    });
    expect(mockedPrisma.organizationPayout.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { tdsDeductedAt: expect.any(Date) } }),
    );
    expect(run.advanced).toBe(1);
    expect(createPayout).toHaveBeenCalledTimes(1);
  });
});
