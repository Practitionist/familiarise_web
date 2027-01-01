/**
 * @vitest-environment node
 */

/**
 * Dispute discovery pass: which listed disputes reach the dispute webhook's
 * handlers and in what order, what the pass writes itself (nothing), and how
 * its place in the list moves. The handlers are mocked here.
 */

import "./harness-booking-disputes-only";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const mockReadCheckpoint = vi.hoisted(() => vi.fn());
vi.mock("../../lib/cron/with-cron-lock", () => ({
  readJobCheckpoint: (...a: unknown[]) => mockReadCheckpoint(...a),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    dispute: { findMany: vi.fn(), findUnique: vi.fn() },
    payment: { findMany: vi.fn() },
  },
}));

const mockList = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/core/razorpay-disputes", () => ({
  listRazorpayDisputes: (...a: unknown[]) => mockList(...a),
}));
let mockHasClient = vi.hoisted(() => true);
vi.mock("../../lib/payments/core/razorpay", () => ({
  getRazorpayClient: () => (mockHasClient ? {} : null),
}));

class MockDeferSignal {
  constructor(readonly reason: string) {}
}
const mockCalls: string[] = vi.hoisted(() => []);
const mockHandleDisputeCreated = vi.hoisted(() => vi.fn());
/** The status each dispute the create path was handed would be stored in, as the real handler stores it. */
const mockCreatedStatus = vi.hoisted(() => new Map<string, string>());
const mockHandleDisputeUpdated = vi.hoisted(() => vi.fn());
vi.mock("../../app/api/webhooks/utils", () => ({
  DeferSignal: MockDeferSignal,
  handleDisputeCreated: async (...a: unknown[]) => {
    mockCalls.push("created");
    const outcome = await mockHandleDisputeCreated(...a);
    if (!(outcome instanceof MockDeferSignal)) {
      mockCreatedStatus.set(String(a[0]), String(a[5]));
    }
    return outcome;
  },
  handleDisputeUpdated: (...a: unknown[]) => {
    mockCalls.push("updated");
    return mockHandleDisputeUpdated(...a);
  },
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

import prisma from "../../lib/prisma";
import { GatewayCurrencyError } from "../../lib/payments/validation/currency-guards";
import { discoverGatewayDisputes } from "../../lib/payments/discovery/dispute-discovery";
import { mapDisputeStatus } from "../../lib/payments/dispute-status";

interface DiscoveryPrismaMock {
  dispute: { findMany: Mock; findUnique: Mock };
  payment: { findMany: Mock };
}
const db = prisma as unknown as DiscoveryPrismaMock;

const never = () => false;
const NOW = new Date("2026-11-27T12:00:00.000Z");
const NOW_S = Math.floor(NOW.getTime() / 1000);
const HOUR_S = 60 * 60;
const hoursLater = (hours: number) =>
  new Date(NOW.getTime() + hours * HOUR_S * 1000);

/** Every listed payment id is the capture id of a payment row, so no hand-over needs a gateway read. */
const allPaymentsHeld = () =>
  db.payment.findMany.mockImplementation(
    async (args: { where: { gatewayPaymentId: { in: string[] } } }) =>
      args.where.gatewayPaymentId.in.map((gatewayPaymentId) => ({
        gatewayPaymentId,
      })),
  );

const deferral = (id: string) =>
  new MockDeferSignal(`dispute_before_payment:${id}`);

const listed = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  payment_id: "pay_cap1",
  amount: 50_000,
  currency: "INR",
  status: "open",
  phase: "chargeback",
  reason_code: "goods_not_received",
  respond_by: 1_800_000_000,
  amount_deducted: 0,
  ...over,
});

const fullPage = (prefix: string) =>
  Array.from({ length: 100 }, (_, i) => listed(`${prefix}_${i}`));

/** The rows the database holds, by gateway dispute id. */
const held = (rows: Record<string, string>) =>
  db.dispute.findMany.mockImplementation(
    async (args: { where: { disputeId: { in: string[] } } }) =>
      args.where.disputeId.in
        .filter((id) => id in rows)
        .map((disputeId) => ({ disputeId, status: rows[disputeId] })),
  );

/** Every listed dispute is a row in the status the gateway lists. */
const allKnownOpen = () =>
  db.dispute.findMany.mockImplementation(
    async (args: { where: { disputeId: { in: string[] } } }) =>
      args.where.disputeId.in.map((disputeId) => ({
        disputeId,
        status: "NEEDS_RESPONSE",
      })),
  );

const positionOf = (run: { checkpoint?: string }) =>
  JSON.parse(run.checkpoint ?? "null") as {
    skip: number;
    cutRuns: number;
    deferred: { id: string; triedAt: number }[];
  };

beforeEach(() => {
  vi.clearAllMocks();
  mockCalls.length = 0;
  mockHasClient = true;
  mockReadCheckpoint.mockResolvedValue(null);
  mockList.mockResolvedValue([]);
  db.dispute.findMany.mockResolvedValue([]);
  mockCreatedStatus.clear();
  db.dispute.findUnique.mockImplementation(
    async ({ where }: { where: { disputeId: string } }) => {
      const status = mockCreatedStatus.get(where.disputeId);
      return status === undefined ? null : { status: mapDisputeStatus(status) };
    },
  );
  allPaymentsHeld();
  mockHandleDisputeCreated.mockResolvedValue(undefined);
  mockHandleDisputeUpdated.mockResolvedValue(undefined);
});

describe("a dispute the database does not hold", () => {
  it("goes through handleDisputeCreated with its listed status, with no per-call alert", async () => {
    mockList.mockResolvedValue([
      listed("disp_new", { reason_description: "Goods not received" }),
    ]);

    const run = await discoverGatewayDisputes(never);

    expect(mockHandleDisputeCreated).toHaveBeenCalledWith(
      "disp_new",
      "pay_cap1",
      50_000,
      "INR",
      "Goods not received",
      "open",
      1_800_000_000,
      false,
      {
        isRedrive: true,
        phase: "chargeback",
        webhookEventId: "dispute-discovery:disp_new:open:chargeback",
        amountDeductedPaise: 0,
      },
    );
    expect(mockHandleDisputeUpdated).not.toHaveBeenCalled();
    expect(run).toMatchObject({ listed: 1, imported: 1, errors: [] });
  });

  it("counts a dispute a webhook stored first, in another status, as not adopted rather than imported", async () => {
    mockList.mockResolvedValue([listed("disp_raced", { status: "lost" })]);
    // The webhook wrote the row between the page read and the create; the handler leaves it as it is.
    mockHandleDisputeCreated.mockResolvedValue(undefined);
    db.dispute.findUnique.mockResolvedValue({ status: "UNDER_REVIEW" });

    const run = await discoverGatewayDisputes(never);

    expect(run).toMatchObject({ imported: 0, notAdopted: 1, errors: [] });
  });

  it("hands a dispute listed as already decided to the handler once, as decided, with its deduction and no invented opening", async () => {
    mockList.mockResolvedValue([
      listed("disp_lost", { status: "lost", amount_deducted: 50_000 }),
    ]);

    const run = await discoverGatewayDisputes(never);

    expect(mockCalls).toEqual(["created"]);
    expect(mockHandleDisputeCreated).toHaveBeenCalledWith(
      "disp_lost",
      "pay_cap1",
      50_000,
      "INR",
      "goods_not_received",
      "lost",
      1_800_000_000,
      false,
      {
        isRedrive: true,
        phase: "chargeback",
        webhookEventId: "dispute-discovery:disp_lost:lost:chargeback",
        amountDeductedPaise: 50_000,
      },
    );
    expect(run).toMatchObject({ imported: 1 });
  });

  it("is reported once with its id when no payment is found for it, and nothing follows", async () => {
    mockList.mockResolvedValue([listed("disp_orphan", { status: "lost" })]);
    mockHandleDisputeCreated.mockResolvedValue(
      new MockDeferSignal("dispute_before_payment:disp_orphan"),
    );

    const run = await discoverGatewayDisputes(never);

    expect(mockHandleDisputeUpdated).not.toHaveBeenCalled();
    expect(run).toMatchObject({ unknownPayment: 1, imported: 0, errors: [] });
    expect(mockStanding).toHaveBeenCalledTimes(1);
    expect(mockStanding).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "reconcile-disputes:discovery-unknown-payment",
        ids: ["disp_orphan"],
      }),
    );
  });
});

describe("a dispute the database holds", () => {
  it("is left alone when its listed status is the stored one", async () => {
    mockList.mockResolvedValue([
      listed("disp_open"),
      listed("disp_won", { status: "won" }),
    ]);
    held({ disp_open: "NEEDS_RESPONSE", disp_won: "WON" });

    const run = await discoverGatewayDisputes(never);

    expect(mockCalls).toEqual([]);
    expect(run).toMatchObject({ listed: 2, alreadyKnown: 2 });
  });

  it("a decided dispute whose row never recorded what the bank took goes to handleDisputeUpdated with the listed figure; one that holds a figure, or lists none to record, is left alone", async () => {
    mockList.mockResolvedValue([
      listed("disp_unrecorded", { status: "closed", amount_deducted: 20_000 }),
      listed("disp_recorded", { status: "closed", amount_deducted: 20_000 }),
      listed("disp_lost_unknown", { status: "lost", amount_deducted: 0 }),
      listed("disp_open"),
    ]);
    const rows: Record<string, [string, number | null]> = {
      disp_unrecorded: ["CLOSED", null],
      disp_recorded: ["CLOSED", 20_000],
      disp_lost_unknown: ["LOST", null],
      disp_open: ["NEEDS_RESPONSE", null],
    };
    db.dispute.findMany.mockImplementation(
      async (args: { where: { disputeId: { in: string[] } } }) =>
        args.where.disputeId.in.map((disputeId) => ({
          disputeId,
          status: rows[disputeId][0],
          deductedAmountPaise: rows[disputeId][1],
        })),
    );

    const run = await discoverGatewayDisputes(never);

    expect(mockCalls).toEqual(["updated"]);
    expect(mockHandleDisputeUpdated).toHaveBeenCalledWith(
      "disp_unrecorded",
      "closed",
      null,
      1_800_000_000,
      20_000,
      "chargeback",
      "dispute-discovery:disp_unrecorded:closed:chargeback",
      "INR",
    );
    // The row already holds the listed status: known, not a move the handler refused.
    expect(run).toMatchObject({
      listed: 4,
      alreadyKnown: 4,
      updated: 0,
      notAdopted: 0,
      errors: [],
    });
  });

  it("goes through handleDisputeUpdated when the listed status differs, carrying the deduction", async () => {
    mockList.mockResolvedValue([
      listed("disp_review", { status: "lost", amount_deducted: 30_000 }),
    ]);
    held({ disp_review: "UNDER_REVIEW" });
    db.dispute.findUnique.mockResolvedValue({ status: "LOST" });

    const run = await discoverGatewayDisputes(never);

    expect(mockHandleDisputeCreated).not.toHaveBeenCalled();
    expect(mockHandleDisputeUpdated).toHaveBeenCalledWith(
      "disp_review",
      "lost",
      null,
      1_800_000_000,
      30_000,
      "chargeback",
      "dispute-discovery:disp_review:lost:chargeback",
      "INR",
    );
    expect(run).toMatchObject({ updated: 1, notAdopted: 0 });
  });

  it("hands a listed dispute's blank currency to the handler blank, so it is refused rather than read as INR", async () => {
    mockList.mockResolvedValue([listed("disp_blank", { currency: "" })]);
    held({});
    mockHandleDisputeCreated.mockResolvedValue(undefined);

    await discoverGatewayDisputes(never);

    expect(mockHandleDisputeCreated.mock.calls[0][3]).toBe("");
  });

  it("never moves a dispute under review back to needing a response from the list, and still applies a forward move", async () => {
    mockList.mockResolvedValue([
      listed("disp_review", { status: "open" }),
      listed("disp_open", { status: "under_review" }),
    ]);
    held({ disp_review: "UNDER_REVIEW", disp_open: "NEEDS_RESPONSE" });
    db.dispute.findUnique.mockResolvedValue({ status: "UNDER_REVIEW" });

    const run = await discoverGatewayDisputes(never);

    expect(mockHandleDisputeUpdated.mock.calls.map((c) => c[0])).toEqual([
      "disp_open",
    ]);
    expect(run).toMatchObject({ listedBehind: 1, updated: 1, notAdopted: 0 });
  });

  it("hands a won dispute listed in a later phase to handleDisputeUpdated under one stable event id, and counts it not adopted", async () => {
    mockList.mockResolvedValue([
      listed("disp_won", { status: "open", phase: "pre_arbitration" }),
    ]);
    held({ disp_won: "WON" });
    db.dispute.findUnique.mockResolvedValue({ status: "WON" });

    const first = await discoverGatewayDisputes(never);
    await discoverGatewayDisputes(never);

    expect(mockHandleDisputeUpdated).toHaveBeenCalledTimes(2);
    for (const call of mockHandleDisputeUpdated.mock.calls) {
      expect(call[6]).toBe("dispute-discovery:disp_won:open:pre_arbitration");
    }
    expect(first).toMatchObject({ updated: 0, notAdopted: 1 });
  });

  it("hands over a decided dispute whose status is unchanged but whose phase moved past the first round", async () => {
    mockList.mockResolvedValue([
      listed("disp_won", { status: "won", phase: "arbitration" }),
    ]);
    held({ disp_won: "WON" });
    db.dispute.findUnique.mockResolvedValue({ status: "WON" });

    await discoverGatewayDisputes(never);

    expect(mockHandleDisputeUpdated).toHaveBeenCalledTimes(1);
  });
});

describe("a dispute on a payment the database does not hold", () => {
  const unlinked = (id: string) => listed(id, { payment_id: `pay_of_${id}` });
  const noPaymentHeld = () => db.payment.findMany.mockResolvedValue([]);
  const resume = (run: { checkpoint?: string }) =>
    mockReadCheckpoint.mockResolvedValue(run.checkpoint);

  it("is remembered once deferred and passed over without a hand-over until six hours later", async () => {
    noPaymentHeld();
    mockList.mockResolvedValue([unlinked("disp_orphan")]);
    mockHandleDisputeCreated.mockResolvedValue(deferral("disp_orphan"));

    const first = await discoverGatewayDisputes(never, NOW);

    expect(first).toMatchObject({ unknownPayment: 1, waiting: 0 });
    expect(positionOf(first).deferred).toEqual([
      { id: "disp_orphan", triedAt: NOW_S },
    ]);

    resume(first);
    const soon = await discoverGatewayDisputes(never, hoursLater(1));

    expect(mockHandleDisputeCreated).toHaveBeenCalledTimes(1);
    expect(soon).toMatchObject({ unknownPayment: 0, waiting: 1, untried: 0 });
    expect(mockStanding).toHaveBeenLastCalledWith(
      expect.objectContaining({
        key: "reconcile-disputes:discovery-unknown-payment",
        ids: ["disp_orphan"],
      }),
    );

    resume(soon);
    const later = await discoverGatewayDisputes(never, hoursLater(6));

    expect(mockHandleDisputeCreated).toHaveBeenCalledTimes(2);
    expect(positionOf(later).deferred).toEqual([
      { id: "disp_orphan", triedAt: NOW_S + 6 * HOUR_S },
    ]);
  });

  it("stops starting gateway-read hand-overs once five were deferred in a run, and still reaches the disputes behind them", async () => {
    const orphans = Array.from({ length: 7 }, (_, i) => `disp_orphan_${i}`);
    db.payment.findMany.mockResolvedValue([{ gatewayPaymentId: "pay_cap1" }]);
    mockList.mockResolvedValue([...orphans.map(unlinked), listed("disp_held")]);
    mockHandleDisputeCreated.mockImplementation(async (id: string) =>
      id === "disp_held" ? undefined : deferral(id),
    );

    const first = await discoverGatewayDisputes(never, NOW);

    expect(mockHandleDisputeCreated.mock.calls.map((c) => c[0])).toEqual([
      ...orphans.slice(0, 5),
      "disp_held",
    ]);
    expect(first).toMatchObject({
      imported: 1,
      unknownPayment: 5,
      waiting: 2,
      untried: 0,
      stoppedShort: null,
    });
    expect(positionOf(first)).toMatchObject({ skip: 0, cutRuns: 0 });
    expect(positionOf(first).deferred).toHaveLength(7);
    // The two left over were never handed over, so they are not reported as deferred by the handler.
    expect(mockStanding.mock.calls.map(([finding]) => finding)).toEqual([
      expect.objectContaining({
        key: "reconcile-disputes:discovery-unknown-payment",
        ids: orphans.slice(0, 5),
        message: expect.stringContaining("deferred by the handler"),
      }),
      expect.objectContaining({
        key: "reconcile-disputes:discovery-not-attempted",
        ids: orphans.slice(5),
        message: expect.stringContaining("were not handed over"),
      }),
    ]);

    // The walk starts again at the top: the two left over are due, the five just tried wait.
    mockHandleDisputeCreated.mockClear();
    db.dispute.findMany.mockResolvedValue([
      { disputeId: "disp_held", status: "NEEDS_RESPONSE" },
    ]);
    resume(first);
    const second = await discoverGatewayDisputes(never, hoursLater(1));

    expect(mockHandleDisputeCreated.mock.calls.map((c) => c[0])).toEqual(
      orphans.slice(5),
    );
    expect(second).toMatchObject({ unknownPayment: 2, waiting: 5 });
  });

  it("reports a thrown hand-over it could not remember under its own finding key, apart from one it gave up on", async () => {
    mockReadCheckpoint.mockResolvedValue(
      JSON.stringify({
        skip: 0,
        cutRuns: 0,
        deferred: [
          ...Array.from({ length: 99 }, (_, i) => ({
            id: `disp_old_${i}`,
            triedAt: NOW_S,
          })),
          { id: "disp_given_up", triedAt: NOW_S, failures: 3 },
        ],
      }),
    );
    mockList.mockResolvedValue([listed("disp_bad"), listed("disp_given_up")]);
    mockHandleDisputeCreated.mockRejectedValue(new Error("ledger refused"));

    const run = await discoverGatewayDisputes(never, hoursLater(1));

    expect(mockHandleDisputeCreated).toHaveBeenCalledTimes(1);
    expect(run).toMatchObject({ failing: 2 });
    expect(mockStanding).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "reconcile-disputes:discovery-failing-unremembered",
        ids: ["disp_bad"],
        message: expect.stringContaining(
          "threw while 100 ids were already remembered, so the failures are not counted and each is handed over again whenever the walk next reaches it",
        ),
      }),
    );
    expect(mockStanding).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "reconcile-disputes:discovery-failing",
        ids: ["disp_given_up"],
        message: expect.stringContaining("threw 3 times, and each"),
      }),
    );
  });

  it("gives the run's turns to the ids that have waited longest, a never-attempted one before any retry", async () => {
    noPaymentHeld();
    const orphans = Array.from({ length: 31 }, (_, i) => `disp_orphan_${i}`);
    mockList.mockResolvedValue(orphans.map(unlinked));
    mockHandleDisputeCreated.mockImplementation(async (id: string) =>
      deferral(id),
    );

    // Six hourly runs try 30 of the 31; by the seventh the first five are due again.
    let run = await discoverGatewayDisputes(never, NOW);
    for (let hour = 1; hour <= 6; hour++) {
      resume(run);
      mockHandleDisputeCreated.mockClear();
      run = await discoverGatewayDisputes(never, hoursLater(hour));
    }

    expect(mockHandleDisputeCreated.mock.calls.map((c) => c[0])).toEqual([
      ...orphans.slice(0, 4),
      "disp_orphan_30",
    ]);
    // The fifth was passed over for the longer-waiting one, not because five had been deferred.
    const notAttempted = mockStanding.mock.calls
      .map(([finding]) => finding)
      .filter(
        (finding) =>
          finding.key === "reconcile-disputes:discovery-not-attempted",
      )
      .at(-1);
    expect(notAttempted.ids).toEqual(["disp_orphan_4"]);
    expect(notAttempted.message).toContain(
      "1 because the turns the run had left were kept for ids that have waited longer",
    );
    expect(notAttempted.message).toContain(
      "0 because 5 such hand-overs had already been deferred in the run",
    );
  });

  it("does not count a gateway-read hand-over that imported its dispute against the run's five", async () => {
    noPaymentHeld();
    mockList.mockResolvedValue([
      ...Array.from({ length: 5 }, (_, i) => unlinked(`disp_by_order_${i}`)),
      unlinked("disp_orphan"),
    ]);
    mockHandleDisputeCreated.mockImplementation(async (id: string) =>
      id === "disp_orphan" ? deferral(id) : undefined,
    );

    const run = await discoverGatewayDisputes(never, NOW);

    expect(mockHandleDisputeCreated).toHaveBeenCalledTimes(6);
    expect(run).toMatchObject({ imported: 5, unknownPayment: 1, waiting: 0 });
  });

  it("is tried every run and not remembered while its payment row only awaits its capture", async () => {
    mockList.mockResolvedValue([listed("disp_pending")]);
    mockHandleDisputeCreated.mockResolvedValue(deferral("disp_pending"));

    const first = await discoverGatewayDisputes(never, NOW);
    resume(first);
    await discoverGatewayDisputes(never, hoursLater(1));

    expect(mockHandleDisputeCreated).toHaveBeenCalledTimes(2);
    expect(positionOf(first).deferred).toEqual([]);
    expect(first).toMatchObject({ unknownPayment: 1 });
  });

  it("still hands over a new dispute when a hundred deferrals are already remembered, and keeps the memory at its bound", async () => {
    noPaymentHeld();
    mockReadCheckpoint.mockResolvedValue(
      JSON.stringify({
        skip: 0,
        cutRuns: 0,
        deferred: Array.from({ length: 100 }, (_, i) => ({
          id: `disp_old_${i}`,
          triedAt: NOW_S,
        })),
      }),
    );
    mockList.mockResolvedValue([unlinked("disp_extra")]);
    mockHandleDisputeCreated.mockResolvedValue(deferral("disp_extra"));

    const run = await discoverGatewayDisputes(never, hoursLater(1));

    // A full memory keeps a turn for an id outside it, so a new dispute is never shut out.
    expect(mockHandleDisputeCreated.mock.calls.map((c) => c[0])).toEqual([
      "disp_extra",
    ]);
    expect(run).toMatchObject({ untried: 0, unknownPayment: 1 });
    expect(positionOf(run).deferred).toHaveLength(100);
    expect(positionOf(run).deferred.map((entry) => entry.id)).not.toContain(
      "disp_extra",
    );
  });

  it("with a full memory, leaves the last turn of a run to an id outside it", async () => {
    noPaymentHeld();
    // A hundred remembered, all due again; the list meets five of them before a new one.
    mockReadCheckpoint.mockResolvedValue(
      JSON.stringify({
        skip: 0,
        cutRuns: 0,
        deferred: Array.from({ length: 100 }, (_, i) => ({
          id: `disp_old_${i}`,
          triedAt: NOW_S - 7 * HOUR_S,
        })),
      }),
    );
    mockList.mockResolvedValue([
      ...Array.from({ length: 5 }, (_, i) => unlinked(`disp_old_${i}`)),
      unlinked("disp_new"),
    ]);
    mockHandleDisputeCreated.mockImplementation(async (id: string) =>
      deferral(id),
    );

    await discoverGatewayDisputes(never, NOW);

    expect(mockHandleDisputeCreated.mock.calls.map((c) => c[0])).toEqual([
      "disp_old_0",
      "disp_old_1",
      "disp_old_2",
      "disp_old_3",
      "disp_new",
    ]);
  });

  it("with a full memory, new ids listed first take one turn, so the remembered ones still get theirs", async () => {
    noPaymentHeld();
    mockReadCheckpoint.mockResolvedValue(
      JSON.stringify({
        skip: 0,
        cutRuns: 0,
        deferred: Array.from({ length: 100 }, (_, i) => ({
          id: `disp_old_${i}`,
          triedAt: NOW_S - 7 * HOUR_S,
        })),
      }),
    );
    mockList.mockResolvedValue(
      ["new", "old"].flatMap((kind) =>
        Array.from({ length: 5 }, (_, i) => unlinked(`disp_${kind}_${i}`)),
      ),
    );
    mockHandleDisputeCreated.mockImplementation(async (id: string) =>
      deferral(id),
    );

    await discoverGatewayDisputes(never, NOW);

    expect(mockHandleDisputeCreated.mock.calls.map((c) => c[0])).toEqual([
      "disp_new_0",
      "disp_old_0",
      "disp_old_1",
      "disp_old_2",
      "disp_old_3",
    ]);
  });

  it("is forgotten once it has a row, or after seven days without a try", async () => {
    mockReadCheckpoint.mockResolvedValue(
      JSON.stringify({
        skip: 0,
        cutRuns: 0,
        deferred: [
          { id: "disp_now_known", triedAt: NOW_S },
          { id: "disp_gone", triedAt: NOW_S - 8 * 24 * HOUR_S },
          { id: "disp_elsewhere", triedAt: NOW_S - 24 * HOUR_S },
        ],
      }),
    );
    mockList.mockResolvedValue([listed("disp_now_known")]);
    held({ disp_now_known: "NEEDS_RESPONSE" });

    const run = await discoverGatewayDisputes(never, NOW);

    expect(positionOf(run).deferred).toEqual([
      { id: "disp_elsewhere", triedAt: NOW_S - 24 * HOUR_S },
    ]);
  });
});

describe("the place in the list", () => {
  it("starts at the top with no stored position and returns to it at the last page", async () => {
    const run = await discoverGatewayDisputes(never);

    expect(mockReadCheckpoint).toHaveBeenCalledWith("reconcile-disputes");
    expect(mockList).toHaveBeenCalledWith(100, 0);
    expect(positionOf(run)).toEqual({ skip: 0, cutRuns: 0, deferred: [] });
    expect(run.stoppedShort).toBeNull();
  });

  it("stops at the page bound, names it, and resumes after the pages it handled", async () => {
    allKnownOpen();
    mockList.mockImplementation(async (_count: number, skip: number) =>
      fullPage(`disp_${skip}`),
    );

    const first = await discoverGatewayDisputes(never);

    expect(mockList).toHaveBeenCalledTimes(3);
    expect(first.stoppedShort).toEqual({ bound: "pages", pagesHandled: 3 });
    expect(positionOf(first)).toEqual({ skip: 300, cutRuns: 1, deferred: [] });

    mockList.mockClear();
    mockList.mockResolvedValue([listed("disp_last")]);
    mockReadCheckpoint.mockResolvedValue(first.checkpoint);
    const second = await discoverGatewayDisputes(never);

    expect(mockList).toHaveBeenCalledWith(100, 300);
    expect(positionOf(second)).toEqual({ skip: 0, cutRuns: 0, deferred: [] });
  });

  it("a run whose list read fails, not cut, starts the count of runs cut in a row again and keeps its place", async () => {
    allKnownOpen();
    mockList.mockImplementation(async (_count: number, skip: number) =>
      fullPage(`disp_${skip}`),
    );
    const first = await discoverGatewayDisputes(never);
    expect(positionOf(first)).toEqual({ skip: 300, cutRuns: 1, deferred: [] });

    mockReadCheckpoint.mockResolvedValue(first.checkpoint);
    mockList.mockRejectedValue(new Error("gateway down"));
    const failed = await discoverGatewayDisputes(never);

    expect(failed.stoppedShort).toBeNull();
    expect(positionOf(failed)).toEqual({ skip: 300, cutRuns: 0, deferred: [] });
  });

  it("stops at the run deadline inside a page without moving past that page", async () => {
    mockList.mockResolvedValue([listed("disp_a"), listed("disp_b")]);
    let handed = 0;
    mockHandleDisputeCreated.mockImplementation(async () => {
      handed++;
    });

    const run = await discoverGatewayDisputes(() => handed >= 1);

    expect(mockHandleDisputeCreated).toHaveBeenCalledTimes(1);
    expect(run.stoppedShort).toEqual({ bound: "deadline", pagesHandled: 0 });
    expect(positionOf(run)).toEqual({ skip: 0, cutRuns: 1, deferred: [] });
  });

  it("moves past a dispute whose hand-over throws, remembers the failure, and tries it again when the walk next meets it", async () => {
    db.dispute.findMany.mockImplementation(
      async (args: { where: { disputeId: { in: string[] } } }) =>
        args.where.disputeId.in
          .filter((id) => id.startsWith("disp_first"))
          .map((disputeId) => ({ disputeId, status: "NEEDS_RESPONSE" })),
    );
    mockHandleDisputeCreated.mockImplementation(async (id: string) => {
      if (id === "disp_bad") throw new Error("could not serialize access");
    });
    mockList.mockResolvedValueOnce(
      fullPage("disp_first")
        .slice(0, 98)
        .concat([listed("disp_bad"), listed("disp_good")]),
    );
    mockList.mockResolvedValueOnce([]);

    const first = await discoverGatewayDisputes(never, NOW);

    expect(first.errors).toEqual([
      "Dispute disp_bad: could not serialize access",
    ]);
    expect(first).toMatchObject({
      imported: 1,
      failing: 0,
      stoppedShort: null,
    });
    // The full page is behind it: the failed dispute does not hold the walk.
    expect(mockList).toHaveBeenCalledWith(100, 100);
    expect(positionOf(first)).toEqual({
      skip: 0,
      cutRuns: 0,
      deferred: [{ id: "disp_bad", triedAt: NOW_S - 6 * HOUR_S, failures: 1 }],
    });

    mockHandleDisputeCreated.mockReset();
    mockHandleDisputeCreated.mockResolvedValue(undefined);
    mockList.mockResolvedValue([listed("disp_bad")]);
    mockReadCheckpoint.mockResolvedValue(first.checkpoint);
    const second = await discoverGatewayDisputes(never, hoursLater(1));

    expect(mockHandleDisputeCreated).toHaveBeenCalledTimes(1);
    expect(second).toMatchObject({ imported: 1, errors: [] });
    expect(positionOf(second).deferred).toEqual([]);
  });

  it("gives up at once on a dispute refused for its currency", async () => {
    mockList.mockResolvedValue([listed("disp_usd", { currency: "USD" })]);
    mockHandleDisputeCreated.mockRejectedValue(
      new GatewayCurrencyError("Unsupported currency code from gateway: USD"),
    );

    const first = await discoverGatewayDisputes(never, NOW);

    expect(first).toMatchObject({ failing: 1, imported: 0 });
    mockReadCheckpoint.mockResolvedValue(first.checkpoint);
    const second = await discoverGatewayDisputes(never, hoursLater(1));
    expect(second).toMatchObject({ failing: 1, errors: [] });
    expect(mockHandleDisputeCreated).toHaveBeenCalledTimes(1);
  });

  it("remembers a failed settlement of a dispute it already holds, and stops after three failures with the id reported", async () => {
    mockList.mockResolvedValue([
      listed("disp_review", { status: "lost", amount_deducted: 50_000 }),
    ]);
    held({ disp_review: "UNDER_REVIEW" });
    mockHandleDisputeUpdated.mockRejectedValue(new Error("ledger refused"));

    let run = await discoverGatewayDisputes(never, NOW);
    for (const hour of [1, 2]) {
      expect(run).toMatchObject({ failing: 0 });
      mockReadCheckpoint.mockResolvedValue(run.checkpoint);
      run = await discoverGatewayDisputes(never, hoursLater(hour));
    }

    expect(mockHandleDisputeUpdated).toHaveBeenCalledTimes(3);
    expect(run).toMatchObject({ failing: 1 });
    expect(positionOf(run).deferred).toEqual([
      expect.objectContaining({ id: "disp_review", failures: 3 }),
    ]);
    expect(mockStanding).toHaveBeenLastCalledWith(
      expect.objectContaining({
        key: "reconcile-disputes:discovery-failing",
        ids: ["disp_review"],
        message: expect.stringContaining(
          "threw 3 times, and each is handed over again only by the first walk that reaches it 162 hours or more after its last throw",
        ),
      }),
    );

    // A fourth walk passes it over, still reported, with no hand-over.
    mockReadCheckpoint.mockResolvedValue(run.checkpoint);
    const fourth = await discoverGatewayDisputes(never, hoursLater(3));

    expect(mockHandleDisputeUpdated).toHaveBeenCalledTimes(3);
    expect(fourth).toMatchObject({ failing: 1, errors: [] });
  });

  it("hands a given-up dispute over again on the first walk that meets it 162 hours after its last throw, not on the one after", async () => {
    mockList.mockResolvedValue([
      listed("disp_review", { status: "lost", amount_deducted: 50_000 }),
    ]);
    held({ disp_review: "UNDER_REVIEW" });
    // A throw is stored as tried six hours before it happened.
    const lastThrow = NOW_S - 162 * HOUR_S;
    const givenUpAt = (triedAt: number) =>
      mockReadCheckpoint.mockResolvedValue(
        JSON.stringify({
          skip: 0,
          cutRuns: 0,
          deferred: [{ id: "disp_review", triedAt, failures: 3 }],
        }),
      );

    givenUpAt(lastThrow - 6 * HOUR_S + 1);
    const early = await discoverGatewayDisputes(never, NOW);

    expect(mockHandleDisputeUpdated).not.toHaveBeenCalled();
    expect(early).toMatchObject({ failing: 1 });

    givenUpAt(lastThrow - 6 * HOUR_S);
    const due = await discoverGatewayDisputes(never, NOW);

    expect(mockHandleDisputeUpdated).toHaveBeenCalledTimes(1);
    expect(due).toMatchObject({ failing: 0 });
    expect(positionOf(due).deferred).toEqual([]);
  });

  it("keeps the position it reached when a database read fails on a later page", async () => {
    mockList
      .mockResolvedValueOnce(fullPage("disp_first"))
      .mockResolvedValueOnce([listed("disp_new")]);
    // The first page's disputes all have rows; the second page's has none.
    db.dispute.findMany.mockImplementation(
      async (args: { where: { disputeId: { in: string[] } } }) =>
        args.where.disputeId.in
          .filter((id) => id.startsWith("disp_first"))
          .map((disputeId) => ({ disputeId, status: "NEEDS_RESPONSE" })),
    );
    db.payment.findMany.mockRejectedValue(new Error("connection terminated"));

    const run = await discoverGatewayDisputes(never, NOW);

    expect(run.errors).toEqual(["Dispute lookup: connection terminated"]);
    expect(run).toMatchObject({ listed: 101, alreadyKnown: 100 });
    expect(positionOf(run)).toEqual({ skip: 100, cutRuns: 0, deferred: [] });
  });

  it("still returns its position when a finding cannot be recorded", async () => {
    mockList.mockResolvedValue([listed("disp_orphan")]);
    mockHandleDisputeCreated.mockResolvedValue(deferral("disp_orphan"));
    mockStanding.mockImplementationOnce(() => {
      throw new Error("system event insert failed");
    });

    const run = await discoverGatewayDisputes(never, NOW);

    expect(run.errors).toEqual([
      "Dispute discovery findings: system event insert failed",
    ]);
    expect(positionOf(run)).toEqual({ skip: 0, cutRuns: 0, deferred: [] });
  });

  it("raises the standing finding when a bound cuts the pass on a second run in a row", async () => {
    allKnownOpen();
    mockList.mockImplementation(async (_count: number, skip: number) =>
      fullPage(`disp_${skip}`),
    );
    mockReadCheckpoint.mockResolvedValue(
      JSON.stringify({ skip: 300, cutRuns: 1 }),
    );

    const run = await discoverGatewayDisputes(never);

    expect(positionOf(run)).toEqual({ skip: 600, cutRuns: 2, deferred: [] });
    expect(mockStanding).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "reconcile-disputes:discovery-cut",
        ids: ["pages"],
      }),
    );
  });

  it("does nothing and keeps the stored position when the gateway keys are absent", async () => {
    mockHasClient = false;

    const run = await discoverGatewayDisputes(never);

    expect(run.skipped).toBe(
      "RAZORPAY_KEY_ID or RAZORPAY_SECRET not configured",
    );
    expect(run.checkpoint).toBeUndefined();
    expect(mockList).not.toHaveBeenCalled();
  });
});
