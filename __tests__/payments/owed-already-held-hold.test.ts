/**
 * @vitest-environment node
 */

/**
 * First writer wins on the owed-refund marker, and the losing door's amount is
 * never left untracked. In the door's own transaction it records one
 * needs-human event and holds the payment's unpaid earnings (OPERATOR, keyed
 * on that event); a race on the hold rolls the door back. The needs-human row
 * stays open while money is still owed, read from the payment's refunds and
 * balance, never from the hold, then asks for the hold to be released.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
const mockRecordSystemEvent = vi.hoisted(() => vi.fn(async () => undefined));
const mockPlaceHolds = vi.hoisted(() => vi.fn(async () => ["placed"]));

vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemEvent: (...a: unknown[]) => mockRecordSystemEvent(...(a as [])),
  // Several events in one insert on the transaction: each reaches the same recorder, strict on `tx`.
  recordSystemEventsTx: async (tx: unknown, events: object[]) => {
    for (const e of events) {
      await (mockRecordSystemEvent as Mock)({
        db: tx,
        strict: true,
        ...e,
      });
    }
  },
  recordSystemError: vi.fn(async () => undefined),
  recordSystemErrorSafe: vi.fn(async () => undefined),
}));
vi.mock("../../lib/payments/payouts/earnings-holds", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/earnings-holds")
  >("../../lib/payments/payouts/earnings-holds")),
  placeHoldPerEarning: (...a: unknown[]) => mockPlaceHolds(...(a as [])),
}));
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: vi.fn(),
}));
vi.mock("../../lib/payments/operations/refund", () => ({
  findDedupedRefund: vi.fn(async () => null),
  RefundGatewayError: class extends Error {},
  RefundValidationError: class extends Error {},
}));

type Event = {
  id: string;
  message: string;
  context: unknown;
  createdAt: Date;
  correlationId: string;
};
type Refund = {
  paymentId: string;
  dedupeKey: string;
  createdAt: Date;
  amountPaise: number;
  status: string;
  metadata?: unknown;
};
const store = vi.hoisted(() => ({
  events: [] as Event[],
  holds: [] as { sourceRef: string; releasedAt: Date | null }[],
  refunds: [] as Refund[],
  amount: 100_000,
  /** The holding marker as it stands on the payment now (null once cleared). */
  marker: null as { key: string; paise: number } | null,
  /** The class the payment's seat is on, if any. */
  classId: null as string | null,
}));
const mockEventRead = vi.hoisted(() => vi.fn());
type EventQuery = {
  where: {
    correlationId?: { startsWith?: string; in?: string[] };
    createdAt?: { gte: Date };
    OR?: { correlationId?: { startsWith?: string } }[];
  };
  take?: number;
  cursor?: { id: string };
  skip?: number;
};
/** The events a query names, oldest first, paged as Prisma pages them. */
function queryEvents(args: EventQuery): Event[] {
  const { correlationId, createdAt, OR } = args.where;
  let rows = store.events
    .filter(
      (e) =>
        (!correlationId?.startsWith ||
          e.correlationId.startsWith(correlationId.startsWith)) &&
        (!correlationId?.in || correlationId.in.includes(e.correlationId)) &&
        (!createdAt || e.createdAt >= createdAt.gte) &&
        (!OR ||
          OR.some((o) => {
            const prefix = o.correlationId?.startsWith;
            return prefix !== undefined && e.correlationId.startsWith(prefix);
          })),
    )
    .sort(
      (x, y) =>
        x.createdAt.getTime() - y.createdAt.getTime() ||
        x.id.localeCompare(y.id),
    );
  if (args.cursor) {
    const at = rows.findIndex((e) => e.id === args.cursor?.id);
    rows = rows.slice(at + (args.skip ?? 0));
  }
  return args.take === undefined ? rows : rows.slice(0, args.take);
}
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    ledgerEntry: { findMany: async () => [] },
    disputeFee: { findMany: async () => [] },
    creditNote: { findMany: async () => [] },
    systemEvent: {
      findMany: async (args: EventQuery) => {
        if (args.where.createdAt) mockEventRead(args);
        return queryEvents(args);
      },
    },
    earningsHold: {
      findMany: async (args: {
        where: { sourceRef?: { in?: string[]; startsWith?: string } };
      }) =>
        store.holds.filter(
          (h) =>
            h.releasedAt === null &&
            (!args.where.sourceRef?.in ||
              args.where.sourceRef.in.includes(h.sourceRef)) &&
            (!args.where.sourceRef?.startsWith ||
              h.sourceRef.startsWith(args.where.sourceRef.startsWith)),
        ),
    },
    refund: { findMany: async () => store.refunds },
    // Its member pays nothing of this booking.
    overageEvent: { findMany: async () => [] },
    // No decided dispute is waiting for its figure.
    dispute: { findMany: async () => [] },
    payment: {
      findMany: async (args: { where: { id?: unknown } }) =>
        args.where.id
          ? [
              {
                id: "pay-1",
                amountPaise: store.amount,
                paymentIntent: "pay_test",
                refundOwedKey: store.marker?.key ?? null,
                refundOwedPaise: store.marker?.paise ?? null,
                appointment: { classId: store.classId },
                refunds: store.refunds,
                disputes: [],
              },
            ]
          : [],
    },
    referralCreditUsage: { findMany: async () => [] },
    supportFinancialRecommendation: { findMany: async () => [] },
  },
}));

import { EarningsHoldRaceError } from "@/lib/payments/payouts/earnings-holds";
import {
  stampOwedOrHeld,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import {
  readOwedAlreadyHeld,
  readRefundNeedsHuman,
} from "@/lib/backoffice/needs-human";
import { TOP_UP_SETTLED_PREFIX } from "@/lib/payments/operations/top-up-attribution";
import { settleTopUpsIntoSeatSharesTx } from "@/lib/backoffice/top-up-hold";
import { returnsUndeliveredSessionsOf } from "@/lib/booking/class-series";
import type { Tx } from "@/lib/prisma";

const HELD_KEY = "occ:occ-1:pay:pay-1";
const MARKER: RefundOwedMarker = {
  paymentId: "pay-1",
  amountPaise: 25_000,
  key: "expert-no-show:pay-1",
  reason: "the expert did not join",
};
const CORRELATION = "owed-already-held:pay-1:expert-no-show:pay-1";

function txWith(opts: {
  heldKey: string | null;
  heldPaise?: number | null;
  standing?: boolean;
  amount?: number;
  /** Refunds already out on the payment (the holding one, when it is in flight). */
  refunds?: { amountPaise: number; status: string }[];
  heldSent?: boolean;
}) {
  return {
    refund: {
      findFirst: vi.fn(async () => (opts.heldSent ? { id: "rf-held" } : null)),
    },
    payment: {
      updateMany: vi.fn(async function () {
        return { count: opts.heldKey ? 0 : 1 };
      }),
      findUnique: vi.fn(async function () {
        return {
          id: "pay-1",
          refundOwedKey: opts.heldKey,
          refundOwedPaise:
            opts.heldPaise === undefined ? 1_000 : opts.heldPaise,
          amountPaise: opts.amount ?? 100_000,
          refunds: opts.refunds ?? [],
          disputes: [],
        };
      }),
    },
    systemEvent: {
      findFirst: vi.fn(async () => (opts.standing ? { id: "evt-1" } : null)),
    },
    expertEarnings: {
      updateMany: async () => ({ count: 0 }),
      findMany: vi.fn(async () => [{ id: "ce-1", paymentId: "pay-1" }]),
    },
    organizationEarnings: {
      updateMany: async () => ({ count: 0 }),
      findMany: vi.fn(async () => [{ id: "oe-1", paymentId: "pay-1" }]),
    },
  } as unknown as Tx;
}

beforeEach(() => {
  vi.clearAllMocks();
  store.events = [];
  store.holds = [];
  store.refunds = [];
  store.amount = 100_000;
  store.marker = null;
  store.classId = null;
});

describe("stampOwedOrHeld when another door's marker holds the payment", () => {
  it("records one strict event and holds the expert and organisation earnings under OPERATOR, keyed on it", async () => {
    const held = await stampOwedOrHeld(txWith({ heldKey: HELD_KEY }), MARKER);
    expect(held).toMatchObject({ heldKey: HELD_KEY, heldPaise: 1_000 });
    expect(mockRecordSystemEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        correlationId: CORRELATION,
        strict: true,
        context: expect.objectContaining({ owedPaise: 25_000 }),
      }),
    );
    const hold = {
      sourceRef: CORRELATION,
      note: "Another refund is still owed on this payment; refund the remaining ₹250.00 by hand, then release the hold.",
    };
    expect(mockPlaceHolds).toHaveBeenCalledWith(
      expect.anything(),
      "expert",
      new Map([["ce-1", hold]]),
      "OPERATOR",
    );
    expect(mockPlaceHolds).toHaveBeenCalledWith(
      expect.anything(),
      "org",
      new Map([["oe-1", hold]]),
      "OPERATOR",
    );
  });

  it("a replay writes no second event; the keyed hold is placed idempotently", async () => {
    await stampOwedOrHeld(
      txWith({ heldKey: HELD_KEY, standing: true }),
      MARKER,
    );
    expect(mockRecordSystemEvent).not.toHaveBeenCalled();
    expect(mockPlaceHolds).toHaveBeenCalledTimes(2);
  });

  it("an earning that keeps moving rolls the door back with a plain retryable 409", async () => {
    mockPlaceHolds.mockRejectedValueOnce(
      new EarningsHoldRaceError("expert", ["ce-1"]),
    );
    await expect(
      stampOwedOrHeld(txWith({ heldKey: HELD_KEY }), MARKER),
    ).rejects.toMatchObject({
      name: "BookingRuleError",
      code: "PAYMENT_BUSY",
      httpStatus: 409,
      message: "Another update is in progress on this payment — try again.",
    });
  });

  it("a full-balance holding marker already covers the door: no event, no hold", async () => {
    const held = await stampOwedOrHeld(
      txWith({ heldKey: HELD_KEY, heldPaise: null }),
      MARKER,
    );
    expect(held).toMatchObject({ heldKey: HELD_KEY, heldPaise: null });
    expect(mockRecordSystemEvent).not.toHaveBeenCalled();
    expect(mockPlaceHolds).not.toHaveBeenCalled();
  });

  it("a full-balance losing door owes what the holding marker leaves", async () => {
    await stampOwedOrHeld(txWith({ heldKey: HELD_KEY }), {
      ...MARKER,
      amountPaise: null,
    });
    expect(mockRecordSystemEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({ owedPaise: 99_000 }),
      }),
    );
  });

  it("the top-up is capped at the balance the holding marker leaves; nothing left records nothing", async () => {
    await stampOwedOrHeld(txWith({ heldKey: HELD_KEY, amount: 1_500 }), MARKER);
    expect(mockRecordSystemEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({ owedPaise: 500 }),
      }),
    );
    vi.clearAllMocks();
    await stampOwedOrHeld(txWith({ heldKey: HELD_KEY, amount: 1_000 }), MARKER);
    expect(mockRecordSystemEvent).not.toHaveBeenCalled();
    expect(mockPlaceHolds).not.toHaveBeenCalled();
  });

  it("a holding refund already in flight is not subtracted twice: the door still records and holds", async () => {
    await stampOwedOrHeld(
      txWith({
        heldKey: HELD_KEY,
        heldPaise: 70_000,
        refunds: [{ amountPaise: 70_000, status: "PENDING" }],
        heldSent: true,
      }),
      { ...MARKER, amountPaise: 20_000 },
    );
    expect(mockRecordSystemEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({ owedPaise: 20_000 }),
      }),
    );
    expect(mockPlaceHolds).toHaveBeenCalledTimes(2);
  });

  it("a full-balance door with the holding refund in flight owes the whole remaining balance", async () => {
    await stampOwedOrHeld(
      txWith({
        heldKey: HELD_KEY,
        heldPaise: 30_000,
        refunds: [{ amountPaise: 30_000, status: "PENDING" }],
        heldSent: true,
      }),
      { ...MARKER, amountPaise: null },
    );
    expect(mockRecordSystemEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({ owedPaise: 70_000 }),
      }),
    );
  });

  it("a door that owns the marker records nothing and holds nothing", async () => {
    expect(await stampOwedOrHeld(txWith({ heldKey: null }), MARKER)).toBeNull();
    expect(mockRecordSystemEvent).not.toHaveBeenCalled();
    expect(mockPlaceHolds).not.toHaveBeenCalled();
  });
});

describe("the needs-human list of held top-ups", () => {
  const at = new Date("2026-11-04T10:00:00Z");
  const later = (ms: number) => new Date(at.getTime() + ms);
  const event = (
    createdAt: Date,
    owedPaise: number | null = 25_000,
  ): Event => ({
    id: `evt-${createdAt.getTime()}`,
    message: "note",
    context: {
      paymentId: "pay-1",
      key: MARKER.key,
      heldKey: HELD_KEY,
      owedPaise,
    },
    createdAt,
    correlationId: CORRELATION,
  });
  const refund = (dedupeKey: string, amountPaise: number, ms = 1): Refund => ({
    paymentId: "pay-1",
    dedupeKey,
    createdAt: later(ms),
    amountPaise,
    status: "SUCCEEDED",
  });
  const read = () => readOwedAlreadyHeld(later(86_400_000));

  it("lists one row per door event while money is owed, with the amount for the refund door", async () => {
    store.events = [event(at), event(later(60_000))];
    store.holds = [{ sourceRef: CORRELATION, releasedAt: null }];
    expect(await read()).toEqual([
      expect.objectContaining({
        kind: "owed-already-held",
        paymentId: "pay-1",
        amountPaise: 25_000,
        createdAt: at,
        message: `Payment pay-1 (${HELD_KEY}): Another refund is still owed on this payment; refund the remaining ₹250.00 by hand, then release the hold.`,
      }),
    ]);
    expect((await readRefundNeedsHuman()).map((i) => i.kind)).toContain(
      "owed-already-held",
    );
  });

  it("reads a bounded, index-friendly window of events", async () => {
    await read();
    expect(mockEventRead).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          category: "PAYMENT",
          createdAt: { gte: expect.any(Date) },
        }),
        take: 500,
      }),
    );
  });

  it("an unrelated release of the hold does not close it while money is owed", async () => {
    store.events = [event(at)];
    store.holds = [{ sourceRef: CORRELATION, releasedAt: at }];
    expect(await read()).toEqual([
      expect.objectContaining({
        amountPaise: 25_000,
        message: `Payment pay-1 (${HELD_KEY}): Another refund is still owed on this payment; refund the remaining ₹250.00 by hand.`,
      }),
    ]);
  });

  it("the holding marker's own refund does not count; a partial hand refund lowers what is left", async () => {
    store.events = [event(at)];
    store.refunds = [refund(HELD_KEY, 1_000), refund("ops:part", 10_000, 2)];
    expect(await read()).toEqual([
      expect.objectContaining({ amountPaise: 15_000 }),
    ]);
  });

  it("once topped up it asks for the hold release, and leaves when the hold is gone", async () => {
    store.events = [event(at)];
    store.refunds = [refund("ops:hand", 25_000)];
    store.holds = [{ sourceRef: CORRELATION, releasedAt: null }];
    expect(await read()).toEqual([
      expect.objectContaining({
        amountPaise: null,
        message: `Payment pay-1 (${HELD_KEY}): the top-up is settled; release its hold.`,
        releasable: true,
        holdRef: CORRELATION,
      }),
    ]);
    store.holds = [];
    expect(await read()).toEqual([]);
  });

  it("a hand refund that first settled the still-stamped holding refund pays nothing toward the top-up", async () => {
    // ₹1,000 paid; the holding ₹300 is stuck; the top-up is ₹200. A ₹200 hand refund settles ₹200 of the ₹300.
    store.events = [event(at, 20_000)];
    store.holds = [{ sourceRef: CORRELATION, releasedAt: null }];
    store.marker = { key: HELD_KEY, paise: 10_000 };
    store.refunds = [
      {
        ...refund("ops:hand", 20_000),
        metadata: {
          settledOwed: {
            key: HELD_KEY,
            reason: "ops",
            owedPaise: null,
            settledPaise: 20_000,
            stillOwedPaise: 0,
            note: "settled by hand",
          },
        },
      },
    ];
    expect(await read()).toEqual([
      expect.objectContaining({
        // The top-up, plus the ₹100 older refund the next hand refund settles first.
        amountPaise: 30_000,
        message: `Payment pay-1 (${HELD_KEY}): Another refund is still owed on this payment; refund the remaining ₹200.00 by hand, then release the hold. The older refund of ₹100.00 is still owed and a hand refund settles it first, so refund ₹300.00 in total.`,
      }),
    ]);
  });

  it("only the part of a hand refund beyond what it settled counts toward the top-up", async () => {
    store.events = [event(at, 20_000)];
    store.refunds = [
      {
        ...refund("ops:hand", 30_000),
        metadata: {
          settledOwed: {
            key: HELD_KEY,
            reason: "ops",
            owedPaise: null,
            settledPaise: 10_000,
            stillOwedPaise: 0,
            note: "settled by hand",
          },
        },
      },
    ];
    expect(await read()).toEqual([]);
  });

  it("two losing doors on one payment: a later refund pays the oldest top-up first", async () => {
    const second = "owed-already-held:pay-1:overage-credit:pay-1";
    store.events = [
      event(at, 20_000),
      { ...event(later(60_000), 20_000), id: "evt-2", correlationId: second },
    ];
    store.refunds = [refund("ops:hand", 20_000, 120_000)];
    expect(await read()).toEqual([
      expect.objectContaining({
        id: `owed-held:${second}`,
        amountPaise: 20_000,
      }),
    ]);
  });

  it("a top-up whose hold is still active stays listed past the window", async () => {
    const old = new Date(at.getTime() - 400 * 86_400_000);
    store.events = [event(old)];
    store.holds = [{ sourceRef: CORRELATION, releasedAt: null }];
    expect(await read()).toEqual([
      expect.objectContaining({ amountPaise: 25_000 }),
    ]);
  });

  it("past the read bound, says how many more events are not listed", async () => {
    const second = "owed-already-held:pay-1:overage-credit:pay-1";
    store.events = [
      event(at),
      { ...event(later(60_000)), id: "evt-2", correlationId: second },
    ];
    const rows = await readOwedAlreadyHeld(later(86_400_000), 1);
    expect(rows).toEqual([
      expect.objectContaining({ id: `owed-held:${CORRELATION}` }),
      expect.objectContaining({
        id: "owed-held:more",
        paymentId: null,
        message:
          "More held top-ups are waiting beyond these. Settle the rows above, then reload.",
      }),
    ]);
  });

  it("settled events never use up the bound: paying the first shows the next", async () => {
    const second = "owed-already-held:pay-1:overage-credit:pay-1";
    store.events = [
      event(at, 20_000),
      { ...event(later(60_000), 20_000), id: "evt-2", correlationId: second },
    ];
    store.refunds = [refund("ops:hand", 20_000, 120_000)];
    expect(await readOwedAlreadyHeld(later(86_400_000), 1)).toEqual([
      expect.objectContaining({
        id: `owed-held:${second}`,
        amountPaise: 20_000,
      }),
    ]);
  });

  it("a paid top-up's hold is not offered for release while another top-up on the payment is unpaid", async () => {
    const second = "owed-already-held:pay-1:overage-credit:pay-1";
    store.events = [
      event(at, 20_000),
      { ...event(later(60_000), 20_000), id: "evt-2", correlationId: second },
    ];
    store.holds = [
      { sourceRef: CORRELATION, releasedAt: null },
      { sourceRef: second, releasedAt: null },
    ];
    store.refunds = [refund("ops:hand", 20_000, 120_000)];
    expect(await read()).toEqual([
      expect.objectContaining({
        id: `owed-held:${CORRELATION}`,
        releasable: false,
        message: `Payment pay-1 (${HELD_KEY}): the top-up is settled; its hold is released once the other top-up on this payment is paid.`,
      }),
      expect.objectContaining({
        id: `owed-held:${second}`,
        amountPaise: 20_000,
      }),
    ]);
  });

  it("a top-up settled inside a seat's share offers no refund, and a later refund pays the other top-up instead", async () => {
    const second = "owed-already-held:pay-1:overage-credit:pay-1";
    store.events = [
      event(at, 20_000),
      { ...event(later(60_000), 20_000), id: "evt-2", correlationId: second },
      {
        ...event(later(90_000)),
        id: "evt-settled",
        context: { paymentId: "pay-1", ref: CORRELATION, settledPaise: 20_000 },
        correlationId: `${TOP_UP_SETTLED_PREFIX}${CORRELATION}`,
      },
    ];
    store.holds = [{ sourceRef: CORRELATION, releasedAt: null }];
    store.refunds = [refund("ops:hand", 20_000, 120_000)];
    expect(await read()).toEqual([
      expect.objectContaining({
        id: `owed-held:${CORRELATION}`,
        amountPaise: null,
        releasable: true,
        message: `Payment pay-1 (${HELD_KEY}): the top-up is settled; release its hold.`,
      }),
    ]);
  });

  it("a part settled inside a seat's share leaves the rest offered", async () => {
    store.events = [
      event(at, 20_000),
      {
        ...event(later(90_000)),
        id: "evt-settled",
        context: {
          paymentId: "pay-1",
          ref: CORRELATION,
          settledPaise: 15_000,
          leftPaise: 5_000,
        },
        correlationId: `${TOP_UP_SETTLED_PREFIX}${CORRELATION}`,
      },
    ];
    expect(await read()).toEqual([
      expect.objectContaining({ amountPaise: 5_000 }),
    ]);
  });

  it("on a class seat a refund that names another obligation pays nothing toward the top-up, and one that names none does", async () => {
    store.classId = "cls-1";
    store.events = [event(at)];
    store.refunds = [
      refund("event-cancel:cls-1:pay:pay-1", 40_000, 1),
      {
        ...refund("ops:hand", 12_000, 2),
        metadata: {
          settledOwed: {
            key: "event-cancel:cls-1:pay:pay-1",
            reason: "ops",
            owedPaise: null,
            settledPaise: 2_000,
            stillOwedPaise: 0,
            note: "settled by hand",
          },
        },
      },
    ];
    expect(await read()).toEqual([
      expect.objectContaining({ amountPaise: 15_000 }),
    ]);
  });

  it("closes when the payment has nothing left to refund", async () => {
    store.events = [event(at)];
    store.amount = 0;
    expect(await read()).toEqual([]);
  });

  it("skips an old event that recorded no amount", async () => {
    store.events = [event(at, null)];
    expect(await read()).toEqual([]);
  });
});

describe("settling held top-ups inside a released seat's share", async () => {
  const at = new Date("2026-11-04T10:00:00Z");
  const SESSION_REF = "owed-already-held:pay-1:occ:occ-9:pay:pay-1";
  const ABSENT_REF = "owed-already-held:pay-1:expert-absent:occ-8:pay:pay-1";
  const topUp = (ref: string, key: string, owedPaise: number): Event => ({
    id: `evt-${ref}`,
    message: "note",
    context: { paymentId: "pay-1", key, heldKey: HELD_KEY, owedPaise },
    createdAt: at,
    correlationId: ref,
  });
  const prismaMock = (await import("../../lib/prisma")).default;
  const tx = {
    ...prismaMock,
    payment: {
      ...prismaMock.payment,
      findUnique: async () => ({ refunds: [], disputes: [] }),
    },
    expertEarnings: {
      updateMany: async () => ({ count: 0 }),
      findMany: async () => [],
    },
    organizationEarnings: {
      updateMany: async () => ({ count: 0 }),
      findMany: async () => [],
    },
  } as unknown as Tx;
  const settle = () =>
    settleTopUpsIntoSeatSharesTx(tx, [
      {
        paymentId: "pay-1",
        cause: "payment dispute lost",
        includes: (held) =>
          held.map((t) =>
            returnsUndeliveredSessionsOf(t.doorKey, "pay-1")
              ? t.unpaidPaise
              : 0,
          ),
      },
    ]);

  beforeEach(() => {
    store.events = [
      topUp(SESSION_REF, "occ:occ-9:pay:pay-1", 10_000),
      topUp(ABSENT_REF, "expert-absent:occ-8:pay:pay-1", 20_000),
    ];
    mockRecordSystemEvent.mockImplementation(async (...a: unknown[]) => {
      const e = a[0] as { correlationId: string; context: unknown };
      store.events.push({
        id: `evt-${e.correlationId}`,
        message: "settled",
        context: e.context,
        createdAt: new Date(at.getTime() + 60_000),
        correlationId: e.correlationId,
      });
      return undefined;
    });
  });
  afterEach(() => mockRecordSystemEvent.mockReset());

  it("settles only the top-up for one of the seat's own sessions, at what it still owes, in one strict event", async () => {
    await settle();
    expect(mockRecordSystemEvent).toHaveBeenCalledTimes(1);
    expect(mockRecordSystemEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        db: tx,
        strict: true,
        correlationId: `${TOP_UP_SETTLED_PREFIX}${SESSION_REF}`,
        context: expect.objectContaining({
          ref: SESSION_REF,
          settledPaise: 10_000,
        }),
      }),
    );
    const owed = (await readOwedAlreadyHeld(at)).map((r) => [
      r.holdRef,
      r.amountPaise,
    ]);
    expect(owed).toEqual([[ABSENT_REF, 20_000]]);
  });

  it("a replay settles nothing twice", async () => {
    await settle();
    await settle();
    expect(mockRecordSystemEvent).toHaveBeenCalledTimes(1);
  });
});
