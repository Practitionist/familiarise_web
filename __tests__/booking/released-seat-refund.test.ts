/**
 * @vitest-environment node
 */

/**
 * What a released seat is owed is priced on the sessions it was sold, a count
 * fixed at purchase: the seat's stored count, or for a seat without one what
 * checkout would have sold then. It never moves with the rows placed later.
 */
import { describe, expect, it } from "vitest";
import {
  incidentReturnsUndeliveredPaise,
  releasedSeatOwedPaise,
  releasedSeatRefundPaise,
  type LedgerOccurrence,
} from "@/lib/booking/class-series";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FIRST = new Date("2026-11-02T10:00:00.000Z");
const startOf = (n: number) => new Date(FIRST.getTime() + (n - 1) * DAY);
const LAPSE = new Date(FIRST.getTime() + 30 * DAY);

/** The first `placed` daily sessions of an 8-session class, as the lapse run reads them. */
function placedSessions(placed: number): LedgerOccurrence[] {
  return Array.from({ length: placed }, (_, i) => {
    const startsAt = startOf(i + 1);
    const endsAt = new Date(startsAt.getTime() + HOUR);
    return {
      ordinal: i + 1,
      startsAt,
      endsAt,
      completionStatus: endsAt <= LAPSE ? "COMPLETED" : "SCHEDULED",
      movedAt: null,
    };
  });
}

/** The refund of a seat on the 8-session class, released two hours after session `afterSession` began. */
const refund = (seat: {
  amountPaise: number;
  sessionsSold: number[];
  joinedAt: Date;
  placed: number;
  afterSession: number;
}) =>
  Number(
    releasedSeatRefundPaise({
      N: 8,
      isClass: true,
      amountPaise: seat.amountPaise,
      joinedAt: seat.joinedAt,
      occurrences: placedSessions(seat.placed),
      sessionsSold: seat.sessionsSold,
      releasedAt: new Date(startOf(seat.afterSession).getTime() + 2 * HOUR),
    }).refundPaise,
  );

const BEFORE_THE_CLASS = new Date(FIRST.getTime() - 20 * DAY);
const AFTER_SESSION_2 = new Date(startOf(2).getTime() + 2 * HOUR);

const ALL_EIGHT = [1, 2, 3, 4, 5, 6, 7, 8];

describe("a seat priced on the sessions it stores", () => {
  it.each([
    [
      "sold 1 to 8, removed after 3, with 8 placed",
      ALL_EIGHT,
      BEFORE_THE_CLASS,
      800_000,
      8,
      3,
      500_000,
    ],
    [
      "sold 1 to 8, removed after 3, with 4 placed",
      ALL_EIGHT,
      BEFORE_THE_CLASS,
      800_000,
      4,
      3,
      500_000,
    ],
    [
      "sold 3 to 8 for ₹6,000, removed after 4, with 5 placed",
      [3, 4, 5, 6, 7, 8],
      AFTER_SESSION_2,
      600_000,
      5,
      4,
      400_000,
    ],
    [
      "sold 3 to 8 for ₹6,000, removed after 4, with 8 placed",
      [3, 4, 5, 6, 7, 8],
      AFTER_SESSION_2,
      600_000,
      8,
      4,
      400_000,
    ],
  ])(
    "%s",
    (
      _case,
      sessionsSold,
      joinedAt,
      amountPaise,
      placed,
      afterSession,
      owed,
    ) => {
      expect(
        refund({ amountPaise, sessionsSold, joinedAt, placed, afterSession }),
      ).toBe(owed);
    },
  );

  it("refuses a class seat that stores no list rather than guess it", () => {
    expect(() =>
      refund({
        amountPaise: 800_000,
        sessionsSold: [],
        joinedAt: BEFORE_THE_CLASS,
        placed: 8,
        afterSession: 3,
      }),
    ).toThrow(expect.objectContaining({ code: "SEAT_SESSIONS_UNKNOWN" }));
  });
});

describe("a seat a lost payment dispute ended: 8 sessions for 800,000 paise, 2 delivered", () => {
  const undeliveredPaise = refund({
    amountPaise: 800_000,
    sessionsSold: ALL_EIGHT,
    joinedAt: BEFORE_THE_CLASS,
    placed: 8,
    afterSession: 2,
  });
  const owed = (
    dispute: {
      status: string;
      amountPaise: number;
      deductedAmountPaise: number | null;
    },
    lessDisputeReturn = true,
  ) =>
    releasedSeatOwedPaise({
      undeliveredPaise,
      sessionsOwedPaise: 0,
      payment: { amountPaise: 800_000, refunds: [], disputes: [dispute] },
      lessReturnedPaise: lessDisputeReturn
        ? (dispute.deductedAmountPaise ?? 0)
        : 0,
    });

  it("300,000 lost: the bank returned half of the 600,000 undelivered, so 300,000 more is owed", () => {
    expect(undeliveredPaise).toBe(600_000);
    expect(
      owed({
        status: "LOST",
        amountPaise: 300_000,
        deductedAmountPaise: 300_000,
      }),
    ).toBe(300_000);
  });

  it("lost in full: nothing more is owed", () => {
    expect(
      owed({
        status: "LOST",
        amountPaise: 800_000,
        deductedAmountPaise: 800_000,
      }),
    ).toBe(0);
  });

  it("the bank took more than the undelivered share: nothing more is owed", () => {
    expect(
      owed({
        status: "CLOSED",
        amountPaise: 800_000,
        deductedAmountPaise: 700_000,
      }),
    ).toBe(0);
  });

  it("any other release is capped by the balance alone, as before", () => {
    expect(
      owed(
        { status: "LOST", amountPaise: 300_000, deductedAmountPaise: 300_000 },
        false,
      ),
    ).toBe(500_000);
  });
});

describe("releasedSeatOwedPaise with nothing delivered", () => {
  it("₹8,000 seat, ₹500 refunded with no record, session 1's ₹1,000 owed and unsent: ₹6,500, so ₹8,000 in all", () => {
    expect(
      releasedSeatOwedPaise({
        undeliveredPaise: 800_000,
        sessionsOwedPaise: 100_000,
        payment: {
          amountPaise: 800_000,
          refunds: [{ amountPaise: 50_000, status: "SUCCEEDED" }],
          disputes: [],
        },
        unsentOwedPaise: 100_000,
      }),
    ).toBe(650_000);
  });
});

describe("incidentReturnsUndeliveredPaise", () => {
  const joinedAt = new Date("2026-10-01T00:00:00Z");
  const releasedAt = new Date("2026-11-10T00:00:00Z");
  const session = (
    id: string,
    day: number,
    completionStatus: LedgerOccurrence["completionStatus"],
  ): LedgerOccurrence => {
    const startsAt = new Date(
      `2026-11-${String(day).padStart(2, "0")}T10:00:00Z`,
    );
    return {
      id,
      ordinal: day,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR),
      completionStatus,
      movedAt: null,
    };
  };
  // Session 1 held, session 2 held then voided by the incident, session 3 ahead.
  const occurrences = [
    session("occ-1", 1, "COMPLETED"),
    session("occ-2", 2, "VOIDED"),
    session("occ-3", 20, "SCHEDULED"),
  ];
  const incidentKey = (occ: string) => `incident:inc-1:${occ}:u-1`;
  const returned = (
    refunds: { dedupeKey: string; amountPaise: number }[],
    marker: { refundOwedKey: string; refundOwedPaise: number } | null = null,
  ) =>
    incidentReturnsUndeliveredPaise({
      paymentId: "pay-1",
      refunds: refunds.map((r) => ({ ...r, metadata: null })),
      marker,
      occurrences,
      joinedAt,
      sessionsSold: null,
      releasedAt,
    });

  it("counts the incident's ₹1,000 for the voided session the share counts as undelivered", () => {
    expect(
      returned([{ dedupeKey: incidentKey("occ-2"), amountPaise: 100_000 }]),
    ).toEqual({
      paise: 100_000,
      unsentMarkerPaise: 0,
    });
  });

  it("does not count an incident refund for a session the seat had delivered", () => {
    expect(
      returned([{ dedupeKey: incidentKey("occ-1"), amountPaise: 100_000 }])
        .paise,
    ).toBe(0);
  });

  it("counts the incident's marker while unsent, and once its refund is sent counts the refund alone", () => {
    const marker = {
      refundOwedKey: incidentKey("occ-2"),
      refundOwedPaise: 100_000,
    };
    expect(returned([], marker)).toEqual({
      paise: 100_000,
      unsentMarkerPaise: 100_000,
    });
    expect(
      returned(
        [{ dedupeKey: incidentKey("occ-2"), amountPaise: 100_000 }],
        marker,
      ),
    ).toEqual({ paise: 100_000, unsentMarkerPaise: 0 });
  });
});
