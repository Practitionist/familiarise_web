/**
 * @vitest-environment node
 */

/**
 * Refund discovery pass: which listed refunds reach the refund webhook's
 * handler, what the pass itself writes (nothing), and how its position moves.
 * The handler is mocked here; the rows it writes are the database tier's.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const mockReadCheckpoint = vi.hoisted(() => vi.fn());
vi.mock("../../lib/cron/with-cron-lock", () => ({
  readJobCheckpoint: (...a: unknown[]) => mockReadCheckpoint(...a),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    refund: { findMany: vi.fn(), findUnique: vi.fn() },
    payment: { findMany: vi.fn() },
    parkedCaptureRefund: { findMany: vi.fn(async () => []) },
  },
}));

const mockList = vi.hoisted(() => vi.fn());
const mockFetchPayment = vi.hoisted(() => vi.fn());
const mockFetchRefund = vi.hoisted(() => vi.fn());
let mockHasClient = vi.hoisted(() => true);
vi.mock("../../lib/payments/core/razorpay", () => ({
  listRazorpayRefundsCreatedBetween: (...a: unknown[]) => mockList(...a),
  fetchRazorpayRefundEntity: (...a: unknown[]) => mockFetchRefund(...a),
  getRazorpayClient: () =>
    mockHasClient
      ? { payments: { fetch: (...a: unknown[]) => mockFetchPayment(...a) } }
      : null,
  withRazorpaySdkTimeout: (_op: string, call: () => Promise<unknown>) => call(),
}));

class MockDeferSignal {
  constructor(readonly reason: string) {}
}
const mockHandleRefundCreated = vi.hoisted(() => vi.fn());
vi.mock("../../app/api/webhooks/utils", () => ({
  DeferSignal: MockDeferSignal,
  handleRefundCreated: (...a: unknown[]) => mockHandleRefundCreated(...a),
}));

const mockStanding = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/standing-finding", () => ({
  reportStandingFinding: async (args: unknown, report?: () => void) => {
    mockStanding(args);
    report?.();
    return true;
  },
}));
vi.mock("../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../lib/observability/report")>(
    "../../lib/observability/report",
  )),
  reportSentryMessage: vi.fn(),
}));

import { reportSentryMessage } from "../../lib/observability/report";
import prisma from "../../lib/prisma";
import { GatewayCurrencyError } from "../../lib/payments/validation/currency-guards";
import { discoverGatewayRefunds } from "../../lib/payments/discovery/refund-discovery";

interface DiscoveryPrismaMock {
  refund: { findMany: Mock; findUnique: Mock };
  payment: { findMany: Mock };
}
const db = prisma as unknown as DiscoveryPrismaMock;

const NOW = new Date("2026-11-27T12:00:00.000Z");
const NOW_S = Math.floor(NOW.getTime() / 1000);
const DAY_S = 24 * 60 * 60;
const HOUR_S = 60 * 60;
const never = () => false;
const minutesLater = (minutes: number) =>
  new Date(NOW.getTime() + minutes * 60_000);

/** A row holds the listed capture id, so the hand-over needs no gateway read. */
const paymentHeld = () =>
  db.payment.findMany.mockResolvedValue([
    { gatewayPaymentId: "pay_cap1", paymentIntent: "order_1" },
  ]);
const noPaymentHeld = () => db.payment.findMany.mockResolvedValue([]);
const deferral = () => new MockDeferSignal("refund-before-capture");

const listed = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  payment_id: "pay_cap1",
  amount: 20_000,
  currency: "INR",
  status: "processed",
  notes: {},
  created_at: NOW_S - 600,
  ...over,
});

const fullPage = (prefix: string) =>
  Array.from({ length: 100 }, (_, i) => listed(`${prefix}_${i}`));

/** Every listed refund is already a row. */
const allKnown = () =>
  db.refund.findMany.mockImplementation(
    async (args: { where: { refundId: { in: string[] } } }) =>
      args.where.refundId.in.map((refundId) => ({ refundId })),
  );

const storedState = (state: object) =>
  mockReadCheckpoint.mockResolvedValue(JSON.stringify(state));

const positionOf = (run: { checkpoint?: string }) =>
  JSON.parse(run.checkpoint ?? "null") as {
    since: number | null;
    window: { from: number; to: number; skip: number } | null;
    cutRuns: number;
    deferred: {
      id: string;
      createdAt: number;
      triedAt: number;
      settled?: boolean;
    }[];
  };

beforeEach(() => {
  vi.clearAllMocks();
  mockHasClient = true;
  mockReadCheckpoint.mockResolvedValue(null);
  mockList.mockResolvedValue([]);
  db.refund.findMany.mockResolvedValue([]);
  db.refund.findUnique.mockResolvedValue({ id: "row_1" });
  paymentHeld();
  mockHandleRefundCreated.mockResolvedValue(undefined);
});

describe("what reaches the refund webhook's handler", () => {
  it("hands a listed refund's blank currency to the handler blank, so it is refused rather than read as INR", async () => {
    mockList.mockResolvedValue([listed("rfnd_blank", { currency: "" })]);
    db.refund.findMany.mockResolvedValue([]);

    await discoverGatewayRefunds(never, NOW);

    expect(mockHandleRefundCreated.mock.calls[0][3]).toBe("");
  });

  it("hands a refund the database does not hold to handleRefundCreated as its webhook would, and leaves a known one alone", async () => {
    mockList.mockResolvedValue([
      listed("rfnd_new", { notes: { reservationId: "res_1" } }),
      listed("rfnd_known"),
    ]);
    db.refund.findMany.mockResolvedValue([{ refundId: "rfnd_known" }]);

    const run = await discoverGatewayRefunds(never, NOW);

    expect(mockHandleRefundCreated).toHaveBeenCalledTimes(1);
    expect(mockHandleRefundCreated).toHaveBeenCalledWith(
      "rfnd_new",
      "order_1",
      20_000,
      "INR",
      "processed",
      "pay_cap1",
      { reservationId: "res_1" },
      undefined,
    );
    expect(mockFetchPayment).not.toHaveBeenCalled();
    expect(run).toMatchObject({
      listed: 2,
      imported: 1,
      alreadyKnown: 1,
      unknownPayment: 0,
      stoppedShort: null,
      errors: [],
    });
  });

  it("reads the gateway payment when no row holds its id, and passes on its order and whether it was captured", async () => {
    mockList.mockResolvedValue([listed("rfnd_new", { payment_id: "pay_x" })]);
    noPaymentHeld();
    mockFetchPayment.mockResolvedValue({
      id: "pay_x",
      order_id: "order_x",
      captured: false,
    });

    await discoverGatewayRefunds(never, NOW);

    expect(mockFetchPayment).toHaveBeenCalledWith("pay_x");
    expect(mockHandleRefundCreated).toHaveBeenCalledWith(
      "rfnd_new",
      "order_x",
      20_000,
      "INR",
      "processed",
      "pay_x",
      {},
      false,
    );
  });

  it("still hands the refund over by its capture id when the gateway payment cannot be read, and keeps the read's error", async () => {
    mockList.mockResolvedValue([listed("rfnd_new", { payment_id: "pay_x" })]);
    noPaymentHeld();
    mockFetchPayment.mockRejectedValue(new Error("Razorpay SDK timed out"));
    db.refund.findUnique.mockResolvedValue(null);

    const run = await discoverGatewayRefunds(never, NOW);

    expect(mockHandleRefundCreated).toHaveBeenCalledWith(
      "rfnd_new",
      "pay_x",
      20_000,
      "INR",
      "processed",
      "pay_x",
      {},
      undefined,
    );
    expect(run.errors).toEqual([
      "Refund rfnd_new payment read: Razorpay SDK timed out",
    ]);
    expect(run).toMatchObject({ noRefundRow: 1 });
    expect(positionOf(run).deferred).toEqual([]);
  });

  it("never hands over a refund the gateway lists as failed", async () => {
    mockList.mockResolvedValue([listed("rfnd_failed", { status: "failed" })]);

    const run = await discoverGatewayRefunds(never, NOW);

    expect(mockHandleRefundCreated).not.toHaveBeenCalled();
    expect(run).toMatchObject({ listed: 1, gatewayFailed: 1, imported: 0 });
  });

  it("reports a refund whose payment the database does not know once, with its id, and still moves on", async () => {
    mockList.mockResolvedValue([listed("rfnd_orphan")]);
    mockHandleRefundCreated.mockResolvedValue(
      new MockDeferSignal("refund-before-capture"),
    );

    const run = await discoverGatewayRefunds(never, NOW);

    expect(run).toMatchObject({ unknownPayment: 1, imported: 0, errors: [] });
    expect(mockStanding).toHaveBeenCalledTimes(1);
    expect(mockStanding).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "reconcile-pending-refunds:discovery-unknown-payment",
        ids: ["rfnd_orphan"],
      }),
    );
    expect(db.refund.findUnique).not.toHaveBeenCalled();
    expect(positionOf(run)).toMatchObject({
      since: NOW_S,
      window: null,
      cutRuns: 0,
    });
  });

  describe("what Sentry hears", () => {
    const sent = () =>
      vi.mocked(reportSentryMessage).mock.calls.map(([, opts]) => opts?.op);
    /** A remembered refund that has reached its 7-day limit still unexplained. */
    const expiring = (over: Record<string, unknown> = {}) => {
      const created = NOW_S - 7 * DAY_S - 60;
      mockReadCheckpoint.mockResolvedValue(
        JSON.stringify({
          since: NOW_S - 900,
          window: null,
          cutRuns: 0,
          deferred: [
            { id: "rfnd_old", createdAt: created, triedAt: created, ...over },
          ],
        }),
      );
      mockList.mockResolvedValue([listed("rfnd_new")]);
      mockHandleRefundCreated.mockResolvedValue(deferral());
    };
    const withKey = async (key: string) => {
      vi.stubEnv("RAZORPAY_KEY_ID", key);
      await discoverGatewayRefunds(never, NOW);
      vi.unstubAllEnvs();
    };

    it("hears nothing of an unexplained refund with a test key, though each is recorded", async () => {
      expiring();
      await withKey("rzp_test_1");
      expect(mockStanding.mock.calls.map(([args]) => args.key)).toEqual([
        "reconcile-pending-refunds:discovery-unknown-payment",
        "reconcile-pending-refunds:discovery-not-held",
      ]);
      expect(sent()).toEqual([]);
    });

    it("hears of both with a live key, the given-up ones as one issue", async () => {
      expiring();
      await withKey("rzp_live_1");
      expect(sent()).toEqual([
        "refund-discovery.unknown-payment",
        "refund-discovery.not-held",
      ]);
      expect(vi.mocked(reportSentryMessage).mock.calls[1][1]).toMatchObject({
        level: "error",
        fingerprint: ["refund-discovery", "not-held"],
      });
    });

    it("hears of a hand-over that kept failing whatever the key", async () => {
      expiring({ failures: 2 });
      await withKey("rzp_test_1");
      expect(sent()).toEqual(["refund-discovery.not-held"]);
      // Its own key, so an id already recorded as waiting cannot silence it.
      expect(mockStanding.mock.calls.map(([args]) => args.key)).toContain(
        "reconcile-pending-refunds:discovery-not-held-failed",
      );
    });
  });

  it("counts a refund the handler booked without a Refund row apart from an import", async () => {
    mockList.mockResolvedValue([listed("rfnd_topup")]);
    db.refund.findUnique.mockResolvedValue(null);

    const run = await discoverGatewayRefunds(never, NOW);

    expect(run).toMatchObject({ imported: 0, noRefundRow: 1 });
  });
});

describe("a refund the handler defers", () => {
  const CREATED = NOW_S - 3 * DAY_S;
  const early = (over: Record<string, unknown> = {}) =>
    listed("rfnd_early", { created_at: CREATED, ...over });
  const resume = (run: { checkpoint?: string }) =>
    mockReadCheckpoint.mockResolvedValue(run.checkpoint);

  it("keeps the next window open back to its creation and is imported once its payment is recorded", async () => {
    mockList.mockResolvedValue([early()]);
    mockHandleRefundCreated.mockResolvedValue(deferral());

    const first = await discoverGatewayRefunds(never, NOW);

    expect(first).toMatchObject({ unknownPayment: 1, imported: 0 });
    expect(positionOf(first)).toEqual({
      since: NOW_S,
      window: null,
      cutRuns: 0,
      deferred: [{ id: "rfnd_early", createdAt: CREATED, triedAt: NOW_S }],
    });

    // The capture is recorded; the next run's window still reaches the refund.
    mockHandleRefundCreated.mockResolvedValue(undefined);
    resume(first);
    const second = await discoverGatewayRefunds(never, minutesLater(15));

    expect(mockList).toHaveBeenLastCalledWith(
      { from: CREATED - 1, to: NOW_S + 900 },
      100,
      0,
    );
    expect(mockHandleRefundCreated).toHaveBeenCalledTimes(2);
    expect(second).toMatchObject({ imported: 1, unknownPayment: 0 });
    expect(positionOf(second).deferred).toEqual([]);

    resume(second);
    await discoverGatewayRefunds(never, minutesLater(30));

    expect(mockList).toHaveBeenLastCalledWith(
      { from: NOW_S + 900 - DAY_S, to: NOW_S + 1800 },
      100,
      0,
    );
  });

  it("holds the window without a gateway read on every run when no row holds its capture id: the next try is six hours later", async () => {
    noPaymentHeld();
    mockFetchPayment.mockResolvedValue({ id: "pay_cap1", order_id: "order_x" });
    mockList.mockResolvedValue([early()]);
    mockHandleRefundCreated.mockResolvedValue(deferral());

    const first = await discoverGatewayRefunds(never, NOW);
    resume(first);
    const soon = await discoverGatewayRefunds(never, minutesLater(15));

    expect(mockFetchPayment).toHaveBeenCalledTimes(1);
    expect(mockHandleRefundCreated).toHaveBeenCalledTimes(1);
    expect(soon).toMatchObject({ waiting: 1, unknownPayment: 0 });
    expect(positionOf(soon).deferred).toEqual([
      { id: "rfnd_early", createdAt: CREATED, triedAt: NOW_S },
    ]);
    expect(mockStanding).toHaveBeenLastCalledWith(
      expect.objectContaining({
        key: "reconcile-pending-refunds:discovery-unknown-payment",
        ids: ["rfnd_early"],
      }),
    );

    resume(soon);
    await discoverGatewayRefunds(never, minutesLater(6 * 60));

    expect(mockFetchPayment).toHaveBeenCalledTimes(2);
    expect(mockList).toHaveBeenLastCalledWith(
      { from: CREATED - 1, to: NOW_S + 6 * HOUR_S },
      100,
      0,
    );
  });

  it("stops starting gateway-read hand-overs once five were deferred in a run, and remembers the rest as due", async () => {
    noPaymentHeld();
    mockFetchPayment.mockResolvedValue({ id: "pay_cap1", order_id: "order_x" });
    mockList.mockResolvedValue(
      Array.from({ length: 6 }, (_, i) => listed(`rfnd_orphan_${i}`)),
    );
    mockHandleRefundCreated.mockResolvedValue(deferral());

    const run = await discoverGatewayRefunds(never, NOW);

    expect(mockFetchPayment).toHaveBeenCalledTimes(5);
    expect(run).toMatchObject({ unknownPayment: 5, waiting: 1, notHeld: 0 });
    expect(positionOf(run).deferred).toHaveLength(6);
    expect(positionOf(run).since).toBe(NOW_S);
    // The sixth was never handed over, so it is not reported as deferred by the handler.
    const findings = mockStanding.mock.calls.map(([finding]) => finding);
    expect(findings).toEqual([
      expect.objectContaining({
        key: "reconcile-pending-refunds:discovery-unknown-payment",
        ids: [0, 1, 2, 3, 4].map((i) => `rfnd_orphan_${i}`),
        message: expect.stringContaining("deferred by the handler"),
      }),
      expect.objectContaining({
        key: "reconcile-pending-refunds:discovery-not-attempted",
        ids: ["rfnd_orphan_5"],
        message: expect.stringContaining("were not handed over"),
      }),
    ]);
  });

  it("reports a refund it never handed over because a hundred deferrals are remembered as not attempted, not as deferred", async () => {
    noPaymentHeld();
    storedState({
      since: NOW_S - 900,
      window: null,
      cutRuns: 0,
      deferred: Array.from({ length: 100 }, (_, i) => ({
        id: `rfnd_held_${i}`,
        createdAt: NOW_S - 1200,
        triedAt: NOW_S - 900,
      })),
    });
    mockList.mockResolvedValue([listed("rfnd_extra")]);

    const run = await discoverGatewayRefunds(never, NOW);

    expect(mockHandleRefundCreated).not.toHaveBeenCalled();
    expect(run).toMatchObject({ notHeld: 1, unknownPayment: 0 });
    expect(mockStanding.mock.calls.map(([finding]) => finding)).toEqual([
      expect.objectContaining({
        key: "reconcile-pending-refunds:discovery-not-attempted",
        ids: ["rfnd_extra"],
        message: expect.stringContaining("were not handed over"),
      }),
    ]);
  });

  it("reports a refund that expires without ever being handed over as never handed over, not as deferred", async () => {
    noPaymentHeld();
    mockFetchPayment.mockResolvedValue({ id: "pay_cap1", order_id: "order_x" });
    mockList.mockResolvedValue([
      ...Array.from({ length: 5 }, (_, i) => listed(`rfnd_orphan_${i}`)),
      listed("rfnd_old", { created_at: NOW_S - 7 * DAY_S }),
    ]);
    mockHandleRefundCreated.mockResolvedValue(deferral());

    const run = await discoverGatewayRefunds(never, NOW);

    expect(mockHandleRefundCreated).toHaveBeenCalledTimes(5);
    expect(run).toMatchObject({ unknownPayment: 5, notHeld: 1 });
    expect(positionOf(run).deferred.map((entry) => entry.id)).not.toContain(
      "rfnd_old",
    );
    const notHeld = mockStanding.mock.calls
      .map(([finding]) => finding)
      .find(
        (finding) =>
          finding.key === "reconcile-pending-refunds:discovery-not-held",
      );
    expect(notHeld.ids).toEqual(["rfnd_old"]);
    expect(notHeld.message).toContain("Never handed over: rfnd_old");
    expect(notHeld.message).not.toContain("Deferred by the handler");
  });

  it("keeps in the checkpoint whether a remembered refund was ever handed over", async () => {
    noPaymentHeld();
    mockFetchPayment.mockResolvedValue({ id: "pay_cap1", order_id: "order_x" });
    mockList.mockResolvedValue(
      Array.from({ length: 6 }, (_, i) => listed(`rfnd_orphan_${i}`)),
    );
    mockHandleRefundCreated.mockResolvedValue(deferral());

    const run = await discoverGatewayRefunds(never, NOW);

    const remembered = positionOf(run).deferred as {
      id: string;
      untried?: boolean;
    }[];
    expect(remembered.filter((entry) => entry.untried)).toEqual([
      expect.objectContaining({ id: "rfnd_orphan_5" }),
    ]);
  });

  it("does not count a gateway-read hand-over the handler took against the run's five", async () => {
    noPaymentHeld();
    mockFetchPayment.mockResolvedValue({ id: "pay_cap1", order_id: "order_x" });
    mockList.mockResolvedValue([
      ...Array.from({ length: 5 }, (_, i) => listed(`rfnd_topup_${i}`)),
      listed("rfnd_orphan"),
    ]);
    db.refund.findUnique.mockResolvedValue(null);
    mockHandleRefundCreated.mockImplementation(async (id: string) =>
      id === "rfnd_orphan" ? deferral() : undefined,
    );

    const run = await discoverGatewayRefunds(never, NOW);

    expect(mockHandleRefundCreated).toHaveBeenCalledTimes(6);
    expect(run).toMatchObject({
      noRefundRow: 5,
      unknownPayment: 1,
      waiting: 0,
    });
  });

  it("stops holding the window seven days after the gateway created it, and is reported once as no longer retried", async () => {
    const created = NOW_S - 7 * DAY_S + 600;
    storedState({
      since: NOW_S - 900,
      window: null,
      cutRuns: 0,
      deferred: [{ id: "rfnd_old", createdAt: created, triedAt: NOW_S - 900 }],
    });
    mockList.mockResolvedValue([listed("rfnd_old", { created_at: created })]);
    mockHandleRefundCreated.mockResolvedValue(deferral());

    const run = await discoverGatewayRefunds(never, minutesLater(15));

    expect(mockList).toHaveBeenCalledWith(
      { from: created - 1, to: NOW_S + 900 },
      100,
      0,
    );
    expect(run).toMatchObject({ unknownPayment: 1, notHeld: 1 });
    expect(positionOf(run)).toEqual({
      since: NOW_S + 900,
      window: null,
      cutRuns: 0,
      deferred: [],
    });
    expect(mockStanding).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "reconcile-pending-refunds:discovery-not-held",
        ids: ["rfnd_old"],
      }),
    );
  });

  it("is not held, and is reported, when a hundred deferrals are already remembered", async () => {
    storedState({
      since: NOW_S - 900,
      window: null,
      cutRuns: 0,
      deferred: Array.from({ length: 100 }, (_, i) => ({
        id: `rfnd_held_${i}`,
        createdAt: NOW_S - 1200,
        triedAt: NOW_S - 900,
      })),
    });
    mockList.mockResolvedValue([listed("rfnd_extra")]);
    mockHandleRefundCreated.mockResolvedValue(deferral());

    const run = await discoverGatewayRefunds(never, NOW);

    expect(run).toMatchObject({ unknownPayment: 1, notHeld: 1 });
    expect(positionOf(run).deferred).toHaveLength(100);
    expect(mockStanding).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "reconcile-pending-refunds:discovery-not-held",
        ids: ["rfnd_extra"],
      }),
    );
  });

  it("is forgotten when the list later shows it failed or a row already holds it", async () => {
    storedState({
      since: NOW_S - 900,
      window: null,
      cutRuns: 0,
      deferred: [
        { id: "rfnd_failed", createdAt: NOW_S - 1200, triedAt: NOW_S - 900 },
        { id: "rfnd_known", createdAt: NOW_S - 1200, triedAt: NOW_S - 900 },
      ],
    });
    mockList.mockResolvedValue([
      listed("rfnd_failed", { status: "failed" }),
      listed("rfnd_known"),
    ]);
    db.refund.findMany.mockResolvedValue([{ refundId: "rfnd_known" }]);

    const run = await discoverGatewayRefunds(never, NOW);

    expect(mockHandleRefundCreated).not.toHaveBeenCalled();
    expect(positionOf(run).deferred).toEqual([]);
  });
});

describe("a refund still pending at the gateway that gets no Refund row", () => {
  const CREATED = NOW_S - 2 * DAY_S;
  const pendingTopUp = (status: string) =>
    listed("rfnd_topup", { status, created_at: CREATED });
  const resume = (run: { checkpoint?: string }) =>
    mockReadCheckpoint.mockResolvedValue(run.checkpoint);

  it("is listed again until it is processed, handed over then, and forgotten", async () => {
    db.refund.findUnique.mockResolvedValue(null);
    mockList.mockResolvedValue([pendingTopUp("pending")]);

    const first = await discoverGatewayRefunds(never, NOW);

    expect(first).toMatchObject({ noRefundRow: 1, unknownPayment: 0 });
    expect(positionOf(first).deferred).toEqual([
      { id: "rfnd_topup", createdAt: CREATED, triedAt: NOW_S, pending: true },
    ]);
    expect(mockStanding).not.toHaveBeenCalled();

    mockList.mockResolvedValue([pendingTopUp("processed")]);
    resume(first);
    const second = await discoverGatewayRefunds(never, minutesLater(15));

    expect(mockList).toHaveBeenLastCalledWith(
      { from: CREATED - 1, to: NOW_S + 900 },
      100,
      0,
    );
    expect(mockHandleRefundCreated).toHaveBeenLastCalledWith(
      "rfnd_topup",
      "order_1",
      20_000,
      "INR",
      "processed",
      "pay_cap1",
      {},
      undefined,
    );
    expect(positionOf(second).deferred).toEqual([]);
  });

  it("is not reported while it waits out its retry time, and is still remembered, unreported, once it is 7 days old", async () => {
    noPaymentHeld();
    mockFetchPayment.mockResolvedValue({ id: "pay_cap1", order_id: "order_x" });
    db.refund.findUnique.mockResolvedValue(null);
    const created = NOW_S - 7 * DAY_S + 1800;
    mockList.mockResolvedValue([
      listed("rfnd_topup", { status: "pending", created_at: created }),
    ]);

    const first = await discoverGatewayRefunds(never, NOW);
    resume(first);
    const soon = await discoverGatewayRefunds(never, minutesLater(15));

    expect(mockHandleRefundCreated).toHaveBeenCalledTimes(1);
    expect(soon).toMatchObject({ waiting: 1, notHeld: 0 });
    expect(mockStanding).not.toHaveBeenCalled();

    // Seven days old: the window is no longer held open for it, and it is not due for a read by id yet.
    mockList.mockResolvedValue([]);
    resume(soon);
    const later = await discoverGatewayRefunds(never, minutesLater(45));

    expect(mockList).toHaveBeenLastCalledWith(
      { from: NOW_S + 900 - DAY_S, to: NOW_S + 2700 },
      100,
      0,
    );
    expect(later).toMatchObject({ notHeld: 0, polled: 0 });
    expect(mockStanding).not.toHaveBeenCalled();
    expect(positionOf(later).deferred).toEqual([
      { id: "rfnd_topup", createdAt: created, triedAt: NOW_S, pending: true },
    ]);
  });
});

describe("a remembered pending refund the listing window no longer reaches", () => {
  const pendingEntry = (id: string, daysOld: number, triedHoursAgo = 7) => ({
    id,
    createdAt: NOW_S - daysOld * DAY_S,
    triedAt: NOW_S - triedHoursAgo * HOUR_S,
    pending: true,
  });
  const remembering = (deferred: object[]) =>
    storedState({ since: NOW_S - 900, window: null, cutRuns: 0, deferred });
  const byId = (id: string, status: string, daysOld: number) => ({
    id,
    payment_id: "pay_x",
    amount: 20_000,
    currency: "INR",
    status,
    notes: {},
    created_at: NOW_S - daysOld * DAY_S,
  });
  const resume = (run: { checkpoint?: string }) =>
    mockReadCheckpoint.mockResolvedValue(run.checkpoint);

  beforeEach(() => {
    mockFetchRefund.mockReset();
    noPaymentHeld();
    mockFetchPayment.mockResolvedValue({ id: "pay_x", order_id: "order_x" });
    db.refund.findUnique.mockResolvedValue(null);
  });

  it("pending at day 7 and processed on day 12 with no webhook: read by id, handed over once, and forgotten", async () => {
    remembering([pendingEntry("rfnd_topup", 12)]);
    mockFetchRefund.mockResolvedValue(byId("rfnd_topup", "processed", 12));

    const run = await discoverGatewayRefunds(never, NOW);

    // The listing is not widened for it: the window starts a day behind the last one's end.
    expect(mockList).toHaveBeenCalledWith(
      { from: NOW_S - 900 - DAY_S, to: NOW_S },
      100,
      0,
    );
    expect(mockFetchRefund).toHaveBeenCalledWith("rfnd_topup");
    expect(mockHandleRefundCreated).toHaveBeenCalledTimes(1);
    expect(mockHandleRefundCreated).toHaveBeenCalledWith(
      "rfnd_topup",
      "order_x",
      20_000,
      "INR",
      "processed",
      "pay_x",
      {},
      undefined,
    );
    expect(run).toMatchObject({ polled: 1, noRefundRow: 1, notHeld: 0 });
    expect(positionOf(run).deferred).toEqual([]);

    resume(run);
    await discoverGatewayRefunds(never, minutesLater(15));

    expect(mockFetchRefund).toHaveBeenCalledTimes(1);
    expect(mockHandleRefundCreated).toHaveBeenCalledTimes(1);
  });

  it("still pending when read by id: not handed over, and not read again for six hours", async () => {
    remembering([pendingEntry("rfnd_topup", 12)]);
    mockFetchRefund.mockResolvedValue(byId("rfnd_topup", "pending", 12));

    const first = await discoverGatewayRefunds(never, NOW);
    resume(first);
    await discoverGatewayRefunds(never, minutesLater(15));

    expect(mockFetchRefund).toHaveBeenCalledTimes(1);
    expect(mockHandleRefundCreated).not.toHaveBeenCalled();
    expect(positionOf(first).deferred).toEqual([
      {
        id: "rfnd_topup",
        createdAt: NOW_S - 12 * DAY_S,
        triedAt: NOW_S,
        pending: true,
      },
    ]);
    expect(mockStanding).not.toHaveBeenCalled();
  });

  it("is forgotten when the read by id shows it failed", async () => {
    remembering([pendingEntry("rfnd_topup", 12)]);
    mockFetchRefund.mockResolvedValue(byId("rfnd_topup", "failed", 12));

    const run = await discoverGatewayRefunds(never, NOW);

    expect(mockHandleRefundCreated).not.toHaveBeenCalled();
    expect(run).toMatchObject({ polled: 1, gatewayFailed: 1 });
    expect(positionOf(run).deferred).toEqual([]);
  });

  it("reads at most five by id in a run, the longest-waiting first", async () => {
    remembering(
      Array.from({ length: 7 }, (_, i) =>
        pendingEntry(`rfnd_topup_${i}`, 12, 7 + i),
      ),
    );
    mockFetchRefund.mockImplementation(async (id: string) =>
      byId(id, "pending", 12),
    );

    const run = await discoverGatewayRefunds(never, NOW);

    expect(mockFetchRefund.mock.calls.map((c) => c[0])).toEqual(
      [6, 5, 4, 3, 2].map((i) => `rfnd_topup_${i}`),
    );
    expect(run).toMatchObject({ polled: 5 });
    expect(positionOf(run).deferred).toHaveLength(7);
  });

  it("stays remembered for 30 days from its creation, then leaves and is reported for an operator", async () => {
    remembering([pendingEntry("rfnd_topup", 29, 1)]);
    mockFetchRefund.mockResolvedValue(byId("rfnd_topup", "pending", 30));

    const kept = await discoverGatewayRefunds(never, NOW);

    expect(kept).toMatchObject({ notHeld: 0 });
    expect(positionOf(kept).deferred).toHaveLength(1);
    expect(mockStanding).not.toHaveBeenCalled();

    resume(kept);
    const expired = await discoverGatewayRefunds(
      never,
      minutesLater(24 * 60 + 1),
    );

    expect(expired).toMatchObject({ notHeld: 1 });
    expect(positionOf(expired).deferred).toEqual([]);
    expect(mockStanding).toHaveBeenLastCalledWith(
      expect.objectContaining({
        key: "reconcile-pending-refunds:discovery-not-held",
        ids: ["rfnd_topup"],
        message: expect.stringContaining(
          "Still pending at the gateway with no Refund row: rfnd_topup",
        ),
      }),
    );
  });

  it("seen processed by id and deferred by the handler: stays in by-id recovery, waits six hours, and is booked once its payment is recorded", async () => {
    remembering([pendingEntry("rfnd_topup", 12)]);
    mockFetchRefund.mockResolvedValue(byId("rfnd_topup", "processed", 12));
    mockHandleRefundCreated.mockResolvedValue(deferral());

    const first = await discoverGatewayRefunds(never, NOW);

    expect(first).toMatchObject({ polled: 1, unknownPayment: 1, notHeld: 0 });
    expect(positionOf(first).deferred).toEqual([
      {
        id: "rfnd_topup",
        createdAt: NOW_S - 12 * DAY_S,
        triedAt: NOW_S,
        pending: true,
        settled: true,
      },
    ]);

    mockHandleRefundCreated.mockResolvedValue(undefined);
    resume(first);
    const early = await discoverGatewayRefunds(never, minutesLater(15));
    expect(mockFetchRefund).toHaveBeenCalledTimes(1);

    resume(early);
    const later = await discoverGatewayRefunds(never, minutesLater(6 * 60));

    expect(mockFetchRefund).toHaveBeenCalledTimes(2);
    expect(later).toMatchObject({ polled: 1, noRefundRow: 1 });
    expect(positionOf(later).deferred).toEqual([]);
  });

  it("still deferred by the handler 30 days after its creation: leaves and is reported as deferred, not as pending", async () => {
    remembering([{ ...pendingEntry("rfnd_topup", 30, 1), settled: true }]);

    const run = await discoverGatewayRefunds(never, NOW);

    expect(run).toMatchObject({ polled: 0, notHeld: 1 });
    expect(positionOf(run).deferred).toEqual([]);
    expect(mockStanding).toHaveBeenLastCalledWith(
      expect.objectContaining({
        key: "reconcile-pending-refunds:discovery-not-held",
        ids: ["rfnd_topup"],
        message: expect.stringContaining("Deferred by the handler: rfnd_topup"),
      }),
    );
  });

  it("keeps the refund when a read by id fails and reads it again six hours later, however often the read fails", async () => {
    remembering([pendingEntry("rfnd_topup", 12)]);
    mockFetchRefund.mockRejectedValue(new Error("Gateway unavailable"));

    let run = await discoverGatewayRefunds(never, NOW);

    expect(run.errors).toEqual(["Refund rfnd_topup read: Gateway unavailable"]);
    for (const hours of [6, 12, 18]) {
      resume(run);
      run = await discoverGatewayRefunds(never, minutesLater(hours * 60));
    }

    expect(mockFetchRefund).toHaveBeenCalledTimes(4);
    expect(run).toMatchObject({ polled: 1, notHeld: 0 });
    expect(mockStanding).not.toHaveBeenCalled();
    expect(positionOf(run).deferred).toEqual([
      {
        id: "rfnd_topup",
        createdAt: NOW_S - 12 * DAY_S,
        triedAt: NOW_S + 18 * HOUR_S,
        pending: true,
      },
    ]);
  });
});

describe("the room kept for pending refunds", () => {
  const resume = (run: { checkpoint?: string }) =>
    mockReadCheckpoint.mockResolvedValue(run.checkpoint);

  it("remembers at most 25, reports a further one at once, and leaves the 100 deferrals their room", async () => {
    storedState({
      since: NOW_S - 900,
      window: null,
      cutRuns: 0,
      deferred: [
        ...Array.from({ length: 25 }, (_, i) => ({
          id: `rfnd_pending_${i}`,
          createdAt: NOW_S - 12 * DAY_S,
          triedAt: NOW_S - 900,
          pending: true,
        })),
        ...Array.from({ length: 99 }, (_, i) => ({
          id: `rfnd_deferred_${i}`,
          createdAt: NOW_S - 1200,
          triedAt: NOW_S - 900,
        })),
      ],
    });
    db.refund.findUnique.mockResolvedValue(null);
    mockList.mockResolvedValue([
      listed("rfnd_topup_new", { status: "pending" }),
      listed("rfnd_orphan_new"),
    ]);
    mockHandleRefundCreated.mockImplementation(async (id: string) =>
      id === "rfnd_orphan_new"
        ? new MockDeferSignal("refund-before-capture")
        : undefined,
    );

    const run = await discoverGatewayRefunds(never, NOW);

    const ids = positionOf(run).deferred.map((entry) => entry.id);
    expect(ids).toHaveLength(125);
    expect(ids).toContain("rfnd_orphan_new");
    expect(ids).not.toContain("rfnd_topup_new");
    expect(run).toMatchObject({ notHeld: 1 });
    expect(mockStanding).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "reconcile-pending-refunds:discovery-not-held",
        ids: ["rfnd_topup_new"],
        message: expect.stringContaining(
          "Pending with no Refund row while 25 such refunds are already remembered: rfnd_topup_new",
        ),
      }),
    );

    // The stored position still parses with 125 entries.
    resume(run);
    mockList.mockResolvedValue([]);
    const next = await discoverGatewayRefunds(never, minutesLater(15));
    expect(positionOf(next).deferred).toHaveLength(125);
  });

  it("does not let a deferral that turns into a pending refund past the 25: it is reported at once and forgotten", async () => {
    storedState({
      since: NOW_S - 900,
      window: null,
      cutRuns: 0,
      deferred: [
        ...Array.from({ length: 25 }, (_, i) => ({
          id: `rfnd_pending_${i}`,
          createdAt: NOW_S - 12 * DAY_S,
          triedAt: NOW_S - 900,
          pending: true,
        })),
        {
          id: "rfnd_was_deferred",
          createdAt: NOW_S - 600,
          triedAt: NOW_S - 900,
        },
      ],
    });
    db.refund.findUnique.mockResolvedValue(null);
    mockList.mockResolvedValue([
      listed("rfnd_was_deferred", { status: "pending" }),
    ]);

    const run = await discoverGatewayRefunds(never, NOW);

    expect(mockHandleRefundCreated).toHaveBeenCalledTimes(1);
    const ids = positionOf(run).deferred.map((entry) => entry.id);
    expect(ids).toHaveLength(25);
    expect(ids).not.toContain("rfnd_was_deferred");
    expect(mockStanding).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "reconcile-pending-refunds:discovery-not-held",
        ids: ["rfnd_was_deferred"],
        message: expect.stringContaining(
          "Pending with no Refund row while 25 such refunds are already remembered: rfnd_was_deferred",
        ),
      }),
    );
  });
});

describe("a remembered pending refund the list now shows processed", () => {
  const rememberedPending = (createdAt: number) =>
    storedState({
      since: NOW_S - 900,
      window: null,
      cutRuns: 0,
      deferred: [
        { id: "rfnd_topup", createdAt, triedAt: NOW_S - 900, pending: true },
      ],
    });

  it("is handed over at once, without waiting out the retry time", async () => {
    noPaymentHeld();
    mockFetchPayment.mockResolvedValue({ id: "pay_cap1", order_id: "order_x" });
    db.refund.findUnique.mockResolvedValue(null);
    rememberedPending(NOW_S - 2 * DAY_S);
    mockList.mockResolvedValue([
      listed("rfnd_topup", { created_at: NOW_S - 2 * DAY_S }),
    ]);

    const run = await discoverGatewayRefunds(never, NOW);

    expect(mockHandleRefundCreated).toHaveBeenCalledTimes(1);
    expect(mockHandleRefundCreated.mock.calls[0][4]).toBe("processed");
    expect(run).toMatchObject({ noRefundRow: 1, waiting: 0 });
    expect(positionOf(run).deferred).toEqual([]);
  });

  it("waits out the retry time after the handler deferred it, like any deferral that costs a gateway read", async () => {
    noPaymentHeld();
    storedState({
      since: NOW_S - 900,
      window: null,
      cutRuns: 0,
      deferred: [
        {
          id: "rfnd_topup",
          createdAt: NOW_S - 2 * DAY_S,
          triedAt: NOW_S - 900,
          pending: true,
          settled: true,
        },
      ],
    });
    mockList.mockResolvedValue([
      listed("rfnd_topup", { created_at: NOW_S - 2 * DAY_S }),
    ]);

    const run = await discoverGatewayRefunds(never, NOW);

    expect(mockHandleRefundCreated).not.toHaveBeenCalled();
    expect(run).toMatchObject({ waiting: 1 });
    expect(positionOf(run).deferred).toEqual([
      expect.objectContaining({ id: "rfnd_topup", triedAt: NOW_S - 900 }),
    ]);
  });

  it("is kept, not expired as pending, when the run has no turn left for it at 7 days", async () => {
    noPaymentHeld();
    mockFetchPayment.mockResolvedValue({ id: "pay_cap1", order_id: "order_x" });
    const created = NOW_S - 7 * DAY_S;
    rememberedPending(created);
    mockList.mockResolvedValue([
      ...Array.from({ length: 5 }, (_, i) => listed(`rfnd_orphan_${i}`)),
      listed("rfnd_topup", { created_at: created }),
    ]);
    mockHandleRefundCreated.mockResolvedValue(deferral());

    const run = await discoverGatewayRefunds(never, NOW);

    expect(mockHandleRefundCreated).toHaveBeenCalledTimes(5);
    expect(run).toMatchObject({ notHeld: 0 });
    expect(positionOf(run).deferred).toContainEqual(
      expect.objectContaining({ id: "rfnd_topup", settled: true }),
    );
    const keys = mockStanding.mock.calls.map(([finding]) => finding.key);
    expect(keys).not.toContain("reconcile-pending-refunds:discovery-not-held");
  });

  it("is still kept when a later run resumes the window past its page and ends it", async () => {
    const created = NOW_S - 7 * DAY_S;
    storedState({
      since: NOW_S - 900,
      window: { from: created - 1, to: NOW_S, skip: 300 },
      cutRuns: 1,
      deferred: [
        {
          id: "rfnd_topup",
          createdAt: created,
          triedAt: NOW_S - 7 * HOUR_S,
          pending: true,
          settled: true,
        },
      ],
    });
    mockList.mockResolvedValue([]);

    const run = await discoverGatewayRefunds(never, minutesLater(15));

    expect(mockList).toHaveBeenCalledWith(
      { from: created - 1, to: NOW_S },
      100,
      300,
    );
    expect(run).toMatchObject({ notHeld: 0 });
    expect(positionOf(run)).toMatchObject({ since: NOW_S, window: null });
    expect(positionOf(run).deferred).toContainEqual(
      expect.objectContaining({ id: "rfnd_topup", settled: true }),
    );
    expect(mockStanding).not.toHaveBeenCalled();
  });

  it("loses the mark when a later listing shows it pending again", async () => {
    noPaymentHeld();
    mockFetchPayment.mockResolvedValue({ id: "pay_cap1", order_id: "order_x" });
    db.refund.findUnique.mockResolvedValue(null);
    const created = NOW_S - 2 * DAY_S;
    storedState({
      since: NOW_S - 900,
      window: null,
      cutRuns: 0,
      deferred: [
        {
          id: "rfnd_topup",
          createdAt: created,
          triedAt: NOW_S - 7 * HOUR_S,
          pending: true,
          settled: true,
        },
      ],
    });
    mockList.mockResolvedValue([
      listed("rfnd_topup", { status: "pending", created_at: created }),
    ]);

    const run = await discoverGatewayRefunds(never, NOW);

    expect(positionOf(run).deferred).toEqual([
      { id: "rfnd_topup", createdAt: created, triedAt: NOW_S, pending: true },
    ]);
  });
});

describe("the window and its position", () => {
  it("looks back seven days on the first run and moves the position to the window's end", async () => {
    const run = await discoverGatewayRefunds(never, NOW);

    expect(mockReadCheckpoint).toHaveBeenCalledWith(
      "reconcile-pending-refunds",
    );
    expect(mockList).toHaveBeenCalledWith(
      { from: NOW_S - 7 * DAY_S, to: NOW_S },
      100,
      0,
    );
    expect(positionOf(run)).toEqual({
      since: NOW_S,
      window: null,
      cutRuns: 0,
      deferred: [],
    });
  });

  it("re-reads the day behind the stored position", async () => {
    storedState({ since: NOW_S - 900, window: null, cutRuns: 0 });

    await discoverGatewayRefunds(never, NOW);

    expect(mockList).toHaveBeenCalledWith(
      { from: NOW_S - 900 - DAY_S, to: NOW_S },
      100,
      0,
    );
  });

  it("stops at the page bound, names it, and resumes the same window after the pages it handled", async () => {
    allKnown();
    mockList.mockImplementation(async (_w: unknown, _c: number, skip: number) =>
      fullPage(`rfnd_${skip}`),
    );

    const first = await discoverGatewayRefunds(never, NOW);

    expect(mockList).toHaveBeenCalledTimes(3);
    expect(first.stoppedShort).toEqual({ bound: "pages", pagesHandled: 3 });
    expect(positionOf(first)).toEqual({
      since: null,
      window: { from: NOW_S - 7 * DAY_S, to: NOW_S, skip: 300 },
      cutRuns: 1,
      deferred: [],
    });

    mockList.mockClear();
    mockList.mockResolvedValue([listed("rfnd_last")]);
    mockReadCheckpoint.mockResolvedValue(first.checkpoint);
    const later = new Date(NOW.getTime() + 15 * 60_000);
    const second = await discoverGatewayRefunds(never, later);

    expect(mockList).toHaveBeenCalledWith(
      { from: NOW_S - 7 * DAY_S, to: NOW_S },
      100,
      300,
    );
    expect(second.stoppedShort).toBeNull();
    expect(positionOf(second)).toEqual({
      since: NOW_S,
      window: null,
      cutRuns: 0,
      deferred: [],
    });
  });

  it("stops at the run deadline inside a page, and the next run resumes at the refund it had not started", async () => {
    // A top-up refund: handed over with no Refund row, so every listing hands it over again.
    db.refund.findUnique.mockResolvedValue(null);
    mockList.mockResolvedValue([listed("rfnd_topup"), listed("rfnd_b")]);
    let handed = 0;
    mockHandleRefundCreated.mockImplementation(async () => {
      handed++;
    });

    const run = await discoverGatewayRefunds(() => handed >= 1, NOW);

    expect(mockHandleRefundCreated).toHaveBeenCalledTimes(1);
    expect(run.stoppedShort).toEqual({ bound: "deadline", pagesHandled: 0 });
    expect(positionOf(run)).toEqual({
      since: null,
      window: { from: NOW_S - 7 * DAY_S, to: NOW_S, skip: 1 },
      cutRuns: 1,
      deferred: [],
    });

    mockReadCheckpoint.mockResolvedValue(run.checkpoint);
    mockList.mockResolvedValue([listed("rfnd_b")]);
    const next = await discoverGatewayRefunds(
      () => handed >= 2,
      minutesLater(15),
    );

    expect(mockList).toHaveBeenLastCalledWith(
      { from: NOW_S - 7 * DAY_S, to: NOW_S },
      100,
      1,
    );
    expect(mockHandleRefundCreated.mock.calls.map((c) => c[0])).toEqual([
      "rfnd_topup",
      "rfnd_b",
    ]);
    expect(positionOf(next).window).toBeNull();
  });

  it("moves past a refund whose hand-over throws, and holds the next window open to try it again", async () => {
    const created = NOW_S - 2 * DAY_S;
    mockList.mockResolvedValue([
      listed("rfnd_bad", { created_at: created }),
      listed("rfnd_good"),
    ]);
    mockHandleRefundCreated
      .mockRejectedValueOnce(new Error("could not serialize access"))
      .mockResolvedValue(undefined);

    const first = await discoverGatewayRefunds(never, NOW);

    expect(mockHandleRefundCreated).toHaveBeenCalledTimes(2);
    expect(first.errors).toEqual([
      "Refund rfnd_bad: could not serialize access",
    ]);
    expect(first).toMatchObject({
      imported: 1,
      notHeld: 0,
      stoppedShort: null,
    });
    expect(positionOf(first)).toEqual({
      since: NOW_S,
      window: null,
      cutRuns: 0,
      deferred: [
        {
          id: "rfnd_bad",
          createdAt: created,
          triedAt: NOW_S - 6 * HOUR_S,
          failures: 1,
        },
      ],
    });

    mockList.mockResolvedValue([listed("rfnd_bad", { created_at: created })]);
    mockReadCheckpoint.mockResolvedValue(first.checkpoint);
    const second = await discoverGatewayRefunds(never, minutesLater(15));

    expect(mockList).toHaveBeenLastCalledWith(
      { from: created - 1, to: NOW_S + 900 },
      100,
      0,
    );
    expect(second).toMatchObject({ imported: 1, errors: [] });
    expect(positionOf(second).deferred).toEqual([]);
  });

  it("gives up at once on a refund refused for its currency", async () => {
    mockList.mockResolvedValue([listed("rfnd_usd", { currency: "USD" })]);
    mockHandleRefundCreated.mockRejectedValue(
      new GatewayCurrencyError("Unsupported currency code from gateway: USD"),
    );

    const first = await discoverGatewayRefunds(never, NOW);

    expect(first).toMatchObject({ notHeld: 1, imported: 0 });
    mockReadCheckpoint.mockResolvedValue(first.checkpoint);
    await discoverGatewayRefunds(never, minutesLater(15));
    expect(mockHandleRefundCreated).toHaveBeenCalledTimes(1);
  });

  it("no longer marks a refund as never handed over once its hand-over has thrown", async () => {
    storedState({
      since: NOW_S - 900,
      window: null,
      cutRuns: 0,
      deferred: [
        {
          id: "rfnd_bad",
          createdAt: NOW_S - 600,
          triedAt: NOW_S - 7 * HOUR_S,
          untried: true,
        },
      ],
    });
    mockList.mockResolvedValue([listed("rfnd_bad")]);
    mockHandleRefundCreated.mockRejectedValue(new Error("ledger refused"));

    const run = await discoverGatewayRefunds(never, NOW);

    expect(positionOf(run).deferred).toEqual([
      {
        id: "rfnd_bad",
        createdAt: NOW_S - 600,
        triedAt: NOW_S - 6 * HOUR_S,
        failures: 1,
      },
    ]);
  });

  it("stops handing over a refund after three failed hand-overs, reports it by id, and no longer holds the window for it", async () => {
    const created = NOW_S - 2 * DAY_S;
    storedState({
      since: NOW_S - 900,
      window: null,
      cutRuns: 0,
      deferred: [
        {
          id: "rfnd_bad",
          createdAt: created,
          triedAt: NOW_S - 7 * HOUR_S,
          failures: 2,
        },
      ],
    });
    mockList.mockResolvedValue([listed("rfnd_bad", { created_at: created })]);
    mockHandleRefundCreated.mockRejectedValue(new Error("ledger refused"));

    const third = await discoverGatewayRefunds(never, NOW);

    expect(third).toMatchObject({ notHeld: 1 });
    expect(mockStanding).toHaveBeenLastCalledWith(
      expect.objectContaining({
        key: "reconcile-pending-refunds:discovery-not-held-failed",
        ids: ["rfnd_bad"],
        message: expect.stringContaining("Hand-over kept failing: rfnd_bad"),
      }),
    );

    // The list still shows it on the fourth pass: it is passed over, not handed over again.
    mockReadCheckpoint.mockResolvedValue(third.checkpoint);
    const fourth = await discoverGatewayRefunds(never, minutesLater(15));

    expect(fourth).toMatchObject({ listed: 1, notHeld: 1, errors: [] });
    expect(mockHandleRefundCreated).toHaveBeenCalledTimes(1);
    expect(mockList).toHaveBeenLastCalledWith(
      { from: NOW_S - DAY_S, to: NOW_S + 900 },
      100,
      0,
    );
  });

  it("keeps the position it reached when a database read fails on a later page", async () => {
    mockList.mockImplementation(async (_w: unknown, _c: number, skip: number) =>
      fullPage(`rfnd_${skip}`),
    );
    db.refund.findMany
      .mockImplementationOnce(
        async (args: { where: { refundId: { in: string[] } } }) =>
          args.where.refundId.in.map((refundId) => ({ refundId })),
      )
      .mockRejectedValueOnce(new Error("connection terminated"));

    const run = await discoverGatewayRefunds(never, NOW);

    expect(run.errors).toEqual(["Refund lookup: connection terminated"]);
    expect(run).toMatchObject({ listed: 200, alreadyKnown: 100 });
    expect(positionOf(run)).toEqual({
      since: null,
      window: { from: NOW_S - 7 * DAY_S, to: NOW_S, skip: 100 },
      cutRuns: 0,
      deferred: [],
    });
  });

  it("still returns its position when a finding cannot be recorded", async () => {
    mockList.mockResolvedValue([listed("rfnd_orphan")]);
    mockHandleRefundCreated.mockResolvedValue(deferral());
    mockStanding.mockImplementationOnce(() => {
      throw new Error("system event insert failed");
    });

    const run = await discoverGatewayRefunds(never, NOW);

    expect(run.errors).toEqual([
      "Refund discovery findings: system event insert failed",
    ]);
    expect(positionOf(run)).toMatchObject({ since: NOW_S, window: null });
  });

  it("keeps its position when the list call fails", async () => {
    storedState({ since: NOW_S - 900, window: null, cutRuns: 0 });
    mockList.mockRejectedValue(new Error("Razorpay SDK refunds.all timed out"));

    const run = await discoverGatewayRefunds(never, NOW);

    expect(run.errors).toEqual([
      "Refund list: Razorpay SDK refunds.all timed out",
    ]);
    expect(positionOf(run)).toEqual({
      since: NOW_S - 900,
      window: { from: NOW_S - 900 - DAY_S, to: NOW_S, skip: 0 },
      cutRuns: 0,
      deferred: [],
    });
  });

  it("raises the standing finding when a bound cuts the pass on a second run in a row", async () => {
    allKnown();
    mockList.mockImplementation(async (_w: unknown, _c: number, skip: number) =>
      fullPage(`rfnd_${skip}`),
    );
    storedState({
      since: null,
      window: { from: NOW_S - 7 * DAY_S, to: NOW_S, skip: 300 },
      cutRuns: 1,
    });

    const run = await discoverGatewayRefunds(never, NOW);

    expect(positionOf(run).cutRuns).toBe(2);
    expect(mockStanding).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "reconcile-pending-refunds:discovery-cut",
        ids: ["pages"],
      }),
    );
  });

  it("does nothing and keeps the stored position when the gateway keys are absent", async () => {
    mockHasClient = false;

    const run = await discoverGatewayRefunds(never, NOW);

    expect(run.skipped).toBe(
      "RAZORPAY_KEY_ID or RAZORPAY_SECRET not configured",
    );
    expect(run.checkpoint).toBeUndefined();
    expect(mockList).not.toHaveBeenCalled();
  });
});
