/**
 * @vitest-environment node
 */

/**
 * A seat another door releases while a lost dispute waits for its figure, on
 * an 8,000-rupee seat whose incident already owes 1,000: the share recorded
 * behind the incident settles the seat's own held session unit, waits whole,
 * and comes off by the bank's figure once, so the learner ends with 7,000.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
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
const world = vi.hoisted(() => ({
  now: new Date("2026-11-04T10:00:00Z"),
  events: [] as Event[],
  holds: [] as { sourceRef: string; releasedAt: Date | null }[],
  refunds: [] as Refund[],
  /** The owed refund that holds the payment (null once it is paid). */
  marker: null as { key: string; paise: number } | null,
  dispute: {
    id: "dispute-row-1",
    amountPaise: 800_000,
    status: "LOST",
    deductedAmountPaise: null as number | null,
  },
}));

vi.mock("@/lib/enterprise/system-events", () => ({
  recordSystemEvent: async (e: {
    message: string;
    context: unknown;
    correlationId: string;
  }) => {
    world.events.push({
      id: `evt-${world.events.length}`,
      message: e.message,
      context: e.context,
      createdAt: world.now,
      correlationId: e.correlationId,
    });
  },
  recordSystemEventsTx: async (
    _tx: unknown,
    events: { message: string; context: unknown; correlationId: string }[],
  ) => {
    for (const e of events) {
      world.events.push({
        id: `evt-${world.events.length}`,
        message: e.message,
        context: e.context,
        createdAt: world.now,
        correlationId: e.correlationId,
      });
    }
  },
  recordSystemError: vi.fn(async () => undefined),
  recordSystemErrorSafe: vi.fn(async () => undefined),
}));
vi.mock("@/lib/payments/payouts/earnings-holds", async () => ({
  ...(await vi.importActual<
    typeof import("@/lib/payments/payouts/earnings-holds")
  >("@/lib/payments/payouts/earnings-holds")),
  placeHoldPerEarning: async (
    _tx: unknown,
    _side: string,
    holds: ReadonlyMap<string, { sourceRef: string }>,
  ) => {
    for (const { sourceRef } of holds.values()) {
      const standing = world.holds.some(
        (h) => h.sourceRef === sourceRef && h.releasedAt === null,
      );
      if (!standing) world.holds.push({ sourceRef, releasedAt: null });
    }
    return [...holds.keys()];
  },
  releaseEarningsHolds: async (
    _tx: unknown,
    _side: string,
    ids: string[],
    match: { sourceRef?: string; sourceRefs?: readonly string[] },
  ) => {
    const active = world.holds.filter(
      (h) =>
        (h.sourceRef === match.sourceRef ||
          !!match.sourceRefs?.includes(h.sourceRef)) &&
        h.releasedAt === null,
    );
    if (ids.length === 0 || active.length === 0) {
      return { released: [], restored: new Map() };
    }
    for (const h of active) h.releasedAt = world.now;
    return { released: ids, restored: new Map() };
  },
}));
vi.mock("@/lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: vi.fn(),
}));
vi.mock("@/lib/payments/operations/refund", () => ({
  findDedupedRefund: vi.fn(async () => null),
  RefundGatewayError: class extends Error {},
  RefundValidationError: class extends Error {},
}));
vi.mock("@/lib/payments/operations/event-refunds", () => ({
  releasedSeatOwedTx: vi.fn(async () => null),
}));
vi.mock("@/lib/booking/transitions", async () => ({
  ...(await vi.importActual<typeof import("@/lib/booking/transitions")>(
    "@/lib/booking/transitions",
  )),
  transitionOccurrenceCompletion: vi.fn(),
  transitionRescheduleRequest: vi.fn(),
}));
vi.mock("@/lib/booking/reschedule-restore", () => ({
  settleParentAfterReschedule: vi.fn(),
}));
vi.mock("@/lib/booking/backup-interest", () => ({
  stageNoticesForFreedWindows: vi.fn(),
  flushBackupInterestNotices: vi.fn(),
}));
vi.mock("@/lib/novu/stage-bell", () => ({ stageBell: vi.fn() }));
vi.mock("@/lib/booking/participants", () => ({
  PAID_PARTICIPANT_STATUSES: undefined,
  releaseParticipant: vi.fn(async () => 0),
}));
vi.mock("@/lib/booking/event-waitlist", () => ({
  stageSeatOpenedNotices: vi.fn(),
}));
vi.mock("@/lib/stream/access-revocation", () => ({
  persistSeatRevocationInTx: vi.fn(),
}));
vi.mock("@/lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: vi.fn(),
}));
vi.mock("@/lib/novu/humanize", () => ({
  planTitleOrSessionLabel: (title?: string | null) => title ?? "Session",
  DEFAULT_NOTIFICATION_TIMEZONE: "Asia/Kolkata",
  formatNotificationDateTime: (at: Date) => at.toISOString(),
  resolveRecipientTimezones: async () => new Map(),
}));
vi.mock("@/lib/novu/resolve-href", () => ({
  notificationHref: () => "/appointments",
  appointmentItemHref: (id: string) => `/appointments/${id}`,
}));
vi.mock("@/lib/email/senders/booking", () => ({}));

type EventQuery = {
  where: {
    correlationId?: string | { startsWith?: string; in?: string[] };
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
  const named =
    typeof correlationId === "string" ? { in: [correlationId] } : correlationId;
  let rows = world.events
    .filter(
      (e) =>
        (!named?.startsWith || e.correlationId.startsWith(named.startsWith)) &&
        (!named?.in || named.in.includes(e.correlationId)) &&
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

type PaymentSelect = {
  select?: {
    refunds?: { where?: { status?: string } };
    disputes?: { where?: { status?: { notIn?: string[] } } };
  };
};
/** The seat's payment as it stands, with the relation filters the readers ask for. */
function paymentRow(args: PaymentSelect = {}) {
  const pending = args.select?.refunds?.where?.status;
  const inactive = args.select?.disputes?.where?.status?.notIn;
  return {
    id: "pay-1",
    userId: "u-seat",
    amountPaise: 800_000,
    paymentIntent: "order_seat",
    createdAt: new Date("2026-10-01T00:00:00Z"),
    refundOwedKey: world.marker?.key ?? null,
    refundOwedPaise: world.marker?.paise ?? null,
    refunds: world.refunds.filter((r) => !pending || r.status === pending),
    disputes: [world.dispute].filter(
      (d) => !inactive || !inactive.includes(d.status),
    ),
    appointment: {
      id: "apt-class",
      organizationId: null,
      classId: "cls-1",
      webinarId: null,
      mentorship: null,
    },
  };
}

/** One store behind the global client and the transaction client. */
const mockDb = vi.hoisted(() => ({
  systemEvent: {
    findMany: async (args: EventQuery) => queryEvents(args),
    findFirst: async (args: EventQuery) => queryEvents(args)[0] ?? null,
  },
  earningsHold: {
    findMany: async (args: {
      where: { sourceRef?: { in?: string[]; startsWith?: string } };
    }) =>
      world.holds.filter(
        (h) =>
          h.releasedAt === null &&
          (!args.where.sourceRef?.in ||
            args.where.sourceRef.in.includes(h.sourceRef)) &&
          (!args.where.sourceRef?.startsWith ||
            h.sourceRef.startsWith(args.where.sourceRef.startsWith)),
      ),
  },
  refund: {
    // A status the reader names as one value is honoured; every other read takes every refund.
    findMany: async (args?: { where?: { status?: unknown } }) =>
      world.refunds.filter(
        (r) =>
          typeof args?.where?.status !== "string" ||
          r.status === args.where.status,
      ),
    findFirst: async (args: { where: { dedupeKey: string } }) =>
      world.refunds.find((r) => r.dedupeKey === args.where.dedupeKey) ?? null,
  },
  payment: {
    findMany: async () => [paymentRow()],
    findUnique: async (args: PaymentSelect) => paymentRow(args),
    // The incident's refund holds the payment for the whole case: no other door's stamp lands.
    updateMany: async () => ({ count: 0 }),
  },
  // The dispute when it is still live, as the hold release reads open claims.
  dispute: {
    findMany: async (args: { where: { status?: { notIn?: string[] } } }) =>
      [world.dispute]
        .filter((d) => !args.where.status?.notIn?.includes(d.status))
        .map(() => ({ paymentId: "pay-1" })),
  },
  // The seat was released by the ban before the figure arrived.
  appointmentParticipant: { findFirst: async () => null },
  // The session-number check reads the session a key names; none is stored here.
  appointmentOccurrence: { findUnique: async () => null },
  $queryRaw: async () => [],
  expertEarnings: {
    updateMany: async () => ({ count: 0 }),
    findMany: async () => [{ id: "ce-1", paymentId: "pay-1" }],
  },
  organizationEarnings: {
    updateMany: async () => ({ count: 0 }),
    findMany: async () => [],
  },
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockDb;
  },
}));

import type { Tx } from "@/lib/prisma";
import { stampOwedOrHeld } from "@/lib/payments/operations/refund-owed";
import { readOwedAlreadyHeld } from "@/lib/backoffice/needs-human";
import {
  TOP_UP_NETTED_PREFIX,
  TOP_UP_SETTLED_PREFIX,
} from "@/lib/payments/operations/top-up-attribution";
import {
  releaseTopUpHold,
  settleTopUpsIntoSeatSharesTx,
} from "@/lib/backoffice/top-up-hold";
import { returnsUndeliveredSessionsOf } from "@/lib/booking/class-series";
import { applyDisputeVerdictToBooking } from "@/lib/booking/dispute-freeze";

const tx = mockDb as unknown as Tx;
const at = vi.hoisted(
  () => (hhmm: string) => new Date(`2026-11-04T${hhmm}:00Z`),
);

const TAKEN = 300_000;
const INCIDENT_KEY = "incident:inc-1:occ-1:u-seat";
const SESSION_KEY = "occ:occ-3:pay:pay-1";
const SESSION_REF = `owed-already-held:pay-1:${SESSION_KEY}`;
const SHARE_KEY = "moderation:apt-class:pay-1";
const SHARE_REF = `owed-already-held:pay-1:${SHARE_KEY}`;

/**
 * 10:00 lost with no figure, the incident's 1,000 already owed. 10:01 a voided
 * session's 1,000 is held behind it. 10:02 a ban releases the seat: its 6,000
 * undelivered share counts that session, and is held behind the incident too.
 */
async function seatRemovedDuringTheWait() {
  world.marker = { key: INCIDENT_KEY, paise: 100_000 };
  world.now = at("10:01");
  await stampOwedOrHeld(tx, {
    paymentId: "pay-1",
    amountPaise: 100_000,
    key: SESSION_KEY,
    reason: "the session was voided",
  });
  world.now = at("10:02");
  await settleTopUpsIntoSeatSharesTx(tx, [
    {
      paymentId: "pay-1",
      cause: "moderation",
      includes: (held) =>
        held.map((t) =>
          returnsUndeliveredSessionsOf(t.doorKey, "pay-1") ? t.unpaidPaise : 0,
        ),
    },
  ]);
  await stampOwedOrHeld(tx, {
    paymentId: "pay-1",
    amountPaise: 600_000,
    key: SHARE_KEY,
    reason: "moderation",
  });
}

/** 10:03 the bank's figure is recorded and the verdict is applied to the booking, once. */
async function figureArrives(figurePaise = TAKEN) {
  world.now = at("10:03");
  world.dispute.deductedAmountPaise = figurePaise;
  await applyDisputeVerdictToBooking(tx, {
    paymentId: "pay-1",
    disputeRowId: world.dispute.id,
    settledAs: "lost",
    now: world.now,
  });
}

const refunded = (dedupeKey: string, amountPaise: number, hhmm: string) =>
  world.refunds.push({
    paymentId: "pay-1",
    dedupeKey,
    createdAt: at(hhmm),
    amountPaise,
    status: "SUCCEEDED",
  });

/** 10:04 the sweep refunds the incident's 1,000 under its own key and clears the marker. */
function incidentRefunded() {
  refunded(INCIDENT_KEY, 100_000, "10:04");
  world.marker = null;
}

/** The hand-refund presets the needs-human list offers, as [row, paise]. */
const offered = async (hhmm: string) =>
  (await readOwedAlreadyHeld(at(hhmm)))
    .filter((row) => row.amountPaise !== null)
    .map((row) => [row.holdRef, row.amountPaise]);

beforeEach(() => {
  world.now = at("10:00");
  world.events = [];
  world.holds = [];
  world.refunds = [];
  world.marker = null;
  world.dispute.deductedAmountPaise = null;
});

describe("a seat removed while a lost dispute waits for its figure: 8,000 paid, 1,000 owed for an incident, 6,000 undelivered, 3,000 taken", () => {
  it("the removal's share settles the seat's held session unit although the balance reads as nothing until the figure", async () => {
    await seatRemovedDuringTheWait();

    expect(
      world.events
        .filter((e) => e.correlationId.startsWith(TOP_UP_SETTLED_PREFIX))
        .map((e) => [e.correlationId, e.context]),
    ).toEqual([
      [
        `${TOP_UP_SETTLED_PREFIX}${SESSION_REF}`,
        expect.objectContaining({ ref: SESSION_REF, settledPaise: 100_000 }),
      ],
    ]);
  });

  it("the figure comes off the held share once: 3,000 is offered for the share, nothing for the session, and the learner ends with 7,000", async () => {
    await seatRemovedDuringTheWait();
    await figureArrives();
    // The incident's refund is its own obligation: the figure leaves it whole.
    expect(world.marker).toEqual({ key: INCIDENT_KEY, paise: 100_000 });
    expect(
      world.events
        .filter((e) => e.correlationId.startsWith(TOP_UP_NETTED_PREFIX))
        .map((e) => [e.correlationId, e.context]),
    ).toEqual([
      [
        `${TOP_UP_NETTED_PREFIX}${SHARE_REF}:dispute-row-1`,
        expect.objectContaining({ ref: SHARE_REF, nettedPaise: TAKEN }),
      ],
    ]);
    incidentRefunded();

    expect(await offered("10:05")).toEqual([[SHARE_REF, 600_000 - TAKEN]]);

    // The operator issues the one preset offered; nothing is offered after it.
    refunded("admin-refund:ops:pay-1:hand-1", 600_000 - TAKEN, "10:06");
    expect(await offered("10:07")).toEqual([]);
    const fromUs = world.refunds.reduce((sum, r) => sum + r.amountPaise, 0);
    expect(fromUs + TAKEN).toBe(700_000);
  });

  it("while the figure is awaited the share offers no refund and its hold cannot be released", async () => {
    await seatRemovedDuringTheWait();

    const rows = await readOwedAlreadyHeld(at("10:02"));
    expect(
      rows.map((row) => [row.holdRef, row.amountPaise, row.releasable]),
    ).toEqual([[SHARE_REF, null, false]]);
    expect(rows[0].message).toContain(
      "waits for the amount the bank took on a dispute",
    );
    await expect(
      releaseTopUpHold(tx, SHARE_REF, "admin-1"),
    ).rejects.toMatchObject({ code: "TOP_UP_UNPAID" });
    expect(world.holds).toEqual([
      { sourceRef: SESSION_REF, releasedAt: at("10:02") },
      { sourceRef: SHARE_REF, releasedAt: null },
    ]);
  });

  it("7,000 taken, more than the 6,000 share: the share is netted to nothing and only its hold is left", async () => {
    await seatRemovedDuringTheWait();
    await figureArrives(700_000);
    incidentRefunded();

    expect(await offered("10:05")).toEqual([]);
    const rows = await readOwedAlreadyHeld(at("10:05"));
    expect(rows.map((row) => [row.holdRef, row.releasable])).toEqual([
      [SHARE_REF, true],
    ]);
  });

  it("an incident's refund held behind another door's marker during the wait is never netted", async () => {
    const heldIncident = `owed-already-held:pay-1:${INCIDENT_KEY}`;
    world.marker = { key: SESSION_KEY, paise: 100_000 };
    world.now = at("10:01");
    await stampOwedOrHeld(tx, {
      paymentId: "pay-1",
      amountPaise: 100_000,
      key: INCIDENT_KEY,
      reason: "platform incident: delivered sessions voided",
    });

    await figureArrives();

    expect(
      world.events.filter((e) =>
        e.correlationId.startsWith(TOP_UP_NETTED_PREFIX),
      ),
    ).toEqual([]);
    world.marker = null;
    expect(await offered("10:05")).toEqual([[heldIncident, 100_000]]);
  });
});
