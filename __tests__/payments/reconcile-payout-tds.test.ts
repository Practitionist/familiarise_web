/**
 * @jest-environment node
 */

/**
 * PM-15 sibling (reconcile-payout-status delegation) — the payout
 * reconciliation cron must record a gateway-confirmed payout through the
 * canonical handlePayoutWebhook, NOT a bare inline `status=COMPLETED` +
 * `earnings PAID` flip. The old inline path skipped TDS recording, the payout
 * ledger postings (revenue/payable counters), and the UTR.
 *
 * Mirrors stuck-payouts-tds-reconcile.test.ts: we mock handlePayoutWebhook (the
 * same boundary every webhook test uses — the index drags in the Stream ESM
 * graph Jest can't transform) and assert the reconciler DELEGATES with the
 * mapped status + UTR and never performs the bare flip. The money recording
 * inside handlePayoutWebhook (TDS + ledger) is pinned separately in
 * stuck-payouts-money-handler.test.ts, which drives the REAL handler.
 */

const handlePayoutWebhook = jest.fn().mockResolvedValue(undefined);

jest.mock("../../lib/cron/with-cron-lock", () => ({
  __esModule: true,
  withCronLock: (
    _name: string,
    _opts: unknown,
    fn: (lease: { signal: AbortSignal }) => unknown,
  ) => fn({ signal: new AbortController().signal }),
  LONG_JOB_TTL_MS: 1000,
  CronLockHeldError: class extends Error {},
  CronLockUnavailableError: class extends Error {},
}));

jest.mock("../../lib/payments/payouts", () => ({
  __esModule: true,
  handlePayoutWebhook: (...a: unknown[]) => handlePayoutWebhook(...a),
}));

// A held payout is reported once per run through the run failure reporter.
const reportSentryError = jest.fn();
jest.mock("../../lib/observability/report", () => ({
  __esModule: true,
  reportSentryMessage: jest.fn(),
  reportSentryError: (...a: unknown[]) => reportSentryError(...a),
}));

type Row = Record<string, unknown>;

const STALE_PAYOUT: Row = {
  id: "po_stale_1",
  consultantProfileId: "cprof_1",
  provider: "RAZORPAY",
  providerPayoutId: "pout_live_1",
  amount: 100000,
  currency: "INR",
  status: "PROCESSING",
  updatedAt: new Date(0),
  consultantProfile: { user: { name: "Asha", email: "asha@x.com" } },
};

let payoutRow: Row;

// The stub is built inside the hoisted jest.mock factory (which runs before any
// `const` below is initialised) and read back through jest.requireMock after
// the imports, so no `var` hoisting trick is needed.
type PrismaStub = {
  consultantPayout: { findMany: jest.Mock; update: jest.Mock };
  consultantEarnings: { updateMany: jest.Mock };
  organizationPayout: { findMany: jest.Mock };
  $disconnect: jest.Mock;
  $executeRaw: jest.Mock;
};

jest.mock("../../lib/prisma", () => {
  const prismaStub: PrismaStub = {
    consultantPayout: {
      // The row is stale and not completed: only the stale cohort's read finds it.
      findMany: jest.fn(async (args?: { where?: { status?: unknown } }) =>
        args?.where?.status === "COMPLETED" ? [] : [payoutRow],
      ),
      update: jest.fn(async ({ data }: { data: Row }) => {
        Object.assign(payoutRow, data);
        return payoutRow;
      }),
    },
    consultantEarnings: {
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    organizationPayout: { findMany: jest.fn(async () => []) },
    $disconnect: jest.fn(async () => {}),
    $executeRaw: jest.fn(async () => 0),
  };
  return { __esModule: true, default: prismaStub };
});

import { reconcilePayoutStatus } from "../../scripts/payouts/reconcile-payout-status";

const prismaStub = (
  jest.requireMock("../../lib/prisma") as { default: PrismaStub }
).default;

beforeEach(() => {
  jest.clearAllMocks();
  process.env.RAZORPAY_KEY_ID = "k";
  process.env.RAZORPAY_SECRET = "s";
  process.env.RAZORPAYX_ACCOUNT_NUMBER = "acc";
  // Sent under the debit account configured now.
  payoutRow = {
    ...STALE_PAYOUT,
    debitAccountHash: jest
      .requireActual("../../lib/payments/payouts/razorpay-payouts")
      .debitAccountFingerprint(),
  };
  (global as unknown as { fetch: jest.Mock }).fetch = jest
    .fn()
    .mockResolvedValue({
      ok: true,
      json: async () => ({ status: "processed", utr: "UTR1234567890" }),
    });
});

describe("PM-15 — payout reconcile delegates to handlePayoutWebhook", () => {
  it("processed payout → delegates COMPLETED + UTR to handlePayoutWebhook, not a bare status flip", async () => {
    const result = await reconcilePayoutStatus();

    expect(result.reconciledCount).toBe(1);
    expect(result.completedCount).toBe(1);

    // Delegated to the canonical engine with the mapped status, gateway id, and
    // the bank UTR (so TDS + ledger post and the UTR is persisted — none of
    // which the old inline flip did).
    expect(handlePayoutWebhook).toHaveBeenCalledTimes(1);
    expect(handlePayoutWebhook).toHaveBeenCalledWith(
      "RAZORPAY",
      "pout_live_1",
      "COMPLETED",
      undefined,
      "UTR1234567890",
    );

    // The OLD inline money flip must be gone: no direct COMPLETED status write
    // and no direct earnings→PAID write on the reconciler.
    const directCompletedFlip =
      prismaStub.consultantPayout.update.mock.calls.some(
        ([arg]: [{ data?: Row }]) => arg?.data?.status === "COMPLETED",
      );
    expect(directCompletedFlip).toBe(false);
    const directEarningsPaid =
      prismaStub.consultantEarnings.updateMany.mock.calls.some(
        ([arg]: [{ data?: Row }]) => arg?.data?.status === "PAID",
      );
    expect(directEarningsPaid).toBe(false);
  });

  it("reversed payout → delegates FAILED with the net-zero failure reason", async () => {
    (global as unknown as { fetch: jest.Mock }).fetch = jest
      .fn()
      .mockResolvedValue({
        ok: true,
        json: async () => ({ status: "reversed", failure_reason: "bounced" }),
      });

    await reconcilePayoutStatus();

    // Razorpay `reversed` (pre-completion) maps to FAILED; the reconciler
    // delegates the unlink + TDS-reversal to the canonical handler with the
    // net-zero round-trip note rather than leaving earnings linked.
    expect(handlePayoutWebhook).toHaveBeenCalledTimes(1);
    const [provider, id, status, reason] = handlePayoutWebhook.mock.calls[0];
    expect(provider).toBe("RAZORPAY");
    expect(id).toBe("pout_live_1");
    expect(status).toBe("FAILED");
    expect(reason).toContain("net-zero round trip");
    expect(reason).toContain("bounced");
    // #873 — a reversed payout has no settlement UTR; the 5th arg must be undefined.
    const [, , , , utr] = handlePayoutWebhook.mock.calls[0];
    expect(utr).toBeUndefined();
  });

  // #1407 — RazorpayX `failed` (the bank refused a queued payout) had no arm
  // here while Stripe's did, so the payout fell through as an unknown status
  // and was skipped — which is the exact cohort this sweep exists for.
  it("gateway `failed` → delegates FAILED, not skipped as an unknown status", async () => {
    (global as unknown as { fetch: jest.Mock }).fetch = jest
      .fn()
      .mockResolvedValue({
        ok: true,
        json: async () => ({
          status: "failed",
          failure_reason: "account closed",
        }),
      });

    const result = await reconcilePayoutStatus();

    expect(handlePayoutWebhook).toHaveBeenCalledTimes(1);
    const [provider, id, status, reason, utr] =
      handlePayoutWebhook.mock.calls[0];
    expect(provider).toBe("RAZORPAY");
    expect(id).toBe("pout_live_1");
    expect(status).toBe("FAILED");
    // A plain `failed` is not the pre-completion reversal, so it carries the
    // gateway's own reason without the net-zero note.
    expect(reason).toBe("account closed");
    expect(reason).not.toContain("net-zero");
    expect(utr).toBeUndefined();
    expect(result.failedCount).toBe(1);
    expect(result.skippedCount).toBe(0);
  });

  it("still-processing payout → no delegation (status unchanged)", async () => {
    (global as unknown as { fetch: jest.Mock }).fetch = jest
      .fn()
      .mockResolvedValue({
        ok: true,
        json: async () => ({ status: "processing" }),
      });

    await reconcilePayoutStatus();

    expect(handlePayoutWebhook).not.toHaveBeenCalled();
  });
});

// Invariant: an id the gateway does not know is doubt, not proof that no money
// moved. The row stays PROCESSING with its earnings linked and the run reports
// it once, naming the payout; a read error is a run error, as before.
describe("a status read never fails a payout", () => {
  it("an unknown id holds the row and reports it once per run", async () => {
    (global as unknown as { fetch: jest.Mock }).fetch = jest
      .fn()
      .mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({
          error: {
            code: "BAD_REQUEST_ERROR",
            description: "The id provided does not exist",
          },
        }),
      });

    const first = await reconcilePayoutStatus();

    expect(handlePayoutWebhook).not.toHaveBeenCalled();
    expect(prismaStub.consultantEarnings.updateMany).not.toHaveBeenCalled();
    expect(payoutRow.status).toBe("PROCESSING");
    expect(first.held).toEqual(["po_stale_1"]);
    expect(reportSentryError).toHaveBeenCalledTimes(1);
    expect(reportSentryError.mock.calls[0][1]).toMatchObject({
      level: "error",
      extra: {
        count: 1,
        sample: [expect.objectContaining({ payoutId: "po_stale_1" })],
      },
    });

    // Still PROCESSING, so the next run reads it again and reports it again.
    const second = await reconcilePayoutStatus();
    expect(handlePayoutWebhook).not.toHaveBeenCalled();
    expect(second.held).toEqual(["po_stale_1"]);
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
    (global as unknown as { fetch: jest.Mock }).fetch = jest
      .fn()
      .mockResolvedValue({ ok: false, status, json: async () => body });

    const result = await reconcilePayoutStatus();

    expect(handlePayoutWebhook).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.held).toEqual([]);
  });
});
