/**
 * @vitest-environment node
 */

/**
 * A sale is split among the team that was on the plan at one instant: a seat's
 * capture. These cases run
 * the real earnings service, fee module, split and team reader over in-memory
 * tables that honour each query's `where`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));
vi.mock("../../lib/feature-flags", () => ({ ENABLE_HOST_ORGS: true }));
const mockRecordSystemEvent = vi.hoisted(() => vi.fn());
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: vi.fn(),
  recordSystemEvent: (...a: unknown[]) => mockRecordSystemEvent(...a),
}));
vi.mock("../../lib/payments/ledger/unapplied-receipts", () => ({
  hasUnappliedReceipt: vi.fn(async () => false),
  postUnappliedReceipt: vi.fn(),
}));
vi.mock("../../lib/db/serializable-retry", () => ({
  withSerializableRetry: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  LONG_JOB_TTL_MS: 1,
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
const mockPostLedgerTxn = vi.hoisted(() =>
  vi.fn(async function (_tx: unknown, _input: unknown) {
    return {
      id: "journal-1",
    };
  }),
);
vi.mock("../../lib/payments/ledger/post", () => ({
  postLedgerTxn: (tx: unknown, input: unknown) => mockPostLedgerTxn(tx, input),
}));
vi.mock("../../lib/payments/payouts/earnings-hold", () => ({
  computeHoldUntil: vi.fn(() => new Date("2026-12-01T00:00:00Z")),
  holdHoursFor: vi.fn(() => 24),
  withNewExpertHold: vi.fn(
    async (_db: unknown, _id: unknown, at: unknown) => at,
  ),
  lastLiveOccurrenceEnd: vi.fn(async () => null),
}));
vi.mock("../../lib/payments/billing/consumer-invoice", () => ({
  mintConsumerInvoiceBestEffort: vi.fn(),
}));
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: vi.fn(),
}));
// What followed the capture has its own database suite; these sales have nothing after them.
vi.mock("../../lib/payments/operations/late-accrual", () => ({
  settleLateAccrualTx: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import prisma from "@/lib/prisma";
import {
  createEarningsFromPayment,
  planEarningsForPayment,
  resolvePaymentForEarnings,
} from "@/lib/payments/payouts/earnings-service";
import type { Posting } from "@/lib/payments/ledger/post";
import { syncPaymentEarnings } from "@/scripts/earnings/sync-payment-earnings";
import { matchesWhere, memTable, type Row } from "../fixtures/mem-db";

// A ₹10,000 class seat; the collaborator holds 20% and the order is stamped at a 20% platform fee.
const SEAT = 1_000_000;
const CHECKOUT = new Date("2026-03-09T09:00:00Z");
const ACCEPTED = new Date("2026-03-09T12:00:00Z");
const CAPTURED = new Date("2026-03-10T09:00:00Z");
const REMOVED = new Date("2026-03-20T09:00:00Z");

function collaborator(over: Row): Row {
  const endedAt = (over.endedAt as Date | undefined) ?? null;
  const expertProfileId = String(over.expertProfileId ?? "cp-collab");
  return {
    id: `collab-${expertProfileId}`,
    expertProfileId,
    classPlanId: "plan-1",
    webinarPlanId: null,
    role: "CO_INSTRUCTOR",
    tier: "STANDARD",
    revenueShareBps: 2000,
    acceptedAt: ACCEPTED,
    status: endedAt ? "REMOVED" : "ACCEPTED",
    expertProfile: { userId: `u-${expertProfileId}`, deletedAt: null },
    ...over,
    endedAt,
  };
}

/** A captured seat as the payment table holds it, with the relations the earnings readers join. */
function seatPayment(over: Row = {}): Row {
  return {
    id: "pay-seat",
    userId: "u-buyer",
    amountPaise: SEAT,
    originalAmountPaise: SEAT,
    taxAmountPaise: 0,
    goodwillCoveredPaise: 0,
    currency: "INR",
    paymentStatus: "SUCCEEDED",
    isMockPayment: false,
    platformFeeBps: 2000,
    attributionSource: "MARKETPLACE",
    organizationId: null,
    billingAccountId: null,
    description: null,
    createdAt: CHECKOUT,
    capturedAt: CAPTURED,
    appointmentId: "appt-seat",
    earnings: [],
    organizationEarnings: [],
    refunds: [],
    disputes: [],
    appointment: {
      id: "appt-seat",
      appointmentType: "CLASS",
      organizationId: null,
      consultation: null,
      mentorship: null,
      webinar: null,
      trial: null,
      class: {
        id: "class-1",
        classPlanId: "plan-1",
        classPlan: {
          id: "plan-1",
          expertProfileId: "cp-host",
          organizationId: null,
          expertProfile: { id: "cp-host" },
        },
      },
    },
    ...over,
  };
}

function makeDb(
  seed: {
    collaborators?: Row[];
    plans?: Row[];
    payments?: Row[];
    rateCard?: Row | null;
  } = {},
) {
  const plans = memTable(
    seed.plans ?? [
      { id: "plan-1", expertProfileId: "cp-host", organizationId: null },
    ],
  );
  const payments = memTable(seed.payments ?? [], "pay");
  const db = {
    collaborator: memTable(seed.collaborators ?? []),
    classPlan: plans,
    webinarPlan: plans,
    expertEarnings: memTable([], "ce"),
    organizationEarnings: memTable([], "oe"),
    payment: {
      ...payments,
      create: vi.fn(async ({ data }: { data: Row }) => {
        const row = {
          id: `pay-${payments.rows.length + 1}`,
          platformFeeBps: null,
          attributionSource: null,
          billingAccountId: null,
          createdAt: new Date(),
          ...data,
        };
        payments.rows.push(row);
        return { ...row };
      }),
      count: vi.fn(
        async ({ where }: { where: Row }) =>
          payments.rows.filter((r) => matchesWhere(r, where)).length,
      ),
    },
    paymentLeg: memTable([]),
    orgMembership: memTable([]),
    bookingUtilization: memTable([]),
    supportCase: memTable([]),
    // A seat with no stored sessions keeps one row per payee.
    appointmentParticipant: memTable([]),
    overageEvent: {
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    expertCustomerRelationship: memTable([]),
    platformFeeSchedule: memTable([]),
    expertFeeWaiver: memTable([]),
    systemEvent: memTable([]),
    contract: { findFirst: vi.fn(async () => null) },
    rateCard: { findFirst: vi.fn(async () => seed.rateCard ?? null) },
    $executeRaw: vi.fn(async (_sql: TemplateStringsArray, _key?: string) => 1),
    $transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  };
  return db;
}
type Db = ReturnType<typeof makeDb>;

/** Points the global client at `db`, for the paths that open their own transaction. */
function useAsGlobalClient(db: Db) {
  const client = prisma as unknown as Row;
  for (const key of Object.keys(client)) delete client[key];
  Object.assign(client, db);
}

/** Settles the seat through the reader the capture paths use, splitting as of `teamAt`. */
async function settleSeat(
  tx: Db,
  teamAt: Date,
  preplanned?: Awaited<ReturnType<typeof planEarningsForPayment>>,
) {
  const resolved = await resolvePaymentForEarnings(
    { id: "pay-seat" },
    "CLASS",
    tx as never,
  );
  if (!resolved) throw new Error("the seat payment did not resolve");
  await createEarningsFromPayment({
    payment: resolved.paymentForEarnings,
    appointmentType: resolved.earningsAppointmentType,
    tx: tx as never,
    teamAt,
    preplanned,
  });
}

/** Net paise each expert was credited, by profile. */
function netByExpert(db: Db): Record<string, number> {
  const net: Record<string, number> = {};
  for (const row of db.expertEarnings.rows) {
    const payee = String(row.expertProfileId);
    net[payee] = (net[payee] ?? 0) + Number(row.expertSharePaise);
  }
  return net;
}

/** The platform's take on the one journal posted, after checking it balances. */
function platformTake(): number {
  const { postings } = mockPostLedgerTxn.mock.calls[0][1] as {
    postings: Posting[];
  };
  const total = (direction: Posting["direction"]) =>
    postings
      .filter((p) => p.direction === direction)
      .reduce((sum, p) => sum + p.amountPaise, 0);
  if (total("DEBIT") !== total("CREDIT")) {
    throw new Error("the booking journal does not balance");
  }
  return postings
    .filter((p) => p.account.kind === "PLATFORM_FEE")
    .reduce((sum, p) => sum + p.amountPaise, 0);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a seat is split among the team as of its capture", () => {
  it("pays the host ₹6,400, the collaborator ₹1,600 and the platform ₹2,000", async () => {
    const db = makeDb({
      collaborators: [collaborator({})],
      payments: [seatPayment()],
    });

    await settleSeat(db, CAPTURED);

    expect(netByExpert(db)).toEqual({
      "cp-host": 640_000,
      "cp-collab": 160_000,
    });
    expect(platformTake()).toBe(200_000);
  });

  it("divides each person's share over the sessions the seat was sold, to the paisa and undated", async () => {
    const db = makeDb({
      collaborators: [collaborator({})],
      payments: [seatPayment()],
    });
    db.appointmentParticipant.rows.push({
      paymentId: "pay-seat",
      role: "LEARNER",
      sessionsSold: [4, 5, 6],
    });

    await settleSeat(db, CAPTURED);

    expect(netByExpert(db)).toEqual({
      "cp-host": 640_000,
      "cp-collab": 160_000,
    });
    expect(
      db.expertEarnings.rows.map(
        (r) => `${String(r.expertProfileId)} ${String(r.cycleOrdinal)}`,
      ),
    ).toEqual([
      "cp-host 0",
      "cp-host 1",
      "cp-host 2",
      "cp-collab 0",
      "cp-collab 1",
      "cp-collab 2",
    ]);
    expect(db.expertEarnings.rows.every((r) => r.holdUntilAt === null)).toBe(
      true,
    );
    expect(platformTake()).toBe(200_000);
  });

  it("splits the same way once the collaborator has been removed", async () => {
    const db = makeDb({
      collaborators: [collaborator({ endedAt: REMOVED })],
      payments: [seatPayment()],
    });

    await settleSeat(db, CAPTURED);

    expect(netByExpert(db)).toEqual({
      "cp-host": 640_000,
      "cp-collab": 160_000,
    });
    expect(platformTake()).toBe(200_000);
  });

  it("gives a removed collaborator nothing from a seat captured afterwards", async () => {
    const db = makeDb({
      collaborators: [collaborator({ endedAt: REMOVED })],
      payments: [seatPayment()],
    });

    await settleSeat(db, new Date(REMOVED.getTime() + 1));

    expect(netByExpert(db)).toEqual({ "cp-host": 800_000 });
    expect(platformTake()).toBe(200_000);
  });

  it("gives a collaborator who accepts later nothing from a seat already captured", async () => {
    const db = makeDb({
      collaborators: [collaborator({ acceptedAt: REMOVED })],
      payments: [seatPayment()],
    });

    await settleSeat(db, CAPTURED);

    expect(netByExpert(db)).toEqual({ "cp-host": 800_000 });
  });

  it("gives an erased collaborator no slice; the host keeps the remainder", async () => {
    const db = makeDb({
      collaborators: [
        collaborator({
          expertProfile: { userId: "u-cp-collab", deletedAt: REMOVED },
        }),
      ],
      payments: [seatPayment()],
    });

    await settleSeat(db, CAPTURED);

    expect(netByExpert(db)).toEqual({ "cp-host": 800_000 });
  });
});

describe("a capture decides its split inside its own transaction", () => {
  const PLANNED = new Date(CAPTURED.getTime() - 2_000);
  const BETWEEN = new Date(CAPTURED.getTime() - 1_000);

  it("does not pay a collaborator removed between the pre-plan and the capture", async () => {
    const before = makeDb({
      collaborators: [collaborator({})],
      payments: [seatPayment()],
    });
    const preplanned = await planEarningsForPayment(
      { id: "pay-seat" },
      PLANNED,
      "CLASS",
      before as never,
    );
    expect(preplanned?.splits.map((s) => s.share)).toEqual([800_000, 200_000]);

    const tx = makeDb({
      collaborators: [collaborator({ endedAt: BETWEEN })],
      payments: [seatPayment()],
    });
    await settleSeat(tx, CAPTURED, preplanned);

    expect(tx.collaborator.findMany).toHaveBeenCalledTimes(1);
    expect(netByExpert(tx)).toEqual({ "cp-host": 800_000 });
    expect(platformTake()).toBe(200_000);
  });

  it("pays a collaborator who accepted between the pre-plan and the capture", async () => {
    const before = makeDb({ payments: [seatPayment()] });
    const preplanned = await planEarningsForPayment(
      { id: "pay-seat" },
      PLANNED,
      "CLASS",
      before as never,
    );
    expect(preplanned?.splits).toEqual([]);

    const tx = makeDb({
      collaborators: [collaborator({ acceptedAt: BETWEEN })],
      payments: [seatPayment()],
    });
    await settleSeat(tx, CAPTURED, preplanned);

    expect(netByExpert(tx)).toEqual({
      "cp-host": 640_000,
      "cp-collab": 160_000,
    });
    expect(platformTake()).toBe(200_000);
  });

  it("reuses a pre-plan that saw the same team, adding only the team read", async () => {
    const before = makeDb({
      collaborators: [collaborator({})],
      payments: [seatPayment()],
    });
    const preplanned = await planEarningsForPayment(
      { id: "pay-seat" },
      PLANNED,
      "CLASS",
      before as never,
    );

    const tx = makeDb({
      collaborators: [collaborator({})],
      payments: [seatPayment()],
    });
    await settleSeat(tx, CAPTURED, preplanned);

    expect(tx.collaborator.findMany).toHaveBeenCalledTimes(1);
    expect(tx.orgMembership.findFirst).not.toHaveBeenCalled();
    expect(netByExpert(tx)).toEqual({
      "cp-host": 640_000,
      "cp-collab": 160_000,
    });
  });
});

describe("the earnings sweep settles what the first attempt would have", () => {
  it("takes the class's lock before it reads or writes an earning; a capture takes none", async () => {
    const swept = makeDb({ payments: [seatPayment()] });
    useAsGlobalClient(swept);
    await syncPaymentEarnings();

    expect(swept.$executeRaw.mock.calls.map(([, key]) => key)).toEqual([
      "plan-tranches:appt-seat",
    ]);
    // The run's own reads come before the transaction; its first statement on an earning is `findFirst`.
    const { create, findFirst } = swept.expertEarnings;
    const touched = [create, findFirst].flatMap(
      (m) => m.mock.invocationCallOrder,
    );
    expect(swept.expertEarnings.rows).toHaveLength(1);
    expect(swept.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      Math.min(...touched),
    );

    const captured = makeDb({ payments: [seatPayment()] });
    await settleSeat(captured, CAPTURED);
    expect(captured.$executeRaw).not.toHaveBeenCalled();
  });

  it.each([
    ["its capture time", { capturedAt: CAPTURED }],
    [
      "its creation time when no capture time was stamped",
      { capturedAt: null, createdAt: CAPTURED },
    ],
  ])(
    "splits a deferred seat by %s, after the collaborator was removed",
    async (_label, times) => {
      const db = makeDb({
        collaborators: [collaborator({ endedAt: REMOVED })],
        payments: [seatPayment(times)],
      });
      useAsGlobalClient(db);

      const result = await syncPaymentEarnings();

      expect(result).toMatchObject({ createdCount: 1, errorCount: 0 });
      expect(netByExpert(db)).toEqual({
        "cp-host": 640_000,
        "cp-collab": 160_000,
      });
    },
  );

  const ORG_PLAN = {
    id: "plan-org",
    expertProfileId: null,
    organizationId: "org-1",
  };
  const orgSeat = (over: Row = {}) =>
    seatPayment({
      appointment: {
        id: "appt-seat",
        appointmentType: "WEBINAR",
        organizationId: null,
        consultation: null,
        mentorship: null,
        class: null,
        trial: null,
        webinar: {
          id: "webinar-1",
          webinarPlanId: "plan-org",
          webinarPlan: { ...ORG_PLAN, expertProfile: null },
        },
      },
      ...over,
    });

  it("settles a seat on a plan an organisation owns, and pages nobody", async () => {
    const db = makeDb({
      plans: [ORG_PLAN],
      payments: [orgSeat()],
      rateCard: {
        id: "rc-1",
        platformBps: 1000,
        orgBps: 9000,
        expertBps: 0,
      },
    });
    useAsGlobalClient(db);

    const result = await syncPaymentEarnings();

    expect(result).toMatchObject({
      createdCount: 1,
      errorCount: 0,
      pagedCount: 0,
    });
    expect(db.organizationEarnings.rows).toEqual([
      expect.objectContaining({
        organizationId: "org-1",
        role: "OWNER",
        grossAmountPaise: SEAT,
        platformFeePaise: 100_000,
        orgSharePaise: 900_000,
      }),
    ]);
    expect(mockRecordSystemEvent).not.toHaveBeenCalled();
  });

  it("leaves a seat already settled to its organisation out of the run", async () => {
    const db = makeDb({
      plans: [ORG_PLAN],
      payments: [orgSeat({ organizationEarnings: [{ id: "oe-settled" }] })],
    });
    useAsGlobalClient(db);

    const result = await syncPaymentEarnings();

    expect(result).toMatchObject({ totalProcessed: 0, pagedCount: 0 });
    expect(mockRecordSystemEvent).not.toHaveBeenCalled();
  });
});
