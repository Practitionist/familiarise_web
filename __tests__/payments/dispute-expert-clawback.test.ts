/**
 * @vitest-environment node
 */

/**
 * The automatic expert clawback for a LOST dispute on a PAID earning, wired
 * into `handleDisputeUpdated` (app/api/webhooks/utils.ts).
 *
 * What this pins:
 *
 *   1. a lost dispute on a PAID earning whose `ExpertPayout` COMPLETED
 *      drives exactly ONE `applyReversal({ kind: "EXPERT_CLAWBACK" })`;
 *   2. the clawback amount is derived from the SAME `reversalNow` integer the
 *      earnings reversal posted to `refundedSharePaise` — never a second
 *      derivation of the proration factor, so a partial dispute cannot round
 *      two ways. The GROSS→NET scale is then applied to that one integer, so
 *      the two DIVERGE exactly and only by the withheld TDS: the earnings
 *      reversal is gross (it measures earnings, not cash) while the receivable
 *      is net (it recovers what was disbursed). With no TDS they coincide by
 *      arithmetic, not by assumption; with TDS they must not.
 *   3. a second delivery of the same LOST webhook posts nothing;
 *   4. the no-PAYOUT case is untouched — a HELD earning, a PAID earning with no
 *      `payoutId`, and a PAID earning whose payout has NOT completed all reverse
 *      the earnings without ever calling the engine;
 *   5. several earnings sharing one batch payout produce ONE clawback carrying
 *      the summed amount (the per-(dispute, payout) key would otherwise collide
 *      and drop the rest).
 *
 * `applyReversal` is stubbed: the journal it writes is asserted in
 * `expert-payout-clawback.test.ts`. What matters here is routing, proration
 * parity and idempotency at the call site.
 */

import "./harness-booking-disputes-only";
import { beforeEach, describe, expect, test, vi, type Mock } from "vitest";
import type {
  DisputeStatus,
  EarningStatus,
  PayoutStatus,
} from "@prisma/client";

interface SystemErrorPayload {
  organizationId?: string | null;
  category?: string;
  summary: string;
  err?: unknown;
  context?: Record<string, unknown>;
}

const recordSystemError = vi.hoisted(() =>
  vi
    .fn<(...args: [SystemErrorPayload]) => Promise<void>>()
    .mockResolvedValue(undefined),
);
const applyReversal = vi.hoisted(() =>
  vi
    .fn<(...args: [unknown, unknown]) => Promise<unknown>>()
    .mockResolvedValue({ kind: "EXPERT_CLAWBACK", clawbackPosted: true }),
);
const recordTdsReversal = vi.hoisted(() =>
  vi
    .fn<(...args: [unknown]) => Promise<{ reversedPaise: number } | null>>()
    .mockResolvedValue(null),
);

vi.mock("../../lib/enterprise/system-events", () => {
  const recordSystemEvent = vi
    .fn<(...args: []) => Promise<void>>()
    .mockResolvedValue();
  return {
    __esModule: true,
    recordSystemError: (...a: [SystemErrorPayload]) => recordSystemError(...a),
    recordSystemEvent,
    recordSystemErrorSafe: (...a: [SystemErrorPayload]) =>
      recordSystemError(...a),
    recordSystemEventSafe: recordSystemEvent,
  };
});
const mockFreezePlan = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => null),
);
vi.mock("../../lib/booking/dispute-freeze", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/dispute-freeze")>(
    "../../lib/booking/dispute-freeze",
  )),
  freezePlanForDispute: (...a: unknown[]) => mockFreezePlan(...a),
}));

vi.mock("../../lib/payments/core/razorpay", () => ({
  __esModule: true,
  getRazorpayClient: () => ({ payments: { fetch: async () => ({}) } }),
}));
// Money the bank took beyond the sale is booked on Postgres in `gateway-receivable.db.test.ts`.
vi.mock("../../lib/payments/ledger/gateway-receivable", () => ({
  openGatewayReceivable: vi.fn(),
}));
vi.mock("../../lib/novu", () => ({
  notifyRefundProcessed: vi.fn(),
  notifyDisputeCreated: vi.fn(),
  notifyDisputeResolved: vi.fn().mockResolvedValue({ staged: null }),
}));
vi.mock("../../lib/novu/org-workflows", () => ({
  notifyOrgInvoicePaid: vi.fn(),
  notifyOrgWalletTopupConfirmed: vi.fn(),
}));
// The dispute notice emails are another suite's; here they stage nothing.
vi.mock("../../lib/email/senders/money", async () => ({
  ...(await vi.importActual<typeof import("../../lib/email/senders/money")>(
    "../../lib/email/senders/money",
  )),
  stageDisputeNoticeEmail: vi.fn(async () => []),
}));
vi.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: vi.fn().mockResolvedValue(0),
}));
vi.mock("../../lib/referrals/credit-reversal", () => ({
  voidVestedReferralRewards: vi
    .fn()
    .mockResolvedValue({ reversedPaise: 0, waiversRevoked: 0 }),
}));
vi.mock("../../lib/api/organizations/wallet", () => ({
  confirmTopUp: vi.fn(),
  walletCredit: vi.fn(),
  walletDebit: vi.fn(),
  WalletInsufficientFundsError: class extends Error {},
}));
vi.mock("../../lib/payments/payouts", () => ({
  handlePayoutWebhook: vi.fn(),
}));
vi.mock("../../lib/payments/webhooks/handlers", () => ({
  handlePaymentSuccess: vi.fn(),
  handlePaymentFailure: vi.fn(),
}));
vi.mock("../../lib/payments/operations/reversal-engine", () => ({
  applyReversal: (...a: [unknown, unknown]) => applyReversal(...a),
  // The real pure function — the clawback keys it emits are asserted below.
  expertClawbackKey: (refundId: string, payoutId: string) =>
    `clawback:${refundId}:${payoutId}`,
}));
vi.mock("../../lib/payments/tax/tds-service", () => ({
  recordTdsReversal: (...a: [unknown]) => recordTdsReversal(...a),
}));
vi.mock("../../lib/payments/operations/refund", () => ({
  applyRefundCascade: vi.fn().mockResolvedValue({}),
  mintInvoiceRefundCreditNote: vi.fn(),
  mintRefundCreditNote: vi.fn().mockResolvedValue({ creditNoteId: null }),
}));
vi.mock("../../lib/payments/billing/consumer-invoice", () => ({
  mintConsumerCreditNote: vi
    .fn()
    .mockResolvedValue({ consumerCreditNoteId: null }),
  mintConsumerInvoice: vi.fn(),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { $transaction: vi.fn() },
}));

import prisma from "../../lib/prisma";
import { handleDisputeUpdated } from "../../app/api/webhooks/utils";

const mockedTransaction = prisma.$transaction as unknown as Mock;

// --- rows -------------------------------------------------------------------

interface PaymentRow {
  id: string;
  paymentIntent: string;
  userId: string;
  amountPaise: number;
  organizationId: string | null;
  billingAccountId: string | null;
  /** No dispute row is read back through the payment here. */
  disputes: never[];
}

interface DisputeRow {
  id: string;
  disputeId: string;
  status: DisputeStatus;
  amountPaise: number;
  paymentId: string;
}

interface ExpertEarningRow {
  id: string;
  paymentId: string;
  status: EarningStatus;
  expertSharePaise: number;
  refundedSharePaise: number;
  expertProfileId: string;
  payoutId: string | null;
  /**
   * The relation the handler selects: `status` gates on "the cash actually
   * left", and `amount` + `tdsAmountPaise` give the GROSS→NET scale for the
   * clawback (W1a). Both optional in the fixture so a payout with no TDS (or a
   * partial select) still scales to exactly 1.
   */
  payout: {
    status: PayoutStatus;
    /** `ExpertPayout.amount` — the GROSS. Named to match the handler's select. */
    amountPaise?: number;
    tdsAmountPaise?: number;
  } | null;
}

const store: {
  payments: Map<string, PaymentRow>;
  disputes: DisputeRow[];
  expertEarnings: ExpertEarningRow[];
  /** Org-rail (WALLET / INVOICE_ACCRUAL / LICENSE) legs on the payment. */
  orgRailLegs: number;
} = {
  payments: new Map(),
  disputes: [],
  expertEarnings: [],
  orgRailLegs: 0,
};

function makeTxStub() {
  return {
    // The lock of a seat behind the payment; this one has none.
    $queryRaw: async () => [],
    // No Refunds-list item is raised yet; the writer itself is mocked above.
    systemEvent: { findFirst: async () => null },
    // No unpaid invoice of the organisation has a credit note.
    organizationInvoice: { findMany: async () => [] },
    payment: {
      findFirst: async () => null,
      findUnique: async ({ where }: { where: { id?: string } }) =>
        store.payments.get(where.id ?? "") ?? null,
    },
    dispute: {
      // The payment's other settled losses: none.
      findMany: async () => [],
      findUnique: async ({ where }: { where: { disputeId: string } }) => {
        const row = store.disputes.find((d) => d.disputeId === where.disputeId);
        if (!row) return null;
        return { ...row, payment: store.payments.get(row.paymentId) ?? null };
      },
      create: async () => ({}),
      update: async ({
        where,
        data,
      }: {
        where: { disputeId: string };
        data: Partial<DisputeRow>;
      }) => {
        const row = store.disputes.find((d) => d.disputeId === where.disputeId);
        if (!row) return null;
        Object.assign(row, data);
        return row;
      },
    },
    paymentLeg: { count: async () => store.orgRailLegs },
    earningsHold: {
      findMany: async () => [],
      updateMany: async () => ({ count: 0 }),
    },
    expertEarnings: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = store.expertEarnings.find((e) => e.id === where.id);
        return row ? { ...row } : null;
      },
      // The LOST branch writes through a CAS `updateMany` (source status
      // in WHERE, `refundedSharePaise` pinned to the pre-read). This stub
      // EVALUATES that predicate and applies the write, so a landed reversal
      // reports `{count: 1}` and a lost race reports `{count: 0}` — exactly as
      // Postgres would. Returning a constant count would make the handler's
      // `expertReversalApplied` gate always false, so the clawback and the
      // ops page would be skipped on every case and the suite would assert
      // nothing about the money.
      updateMany: async ({
        where,
        data,
      }: {
        where: {
          id: string;
          status?: { in: EarningStatus[] } | EarningStatus;
          refundedSharePaise?: number;
        };
        data: Record<string, unknown>;
      }) => {
        const row = store.expertEarnings.find((e) => e.id === where.id);
        if (!row) return { count: 0 };
        const wantStatus = where.status
          ? Array.isArray((where.status as { in?: EarningStatus[] }).in)
            ? (where.status as { in: EarningStatus[] }).in
            : [where.status as EarningStatus]
          : null;
        if (wantStatus && !wantStatus.includes(row.status)) return { count: 0 };
        if (
          where.refundedSharePaise !== undefined &&
          row.refundedSharePaise !== where.refundedSharePaise
        ) {
          return { count: 0 };
        }
        Object.assign(row, data);
        return { count: 1 };
      },
      findMany: async ({
        where,
      }: {
        where: { paymentId: string; status?: { in: EarningStatus[] } };
      }) =>
        store.expertEarnings
          .filter(
            (e) =>
              e.paymentId === where.paymentId &&
              (!where.status || where.status.in.includes(e.status)),
          )
          .map((e) => ({ ...e })),
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const row = store.expertEarnings.find((e) => e.id === where.id);
        if (!row) return null;
        for (const [k, v] of Object.entries(data)) {
          const cur = (row as unknown as Record<string, unknown>)[k];
          (row as unknown as Record<string, unknown>)[k] =
            v !== null && typeof v === "object" && "increment" in (v as object)
              ? ((cur as number | null) ?? 0) +
                (v as { increment: number }).increment
              : v;
        }
        return row;
      },
    },
    expertEarningsReversal: {
      create: vi.fn(async function (..._a: unknown[]) {
        return {};
      }),
    },
    organizationEarnings: {
      updateMany: async () => ({ count: 0 }),
      findMany: async () => [],
      update: async () => null,
    },
    refund: {
      findUnique: async () => null,
      update: async () => ({}),
      create: async () => ({}),
      aggregate: async () => ({ _sum: { amountPaise: 0 } }),
      // The payment's settled refunds before a loss: none.
      findMany: async () => [],
    },
    billingAccount: { findFirst: async () => null },
    // null ⇒ applyB2cChargebackReversal bails (no booking journal to mirror).
    // That path is covered by its own suite; here it just stays quiet.
    ledgerTransaction: {
      findUnique: async () => null,
      // No refund left pay with its payee.
      findMany: async () => [],
      create: async () => ({}),
    },
    orgAuditLog: { create: async () => ({}) },
  };
}

let tx: ReturnType<typeof makeTxStub>;

function seedPayment(amountPaise: number): void {
  store.payments.set("pay_db_1", {
    id: "pay_db_1",
    paymentIntent: "order_ok",
    userId: "user_1",
    amountPaise: amountPaise,
    organizationId: null,
    billingAccountId: null,
    disputes: [],
  });
}

function seedOpenDispute(amountPaise: number): void {
  store.disputes.push({
    id: "disp_row_1",
    disputeId: "disp_1",
    status: "NEEDS_RESPONSE",
    amountPaise,
    paymentId: "pay_db_1",
  });
}

function seedEarning(
  over: Partial<ExpertEarningRow> & Pick<ExpertEarningRow, "id">,
): void {
  store.expertEarnings.push({
    paymentId: "pay_db_1",
    status: "PAID",
    expertSharePaise: 6_000,
    refundedSharePaise: 0,
    expertProfileId: "cp_1",
    payoutId: "cpay_1",
    payout: { status: "COMPLETED", amountPaise: 10_000, tdsAmountPaise: 0 },
    ...over,
  });
}

/** The single EXPERT_CLAWBACK call the handler made, if any. */
function expertClawbackCalls() {
  return applyReversal.mock.calls
    .map(
      ([, input]) =>
        input as {
          source: {
            kind: string;
            expertPayoutId: string;
            expertProfileId: string;
          };
          amountPaise: number;
          refundId: string;
        },
    )
    .filter((i) => i.source.kind === "EXPERT_CLAWBACK");
}

beforeEach(() => {
  vi.clearAllMocks();
  store.payments.clear();
  store.disputes.length = 0;
  store.expertEarnings.length = 0;
  store.orgRailLegs = 0;
  tx = makeTxStub();
  mockedTransaction.mockImplementation(
    (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  );
});

/** A loss whose gateway figure is the whole disputed amount: a figure-less loss settles nothing until its figure arrives. */
const loseWithFigure = () =>
  handleDisputeUpdated(
    "disp_1",
    "lost",
    null,
    null,
    Number(store.disputes.find((d) => d.disputeId === "disp_1")?.amountPaise),
  );

describe("LOST dispute on a PAID expert earning — the clawback", () => {
  test.each([
    ["moves into another live status", "under_review"],
    ["is redelivered in the live status it already has", "open"],
  ])(
    "an update that %s applies the freeze in its transaction",
    async (_label, status) => {
      seedPayment(10_000);
      seedOpenDispute(5_000);
      mockFreezePlan.mockClear();

      await handleDisputeUpdated("disp_1", status, null);

      expect(mockFreezePlan).toHaveBeenCalledTimes(1);
      expect(mockFreezePlan.mock.calls[0][1]).toMatchObject({
        paymentId: "pay_db_1",
        disputeRowId: "disp_row_1",
      });
    },
  );

  test("a verdict applies no freeze", async () => {
    seedPayment(10_000);
    seedOpenDispute(5_000);
    mockFreezePlan.mockClear();

    await handleDisputeUpdated("disp_1", "won", null);

    expect(mockFreezePlan).not.toHaveBeenCalled();
  });

  test("a lost verdict records what the bank took, capped at the disputed amount, in the status write", async () => {
    seedPayment(10_000);
    seedEarning({ id: "ce_paid", expertSharePaise: 6_000 });
    seedOpenDispute(5_000);

    await handleDisputeUpdated("disp_1", "lost", null, null, 9_000);

    expect(store.disputes[0]).toMatchObject({
      status: "LOST",
      deductedAmountPaise: 5_000,
    });
  });

  test("the loss's reversal row names the dispute row, and a redelivered verdict writes no second one", async () => {
    seedPayment(10_000);
    seedEarning({ id: "ce_paid", expertSharePaise: 6_000 });
    seedOpenDispute(5_000);

    await loseWithFigure();
    await loseWithFigure();

    expect(
      tx.expertEarningsReversal.create.mock.calls.map(
        (call) => (call[0] as { data: Record<string, unknown> }).data,
      ),
    ).toEqual([
      expect.objectContaining({
        expertEarningsId: "ce_paid",
        amountPaise: 3_000,
        refundedTotalPaise: 3_000,
        fromStatus: "PAID",
        cause: "CHARGEBACK",
        disputeId: "disp_row_1",
      }),
    ]);
  });

  test("posts exactly one clawback, prorated to the dispute, with the earnings reversal's own integer", async () => {
    seedPayment(10_000);
    seedEarning({ id: "ce_paid", expertSharePaise: 6_000 });
    seedOpenDispute(5_000); // 50 % of the payment

    await loseWithFigure();

    // A partial loss reverses half the share; the row stays PAID, not REFUNDED.
    expect(store.expertEarnings[0]).toMatchObject({
      status: "PAID",
      refundedSharePaise: 3_000, // floor(6000 × 0.5)
    });

    const calls = expertClawbackCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].source).toEqual({
      kind: "EXPERT_CLAWBACK",
      expertPayoutId: "cpay_1",
      expertProfileId: "cp_1",
    });
    // GROSS vs NET. The earnings reversal stays GROSS (`refundedSharePaise`
    // measures earnings, not cash). The clawback is the NET actually
    // disbursed. This payout withholds no TDS, so the scale is exactly 1 and
    // the two coincide — which is the point: identity is a consequence of the
    // arithmetic, not an assumption. The TDS case is pinned separately below.
    expect(calls[0].amountPaise).toBe(
      store.expertEarnings[0].refundedSharePaise,
    );
    expect(calls[0].amountPaise).toBe(3_000);
    expect(calls[0].refundId).toBe("dispute:disp_row_1");
  });

  test("the clawback is NET of TDS — it never reclaims the withheld tax", async () => {
    seedPayment(10_000);
    // Gross payout 10_000, TDS withheld 1_000, so the expert received 9_000.
    seedEarning({
      id: "ce_paid",
      expertSharePaise: 6_000,
      payout: {
        status: "COMPLETED",
        amountPaise: 10_000,
        tdsAmountPaise: 1_000,
      },
    });
    seedOpenDispute(5_000); // 50 % of the payment
    // The tax reversal gives back the 300 withheld on the reversed share.
    recordTdsReversal.mockResolvedValueOnce({ reversedPaise: 300 });

    await loseWithFigure();

    // Earnings are reversed GROSS: the whole 3_000 share is no longer earned.
    expect(store.expertEarnings[0].refundedSharePaise).toBe(3_000);

    // The receivable is the share less the tax given back: 3_000 − 300 = 2_700.
    const calls = expertClawbackCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].amountPaise).toBe(2_700);
    expect(calls[0].amountPaise).toBeLessThan(
      store.expertEarnings[0].refundedSharePaise as number,
    );
  });

  test("a TDS-free payout claws back the full gross (scale is exactly 1)", async () => {
    seedPayment(10_000);
    seedEarning({
      id: "ce_paid",
      expertSharePaise: 6_000,
      payout: { status: "COMPLETED", amountPaise: 10_000, tdsAmountPaise: 0 },
    });
    seedOpenDispute(5_000);

    await loseWithFigure();

    expect(expertClawbackCalls()[0].amountPaise).toBe(3_000);
  });

  test("a second delivery of the same LOST webhook posts nothing", async () => {
    seedPayment(10_000);
    seedEarning({ id: "ce_paid", expertSharePaise: 6_000 });
    seedOpenDispute(10_000);

    await loseWithFigure();
    expect(expertClawbackCalls()).toHaveLength(1);

    // Redelivery: the dispute is already LOST, so the handler no-ops before the
    // earnings loop and never re-derives a key.
    await loseWithFigure();
    expect(expertClawbackCalls()).toHaveLength(1);
    expect(store.expertEarnings[0].refundedSharePaise).toBe(6_000);
  });

  test("earnings sharing one batch payout become ONE clawback carrying the sum", async () => {
    seedPayment(10_000);
    seedEarning({
      id: "ce_a",
      expertSharePaise: 3_000,
      payoutId: "cpay_1",
      payout: { status: "COMPLETED" },
    });
    seedEarning({
      id: "ce_b",
      expertSharePaise: 2_000,
      payoutId: "cpay_1",
      payout: { status: "COMPLETED" },
    });
    seedEarning({
      id: "ce_c",
      expertSharePaise: 1_000,
      payoutId: "cpay_2",
      payout: { status: "COMPLETED" },
    });
    seedOpenDispute(10_000);

    await loseWithFigure();

    // Two payouts ⇒ two postings. Posting per-earning would have derived the
    // SAME `clawback:dispute:disp_row_1:cpay_1` key for ce_a and ce_b, so ce_b
    // would have been dropped as a replay and 2000 paise lost.
    const calls = expertClawbackCalls();
    expect(calls).toHaveLength(2);
    const byPayout = new Map(
      calls.map((c) => [c.source.expertPayoutId, c.amountPaise]),
    );
    expect(byPayout.get("cpay_1")).toBe(5_000);
    expect(byPayout.get("cpay_2")).toBe(1_000);
    // …and the clawbacks still sum to the earnings reversals, exactly.
    const reversed = store.expertEarnings.reduce(
      (s, e) => s + e.refundedSharePaise,
      0,
    );
    expect([...byPayout.values()].reduce((s, n) => s + n, 0)).toBe(reversed);
  });
});

describe("LOST dispute — cases with no cash out stay untouched", () => {
  test("a HELD earning reverses without ever calling the engine", async () => {
    seedPayment(10_000);
    seedEarning({ id: "ce_held", status: "HELD", expertSharePaise: 6_000 });
    seedOpenDispute(10_000);

    await loseWithFigure();

    expect(store.expertEarnings[0]).toMatchObject({
      status: "REFUNDED",
      refundedSharePaise: 6_000,
    });
    expect(expertClawbackCalls()).toHaveLength(0);
  });

  test("a PAID earning with no payoutId is still paged but never clawed back", async () => {
    seedPayment(10_000);
    seedEarning({
      id: "ce_orphan",
      payoutId: null,
      expertSharePaise: 6_000,
    });
    seedOpenDispute(10_000);

    await loseWithFigure();

    expect(store.expertEarnings[0].refundedSharePaise).toBe(6_000);
    expect(expertClawbackCalls()).toHaveLength(0);
    // The page is what catches this case — with no journal behind it.
    const pages = recordSystemError.mock.calls
      .map(([p]) => p.summary)
      .filter((s) => s.includes("Chargeback clawback needed"));
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain("none — collect by hand");
  });

  test("a PAID earning whose payout has not completed is not clawed back", async () => {
    seedPayment(10_000);
    seedEarning({
      id: "ce_batched",
      // PROCESSING, not BATCHED: BATCHED is an EARNING status, and a
      // ExpertPayout is never in it. PROCESSING is the real
      // "submitted, cash not confirmed out" state — the submitted-but-unsettled
      // window where clawing back would demand money that may never have moved.
      payout: { status: "PROCESSING" },
      expertSharePaise: 6_000,
    });
    seedOpenDispute(10_000);

    await loseWithFigure();

    expect(store.expertEarnings[0].refundedSharePaise).toBe(6_000);
    expect(expertClawbackCalls()).toHaveLength(0);
  });
});

describe("LOST dispute on an org-funded payment", () => {
  test("never books an expert receivable: the org already bore the chargeback", async () => {
    seedPayment(10_000);
    store.payments.get("pay_db_1")!.organizationId = "org_1";
    store.orgRailLegs = 1;
    // The organisation's chargeback journal is already posted, so applyOrgChargeback no-ops here.
    (tx.ledgerTransaction as { findUnique: unknown }).findUnique =
      async () => ({
        id: "chargeback_posted",
      });
    seedEarning({ id: "ce_paid", expertSharePaise: 6_000 });
    seedOpenDispute(10_000);

    await loseWithFigure();

    expect(store.expertEarnings[0].status).toBe("REFUNDED");
    expect(expertClawbackCalls()).toHaveLength(0);
  });

  test("a card-paid booking tagged to an org claws back from the expert, as for B2C", async () => {
    seedPayment(10_000);
    store.payments.get("pay_db_1")!.organizationId = "org_1";
    seedEarning({ id: "ce_paid", expertSharePaise: 6_000 });
    seedOpenDispute(10_000);

    await loseWithFigure();

    expect(expertClawbackCalls()).toHaveLength(1);
  });
});

describe("the ops page survives the clawback", () => {
  test("one page per dispute, carrying the journal keys to reconcile against", async () => {
    seedPayment(10_000);
    seedEarning({ id: "ce_paid", expertSharePaise: 6_000 });
    seedEarning({
      id: "ce_b",
      expertSharePaise: 2_000,
      payoutId: "cpay_2",
    });
    seedOpenDispute(10_000);

    await loseWithFigure();

    const pages = recordSystemError.mock.calls
      .map(([p]) => p)
      .filter((p) => p.summary.includes("Chargeback clawback needed"));
    expect(pages).toHaveLength(1);
    expect(pages[0].summary).toContain("8000 paise");
    // The page names WHICH dispute and WHICH earnings to collect, and the
    // ledger keys of the receivables booked against them — neither of which
    // the journal alone carries.
    expect(pages[0].context).toMatchObject({
      disputeId: "disp_1",
      paymentId: "pay_db_1",
      earnings: 2,
      amountPaise: 8_000,
      clawbackKeys: [
        "clawback:dispute:disp_row_1:cpay_1",
        "clawback:dispute:disp_row_1:cpay_2",
      ],
    });
  });
});
