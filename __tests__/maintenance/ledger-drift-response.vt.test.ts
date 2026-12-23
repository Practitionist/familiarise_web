/**
 * @vitest-environment node
 */

/**
 * The ledger audit's drift response: every drift run records an event and
 * pages once, and a drifting wallet has its spend frozen and pages fatal once.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const captureException = vi.hoisted(() => vi.fn());
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
vi.mock("@sentry/nextjs", () => ({
  captureException: (...a: unknown[]) => captureException(...a),
}));
const recordSystemEvent = vi.hoisted(() =>
  vi.fn(async (_e: unknown) => undefined),
);
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemEvent: (e: unknown) => recordSystemEvent(e),
}));
const reportStandingFinding = vi.hoisted(() =>
  vi.fn(async (_a: unknown, report: () => void) => {
    report();
    return true;
  }),
);
vi.mock("../../lib/observability/standing-finding", () => ({
  reportStandingFinding: (a: unknown, r: () => void) =>
    reportStandingFinding(a, r),
}));
// The real freeze helper runs; a freeze is one WALLET_FREEZE SystemEvent insert.
const createFreezeEvent = vi.hoisted(() =>
  vi.fn(async function (_a: unknown) {
    return {};
  }),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    systemEvent: {
      findFirst: async () => null,
      create: (a: unknown) => createFreezeEvent(a),
    },
  },
}));

import {
  reportWalletDriftFreeze,
  respondToLedgerDrift,
} from "../../scripts/reconcile/ledger-drift-response";
import type { ReconcileReport } from "../../scripts/reconcile/reconcile-ledgers";

const report = await vi.hoisted(async () => {
  const { ReconcileReport } =
    await import("../../scripts/reconcile/reconcile-ledgers");
  return (findings: ReconcileReport["findings"]): ReconcileReport => ({
    id: "rep_1",
    runAt: new Date("2026-10-20T03:55:00Z"),
    scope: "full",
    isBalanced: false,
    durationMs: 1,
    summary: {
      orgsChecked: 0,
      accountsChecked: 0,
      assignmentsChecked: 0,
      subscriptionsChecked: 0,
      paymentsChecked: 0,
      payoutsChecked: 0,
      earningsPaymentsWithoutBookingTxn: 0,
      discrepanciesCount: findings.length,
      baselinedCount: 0,
      unbaselinedCount: findings.length,
      baselineExpiredCount: 0,
      baselineProblems: [],
    },
    findings,
  });
});

const walletDrift: ReconcileReport["findings"][number] = {
  kind: "WALLET_BALANCE_DRIFT",
  billingAccountId: "ba_1",
  organizationId: "org_1",
  expectedPaise: 100,
  actualPaise: 90,
  deltaPaise: -10,
};
const seatDrift: ReconcileReport["findings"][number] = {
  kind: "ACTIVE_SEAT_COUNT_DRIFT",
  billingSubscriptionId: "sub_1",
  expectedPaise: 0,
  actualPaise: 0,
  deltaPaise: 0,
};

beforeEach(() => vi.clearAllMocks());

describe("respondToLedgerDrift", () => {
  it("records an event and pages once without freezing", async () => {
    await respondToLedgerDrift(report([walletDrift, seatDrift]));

    expect(recordSystemEvent).toHaveBeenCalledTimes(1);
    expect(createFreezeEvent).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledTimes(1);
  });
});

describe("reportWalletDriftFreeze", () => {
  it("pages fatal once, keyed by the drifting billing accounts so a new report does not re-page", async () => {
    await reportWalletDriftFreeze(
      "rep_1",
      [walletDrift, seatDrift],
      [
        {
          billingAccountId: "ba_1",
          organizationId: "org_1",
          deltaPaise: -10,
          newlyFrozen: true,
        },
      ],
    );

    expect(createFreezeEvent).not.toHaveBeenCalled();
    expect(reportStandingFinding).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "reconcile-ledgers:wallet-drift",
        ids: ["ba_1"],
      }),
      expect.any(Function),
    );
    const levels = captureException.mock.calls.map((c) => c[1]?.level);
    expect(levels).toEqual(["fatal"]);
  });

  it("still pages when every freeze failed", async () => {
    await reportWalletDriftFreeze("rep_1", [walletDrift], []);
    expect(captureException.mock.calls.at(-1)?.[1]?.level).toBe("fatal");
  });

  it("includes partial freeze evidence in one alert", async () => {
    const second = { ...walletDrift, billingAccountId: "ba_2" };

    await reportWalletDriftFreeze(
      "rep_1",
      [walletDrift, second],
      [
        {
          billingAccountId: "ba_2",
          organizationId: "org_1",
          deltaPaise: -10,
          newlyFrozen: true,
        },
      ],
    );
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException.mock.calls[0]?.[1]?.contexts.wallet).toMatchObject({
      driftingWallets: 2,
      frozenWallets: 1,
    });
  });

  it("does not freeze or page for non-wallet drift", async () => {
    await reportWalletDriftFreeze(
      "rep_1",
      [
        {
          kind: "SPLIT_SUM_MISMATCH",
          paymentId: "p1",
          expectedPaise: 1,
          actualPaise: 2,
          deltaPaise: 1,
        },
      ],
      [],
    );

    expect(createFreezeEvent).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });
});
