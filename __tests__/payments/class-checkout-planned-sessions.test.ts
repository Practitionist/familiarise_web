/**
 * @vitest-environment node
 */

/**
 * #1554 — a class's "fully scheduled" gate and its engagement meter count
 * PLANNED sessions: a RESCHEDULED row is a session awaiting its new time, not
 * a missing one. Excluding it blocked every enrollment for the length of an
 * open reschedule and under-counted the engagements the seat buys.
 *
 * Mocks mirror consultation-occurrence-parity.test.ts: everything lib/payments/checkout
 * touches at module scope is stubbed so the one exported handler can run
 * against a hand-built transaction.
 */

import { describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/db/serializable-retry", () => ({
  __esModule: true,
  withSerializableRetry: (fn: () => unknown) => fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {},
}));
vi.mock("../../lib/events/capacity", () => ({
  __esModule: true,
  getWebinarCapacity: vi.fn(),
  getClassCapacity: vi.fn().mockReturnValue({ isFull: false }),
}));

import "../fixtures/class-checkout-edges";
import { handleClassCheckout } from "../../lib/payments/checkout/handlers/class";
import { CLASS_SESSIONS_SHOWN_CHANGED_MESSAGE } from "../../lib/booking/class-enrolment";
import type { Tx } from "../../lib/prisma";
import type { CheckoutInput } from "../../schemas/checkout";
import { PLATFORM_CANCELLATION_POLICY_ID as PLATFORM_POLICY_ID } from "../../lib/payments/operations/cancellation-policy-store";

const HOUR = 60 * 60 * 1000;
const future = (days: number) => new Date(Date.now() + days * 24 * HOUR);

function occurrence(
  id: string,
  startsAt: Date,
  completionStatus = "SCHEDULED",
) {
  return {
    id,
    // Session n is row "sn".
    ordinal: Number(id.slice(1)),
    startsAt,
    endsAt: new Date(startsAt.getTime() + HOUR),
    isTentative: completionStatus === "RESCHEDULED",
    completionStatus,
    deletedAt: null,
    hostCancelledAt: null as Date | null,
    voidedAt: null,
    seatsSettledAt: null as Date | null,
    outcome: null,
    outcomeConfirmedAt: null,
  };
}

/** A four-session class where session 2 has been released for rescheduling. */
function txWith(
  occurrences: ReturnType<typeof occurrence>[],
  plan: {
    pricePaise?: number;
    totalSessions?: number;
    lateJoinUntilSession?: number | null;
  } = {},
  /** The seats already held on the class. */
  participants: { userId: string }[] = [],
) {
  const createMany = vi.fn().mockResolvedValue({ count: 1 });
  const tx = {
    class: {
      findUnique: vi.fn().mockResolvedValue({
        id: "class-1",
        classPlan: {
          pricePaise: 100_000,
          totalSessions: 4,
          lateJoinUntilSession: null,
          ...plan,
          expertProfile: { userId: "expert-user" },
        },
        appointment: { id: "appt-class", occurrences, participants },
      }),
    },
    appointmentOccurrence: {
      findMany: vi.fn().mockResolvedValue(occurrences),
    },
    appointmentParticipant: {
      createMany,
      // The stamp finds the HELD seat the insert above wrote.
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    // The buyer's earlier payment on the class, read before the seat write: none.
    payment: { findFirst: vi.fn().mockResolvedValue(null) },
    // The platform ladder the seat is stamped with.
    cancellationPolicy: {
      findUnique: vi.fn().mockResolvedValue({ id: PLATFORM_POLICY_ID }),
    },
  };
  return tx as unknown as Tx;
}

/** The checkout body of a buyer whose page showed these session numbers. */
const shown = (...classSessionsShown: number[]) =>
  ({ eventId: "class-1", classSessionsShown }) as unknown as CheckoutInput;

const PLANNED = [
  occurrence("s1", future(7)),
  occurrence("s2", future(14), "RESCHEDULED"),
  occurrence("s3", future(21)),
  occurrence("s4", future(28)),
];

it("counts a RESCHEDULED session as planned: the gate opens and the meter says four", async () => {
  const tx = txWith(PLANNED);
  const result = await handleClassCheckout(
    tx,
    shown(1, 2, 3, 4),
    "buyer-1",
    false,
  );

  expect(result.engagementsConsumed).toBe(4);
  expect(result.slotsLinked).toBe(4);
  // The seat stores the sessions it was sold, by count and by number, and the ladder it was sold under, in one write.
  expect(tx.appointmentParticipant.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      data: {
        sessionsPurchased: 4,
        sessionsSold: [1, 2, 3, 4],
        cancellationPolicyId: PLATFORM_POLICY_ID,
      },
    }),
  );
  // One seat on the class wrapper, held until the payment captures.
  expect(
    (tx.appointmentParticipant.createMany as Mock).mock.calls[0][0].data,
  ).toEqual([
    expect.objectContaining({
      appointmentId: "appt-class",
      userId: "buyer-1",
      role: "LEARNER",
      status: "HELD",
    }),
  ]);
  // And the read itself keeps the released row: only a cancelled or deleted
  // session is out of the plan.
  const args = (tx.class.findUnique as Mock).mock.calls[0][0];
  expect(args.include.appointment.include.occurrences.where).toEqual({
    deletedAt: null,
    completionStatus: { not: "CANCELLED" },
  });
});

it("still refuses a class that is genuinely short of sessions", async () => {
  await expect(
    handleClassCheckout(
      txWith(PLANNED.slice(0, 3)),
      shown(1, 2, 3),
      "buyer-1",
      false,
    ),
  ).rejects.toMatchObject({ code: "CLASS_NOT_SCHEDULED" });
});

describe("#1819 — late join", () => {
  // Eight weekly sessions; the first `started` have already begun.
  const eight = (started: number) =>
    Array.from({ length: 8 }, (_, i) => ({
      ...occurrence(`s${i + 1}`, future(7 * (i + 1 - started))),
      ordinal: i + 1,
    }));
  const ALL = [1, 2, 3, 4, 5, 6, 7, 8];
  const LAST_FOUR = [5, 6, 7, 8];
  const buy = (tx: Tx, quoted: number | null = null, sessions = LAST_FOUR) =>
    handleClassCheckout(tx, shown(...sessions), "buyer-1", false, quoted);
  const stamped = (tx: Tx) =>
    (tx.appointmentParticipant.updateMany as Mock).mock.calls.at(-1)![0].data;

  it("prices an on-time join in full and stamps every session", async () => {
    const tx = txWith(eight(0), { pricePaise: 99_999, totalSessions: 8 });
    expect((await buy(tx, null, ALL)).amount).toBe(99_999);
    expect(stamped(tx).sessionsPurchased).toBe(8);
  });

  it("prices a join before session 5 of 8 at 4/8, floored in the buyer's favour", async () => {
    const tx = txWith(eight(4), {
      pricePaise: 99_999,
      totalSessions: 8,
      lateJoinUntilSession: 6,
    });
    expect((await buy(tx, 4)).amount).toBe(49_999);
    expect(stamped(tx).sessionsPurchased).toBe(4);
  });

  it("meters a late joiner for the sessions bought, not the whole batch", async () => {
    const tx = txWith(eight(4), {
      pricePaise: 99_999,
      totalSessions: 8,
      lateJoinUntilSession: 6,
    });
    const result = await buy(tx, 4);
    expect(result.engagementsConsumed).toBe(4);
    expect(result.engagementIds).toEqual(["s5", "s6", "s7", "s8"]);
  });

  it("meters a rescheduled session once, on its replacement row", async () => {
    const rows = eight(4);
    // Released before session 5 starts, so it sorts ahead of it by time.
    const tombstone = {
      ...occurrence(
        "s6-old",
        new Date(rows[4].startsAt.getTime() - 1),
        "RESCHEDULED",
      ),
      ordinal: 6,
    };
    const tx = txWith([...rows.slice(0, 4), tombstone, ...rows.slice(4)], {
      totalSessions: 8,
      lateJoinUntilSession: 6,
    });
    const result = await buy(tx, 4);
    expect(result.engagementIds).toEqual(["s5", "s6", "s7", "s8"]);
  });

  it("closes enrolment once session 1 starts when the host set no cutoff", async () => {
    const tx = txWith(eight(1), { totalSessions: 8 });
    await expect(buy(tx)).rejects.toMatchObject({ code: "ENROLMENT_CLOSED" });
  });

  it("refuses a stale quote when a session started after it was priced", async () => {
    const tx = txWith(eight(4), { totalSessions: 8, lateJoinUntilSession: 6 });
    await expect(buy(tx, 5)).rejects.toMatchObject({
      code: "CLASS_PRICE_CHANGED",
    });
  });
});

describe("a class seat is sold only the session numbers the page showed", () => {
  const past = (days: number) => new Date(Date.now() - days * 24 * HOUR);
  /** Session `n`, cancelled by the host; settled once its make-up ran or its seats were refunded. */
  const miss = (n: number, settled: boolean) => ({
    ...occurrence(`s${n}-missed`, past(6), "CANCELLED"),
    ordinal: n,
    hostCancelledAt: past(7),
    seatsSettledAt: settled ? past(5) : null,
  });
  const makeUp = (n: number, startsAt: Date) => ({
    ...occurrence(`s${n}-makeup`, startsAt),
    ordinal: n,
  });
  /** Four sessions at ₹1,000, open to late joiners throughout. */
  const fourSessions = (
    rows: ReturnType<typeof occurrence>[],
    participants: { userId: string }[] = [],
  ) =>
    txWith(
      rows,
      { pricePaise: 100_000, totalSessions: 4, lateJoinUntilSession: 4 },
      participants,
    );
  const buy = (tx: Tx, input: CheckoutInput, quoted: number) =>
    handleClassCheckout(tx, input, "buyer-1", false, quoted);
  const expectNothingWritten = (tx: Tx) => {
    expect(tx.appointmentParticipant.createMany).not.toHaveBeenCalled();
    expect(tx.appointmentParticipant.updateMany).not.toHaveBeenCalled();
  };
  const sessionsChanged = {
    code: "CLASS_PRICE_CHANGED",
    message: CLASS_SESSIONS_SHOWN_CHANGED_MESSAGE,
  };

  it("refuses a page that showed sessions 2 and 4 once session 2 has started, and writes nothing", async () => {
    // Session 3 was missed and refunded, so the offer is now session 4 alone.
    const tx = fourSessions([
      occurrence("s1", past(14)),
      occurrence("s2", past(1)),
      miss(3, true),
      occurrence("s4", future(7)),
    ]);

    await expect(buy(tx, shown(2, 4), 1)).rejects.toMatchObject(
      sessionsChanged,
    );
    expectNothingWritten(tx);
  });

  it("refuses a page that showed sessions 2 and 4 when the offer is now 3 and 4, at the same count and price", async () => {
    // Session 2 has started and missed session 3 has a make-up ahead.
    const tx = fourSessions([
      occurrence("s1", past(14)),
      occurrence("s2", past(1)),
      miss(3, true),
      makeUp(3, future(3)),
      occurrence("s4", future(7)),
    ]);

    await expect(buy(tx, shown(2, 4), 2)).rejects.toMatchObject(
      sessionsChanged,
    );
    expectNothingWritten(tx);
  });

  it("sells the same numbers when a missed session's make-up replaced its row", async () => {
    // The page showed session 3 as a miss still owed; its make-up has since been placed.
    const tx = fourSessions([
      occurrence("s1", past(14)),
      occurrence("s2", future(2)),
      miss(3, true),
      makeUp(3, future(3)),
      occurrence("s4", future(7)),
    ]);

    const result = await buy(tx, shown(2, 3, 4), 3);

    expect(result.engagementIds).toEqual(["s2", "s3-makeup", "s4"]);
    expect(tx.appointmentParticipant.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          sessionsPurchased: 3,
          sessionsSold: [2, 3, 4],
          cancellationPolicyId: PLATFORM_POLICY_ID,
        },
      }),
    );
  });

  it("refuses a request that names no sessions, and writes nothing", async () => {
    const tx = fourSessions(PLANNED);

    await expect(
      buy(tx, { eventId: "class-1" } as unknown as CheckoutInput, 4),
    ).rejects.toMatchObject(sessionsChanged);
    expectNothingWritten(tx);
  });

  it("answers a buyer who already holds a seat as enrolled, whatever the offer is now, and leaves the seat as sold", async () => {
    const tx = fourSessions(
      [
        occurrence("s1", past(14)),
        occurrence("s2", past(1)),
        miss(3, true),
        occurrence("s4", future(7)),
      ],
      [{ userId: "buyer-1" }],
    );

    await expect(buy(tx, shown(2, 4), 1)).rejects.toMatchObject({
      code: "ALREADY_REGISTERED",
    });
    expectNothingWritten(tx);
  });
});

it("refuses a class set back to draft after its price was quoted, and seats nobody", async () => {
  const tx = txWith(PLANNED);
  const live = await (tx.class.findUnique as Mock)();
  (tx.class.findUnique as Mock).mockResolvedValue({
    ...live,
    status: "DRAFT",
  });
  await expect(
    handleClassCheckout(tx, shown(1, 2, 3, 4), "buyer-1", false),
  ).rejects.toMatchObject({ code: "PLAN_NOT_PUBLISHED" });
  expect(tx.appointmentParticipant.createMany).not.toHaveBeenCalled();
});
