/**
 * @vitest-environment node
 */

/**
 * Dispute events that do not fit one status and one optional amount:
 * a status change or later phase on a terminal dispute is recorded and changes
 * nothing, and a LOST verdict reporting 0 or nothing deducted is settled on the
 * disputed amount, never above it, with every share prorated on integers. Driven through the real dispatch and the real reconcile poll
 * against strict client doubles, so a missing delegate method throws.
 */

import "./harness-booking-disputes-only";
import { beforeEach, describe, expect, test, vi, type Mock } from "vitest";
import { Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import {
  applyData,
  matchesWhere,
  type Row,
  type Where,
} from "../fixtures/mem-db";
import { createEarningsHoldStore } from "../fixtures/earnings-hold-store";
import { strictTxDouble } from "../fixtures/tx-double";

const mockApplyReversal = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      clawbackPosted: true,
    };
  }),
);
const mockPostLedgerTxn = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {};
  }),
);
const mockMintRefundCreditNote = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      creditNoteId: null,
    };
  }),
);
const mockMintConsumerCreditNote = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      consumerCreditNoteId: null,
    };
  }),
);
const mockGetRazorpayDispute = vi.hoisted(() => vi.fn());
/** Every telemetry line, and whether a transaction was open when it left. */
const mockTelemetry: Array<{ message: string; inTx: boolean }> = vi.hoisted(
  () => [],
);

vi.mock("@/lib/prisma", async () => {
  const { strictClientDouble } = await vi.importActual<
    typeof import("../fixtures/tx-double")
  >("../fixtures/tx-double");
  return {
    __esModule: true,
    default: strictClientDouble(
      {
        $transaction: (fn: (tx: Tx) => Promise<unknown>) =>
          mockRunTransaction(fn),
        payment: { findFirst: (a: { where: Where }) => mockFindPayment(a) },
        dispute: { findMany: (a: { where: Where }) => mockFindDisputes(a) },
        webhookEvent: {
          update: (a: { where: { eventId: string }; data: Row }) =>
            mockMarkWebhook(a),
        },
        systemEvent: {
          create: (a: { data: Row }) => mockCreateEvent("global", a),
          findFirst: (a: { where: Where }) => mockFindEvent(a),
        },
      },
      "prisma",
    ),
  };
});
vi.mock("@/lib/payments/core/razorpay", () => ({
  __esModule: true,
  getRazorpayClient: () => null,
  withRazorpaySdkTimeout: (_op: string, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/payments/core/razorpay-disputes", async () => ({
  ...(await vi.importActual<
    typeof import("@/lib/payments/core/razorpay-disputes")
  >("@/lib/payments/core/razorpay-disputes")),
  getRazorpayDispute: (...a: unknown[]) => mockGetRazorpayDispute(...a),
}));
vi.mock("@/lib/cron/with-cron-lock", async () => ({
  LONG_JOB_TTL_MS: 1,
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
vi.mock("@/lib/payments/discovery/dispute-discovery", async () =>
  (
    await vi.importActual<typeof import("../fixtures/quiet-discovery")>(
      "../fixtures/quiet-discovery",
    )
  ).quietDisputeDiscoveryModule(),
);
vi.mock("@/lib/novu", () => ({
  notifyRefundProcessed: vi.fn(),
  attemptTrigger: vi.fn(),
  notifyDisputeCreated: vi.fn(async () => []),
  notifyDisputeResolved: vi.fn(async () => []),
}));
vi.mock("@/lib/email/senders/money", async () => ({
  ...(await vi.importActual<typeof import("@/lib/email/senders/money")>(
    "@/lib/email/senders/money",
  )),
  stageDisputeNoticeEmail: vi.fn(async () => []),
}));
vi.mock("@/lib/observability/betterstack-telemetry", async () => ({
  ...(await vi.importActual<
    typeof import("@/lib/observability/betterstack-telemetry")
  >("@/lib/observability/betterstack-telemetry")),
  emitTelemetryLog: async (log: { message: string }) => {
    mockTelemetry.push({ message: log.message, inTx: mockTxOpen() });
    return "skipped";
  },
}));
vi.mock("@/lib/payments/payouts/cancel-open-payouts", async () => ({
  ...(await vi.importActual<
    typeof import("@/lib/payments/payouts/cancel-open-payouts")
  >("@/lib/payments/payouts/cancel-open-payouts")),
  cancelOpenPayoutsForPayments: vi.fn(async () => undefined),
}));
vi.mock("@/lib/payments/operations/reversal-engine", () => ({
  applyReversal: (...a: unknown[]) => mockApplyReversal(...a),
  expertClawbackKey: (refundId: string, payoutId: string) =>
    `clawback:${refundId}:${payoutId}`,
}));
vi.mock("@/lib/payments/payouts", () => ({
  handlePayoutWebhook: vi.fn(),
}));
vi.mock("@/lib/payments/ledger/post", async () => ({
  ...(await vi.importActual<typeof import("@/lib/payments/ledger/post")>(
    "@/lib/payments/ledger/post",
  )),
  postLedgerTxn: (...a: unknown[]) => mockPostLedgerTxn(...a),
}));
vi.mock("@/lib/payments/operations/refund", () => ({
  applyRefundCascade: vi.fn(),
  mintInvoiceRefundCreditNote: vi.fn(),
  remainingOrgInvoiceCreditPaise: vi.fn(),
  mintRefundCreditNote: (...a: unknown[]) => mockMintRefundCreditNote(...a),
}));
vi.mock("@/lib/payments/billing/consumer-invoice", () => ({
  mintConsumerInvoice: vi.fn(),
  mintConsumerCreditNote: (...a: unknown[]) => mockMintConsumerCreditNote(...a),
}));
vi.mock("@/lib/payments/tax/tds-service", () => ({
  recordTdsReversal: vi.fn(async () => undefined),
}));
vi.mock("@/lib/referrals/credit-reversal", () => ({
  voidVestedReferralRewards: vi.fn(async function () {
    return {
      reversedPaise: 0,
      waiversRevoked: 0,
    };
  }),
}));
vi.mock("@/lib/payments/webhooks/handlers", () => ({
  handlePaymentSuccess: vi.fn(),
  handlePaymentFailure: vi.fn(),
}));
/** Every call into the booking's half of a dispute, and whether a transaction was open. */
const mockBookingCalls: Array<{
  did: "freeze" | "verdict";
  args: Row;
  inTx: boolean;
}> = vi.hoisted(() => []);
vi.mock("@/lib/booking/dispute-freeze", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/booking/dispute-freeze")
  >("@/lib/booking/dispute-freeze");
  return {
    ...actual,
    freezePlanForDispute: (
      ...a: Parameters<typeof actual.freezePlanForDispute>
    ) => {
      mockBookingCalls.push({ did: "freeze", args: a[1], inTx: mockTxOpen() });
      return actual.freezePlanForDispute(...a);
    },
    applyDisputeVerdictToBooking: (
      ...a: Parameters<typeof actual.applyDisputeVerdictToBooking>
    ) => {
      mockBookingCalls.push({ did: "verdict", args: a[1], inTx: mockTxOpen() });
      return actual.applyDisputeVerdictToBooking(...a);
    },
  };
});

import { razorpayWebhookEnvelopeSchema } from "@/schemas/webhooks/razorpay";
import { processRazorpayWebhookEvent } from "@/app/api/webhooks/razorpay-dispatch";
import {
  DeferSignal,
  handleDisputeCreated,
  recordDisputeDeductionTx,
} from "@/app/api/webhooks/utils";
import { reconcileDisputes } from "@/scripts/disputes/reconcile-disputes";
import { notifyDisputeCreated, notifyDisputeResolved } from "@/lib/novu";
import { cancelOpenPayoutsForPayments } from "@/lib/payments/payouts/cancel-open-payouts";
import { refundableBalancePaise } from "@/lib/payments/refundable-balance";

// ---------------------------------------------------------------------------
// World: payments, disputes, earnings and holds, plus every event and mark.
// ---------------------------------------------------------------------------

interface Earning extends Row {
  id: string;
  paymentId: string;
  status: "PENDING" | "READY" | "HELD" | "PAID" | "REFUNDED";
  preHoldStatus: null;
  holdUntilAt: null;
  expertSharePaise: number;
  refundedSharePaise: number;
  expertProfileId: string;
  payoutId: string | null;
  payout: {
    status: string;
    amountPaise: number;
    tdsAmountPaise: number;
  } | null;
}

const holds = createEarningsHoldStore<Earning>();
const world = {
  payments: [] as Row[],
  disputes: [] as Row[],
  events: [] as Array<{ via: "tx" | "global" } & Row>,
  marks: [] as Array<{ eventId: string; data: Row }>,
};
let tx: Tx;
let seq = 0;
let txDepth = 0;
/** Set to abort the next transaction at commit, rolling its writes back. */
let abortNextCommit = false;

function pick(row: Row | undefined, select?: Record<string, unknown>) {
  if (!row) return null;
  if (!select) return { ...row };
  return Object.fromEntries(Object.keys(select).map((k) => [k, row[k]]));
}

function mockTxOpen(): boolean {
  return txDepth > 0;
}
async function mockRunTransaction(fn: (t: Tx) => Promise<unknown>) {
  const before = structuredClone({
    disputes: world.disputes,
    events: world.events,
    expert: holds.expert,
    holds: holds.holds,
  });
  txDepth++;
  try {
    const result = await fn(tx);
    if (abortNextCommit) {
      abortNextCommit = false;
      world.disputes.splice(0, Infinity, ...before.disputes);
      world.events.splice(0, Infinity, ...before.events);
      holds.expert.splice(0, Infinity, ...before.expert);
      holds.holds.splice(0, Infinity, ...before.holds);
      throw new Prisma.PrismaClientKnownRequestError("could not serialize", {
        code: "P2034",
        clientVersion: "test",
      });
    }
    return result;
  } finally {
    txDepth--;
  }
}
async function mockFindPayment(a: { where: Where }) {
  const hit = world.payments.find((p) => matchesWhere(p, a.where));
  return hit ? { paymentIntent: hit.paymentIntent } : null;
}
async function mockFindDisputes(a: { where: Where }) {
  return world.disputes
    .filter((d) => matchesWhere(d, a.where))
    .map((d) => ({
      ...d,
      payment: world.payments.find((p) => p.id === d.paymentId) ?? null,
    }));
}
async function mockMarkWebhook(a: { where: { eventId: string }; data: Row }) {
  world.marks.push({ eventId: a.where.eventId, data: a.data });
  return a.data;
}
async function mockFindEvent(a: { where: Where }) {
  const hit = world.events.find((e) => matchesWhere(e, a.where));
  return hit ? { id: String(hit.correlationId) } : null;
}
async function mockCreateEvent(via: "tx" | "global", a: { data: Row }) {
  world.events.push({ via, ...a.data });
  return a.data;
}

/** Set by a test whose payment never had its booking journal posted. */
let bookingJournalMissing = false;

function bookingJournal(paymentId: string) {
  if (bookingJournalMissing) return null;
  const payment = world.payments.find((p) => p.id === paymentId);
  const amount = Number(payment?.amountPaise ?? 0);
  const share = holds.expert
    .filter((e) => e.paymentId === paymentId)
    .reduce((s, e) => s + e.expertSharePaise, 0);
  const account = (kind: string) => ({
    kind,
    organizationId: null,
    expertProfileId: null,
  });
  return {
    id: `ltx_booking_${paymentId}`,
    entries: [
      {
        direction: "DEBIT",
        amountPaise: amount,
        account: account("GATEWAY_CLEARING"),
      },
      {
        direction: "CREDIT",
        amountPaise: share,
        account: account("EXPERT_PAYABLE"),
      },
      {
        direction: "CREDIT",
        amountPaise: amount - share,
        account: account("PLATFORM_FEE"),
      },
    ],
  };
}

function makeTx(): Tx {
  return strictTxDouble({
    ...holds.db,
    payment: {
      findFirst: vi.fn(async (a: { where: Where }) =>
        pick(world.payments.find((p) => matchesWhere(p, a.where))),
      ),
      findUnique: vi.fn(
        async (a: { where: Where; select?: Record<string, unknown> }) =>
          pick(
            world.payments.find((p) => matchesWhere(p, a.where)),
            a.select,
          ),
      ),
      updateMany: vi.fn(async (a: { where: Where; data: Row }) => {
        let count = 0;
        for (const p of world.payments) {
          if (!matchesWhere(p, a.where)) continue;
          applyData(p, a.data);
          count++;
        }
        return { count };
      }),
    },
    $queryRaw: vi.fn(async () => []),
    dispute: {
      // The payment's other settled losses: none.
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(
        async (a: {
          where: Where;
          include?: { payment?: { select: Record<string, unknown> } };
        }) => {
          const row = world.disputes.find((d) => matchesWhere(d, a.where));
          if (!row) return null;
          const payment = world.payments.find((p) => p.id === row.paymentId);
          return a.include?.payment
            ? { ...row, payment: pick(payment, a.include.payment.select) }
            : { ...row };
        },
      ),
      create: vi.fn(async (a: { data: Row }) => {
        const now = new Date();
        const row = {
          id: `dsp_row_${++seq}`,
          createdAt: now,
          updatedAt: now,
          ...a.data,
        };
        world.disputes.push(row);
        return { ...row };
      }),
      updateMany: vi.fn(async (a: { where: Where; data: Row }) => {
        let count = 0;
        for (const d of world.disputes) {
          if (!matchesWhere(d, a.where)) continue;
          applyData(d, a.data);
          count++;
        }
        return { count };
      }),
    },
    paymentLeg: { count: vi.fn(async () => 0) },
    webhookEvent: { findMany: vi.fn(async () => []) },
    refund: {
      aggregate: vi.fn(async function () {
        return { _sum: { amountPaise: 0 } };
      }),
      // The payment's settled refunds before a loss: none.
      findMany: vi.fn(async () => []),
    },
    ledgerTransaction: {
      findUnique: vi.fn(async (a: { where: { idempotencyKey: string } }) => {
        const key = a.where.idempotencyKey;
        return key.startsWith("booking:")
          ? bookingJournal(key.slice("booking:".length))
          : null;
      }),
      // No refund left pay with its payee.
      findMany: vi.fn(async () => []),
    },
    systemEvent: {
      create: vi.fn((a: { data: Row }) => mockCreateEvent("tx", a)),
      findFirst: vi.fn(
        async (a: { where: { correlationId: string } }) =>
          world.events.find((e) => e.correlationId === a.where.correlationId) ??
          null,
      ),
    },
    // Present in production; the notice stager itself is stubbed above.
    user: { findMany: vi.fn(async () => []) },
    emailOutbox: { create: vi.fn() },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  world.payments.length = 0;
  world.disputes.length = 0;
  world.events.length = 0;
  world.marks.length = 0;
  mockTelemetry.length = 0;
  mockBookingCalls.length = 0;
  abortNextCommit = false;
  bookingJournalMissing = false;
  holds.expert.length = 0;
  holds.org.length = 0;
  holds.holds.length = 0;
  tx = makeTx();
});

// ---------------------------------------------------------------------------
// Fixtures in the shapes the local replays used.
// ---------------------------------------------------------------------------

function seedPayment(id: string, amount: number): void {
  world.payments.push({
    id,
    paymentIntent: `order_${id}`,
    gatewayPaymentId: `pay_gw_${id}`,
    paymentStatus: "SUCCEEDED",
    userId: "user_1",
    amountPaise: amount,
    organizationId: null,
    billingAccountId: null,
    appointmentId: `appt_${id}`,
    createdAt: new Date(),
    disputes: [],
  });
}

function earning(
  id: string,
  paymentId: string,
  over: Partial<Earning>,
): Earning {
  return {
    id,
    paymentId,
    status: "PENDING",
    preHoldStatus: null,
    holdUntilAt: null,
    expertSharePaise: 0,
    refundedSharePaise: 0,
    expertProfileId: "cp_1",
    payoutId: null,
    payout: null,
    ...over,
  };
}

/** A ₹6,000 mentorship payment with four PENDING shares. */
function seedMentorship(): void {
  seedPayment("pay_sub", 600_000);
  for (let i = 1; i <= 4; i++) {
    holds.expert.push(
      earning(`ce_sub_${i}`, "pay_sub", { expertSharePaise: 120_000 }),
    );
  }
}

/** A ₹113 trial payment whose 9,040-paise share was paid out. */
function seedPaidTrial(): void {
  seedPayment("pay_trial", 11_300);
  holds.expert.push(
    earning("ce_trial", "pay_trial", {
      status: "PAID",
      expertSharePaise: 9_040,
      payoutId: "cpo_1",
      payout: { status: "COMPLETED", amountPaise: 9_040, tdsAmountPaise: 0 },
    }),
  );
}

let delivery = 0;

/** One signed-replay equivalent: parse the envelope and dispatch it; the mark the dispatcher left. */
async function dispatch(
  eventType: string,
  dispute: Row & { id: string; payment_id: string },
  eventId = `${eventType}:${dispute.id}:evt_${++delivery}`,
) {
  const envelope = razorpayWebhookEnvelopeSchema.parse({
    entity: "event",
    event: eventType,
    contains: ["payment", "dispute"],
    payload: {
      payment: { entity: { id: dispute.payment_id, order_id: null } },
      dispute: {
        entity: {
          entity: "dispute",
          currency: "INR",
          reason_code: "chargeback",
          reason_description: "Goods not received",
          respond_by: Math.floor(Date.now() / 1000) + 2 * 86_400,
          amount_deducted: 0,
          ...dispute,
        },
      },
    },
  });
  await processRazorpayWebhookEvent(envelope, eventType, eventId);
  return world.marks.find((m) => m.eventId === eventId);
}

/** A delivery that must end processed with no error. */
async function deliver(...args: Parameters<typeof dispatch>): Promise<void> {
  const mark = await dispatch(...args);
  expect(mark?.data).toMatchObject({ isProcessed: true, error: null });
}

const errorEvents = () => world.events.filter((e) => e.severity === "ERROR");
const infoEvents = () =>
  world.events.filter(
    (e) => e.severity === "INFO" && e.category === "razorpay_webhook",
  );
const ce = (id: string) => holds.expert.find((e) => e.id === id);
const disputeStatus = (disputeId: string) =>
  world.disputes.find((d) => d.disputeId === disputeId)?.status;

// ---------------------------------------------------------------------------
// A dispute whose first event already carries its verdict.
// ---------------------------------------------------------------------------

describe("a dispute first seen already decided", () => {
  const SUB = { id: "disp_sub", payment_id: "pay_gw_pay_sub", amount: 600_000 };
  const journals = () =>
    mockPostLedgerTxn.mock.calls.map(
      (c) => (c[1] as { idempotencyKey: string }).idempotencyKey,
    );
  const shares = () =>
    holds.expert.map((e) => [e.status, e.refundedSharePaise]);
  const firstSeen = (status: string, amountDeducted: number) =>
    deliver("payment.dispute.created", {
      ...SUB,
      status,
      phase: "chargeback",
      amount_deducted: amountDeducted,
    });

  test.each([
    ["won", 0],
    ["closed", 0],
  ])(
    "first seen %s: one row, no hold, no chargeback, and the payer hears only the outcome",
    async (status, amountDeducted) => {
      seedMentorship();

      await firstSeen(status, amountDeducted);

      expect(world.disputes).toHaveLength(1);
      expect(disputeStatus("disp_sub")).toBe(status.toUpperCase());
      expect(holds.holds).toHaveLength(0);
      expect(shares()).toEqual(Array(4).fill(["PENDING", 0]));
      expect(cancelOpenPayoutsForPayments).not.toHaveBeenCalled();
      expect(journals()).toEqual([]);
      expect(notifyDisputeCreated).not.toHaveBeenCalled();
      expect(notifyDisputeResolved).toHaveBeenCalledTimes(1);
      expect(errorEvents()).toHaveLength(0);
    },
  );

  test.each([
    ["lost", 600_000, "LOST"],
    ["charge_refunded", 600_000, "CHARGE_REFUNDED"],
    ["closed", 600_000, "CLOSED"],
  ])(
    "first seen %s with %i deducted: the holds, the cancellation and the chargeback commit once, and a replay does nothing",
    async (status, amountDeducted, stored) => {
      seedMentorship();

      await firstSeen(status, amountDeducted);

      expect(world.disputes).toHaveLength(1);
      expect(disputeStatus("disp_sub")).toBe(stored);
      expect(cancelOpenPayoutsForPayments).toHaveBeenCalledTimes(1);
      expect(shares()).toEqual(Array(4).fill(["REFUNDED", 120_000]));
      expect(holds.holds).toHaveLength(4);
      expect(holds.holds.every((h) => h.releasedAt !== null)).toBe(true);
      expect(journals()).toEqual(["chargeback:disp_sub"]);
      expect(notifyDisputeCreated).not.toHaveBeenCalled();
      expect(notifyDisputeResolved).toHaveBeenCalledTimes(1);

      await firstSeen(status, amountDeducted);

      expect(world.disputes).toHaveLength(1);
      expect(shares()).toEqual(Array(4).fill(["REFUNDED", 120_000]));
      expect(journals()).toEqual(["chargeback:disp_sub"]);
      expect(notifyDisputeResolved).toHaveBeenCalledTimes(1);
      expect(errorEvents()).toHaveLength(0);
    },
  );

  test.each([
    ["lost", "LOST"],
    ["charge_refunded", "CHARGE_REFUNDED"],
    ["closed", "CLOSED"],
  ])(
    "first seen %s on a payment with no booking journal: deferred with nothing written, then imported whole once the journal is posted",
    async (status, stored) => {
      seedMentorship();
      bookingJournalMissing = true;

      // A first delivery, not a redrive, so the deferral is paged.
      const result = await handleDisputeCreated(
        SUB.id,
        SUB.payment_id,
        SUB.amount,
        "INR",
        "Goods not received",
        status,
        null,
        false,
        { phase: "chargeback", amountDeductedPaise: 600_000 },
      );

      // Deferred: no part of the loss is recorded.
      expect(result).toBeInstanceOf(DeferSignal);
      expect(world.disputes).toHaveLength(0);
      expect(holds.holds).toHaveLength(0);
      expect(shares()).toEqual(Array(4).fill(["PENDING", 0]));
      expect(cancelOpenPayoutsForPayments).not.toHaveBeenCalled();
      expect(journals()).toEqual([]);
      expect(notifyDisputeResolved).not.toHaveBeenCalled();
      expect(errorEvents().map((e) => e.message)).toEqual([
        expect.stringContaining(
          "CRITICAL_DISPUTE_UNSETTLED: dispute disp_sub (pay_gw_pay_sub) was first seen already lost and payment pay_sub has no booking journal to reverse",
        ),
      ]);

      bookingJournalMissing = false;
      await firstSeen(status, 600_000);

      expect(disputeStatus("disp_sub")).toBe(stored);
      expect(shares()).toEqual(Array(4).fill(["REFUNDED", 120_000]));
      expect(journals()).toEqual(["chargeback:disp_sub"]);
    },
  );

  test.each([[0.5], [-1], [2 ** 53]])(
    "a created event whose amount_deducted is %s is a schema mismatch: nothing is recorded or settled",
    async (amountDeducted) => {
      seedMentorship();

      const mark = await dispatch("payment.dispute.created", {
        ...SUB,
        status: "closed",
        phase: "chargeback",
        amount_deducted: amountDeducted,
      });

      expect(mark?.data.error).toMatch(
        /^schema mismatch: payment\.dispute\.created — amount_deducted/,
      );
      expect(world.disputes).toHaveLength(0);
      expect(holds.holds).toHaveLength(0);
      expect(journals()).toEqual([]);
    },
  );

  test.each([[null], [undefined]])(
    "a created event closed with amount_deducted %s has no figure yet: recorded with the shares held and nothing booked",
    async (amountDeducted) => {
      seedMentorship();

      await deliver("payment.dispute.created", {
        ...SUB,
        status: "closed",
        phase: "chargeback",
        amount_deducted: amountDeducted,
      });

      expect(disputeStatus("disp_sub")).toBe("CLOSED");
      expect(holds.holds).toHaveLength(4);
      expect(journals()).toEqual([]);
      expect(mockBookingCalls.filter((c) => c.did === "verdict")).toEqual([]);
    },
  );

  test("first seen won on a payment with no booking journal is recorded: nothing is reversed", async () => {
    seedMentorship();
    bookingJournalMissing = true;

    await firstSeen("won", 0);

    expect(disputeStatus("disp_sub")).toBe("WON");
    expect(errorEvents()).toHaveLength(0);
  });

  test("first seen lost whose commit fails leaves nothing behind, and the retry imports it whole", async () => {
    seedMentorship();
    abortNextCommit = true;

    await firstSeen("lost", 600_000);

    expect(world.disputes).toHaveLength(1);
    expect(disputeStatus("disp_sub")).toBe("LOST");
    expect(shares()).toEqual(Array(4).fill(["REFUNDED", 120_000]));
    expect(holds.holds).toHaveLength(4);
    expect(holds.holds.every((h) => h.releasedAt !== null)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The booking's half: one verdict per outcome, a freeze only for a live dispute.
// ---------------------------------------------------------------------------

describe("what a dispute event does to the booking its payment bought", () => {
  const SUB = { id: "disp_sub", payment_id: "pay_gw_pay_sub", amount: 600_000 };
  const created = (status: string, amountDeducted: number | null) =>
    deliver("payment.dispute.created", {
      ...SUB,
      status,
      phase: "chargeback",
      amount_deducted: amountDeducted,
    });
  const bookingCalls = () =>
    mockBookingCalls.map((call) => [
      call.did,
      call.did === "verdict" ? call.args.settledAs : null,
      call.inTx,
    ]);

  test.each([
    ["lost", 600_000],
    ["charge_refunded", 600_000],
    ["closed", 250_000],
  ])(
    "first seen %s with %i deducted: the booking's verdict runs once, in the transaction that records the dispute, nothing is frozen, and a replay runs nothing",
    async (status, amountDeducted) => {
      seedMentorship();

      await created(status, amountDeducted);

      expect(bookingCalls()).toEqual([["verdict", "lost", true]]);
      expect(mockBookingCalls[0].args).toMatchObject({
        paymentId: "pay_sub",
        disputeRowId: world.disputes[0].id,
      });

      await created(status, amountDeducted);

      expect(bookingCalls()).toEqual([["verdict", "lost", true]]);
    },
  );

  test.each([
    ["won", 0],
    ["warning_closed", 0],
    ["closed", 0],
  ])(
    "first seen %s: the booking is not touched, by a verdict or by a freeze",
    async (status, amountDeducted) => {
      seedMentorship();

      await created(status, amountDeducted);
      await created(status, amountDeducted);

      expect(world.disputes).toHaveLength(1);
      expect(bookingCalls()).toEqual([]);
    },
  );

  test("a first-seen loss deferred for its journal touches no booking; the delivery that records it runs the verdict once", async () => {
    seedMentorship();
    bookingJournalMissing = true;

    const deferred = await handleDisputeCreated(
      SUB.id,
      SUB.payment_id,
      SUB.amount,
      "INR",
      "Goods not received",
      "lost",
      null,
      false,
      { isRedrive: true, phase: "chargeback", amountDeductedPaise: 600_000 },
    );

    expect(deferred).toBeInstanceOf(DeferSignal);
    expect(bookingCalls()).toEqual([]);

    bookingJournalMissing = false;
    await created("lost", 600_000);

    expect(bookingCalls()).toEqual([["verdict", "lost", true]]);
  });

  test("created live: the freeze is applied in the recording transaction, and the verdict that follows runs once", async () => {
    seedMentorship();

    await created("open", 0);

    expect(bookingCalls()).toEqual([["freeze", null, true]]);
    expect(mockBookingCalls[0].args).toMatchObject({
      paymentId: "pay_sub",
      disputeRowId: world.disputes[0].id,
    });

    const lost = { ...SUB, status: "lost", phase: "chargeback" };
    await deliver("payment.dispute.lost", {
      ...lost,
      amount_deducted: 600_000,
    });
    await deliver("payment.dispute.lost", {
      ...lost,
      amount_deducted: 600_000,
    });

    expect(bookingCalls()).toEqual([
      ["freeze", null, true],
      ["verdict", "lost", true],
    ]);
  });
});

// ---------------------------------------------------------------------------
// What the bank took is stored with every terminal status, by every writer.
// ---------------------------------------------------------------------------

describe("the deduction a terminal dispute records", () => {
  const TEN = {
    id: "disp_ten",
    payment_id: "pay_gw_pay_ten",
    amount: 1_000_000,
  };
  const event = (name: string, status: string, deducted: number | null) =>
    deliver(`payment.dispute.${name}`, {
      ...TEN,
      status,
      phase: "chargeback",
      amount_deducted: deducted,
    });
  const recorded = () =>
    world.disputes.find((d) => d.disputeId === TEN.id)?.deductedAmountPaise;
  /** What the refund doors read as still refundable on the 10,000-rupee payment. */
  const refundable = () =>
    refundableBalancePaise(1_000_000, {
      refunds: [],
      disputes: world.disputes.map((d) => ({
        amountPaise: Number(d.amountPaise),
        status: String(d.status),
        deductedAmountPaise: d.deductedAmountPaise as number | null,
      })),
    });
  /** The outcomes each writer must store alike: status, reported figure, stored figure. */
  const OUTCOMES = [
    ["lost", 400_000, 400_000],
    // A loss reporting 0 settles on the disputed amount: the figure is not known.
    ["lost", 0, null],
    ["lost", null, null],
    ["charge_refunded", 1_000_000, 1_000_000],
    ["closed", 400_000, 400_000],
    ["closed", 1_200_000, 1_000_000],
    ["closed", 0, 0],
    ["closed", null, null],
    ["won", 0, 0],
  ] as const;

  test.each(OUTCOMES)(
    "first seen %s reporting %s: the row is created holding %s",
    async (status, reported, stored) => {
      seedPayment("pay_ten", 1_000_000);

      await event("created", status, reported);

      expect(disputeStatus("disp_ten")).toBe(status.toUpperCase());
      expect(recorded()).toBe(stored);
    },
  );

  test.each(OUTCOMES)(
    "the webhook's verdict %s reporting %s stores %s on the write that moves the status",
    async (status, reported, stored) => {
      seedPayment("pay_ten", 1_000_000);
      await event("created", "open", 0);
      expect(recorded() ?? null).toBeNull();

      // Only won and lost have their own event; every other ending arrives as closed.
      const name = status === "won" || status === "lost" ? status : "closed";
      await event(name, status, reported);

      expect(disputeStatus("disp_ten")).toBe(status.toUpperCase());
      expect(recorded()).toBe(stored);
    },
  );

  test.each(OUTCOMES)(
    "the poll adopting %s reporting %s stores %s on the write that moves the status",
    async (status, reported, stored) => {
      seedPayment("pay_ten", 1_000_000);
      await event("created", "open", 0);
      mockGetRazorpayDispute.mockResolvedValue({
        disputeId: TEN.id,
        status,
        evidence: {},
        isChargeRefundable: false,
        dueAt: undefined,
        paymentId: TEN.payment_id,
        amountDeductedPaise: reported,
      });

      const run = await reconcileDisputes();

      expect(run).toMatchObject({ reconciledCount: 1, errors: [] });
      expect(recorded()).toBe(stored);
    },
  );

  const decidedAt = () =>
    world.disputes.find((d) => d.disputeId === TEN.id)?.decidedAt;

  test("each writer stamps when the dispute was decided on the write that moves it to its verdict, and a later fill leaves it", async () => {
    seedPayment("pay_ten", 1_000_000);
    await event("created", "open", 0);
    expect(decidedAt() ?? null).toBeNull();

    const before = Date.now();
    await event("closed", "closed", null);
    const stamped = decidedAt();
    expect(stamped).toBeInstanceOf(Date);
    expect((stamped as Date).getTime()).toBeGreaterThanOrEqual(before);

    await event("closed", "closed", 400_000);
    expect(recorded()).toBe(400_000);
    expect(decidedAt()).toBe(stamped);
  });

  test("a dispute first seen decided is stamped on the write that creates it", async () => {
    seedPayment("pay_ten", 1_000_000);
    await event("created", "won", 0);
    expect(decidedAt()).toBeInstanceOf(Date);
  });

  test("the poll's adoption of a verdict stamps it", async () => {
    seedPayment("pay_ten", 1_000_000);
    await event("created", "open", 0);
    mockGetRazorpayDispute.mockResolvedValue({
      disputeId: TEN.id,
      status: "won",
      evidence: {},
      isChargeRefundable: false,
      dueAt: undefined,
      paymentId: TEN.payment_id,
      amountDeductedPaise: 0,
    });

    await reconcileDisputes();

    expect(decidedAt()).toBeInstanceOf(Date);
  });

  test("a warning closed and then re-opened into a loss with no figure: the 0 does not survive as the loss's figure", async () => {
    seedPayment("pay_ten", 1_000_000);
    await event("created", "warning_needs_response", 0);
    await event("closed", "warning_closed", 0);
    expect(recorded()).toBe(0);

    await deliver("payment.dispute.action_required", {
      ...TEN,
      status: "open",
      phase: "chargeback",
    });
    expect(disputeStatus("disp_ten")).toBe("NEEDS_RESPONSE");
    expect(recorded()).toBeNull();

    await event("lost", "lost", null);

    expect(recorded()).toBeNull();
    expect(refundable()).toBe(0);
  });

  describe("a closed row whose figure was never stored", () => {
    /**
     * A closed row with no figure: deferred by this runtime (decision stamp
     * set), or left by the runtime before the column existed (no stamp),
     * which settled a closure with no figure as won.
     */
    function seedUnrecorded(decidedAt: Date | null = new Date()): void {
      seedPayment("pay_ten", 1_000_000);
      const at = new Date();
      world.disputes.push({
        id: "dsp_row_old",
        disputeId: TEN.id,
        paymentId: "pay_ten",
        status: "CLOSED",
        amountPaise: 1_000_000,
        deductedAmountPaise: null,
        decidedAt,
        currency: "INR",
        reason: "Goods not received",
        createdAt: at,
        updatedAt: at,
      });
    }
    /** No status move, no notice, no error: only what the figure itself settles. */
    const quiet = () => {
      expect(disputeStatus("disp_ten")).toBe("CLOSED");
      expect(world.disputes).toHaveLength(1);
      expect(notifyDisputeResolved).not.toHaveBeenCalled();
      expect(errorEvents()).toHaveLength(0);
    };
    const verdicts = () =>
      mockBookingCalls
        .filter((c) => c.did === "verdict")
        .map((c) => c.args.settledAs);
    const chargebacks = () =>
      mockPostLedgerTxn.mock.calls.map(
        (c) => (c[1] as { idempotencyKey: string }).idempotencyKey,
      );

    test("counts in full, so nothing is refundable while the figure is not known", () => {
      seedUnrecorded();

      expect(refundable()).toBe(0);
    });

    test.each([["created"], ["closed"]])(
      "a replayed %s event carrying the figure fills it, 6,000 rupees become refundable, and the loss is settled on 4,000 once",
      async (name) => {
        seedUnrecorded();

        await event(name, "closed", 400_000);

        expect(recorded()).toBe(400_000);
        expect(refundable()).toBe(600_000);
        expect(chargebacks()).toEqual(["chargeback:disp_ten"]);
        expect(mockMintRefundCreditNote).toHaveBeenCalledTimes(1);
        expect(mockMintRefundCreditNote.mock.calls[0][1]).toMatchObject({
          amountPaise: 400_000,
        });
        expect(verdicts()).toEqual(["lost"]);
        quiet();

        // A stored figure is never replaced by a later one, and nothing settles twice.
        await event(name, "closed", 900_000);

        expect(recorded()).toBe(400_000);
        expect(chargebacks()).toEqual(["chargeback:disp_ten"]);
        expect(verdicts()).toEqual(["lost"]);
        quiet();
      },
    );

    test("a row the old runtime settled as won takes its 4,000 figure with nothing settled again, and one finding shows both numbers", async () => {
      seedUnrecorded(null);

      await event("closed", "closed", 400_000);
      await event("closed", "closed", 400_000);

      expect(recorded()).toBe(400_000);
      expect(chargebacks()).toEqual([]);
      expect(mockMintRefundCreditNote).not.toHaveBeenCalled();
      expect(verdicts()).toEqual([]);
      const findings = world.events.filter(
        (e) => e.correlationId === "dispute-figure-mismatch:dsp_row_old",
      );
      expect(findings).toHaveLength(1);
      expect(findings[0].context).toMatchObject({
        bookedPaise: 0,
        figurePaise: 400_000,
      });
      quiet();
    });

    test("a row the old runtime settled as won whose figure is 0 is recorded with no finding", async () => {
      seedUnrecorded(null);

      await event("closed", "closed", 0);

      expect(recorded()).toBe(0);
      expect(
        world.events.filter((e) =>
          String(e.correlationId).startsWith("dispute-figure-mismatch:"),
        ),
      ).toHaveLength(0);
    });

    test("a replay closed with nothing taken fills an explicit 0, and the whole payment is refundable", async () => {
      seedUnrecorded();

      await event("closed", "closed", 0);

      expect(recorded()).toBe(0);
      expect(refundable()).toBe(1_000_000);
      expect(chargebacks()).toEqual([]);
      expect(verdicts()).toEqual(["won"]);
      quiet();
    });

    test("an owed refund on a booking that is not a released seat is made due by the figure, and not netted", async () => {
      seedUnrecorded();
      const payment = world.payments[0];
      Object.assign(payment, {
        refundOwedKey: "event-cancel:cls_1:pay:pay_ten",
        refundOwedPaise: 600_000,
        refundOwedNextAt: new Date(Date.now() + 3_600_000),
      });

      await event("closed", "closed", 400_000);

      expect(payment).toMatchObject({
        refundOwedKey: "event-cancel:cls_1:pay:pay_ten",
        refundOwedPaise: 600_000,
        refundOwedNextAt: null,
      });
      quiet();
    });

    test("a replay with no figure leaves it not known", async () => {
      seedUnrecorded();

      await event("closed", "closed", null);

      expect(recorded()).toBeNull();
      expect(refundable()).toBe(0);
      expect(chargebacks()).toEqual([]);
      expect(verdicts()).toEqual([]);
      quiet();
    });
  });
});

// ---------------------------------------------------------------------------
// Entry 1: a change out of a terminal status is recorded, never dropped.
// ---------------------------------------------------------------------------

describe("a terminal dispute that the gateway reports differently", () => {
  const SUB = { id: "disp_sub", payment_id: "pay_gw_pay_sub", amount: 600_000 };

  test("won then lost on one id writes one ERROR event and moves no status or money", async () => {
    seedMentorship();
    await deliver("payment.dispute.created", {
      ...SUB,
      status: "open",
      phase: "chargeback",
    });
    await deliver("payment.dispute.won", {
      ...SUB,
      status: "won",
      phase: "chargeback",
    });

    await deliver("payment.dispute.lost", {
      ...SUB,
      status: "lost",
      phase: "chargeback",
      amount_deducted: 600_000,
    });

    expect(disputeStatus("disp_sub")).toBe("WON");
    expect(holds.expert.map((e) => [e.status, e.refundedSharePaise])).toEqual(
      Array(4).fill(["PENDING", 0]),
    );
    expect(holds.holds.every((h) => h.releasedAt !== null)).toBe(true);
    expect(mockPostLedgerTxn).not.toHaveBeenCalled();
    expect(mockApplyReversal).not.toHaveBeenCalled();
    expect(mockMintConsumerCreditNote).not.toHaveBeenCalled();
    expect(errorEvents()).toHaveLength(1);
    expect(errorEvents()[0].context).toMatchObject({
      disputeId: "disp_sub",
      paymentId: "pay_sub",
      storedStatus: "WON",
      incomingStatus: "lost",
      phase: "chargeback",
    });
  });

  test("a created event in phase pre_arbitration on a won dispute writes the event", async () => {
    seedMentorship();
    await deliver("payment.dispute.created", {
      ...SUB,
      status: "open",
      phase: "chargeback",
    });
    await deliver("payment.dispute.won", {
      ...SUB,
      status: "won",
      phase: "chargeback",
    });

    await deliver("payment.dispute.created", {
      ...SUB,
      status: "open",
      phase: "pre_arbitration",
    });

    expect(world.disputes).toHaveLength(1);
    expect(disputeStatus("disp_sub")).toBe("WON");
    expect(holds.expert.every((e) => e.status === "PENDING")).toBe(true);
    expect(errorEvents()).toHaveLength(1);
    expect(errorEvents()[0].context).toMatchObject({
      disputeId: "disp_sub",
      paymentId: "pay_sub",
      storedStatus: "WON",
      incomingStatus: "open",
      phase: "pre_arbitration",
    });
  });

  test.each([
    [undefined, 0],
    ["chargeback", 0],
    ["pre_arbitration", 1],
  ])(
    "a redelivered won in phase %s writes %i events",
    async (phase, expected) => {
      seedMentorship();
      await deliver("payment.dispute.created", {
        ...SUB,
        status: "open",
        phase: "chargeback",
      });
      await deliver("payment.dispute.won", {
        ...SUB,
        status: "won",
        phase: "chargeback",
      });

      await deliver("payment.dispute.won", { ...SUB, status: "won", phase });

      expect(disputeStatus("disp_sub")).toBe("WON");
      expect(errorEvents()).toHaveLength(expected);
    },
  );

  test("a terminal change retried at commit records once, and telemetry leaves after the commit", async () => {
    seedMentorship();
    await deliver("payment.dispute.created", {
      ...SUB,
      status: "open",
      phase: "chargeback",
    });
    await deliver("payment.dispute.won", {
      ...SUB,
      status: "won",
      phase: "chargeback",
    });

    abortNextCommit = true;
    await deliver("payment.dispute.lost", {
      ...SUB,
      status: "lost",
      phase: "chargeback",
    });

    expect(errorEvents()).toHaveLength(1);
    const lines = mockTelemetry.filter((t) =>
      t.message.includes("disp_sub is WON"),
    );
    expect(lines).toEqual([{ message: expect.any(String), inTx: false }]);
  });

  test("the sweeper's re-drive of one delivery adds no event; another delivery does", async () => {
    seedMentorship();
    await deliver("payment.dispute.created", {
      ...SUB,
      status: "open",
      phase: "chargeback",
    });
    await deliver("payment.dispute.won", {
      ...SUB,
      status: "won",
      phase: "chargeback",
    });
    const lost = { ...SUB, status: "lost", phase: "chargeback" };

    await deliver(
      "payment.dispute.lost",
      lost,
      "payment.dispute.lost:disp_sub:rzp_1",
    );
    await deliver(
      "payment.dispute.lost",
      lost,
      "payment.dispute.lost:disp_sub:rzp_1",
    );
    expect(errorEvents()).toHaveLength(1);

    await deliver(
      "payment.dispute.lost",
      lost,
      "payment.dispute.lost:disp_sub:rzp_2",
    );
    expect(errorEvents()).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Entry 2: a LOST that reports nothing deducted settles on the disputed amount.
// ---------------------------------------------------------------------------

describe("the amount a lost dispute settles on, through each caller", () => {
  const TRIAL = {
    id: "disp_trial",
    payment_id: "pay_gw_pay_trial",
    amount: 11_300,
  };
  const SUB_DISPUTE = {
    id: "disp_sub",
    payment_id: "pay_gw_pay_sub",
    amount: 600_000,
  };

  /** Opens the dispute by webhook, then delivers the verdict by the webhook or the poll. */
  async function verdict(
    caller: "webhook" | "poll",
    status: "lost" | "closed",
    amountDeducted: number | null,
    abortVerdictCommit = false,
  ): Promise<void> {
    await deliver("payment.dispute.created", {
      ...TRIAL,
      status: "open",
      phase: "chargeback",
    });
    abortNextCommit = abortVerdictCommit;
    if (caller === "webhook") {
      await deliver(`payment.dispute.${status}`, {
        ...TRIAL,
        status,
        phase: "chargeback",
        amount_deducted: amountDeducted,
      });
      return;
    }
    mockGetRazorpayDispute.mockResolvedValue({
      disputeId: TRIAL.id,
      status,
      evidence: {},
      isChargeRefundable: false,
      dueAt: undefined,
      paymentId: TRIAL.payment_id,
      amountDeductedPaise: amountDeducted,
    });
    const run = await reconcileDisputes();
    expect(run).toMatchObject({ reconciledCount: 1, errors: [] });
  }

  function settledOn(): {
    share: [string, number] | undefined;
    clawbacks: number[];
    journals: string[];
    creditNotes: number[];
  } {
    const row = ce("ce_trial");
    return {
      share: row && [row.status, row.refundedSharePaise],
      clawbacks: mockApplyReversal.mock.calls.map(
        (c) => (c[1] as { amountPaise: number }).amountPaise,
      ),
      journals: mockPostLedgerTxn.mock.calls.map(
        (c) => (c[1] as { idempotencyKey: string }).idempotencyKey,
      ),
      creditNotes: mockMintConsumerCreditNote.mock.calls.map(
        (c) => (c[1] as { amountPaise: number }).amountPaise,
      ),
    };
  }

  const FULL_LOSS = {
    share: ["REFUNDED", 9_040],
    clawbacks: [9_040],
    journals: ["chargeback:disp_trial"],
    creditNotes: [11_300],
  };

  /** The ₹7 above the disputed amount is owed back by the gateway. */
  const FULL_LOSS_AND_OVER = {
    ...FULL_LOSS,
    journals: [
      "chargeback:disp_trial",
      "gateway-receivable:pay_trial:disp_trial",
    ],
  };

  const NOTHING_FINAL = {
    share: ["PAID", 0],
    clawbacks: [],
    journals: [],
    creditNotes: [],
  };
  const SETTLED_ON_5000 = {
    share: ["PAID", 4_000], // floor(9040 × 5000 / 11300)
    clawbacks: [4_000],
    journals: ["chargeback:disp_trial"],
    creditNotes: [5_000],
  };
  const verdicts = () => mockBookingCalls.filter((c) => c.did === "verdict");
  /** The gateway's figure delivered by a replay of the decided status. */
  const figureArrives = (status: "lost" | "closed", paise: number) =>
    deliver(`payment.dispute.${status}`, {
      ...TRIAL,
      status,
      phase: "chargeback",
      amount_deducted: paise,
    });

  test.each([
    ["webhook", "lost", 0],
    ["webhook", "lost", null],
    ["poll", "lost", 0],
    ["poll", "lost", null],
    ["webhook", "closed", null],
    ["poll", "closed", null],
  ] as const)(
    "%s: %s reporting %s books nothing final and leaves the booking frozen",
    async (caller, status, reported) => {
      seedPaidTrial();
      await verdict(caller, status, reported);

      expect(disputeStatus("disp_trial")).toBe(status.toUpperCase());
      expect(settledOn()).toEqual(NOTHING_FINAL);
      expect(mockMintRefundCreditNote).not.toHaveBeenCalled();
      expect(verdicts()).toEqual([]);
    },
  );

  test.each([
    ["webhook", "lost"],
    ["poll", "lost"],
    ["webhook", "closed"],
    ["poll", "closed"],
  ] as const)(
    "%s: %s with no figure, then 5,000 delivered twice: settled once on 5,000, with one booking verdict",
    async (caller, status) => {
      seedPaidTrial();
      await verdict(caller, status, null);

      await figureArrives(status, 5_000);
      await figureArrives(status, 5_000);

      expect(settledOn()).toEqual(SETTLED_ON_5000);
      expect(mockMintRefundCreditNote).toHaveBeenCalledTimes(1);
      expect(verdicts()).toEqual([
        expect.objectContaining({
          args: expect.objectContaining({ settledAs: "lost" }),
          inTx: true,
        }),
      ]);
    },
  );

  describe("an operator recording the figure from the gateway's dashboard", () => {
    const rowId = () =>
      String(world.disputes.find((d) => d.disputeId === TRIAL.id)?.id);
    const record = (paise: number) =>
      mockRunTransaction((t) => recordDisputeDeductionTx(t, rowId(), paise));

    test("settles once on it, and a webhook replay carrying a figure afterwards settles nothing", async () => {
      seedPaidTrial();
      await verdict("webhook", "lost", null);

      await expect(record(5_000)).resolves.toMatchObject({
        deductedAmountPaise: 5_000,
      });
      await figureArrives("lost", 5_000);

      expect(settledOn()).toEqual(SETTLED_ON_5000);
      expect(verdicts()).toHaveLength(1);
    });

    test("is refused once the figure is recorded, so a webhook that won first is not settled twice", async () => {
      seedPaidTrial();
      await verdict("webhook", "lost", null);
      await figureArrives("lost", 5_000);

      await expect(record(5_000)).rejects.toMatchObject({
        code: "FIGURE_ALREADY_RECORDED",
      });
      expect(settledOn()).toEqual(SETTLED_ON_5000);
    });

    test.each([
      ["a lost dispute recorded as 0: a loss took money", "lost", 0],
      ["more than was disputed", "lost", 11_301],
    ] as const)("refuses %s", async (_label, status, paise) => {
      seedPaidTrial();
      await verdict("webhook", status, null);

      await expect(record(paise)).rejects.toMatchObject({
        code: "INVALID_FIGURE",
      });
      expect(settledOn()).toEqual(NOTHING_FINAL);
    });

    test("refuses a dispute that is not waiting for its figure", async () => {
      seedPaidTrial();
      await deliver("payment.dispute.created", {
        ...TRIAL,
        status: "open",
        phase: "chargeback",
      });

      await expect(record(5_000)).rejects.toMatchObject({
        code: "NOT_AWAITING_FIGURE",
      });
    });
  });

  test("a loss with no figure whose figure arrives as 0 releases the holds and settles the booking in the platform's favour, once", async () => {
    seedMentorship();
    await deliver("payment.dispute.created", {
      ...SUB_DISPUTE,
      status: "open",
      phase: "chargeback",
    });
    await deliver("payment.dispute.closed", {
      ...SUB_DISPUTE,
      status: "closed",
      phase: "chargeback",
      amount_deducted: null,
    });
    expect(ce("ce_sub_1")?.status).toBe("HELD");

    await deliver("payment.dispute.closed", {
      ...SUB_DISPUTE,
      status: "closed",
      phase: "chargeback",
      amount_deducted: 0,
    });

    expect(ce("ce_sub_1")?.status).toBe("PENDING");
    expect(mockPostLedgerTxn).not.toHaveBeenCalled();
    expect(verdicts()).toEqual([
      expect.objectContaining({
        args: expect.objectContaining({ settledAs: "won" }),
      }),
    ]);
  });

  test.each(["webhook", "poll"] as const)(
    "%s: a differing deduction retried at commit records once, and telemetry leaves after the commit",
    async (caller) => {
      seedPaidTrial();
      await verdict(caller, "lost", 5_000, true);

      expect(settledOn().share).toEqual(["PAID", 4_000]);
      expect(infoEvents()).toHaveLength(1);
      const lines = mockTelemetry.filter((t) =>
        t.message.includes("reported 5000 paise deducted"),
      );
      expect(lines).toEqual([{ message: expect.any(String), inTx: false }]);
    },
  );

  test.each(["webhook", "poll"] as const)(
    "%s: LOST with a smaller figure settles on it and records the difference",
    async (caller) => {
      seedPaidTrial();
      await verdict(caller, "lost", 5_000);

      expect(settledOn()).toEqual({
        share: ["PAID", 4_000], // floor(9040 × 5000 / 11300)
        clawbacks: [4_000],
        journals: ["chargeback:disp_trial"],
        creditNotes: [5_000],
      });
      expect(infoEvents()).toHaveLength(1);
      expect(infoEvents()[0].context).toMatchObject({
        reportedDeductedPaise: 5_000,
        disputedPaise: 11_300,
        settledPaise: 5_000,
      });
    },
  );

  test.each(["webhook", "poll"] as const)(
    "%s: LOST with a deduction above the disputed amount settles on the disputed amount",
    async (caller) => {
      seedPaidTrial();
      await verdict(caller, "lost", 12_000);

      expect(settledOn()).toEqual(FULL_LOSS_AND_OVER);
      expect(infoEvents()).toHaveLength(1);
      expect(infoEvents()[0].context).toMatchObject({
        reportedDeductedPaise: 12_000,
        disputedPaise: 11_300,
        settledPaise: 11_300,
      });
      // The ₹7 above the disputed amount is one item on the Refunds list.
      expect(
        world.events
          .filter((e) =>
            String(e.correlationId).startsWith("dispute-figure-mismatch:"),
          )
          .map(
            (e) =>
              (e.context as { overDeductedPaise?: number }).overDeductedPaise,
          ),
      ).toEqual([700]);
    },
  );

  test("CLOSED with a deduction above the disputed amount settles on the disputed amount", async () => {
    seedPaidTrial();
    await verdict("webhook", "closed", 12_000);

    expect(settledOn()).toEqual(FULL_LOSS_AND_OVER);
  });

  test("a partial loss prorates each share on integers", async () => {
    seedPaidTrial();
    await verdict("webhook", "lost", 7_700);

    // 9040 × 7700 / 11300 is exactly 6160; the same product in floating point floors to 6159.
    expect(settledOn()).toMatchObject({
      share: ["PAID", 6_160],
      clawbacks: [6_160],
      creditNotes: [7_700],
    });
  });

  test("a full loss books the paid share net of TDS on integers", async () => {
    seedPaidTrial();
    Object.assign(ce("ce_trial")!, {
      payout: {
        status: "COMPLETED",
        amountPaise: 9_040,
        tdsAmountPaise: 1_000,
      },
    });
    // The tax reversal gives back the 1000 withheld on the share.
    (
      (await import("@/lib/payments/tax/tds-service")) as unknown as {
        recordTdsReversal: Mock;
      }
    ).recordTdsReversal.mockResolvedValueOnce({ reversedPaise: 1_000 });
    await verdict("webhook", "lost", 11_300);

    // The share less the tax given back: 9040 − 1000.
    expect(settledOn()).toMatchObject({
      share: ["REFUNDED", 9_040],
      clawbacks: [8_040],
      creditNotes: [11_300],
    });
  });

  test.each([
    [
      "webhook",
      0,
      { share: ["PAID", 0], clawbacks: [], journals: [], creditNotes: [] },
    ],
    [
      "poll",
      0,
      { share: ["PAID", 0], clawbacks: [], journals: [], creditNotes: [] },
    ],
    ["webhook", 11_300, FULL_LOSS],
    ["poll", 11_300, FULL_LOSS],
  ] as const)(
    "%s: CLOSED with %i deducted keeps its rule",
    async (caller, deducted, expected) => {
      seedPaidTrial();
      await verdict(caller, "closed", deducted);

      expect(disputeStatus("disp_trial")).toBe("CLOSED");
      expect(settledOn()).toEqual(expected);
      expect(infoEvents()).toHaveLength(0);
    },
  );
});
