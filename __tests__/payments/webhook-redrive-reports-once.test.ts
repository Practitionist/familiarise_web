/**
 * @jest-environment node
 */

/**
 * An unmatched capture the stuck-event sweeper keeps re-driving reaches Sentry
 * once per event (its first failure, then once per change of failure kind),
 * while every re-drive is counted on the run's summary. Real sweeper, real
 * dispatch; the WebhookEvent row lives in memory so its stored error carries
 * from tick to tick as it does across instances.
 */

jest.mock("@sentry/core", () => jest.requireMock("@sentry/nextjs"));
jest.mock("@sentry/nextjs", () => ({
  setTag: jest.fn(),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
  getCurrentScope: () => ({ setTag: jest.fn() }),
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    fmt: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((acc, s, i) => acc + s + String(values[i] ?? ""), ""),
  },
}));

type Row = {
  eventId: string;
  eventType: string;
  provider: string;
  payload: unknown;
  receivedAt: Date;
  claimedAt: Date | null;
  isProcessed: boolean;
  deferCount: number;
  error: string | null;
};
const store: { row: Row | null } = { row: null };

function matches(where: Record<string, unknown>, row: Row): boolean {
  if (where.eventId !== undefined && where.eventId !== row.eventId)
    return false;
  if (where.processed !== undefined && where.processed !== row.isProcessed)
    return false;
  if ("claimedAt" in where) {
    const want = where.claimedAt as Date | null;
    if ((want?.getTime() ?? null) !== (row.claimedAt?.getTime() ?? null))
      return false;
  }
  if (typeof where.error === "string" && where.error !== row.error)
    return false;
  return true;
}

function apply(data: Record<string, unknown>, row: Row): void {
  for (const [key, value] of Object.entries(data)) {
    if (key === "deferCount") {
      row.deferCount += (value as { increment: number }).increment;
    } else if (key in row) {
      (row as Record<string, unknown>)[key] = value;
    }
  }
}

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    webhookEvent: {
      findMany: jest.fn(async () =>
        store.row && !store.row.isProcessed ? [{ ...store.row }] : [],
      ),
      findUnique: jest.fn(async () =>
        store.row
          ? {
              error: store.row.error,
              processed: store.row.isProcessed,
              claimedAt: store.row.claimedAt,
            }
          : null,
      ),
      updateMany: jest.fn(
        async (args: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          if (!store.row || !matches(args.where, store.row)) {
            return { count: 0 };
          }
          apply(args.data, store.row);
          return { count: 1 };
        },
      ),
    },
    payment: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    digitalProductPurchase: { findUnique: jest.fn().mockResolvedValue(null) },
    organizationInvoice: { findUnique: jest.fn().mockResolvedValue(null) },
    walletTopUp: { findUnique: jest.fn().mockResolvedValue(null) },
  },
}));

const handlePaymentSuccess = jest.fn();
const razorpayClient: { current: unknown } = { current: null };
jest.mock("../../app/api/webhooks/utils", () => {
  const eventLog = jest.requireActual("../../lib/webhooks/event-log");
  return {
    __esModule: true,
    handlePaymentSuccess: (...a: unknown[]) => handlePaymentSuccess(...a),
    handlePaymentFailure: jest.fn(),
    handleOrgPaymentSuccess: jest.fn(),
    handleOrgPaymentFailure: jest.fn(),
    handleRefundCreated: jest.fn(),
    handleDisputeCreated: jest.fn(),
    handleDisputeUpdated: jest.fn(),
    handleRazorpayPayoutWebhook: jest.fn(),
    markWebhookEventProcessed: eventLog.markWebhookEventProcessed,
    DeferSignal: class DeferSignal {},
  };
});
jest.mock("../../lib/payments/webhooks/overage-handlers", () => ({
  handleOverageMemberSuccess: jest.fn(),
  handleOverageMemberFailure: jest.fn(),
}));
jest.mock("../../lib/payments/webhooks/digital-product-purchase", () => ({
  handleDigitalProductPurchaseSuccess: jest.fn(),
  handleDigitalProductPurchaseFailure: jest.fn(),
}));
jest.mock("../../lib/payments/payouts/reverse-penny-drop", () => ({
  handleFundAccountValidationWebhook: jest.fn(),
}));
jest.mock("../../lib/payments/core/razorpay", () => ({
  getRazorpayClient: () => razorpayClient.current,
  withRazorpaySdkTimeout: (_op: string, call: () => unknown) => call(),
}));
jest.mock("../../lib/payments/ledger/gateway-fee", () => ({
  postGatewayFee: jest.fn(),
}));
jest.mock("../../lib/payments/payer-instruments", () => ({
  recordPayerInstruments: jest.fn(),
}));
jest.mock("../../lib/stream/webhook-dispatch", () => ({
  processStreamEvent: jest.fn(),
}));
jest.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: jest.requireActual("../fixtures/lock-mocks").runWithLease,
}));
// The console row keeps its real once-per-id-set rule; it never pages here.
const knownStandingIds = new Set<string>();
jest.mock("../../lib/observability/standing-finding", () => ({
  reportStandingFinding: async (
    args: { ids: string[] },
    report?: () => void,
  ) => {
    if (args.ids.every((id) => knownStandingIds.has(id))) return false;
    args.ids.forEach((id) => knownStandingIds.add(id));
    report?.();
    return true;
  },
}));

import * as Sentry from "@sentry/nextjs";
import { processRazorpayWebhookEvent } from "../../app/api/webhooks/razorpay-dispatch";
import { sweepStuckWebhookEvents } from "../../scripts/cleanup/sweep-stuck-webhook-events";
import { reclaimStaleProcessingWebhookEvent } from "../../lib/stream/webhook-receipt";
import { CaptureTimeUnknownError } from "../../lib/payments/webhooks/capture-time";

const ORDER = "order_Unmatched00001";
const EVENT_ID = `order.paid:${ORDER}:evt_1`;
const orderPaid = {
  entity: "event",
  account_id: "acc_1",
  event: "order.paid",
  contains: ["order"],
  created_at: 1_764_000_060,
  payload: {
    order: {
      entity: {
        id: ORDER,
        amount: 50_000,
        currency: "INR",
        status: "paid",
        notes: {},
      },
    },
  },
};

function sentryEvents(): number {
  return (
    (Sentry.captureException as jest.Mock).mock.calls.length +
    (Sentry.captureMessage as jest.Mock).mock.calls.length
  );
}

function storeRow(over: Partial<Row> = {}): void {
  store.row = {
    eventId: EVENT_ID,
    eventType: "order.paid",
    provider: "RAZORPAY",
    payload: orderPaid,
    receivedAt: new Date(Date.now() - 60 * 60_000),
    claimedAt: null,
    isProcessed: false,
    deferCount: 0,
    error: null,
    ...over,
  };
}

async function tick() {
  // Each tick runs after the row's claim has gone stale.
  if (store.row?.claimedAt) {
    store.row.claimedAt = new Date(store.row.claimedAt.getTime() - 3_600_000);
  }
  return sweepStuckWebhookEvents({ staleMinutes: 6 });
}

beforeEach(() => {
  jest.clearAllMocks();
  razorpayClient.current = null;
  knownStandingIds.clear();
  handlePaymentSuccess.mockRejectedValue(
    new Error(`Payment record not found for intent: ${ORDER}`),
  );
});

describe("re-driving an unmatched capture", () => {
  it("three ticks on a stuck event yield one Sentry capture and three counted re-drives", async () => {
    storeRow();

    const runs = [await tick(), await tick(), await tick()];

    expect(handlePaymentSuccess).toHaveBeenCalledTimes(3);
    expect(sentryEvents()).toBe(1);
    expect(runs.map((r) => r.redriven)).toEqual([1, 1, 1]);
    expect(runs.map((r) => r.repeatFailures)).toEqual([0, 1, 1]);
    expect(runs.map((r) => r.stillFailing)).toEqual([1, 1, 1]);
  });

  it("a failure first met on the webhook delivery is not reported again by the ticks", async () => {
    storeRow();
    await processRazorpayWebhookEvent(orderPaid, "order.paid", EVENT_ID, {
      claimedAt: null,
    });
    expect(sentryEvents()).toBe(1);

    const runs = [await tick(), await tick(), await tick()];

    expect(sentryEvents()).toBe(1);
    expect(runs.map((r) => r.repeatFailures)).toEqual([1, 1, 1]);
  });

  it("a change of failure kind is reported once more, then counted", async () => {
    storeRow();
    await tick();
    handlePaymentSuccess.mockRejectedValue(new Error("Query read timeout"));

    const runs = [await tick(), await tick()];

    expect(sentryEvents()).toBe(2);
    expect(runs.map((r) => r.repeatFailures)).toEqual([0, 1]);
  });

  it("a gateway redelivery of a failed event repeating the stored failure is not reported", async () => {
    storeRow({ error: `Payment record not found for intent: ${ORDER}` });

    await processRazorpayWebhookEvent(
      orderPaid,
      "order.paid",
      EVENT_ID,
      { claimedAt: null },
      store.row!.receivedAt,
      { priorError: `Payment record not found for intent: ${ORDER}` },
    );

    expect(sentryEvents()).toBe(0);
    expect(store.row?.error).toContain("Payment record not found");
  });

  it("a refund event's failed payment lookup on a sweeper re-drive is left to the run", async () => {
    razorpayClient.current = {
      payments: { fetch: jest.fn().mockRejectedValue(new Error("502")) },
    };
    const refundEvent = {
      entity: "event",
      account_id: "acc_1",
      event: "refund.processed",
      contains: ["refund"],
      payload: {
        refund: {
          entity: {
            id: "rfnd_1",
            payment_id: "pay_1",
            amount: 50_000,
            status: "processed",
            notes: {},
          },
        },
      },
    };

    storeRow({
      eventId: "refund.processed:rfnd_1:evt_1",
      eventType: "refund.processed",
      payload: refundEvent,
    });

    await processRazorpayWebhookEvent(
      refundEvent,
      "refund.processed",
      "refund.processed:rfnd_1:evt_1",
      { claimedAt: null },
      new Date(),
      { priorError: null, callerReports: true },
    );

    expect(sentryEvents()).toBe(0);
  });

  it("a worker that claims a reported event and dies leaves its failure for the next worker", async () => {
    const reported = `Payment record not found for intent: ${ORDER}`;
    storeRow({ error: reported });

    // Claimed, then the instance froze before writing any outcome.
    await reclaimStaleProcessingWebhookEvent(EVENT_ID, null, reported);
    expect(store.row?.error).toBe(`in flight after: ${reported}`);
    const run = await tick();

    expect(sentryEvents()).toBe(0);
    expect(run.repeatFailures).toBe(1);
  });

  it("a failure, a deferral, then the same failure pages once", async () => {
    storeRow();
    await tick();
    handlePaymentSuccess.mockRejectedValueOnce(
      new CaptureTimeUnknownError(ORDER),
    );
    const deferredRun = await tick();
    const lastRun = await tick();

    expect(deferredRun).toMatchObject({ deferred: 1, stillFailing: 0 });
    expect(lastRun.repeatFailures).toBe(1);
    expect(sentryEvents()).toBe(1);
  });
});
