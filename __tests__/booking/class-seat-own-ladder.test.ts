/**
 * @vitest-environment node
 */

/**
 * A class seat keeps the refund ladder it was sold under: a leave is priced on
 * the seat's own policy row, and the dialog words that ladder.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import type { Tx } from "@/lib/prisma";
import type { LedgerOccurrence } from "@/lib/booking/class-series";
import { planSelfLeave } from "@/lib/booking/seat-leave";
import {
  CLASS_LEAVE_RULE,
  classLeaveRule,
  PLATFORM_DEFAULT_TIERS,
} from "@/lib/payments/operations/cancellation-policy";
import {
  PLATFORM_CANCELLATION_POLICY_ID,
  PLATFORM_DEFAULT_TIER_ROWS,
  type PolicyRow,
} from "@/lib/payments/operations/cancellation-policy-store";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date("2026-11-02T10:00:00.000Z");
const JOINED = new Date(NOW.getTime() - 30 * DAY);
const SEAT_PAISE = 800_000;

/** Eight weekly sessions, three held; session 4 starts in 30 hours. */
function occurrences(): LedgerOccurrence[] {
  const firstMs = 30 * HOUR - 3 * 7 * DAY;
  return Array.from({ length: 8 }, (_, i) => {
    const startsAt = new Date(NOW.getTime() + firstMs + i * 7 * DAY);
    return {
      ordinal: i + 1,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR),
      completionStatus:
        startsAt.getTime() + HOUR <= NOW.getTime() ? "COMPLETED" : "SCHEDULED",
      movedAt: null,
    };
  });
}

function fakeTx() {
  return {
    class: {
      findUnique: vi.fn(async () => ({
        retimeDeadlineAt: null,
        appointment: { id: "appt-class" },
      })),
    },
    appointment: {
      findUnique: vi.fn(async () => ({
        class: { classPlan: { totalSessions: 8 } },
      })),
    },
    appointmentOccurrence: {
      findMany: vi.fn(async () => occurrences()),
      count: vi.fn(async () => 0),
    },
    refund: { findMany: vi.fn(async () => []) },
  } as unknown as Tx;
}

const payment = {
  id: "pay-seat",
  amountPaise: SEAT_PAISE,
  originalAmountPaise: SEAT_PAISE,
  paymentIntent: "order_seat",
  currency: "INR" as const,
  createdAt: JOINED,
  refunds: [],
  disputes: [],
  // The class's own booking policy never prices a seat.
  appointment: {
    cancellationPolicy: {
      id: "org-policy",
      organizationId: "org-1",
      version: 3,
      expertInitiatedBps: 10_000,
      tiers: [{ hoursBefore: 0, refundBps: 10_000 }],
    },
  },
};

const platformRow: PolicyRow = {
  id: PLATFORM_CANCELLATION_POLICY_ID,
  organizationId: null,
  version: 1,
  expertInitiatedBps: 10_000,
  tiers: PLATFORM_DEFAULT_TIER_ROWS,
};

/** A later ladder that wants 48 hours' notice for a full refund. */
const longerNoticeRow: PolicyRow = {
  id: "platform-v2",
  organizationId: null,
  version: 2,
  expertInitiatedBps: 10_000,
  tiers: [
    { hoursBefore: 48, refundBps: 10_000 },
    { hoursBefore: 2, refundBps: 5_000 },
    { hoursBefore: 0, refundBps: 0 },
  ],
};

const seatUnder = (cancellationPolicy: PolicyRow | null) => ({
  id: "part-1",
  appointmentId: "appt-class",
  createdAt: JOINED,
  holdStartedAt: null,
  refundWindowHours: null,
  sessionsPurchased: 8,
  sessionsSold: [1, 2, 3, 4, 5, 6, 7, 8],
  cancellationPolicy,
});

const leave = (cancellationPolicy: PolicyRow | null) =>
  planSelfLeave(
    fakeTx(),
    "class",
    "cls-1",
    seatUnder(cancellationPolicy),
    payment,
    "u-1",
    NOW,
  );

describe("a class seat's leave is priced on the ladder it was sold under", () => {
  it("refunds five sessions in full with 30 hours' notice on the platform ladder", async () => {
    await expect(leave(platformRow)).resolves.toEqual({
      amountPaise: 500_000,
      sessions: 5,
      deliveredHeld: 3,
    });
  });

  it("prices a seat with no stored ladder on the platform ladder", async () => {
    await expect(leave(null)).resolves.toEqual(await leave(platformRow));
  });

  it("halves the next session when the seat was sold under a 48-hour ladder", async () => {
    await expect(leave(longerNoticeRow)).resolves.toEqual({
      amountPaise: 450_000,
      sessions: 5,
      deliveredHeld: 3,
      sessionPrices: new Map([[4, 50_000]]),
    });
  });
});

describe("the leave rule words a seat's own ladder", () => {
  it("words the platform ladder as the one rule every class page prints", () => {
    expect(classLeaveRule(PLATFORM_DEFAULT_TIERS)).toBe(CLASS_LEAVE_RULE);
    expect(CLASS_LEAVE_RULE).toBe(
      "Leave any time: each remaining session is refunded in full with 24 hours' notice, half from 2 to 24 hours, and not within 2 hours.",
    );
  });

  it("words another ladder in the same sentence", () => {
    expect(
      classLeaveRule([
        { hoursBefore: 0, refundPct: 0 },
        { hoursBefore: 12, refundPct: 25 },
        { hoursBefore: 72, refundPct: 100 },
      ]),
    ).toBe(
      "Leave any time: each remaining session is refunded in full with 72 hours' notice, 25% from 12 to 72 hours, and not within 12 hours.",
    );
    expect(
      classLeaveRule([
        { hoursBefore: 1, refundPct: 100 },
        { hoursBefore: 0, refundPct: 50 },
      ]),
    ).toBe(
      "Leave any time: each remaining session is refunded in full with 1 hour's notice and half within 1 hour.",
    );
    expect(classLeaveRule([{ hoursBefore: 0, refundPct: 100 }])).toBe(
      "Leave any time: each remaining session is refunded in full.",
    );
    expect(classLeaveRule([{ hoursBefore: 0, refundPct: 0 }])).toBe(
      "Leave any time: remaining sessions are not refunded.",
    );
  });
});
