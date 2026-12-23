/**
 * @vitest-environment node
 *
 * Payout safety pins: one consultant's mint failure leaves the batch running,
 * a gateway completion of a locally FAILED payout re-attaches or claws back,
 * a reversed payout voids the clawbacks raised on it, a changed default
 * account cools off, and live RazorpayX calls leave only through the proxy.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
type Row = Record<string, unknown>;

const runTx = vi.hoisted(() => vi.fn());
const db = await vi.hoisted(async () => {
  const { OPEN_CONTROLS_ROW } =
    await import("../fixtures/payout-controls-open");
  return {
    platformPayoutConfig: { findUnique: async () => OPEN_CONTROLS_ROW },
    expertProfile: { findUnique: async () => ({ payoutsPausedAt: null }) },
    expertEarnings: {
      groupBy: vi.fn(),
      updateMany: vi.fn(),
      findMany: vi.fn(),
    },
    expertPayout: {
      findFirst: vi.fn(),
      updateMany: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      aggregate: vi.fn(async function () {
        return { _sum: { amountPaise: 0 } };
      }),
      update: vi.fn(async function () {
        return {};
      }),
    },
    payoutAccount: { findFirst: vi.fn() },
    ledgerTransaction: { findMany: vi.fn(async () => [] as Row[]) },
    ledgerEntry: { findMany: vi.fn(async () => [] as Row[]) },
    $transaction: runTx,
  };
});
runTx.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(db));
vi.mock("../../lib/payments/payouts/payout-controls", async () =>
  (
    await vi.importActual<typeof import("../fixtures/payout-locks-open.vt")>(
      "../fixtures/payout-locks-open.vt",
    )
  ).payoutLocksOpen(),
);
vi.mock("@/lib/payments/payouts/clawback-notifications", () => ({
  stageClawbackNotice: vi.fn(),
  stageRaisedClawback: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return db;
  },
}));
vi.mock("../../lib/redis", () => ({
  acquireLock: vi.fn(async () => "tok"),
  releaseLock: vi.fn(async () => undefined),
  isMockRedis: () => false,
  checkRedisHealth: async () => true,
}));
const postLedgerTxn = vi.hoisted(() =>
  vi.fn(async function (_db: unknown, _input: Row) {
    return {
      transactionId: "t",
      created: true,
    };
  }),
);
vi.mock("../../lib/payments/ledger/post", () => ({
  postLedgerTxn: (db: unknown, input: Row) => postLedgerTxn(db, input),
  ledgerAccountId: () => "acct",
  ledgerBalancePaise: (...a: unknown[]) => ledgerBalancePaise(...a),
}));
const ledgerBalancePaise = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => 0),
);
const postConsultantPayoutClawback = vi.hoisted(() =>
  vi.fn(async (_tx: unknown, _i: Row) => {}),
);
vi.mock("../../lib/payments/operations/reversal-engine", () => ({
  postConsultantPayoutClawback: (tx: unknown, i: Row) =>
    postConsultantPayoutClawback(tx, i),
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemEvent: vi.fn(),
  recordSystemEventSafe: vi.fn(),
}));
const reportSentryMessage = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: (...a: unknown[]) => reportSentryMessage(...a),
}));
vi.mock("../../lib/novu/service", () => ({
  notifyPayoutFailed: vi.fn(),
  notifyPayoutProcessed: vi.fn(),
}));
const proxyAgents: string[] = vi.hoisted(() => []);
const undiciFetch = vi.hoisted(() =>
  vi.fn(async function (_url: string, _init: Row) {
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ id: "pout_1", status: "processed" }),
    };
  }),
);
vi.mock(
  "undici",
  () => ({
    ProxyAgent: class {
      constructor(url: string) {
        proxyAgents.push(url);
      }
    },
    fetch: (url: string, init: Row) => undiciFetch(url, init),
  }),
  { virtual: true },
);

import { OPEN_CONTROLS_ROW } from "../fixtures/payout-controls-open";
import {
  createPayoutBatch,
  handlePayoutWebhook,
} from "../../lib/payments/payouts/payout-service";
import { voidClawbacksRaisedOnPayout } from "../../lib/payments/payouts/clawback-recovery";
import { payoutEligibilityReason } from "../../lib/payments/payouts/payout-requirements";
import { RazorpayPayoutsService } from "../../lib/payments/payouts/razorpay-payouts";
import { NextRequest } from "next/server";
import { isSameOriginJsonRequest } from "../../lib/api/same-origin";

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

it("FIN-18: a consultant whose mint throws is reported once and the batch moves on", async () => {
  db.expertEarnings.groupBy.mockResolvedValue([
    { expertProfileId: "cp_a" },
    { expertProfileId: "cp_b" },
  ]);
  db.payoutAccount.findFirst
    .mockRejectedValueOnce(new Error("boom"))
    .mockResolvedValueOnce(null);

  const run = await createPayoutBatch();

  expect(db.payoutAccount.findFirst).toHaveBeenCalledTimes(2);
  expect(run).toMatchObject({ minted: 0, failed: 1 });
  expect(reportSentryMessage).toHaveBeenCalledTimes(1);
  expect(reportSentryMessage.mock.calls[0][0]).toBe(
    "payout-batch-mint-failures",
  );
});

describe("FIN-17: payout.processed after the payout was failed locally", () => {
  const failed = {
    id: "po_1",
    expertProfileId: "cp_1",
    amountPaise: 100_000,
    currency: "INR",
    method: "BANK_TRANSFER",
    status: "FAILED",
    tdsAmountPaise: 0,
    tdsCreditPaise: 0,
    tdsRateAppliedBps: null,
    earnings: [],
  };
  const earning = (id: string, share: number) => ({
    id,
    expertSharePaise: share,
    refundedSharePaise: 0,
  });

  function arrange(stillAttached: Row[]) {
    db.expertPayout.findFirst.mockResolvedValue(failed);
    db.expertPayout.updateMany.mockImplementation(async function ({
      where,
    }: {
      where: { status: unknown };
    }) {
      return {
        count: where.status === "FAILED" ? 1 : 0,
      };
    });
    db.expertEarnings.updateMany.mockResolvedValue({
      count: stillAttached.length,
    });
    db.expertPayout.findUniqueOrThrow.mockResolvedValue({
      ...failed,
      status: "COMPLETED",
      earnings: stillAttached,
    });
    db.expertEarnings.findMany.mockResolvedValue(stillAttached);
  }

  it("re-attaches the earnings still READY and claws back nothing", async () => {
    arrange([earning("e1", 60_000), earning("e2", 40_000)]);

    await handlePayoutWebhook("RAZORPAY", "pout_1", "COMPLETED");

    expect(db.expertEarnings.updateMany).toHaveBeenCalledWith({
      where: { releasedFromPayoutId: "po_1", status: "READY", payoutId: null },
      data: { payoutId: "po_1", status: "BATCHED" },
    });
    expect(postConsultantPayoutClawback).not.toHaveBeenCalled();
    expect(postLedgerTxn).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ idempotencyKey: "payout:po_1" }),
    );
  });

  it("raises a clawback receivable for the earnings already re-batched elsewhere", async () => {
    arrange([earning("e1", 60_000)]);

    await handlePayoutWebhook("RAZORPAY", "pout_1", "COMPLETED");

    expect(postConsultantPayoutClawback).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        consultantPayoutId: "po_1",
        amountPaise: 40_000,
      }),
    );
    expect(reportSentryMessage).toHaveBeenCalledWith(
      "PAYOUT_COMPLETED_AFTER_LOCAL_FAILED",
      expect.objectContaining({
        extra: expect.objectContaining({ clawbackPaise: 40_000 }),
      }),
    );
  });
});

describe("FIN-26: a reversed payout voids only the unrecovered part of its clawbacks", () => {
  const account = (kind: string) => ({
    kind,
    organizationId: null,
    expertProfileId: "cp_1",
  });
  const raised = {
    id: "tx_claw",
    idempotencyKey: "clawback:rf_1:po_0",
    kind: "PAYOUT",
    entries: [
      {
        direction: "DEBIT",
        amountPaise: 40_000,
        account: account("EXPERT_RECEIVABLE"),
      },
      {
        direction: "CREDIT",
        amountPaise: 40_000,
        account: account("EXPERT_PAYABLE"),
      },
    ],
  };
  const reverse = (receivablePaise: number) => {
    db.ledgerTransaction.findMany.mockResolvedValueOnce([raised]);
    ledgerBalancePaise.mockResolvedValueOnce(receivablePaise);
    db.ledgerEntry.findMany.mockResolvedValueOnce([
      { transactionId: "tx_claw", amountPaise: 40_000 },
    ]);
    return voidClawbacksRaisedOnPayout(db as never, {
      payoutId: "po_0",
      expertProfileId: "cp_1",
    });
  };

  it("voids a clawback nothing has recovered yet, mirrored", async () => {
    await expect(reverse(40_000)).resolves.toEqual({
      voidedPaise: 40_000,
      alreadyRecoveredPaise: 0,
    });
    expect(db.ledgerTransaction.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          payoutId: "po_0",
          idempotencyKey: { startsWith: "clawback:" },
        },
      }),
    );
    expect(postLedgerTxn).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        idempotencyKey: "clawback-void:clawback:rf_1:po_0",
        postings: [
          expect.objectContaining({ direction: "CREDIT", amountPaise: 40_000 }),
          expect.objectContaining({ direction: "DEBIT", amountPaise: 40_000 }),
        ],
      }),
    );
  });

  it("raise, recover on a later payout, then reverse: nothing is voided twice", async () => {
    await expect(reverse(0)).resolves.toEqual({
      voidedPaise: 0,
      alreadyRecoveredPaise: 40_000,
    });
    expect(postLedgerTxn).not.toHaveBeenCalled();
  });

  it("voids only the remainder of a partly recovered clawback", async () => {
    await expect(reverse(15_000)).resolves.toEqual({
      voidedPaise: 15_000,
      alreadyRecoveredPaise: 25_000,
    });
    expect(postLedgerTxn).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        postings: [
          expect.objectContaining({ amountPaise: 15_000 }),
          expect.objectContaining({ amountPaise: 15_000 }),
        ],
      }),
    );
  });
});

it("F4: a frozen or cooling-off default account is not payable", () => {
  const gate = {
    livePayoutsEnabled: true,
    isIndianResident: true,
    readyAmount: 100_000,
    minimumAmount: 50_000,
    now: new Date("2026-10-20T00:00:00Z"),
  };
  expect(
    payoutEligibilityReason({
      ...gate,
      defaultAccount: {
        isVerified: true,
        nameCheck: "MATCHED",
        payoutsAllowedFromAt: new Date("2026-10-21T00:00:00Z"),
      },
    }),
  ).toBe("PAYOUT_ACCOUNT_COOLING_OFF");
  expect(
    payoutEligibilityReason({
      ...gate,
      defaultAccount: {
        isVerified: true,
        nameCheck: "MATCHED",
        payoutsFrozenAt: gate.now,
      },
    }),
  ).toBe("PAYOUT_ACCOUNT_FROZEN");
});

describe("F1: RazorpayX static egress", () => {
  const live = () =>
    new RazorpayPayoutsService({
      keyId: "rzp_live_x",
      keySecret: "s",
      accountNumber: "acc",
    });
  afterEach(() => {
    delete process.env.RAZORPAYX_EGRESS_PROXY_URL;
  });

  it("refuses a live-key call without the proxy, before any request leaves", async () => {
    const globalFetch = vi.spyOn(global, "fetch");
    await expect(live().fetchPayout("pout_1")).rejects.toMatchObject({
      code: "RAZORPAYX_EGRESS_NOT_CONFIGURED",
    });
    expect(globalFetch).not.toHaveBeenCalled();
    expect(undiciFetch).not.toHaveBeenCalled();
  });

  it("sends through one per-process ProxyAgent when the proxy is set", async () => {
    process.env.RAZORPAYX_EGRESS_PROXY_URL = "http://proxy.test:3128";
    await live().fetchPayout("pout_1");
    await live().fetchPayout("pout_2");

    expect(proxyAgents).toEqual(["http://proxy.test:3128"]);
    expect(undiciFetch).toHaveBeenCalledTimes(2);
    expect(undiciFetch.mock.calls[0][1]).toHaveProperty("dispatcher");
  });
});

describe("F4: the freeze POST accepts only this site's own origins", () => {
  const send = (origin: string | null, host = "familiarisenow.com") =>
    isSameOriginJsonRequest(
      new NextRequest(
        "https://6ad0f1--familiarise.netlify.app/api/consultant/payout-accounts/freeze",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host,
            ...(origin ? { origin } : {}),
          },
          body: "{}",
        },
      ),
    );
  beforeEach(() => {
    process.env.BETTER_AUTH_TRUSTED_ORIGINS =
      "https://familiarisenow.com, https://www.familiarisenow.com";
  });
  afterEach(() => {
    delete process.env.BETTER_AUTH_TRUSTED_ORIGINS;
  });

  it("accepts the production origin even when the request reached the deploy-id host", () => {
    expect(
      send("https://familiarisenow.com", "6ad0f1--familiarise.netlify.app"),
    ).toBe(true);
  });

  it("accepts a preview alias the request itself reached", () => {
    const alias = "deploy-preview-2239--familiarise.netlify.app";
    expect(send(`https://${alias}`, alias)).toBe(true);
  });

  it("refuses a foreign origin", () => {
    expect(send("https://evil.example")).toBe(false);
  });

  it("refuses a request without an Origin header", () => {
    expect(send(null)).toBe(false);
  });
});
