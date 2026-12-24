/**
 * @vitest-environment node
 */

/**
 * A learner who already got one session's share back is not charged for that
 * session twice: once the class holds it without them, or while it is still
 * ahead at a reduced notice rate, its refund never comes off the other
 * sessions. Every door that releases a seat, and its preview, gives one answer.
 * An ₹8,000 seat of eight ₹1,000 sessions; figures are in rupees.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("@/utils/appointmentlock", () => ({}));
vi.mock("@/lib/enterprise/system-events", () => ({
  recordSystemEvent: vi.fn(async () => undefined),
  recordSystemEventsTx: vi.fn(async () => undefined),
  recordSystemErrorSafe: vi.fn(async () => undefined),
}));

import prisma, { type Tx } from "@/lib/prisma";
import { quoteSeatLeave } from "@/lib/booking/seat-leave";
import { sizeSeatLeaveTx } from "@/lib/booking/seat-leave-quote";
import {
  classSeriesLedgers,
  quoteWholeEventRefunds,
  releasedSeatShareTx,
  stampWholeEventRefundsOwed,
} from "@/lib/payments/operations/event-refunds";
import { freezeDateAt } from "../fixtures/frozen-date.vt";
import { memTable, type Row } from "../fixtures/mem-db.vt";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date("2026-11-20T10:00:00.000Z");
const JOINED = new Date("2026-10-01T10:00:00.000Z");
const fromNow = (ms: number) => new Date(NOW.getTime() + ms);

type SessionEdit = { at?: number; status?: string; missed?: boolean };
/** Weekly sessions, the first `held` already given; `edits` changes one by its number. */
function sessions(
  held: number,
  edits: Record<number, SessionEdit> = {},
): Row[] {
  return Array.from({ length: 8 }, (_, i) => {
    const n = i + 1;
    const edit = edits[n] ?? {};
    const start = edit.at ?? (n - held) * 7 * DAY - 2 * DAY;
    return {
      id: `s${n}`,
      appointmentId: "apt-1",
      appointment: { classId: "cls-1", deletedAt: null },
      ordinal: n,
      startsAt: fromNow(start),
      endsAt: fromNow(start + HOUR),
      completionStatus:
        edit.status ??
        (edit.missed
          ? "CANCELLED"
          : start + HOUR <= 0
            ? "COMPLETED"
            : "SCHEDULED"),
      hostCancelledAt: edit.missed ? fromNow(-5 * DAY) : null,
      isTentative: false,
      deletedAt: null,
      movedAt: null,
      voidedAt: null,
      outcome: null,
      outcomeConfirmedAt: null,
      seatsSettledAt: null,
    };
  });
}
/** Session `n` lost to a platform problem and still owed its make-up. */
const lostToOutage = (rows: Row[], n: number) =>
  rows.map((row) =>
    row.ordinal === n
      ? {
          ...row,
          completionStatus: "VOIDED",
          voidedAt: fromNow(-DAY),
          outcome: "PLATFORM_OUTAGE",
          outcomeConfirmedAt: fromNow(-DAY),
        }
      : row,
  );
/** A make-up of session `n`, `at` ms from now. */
const makeUp = (n: number, at: number): Row => ({
  ...sessions(0, { [n]: { at } })[n - 1],
  id: `m${n}`,
});

type Money = {
  refunds?: {
    key: string;
    rupees: number;
    status?: string;
    metadata?: unknown;
    purpose?: "GOODWILL" | "OWED";
  }[];
  marker?: { key: string; rupees: number };
  dispute?: number;
  /** The sessions sold, 1 to 8 unless said. */
  sold?: number[];
  /** The seat was paid wholly in referral credit. */
  credit?: true;
};
const ownKey = (id: string) => `occ:${id}:pay:pay-1`;
const returned = (id: string, status = "SUCCEEDED") => ({
  key: ownKey(id),
  rupees: 1_000,
  status,
});

function world(occurrences: Row[], money: Money): Tx {
  const sold = money.sold ?? [1, 2, 3, 4, 5, 6, 7, 8];
  const refunds = (money.refunds ?? []).map((r, i) => ({
    id: `r${i}`,
    paymentId: "pay-1",
    dedupeKey: r.key,
    amountPaise: Math.round(r.rupees * 100),
    status: r.status ?? "SUCCEEDED",
    metadata: r.metadata ?? null,
    purpose: r.purpose ?? null,
  }));
  const disputes =
    money.dispute === undefined
      ? []
      : [
          {
            paymentId: "pay-1",
            amountPaise: money.dispute * 100,
            status: "LOST",
            deductedAmountPaise: money.dispute * 100,
          },
        ];
  const appointment = {
    id: "apt-1",
    classId: "cls-1",
    deletedAt: null,
    cancellationPolicy: null,
    class: { id: "cls-1", classPlan: { totalSessions: 8 } },
  };
  const db = {
    $queryRaw: async () => [],
    appointment: memTable([appointment]),
    appointmentOccurrence: {
      ...memTable(occurrences),
      // The leave's cutoff reads the class's last session.
      findFirst: async () =>
        occurrences.reduce((last, o) =>
          (o.startsAt as Date) > (last.startsAt as Date) ? o : last,
        ),
    },
    appointmentParticipant: memTable([
      {
        id: "seat-1",
        appointmentId: "apt-1",
        appointment,
        userId: "ada",
        paymentId: "pay-1",
        role: "LEARNER",
        status: "CONFIRMED",
        createdAt: JOINED,
        holdStartedAt: null,
        refundWindowHours: null,
        sessionsPurchased: sold.length,
        sessionsSold: sold,
      },
    ]),
    payment: memTable([
      {
        id: "pay-1",
        userId: "ada",
        appointmentId: "apt-1",
        appointment,
        paymentStatus: "SUCCEEDED",
        deletedAt: null,
        createdAt: JOINED,
        amountPaise: 800_000,
        originalAmountPaise: 800_000,
        paymentIntent: money.credit ? "free_1" : "order_1",
        refunds,
        disputes,
        refundOwedKey: money.marker?.key ?? null,
        refundOwedPaise: money.marker ? money.marker.rupees * 100 : null,
      },
    ]),
    refund: memTable(refunds),
    dispute: memTable(disputes),
    class: memTable([{ id: "cls-1", retimeDeadlineAt: null, appointment }]),
    systemEvent: memTable([]),
    earningsHold: memTable([]),
    referralCreditUsage: {
      ...memTable([]),
      aggregate: async () => ({ _sum: { amountPaise: null } }),
    },
    expertEarnings: memTable([]),
    organizationEarnings: memTable([]),
    user: memTable([]),
  };
  Object.assign(prisma, db, {
    $transaction: async (run: (tx: unknown) => unknown) => run(db),
  });
  return db as unknown as Tx;
}

const paymentOf = async (tx: Tx) =>
  (await tx.payment.findFirst({ where: { id: "pay-1" } })) as never;
/** What a share answers in rupees; "person" when it is left to one. */
const rupees = (share: { kind: string; amountPaise?: number | null }) => {
  if (share.kind === "parked") return "person";
  return (share.amountPaise ?? 0) / 100;
};

/** Every door that releases the seat, its preview beside its commit. */
const doors = {
  "own leave": async () => {
    const quote = await quoteSeatLeave("class", "cls-1", "ada");
    if (!quote.seated || quote.refused) throw new Error("the leave is refused");
    return quote.supportDecides ? "person" : quote.estimatedRefundPaise / 100;
  },
  "organiser removal": async (tx: Tx) => {
    const { terms } = await sizeSeatLeaveTx(tx, {
      appointmentId: "apt-1",
      userId: "ada",
      payment: await paymentOf(tx),
      plan: { mode: "full" },
      seat: {
        createdAt: JOINED,
        holdStartedAt: null,
        sessionsPurchased: 8,
        sessionsSold: [1, 2, 3, 4, 5, 6, 7, 8],
      },
      at: NOW,
      cause: "seat-leave",
      write: true,
    });
    return terms.supportDecides ? "person" : terms.refundPaise / 100;
  },
  "ban, conduct removal or lost dispute": async (tx: Tx) =>
    rupees(
      await releasedSeatShareTx(tx, {
        appointmentId: "apt-1",
        userId: "ada",
        payment: await paymentOf(tx),
        releasedAt: NOW,
        cause: "moderation",
      }),
    ),
  "class cancel preview": async () => {
    const quote = await quoteWholeEventRefunds(
      "class",
      "cls-1",
      await classSeriesLedgers("cls-1"),
    );
    return quote.parkedSeats > 0 ? "person" : quote.owedPaise / 100;
  },
  "class cancel": async (tx: Tx) => {
    const plans = await stampWholeEventRefundsOwed(tx, {
      kind: "class",
      eventId: "cls-1",
      reason: "cancelled",
      ledgers: await classSeriesLedgers("cls-1"),
      releasedAt: NOW,
    });
    const plan = plans.get("pay-1");
    if (plan?.kind === "parked") return "person";
    return plan?.kind === "owe" ? (plan.marker.amountPaise ?? 0) / 100 : 0;
  },
};
vi.mock("@/lib/payments/operations/refund-owed", async () => ({
  ...(await vi.importActual<
    typeof import("@/lib/payments/operations/refund-owed")
  >("@/lib/payments/operations/refund-owed")),
  stampRefundsOwed: async (_tx: unknown, markers: unknown[]) => markers.length,
}));

type Figure = number | "person";
type Case = {
  name: string;
  occurrences: Row[];
  money: Money;
  /** The learner's own leave, on the notice ladder. */
  leave: Figure;
  /** Every other door, which owes undelivered sessions in full. */
  others: Figure;
};

async function figures({ occurrences, money }: Case) {
  const answers: Record<string, Figure> = {};
  for (const [door, answer] of Object.entries(doors)) {
    answers[door] = await answer(world(occurrences, money));
  }
  return answers;
}
const expected = ({ leave, others }: Case): Record<string, Figure> => ({
  "own leave": leave,
  "organiser removal": others,
  "ban, conduct removal or lost dispute": others,
  "class cancel preview": others,
  "class cancel": others,
});

beforeEach(() => freezeDateAt(NOW.toISOString()));
afterEach(() => vi.useRealTimers());

const soon = { at: 12 * HOUR };

describe("a session the learner took back", () => {
  it.each<Case>([
    {
      name: "held without them: sessions 1 to 3 held, 3 taken back",
      occurrences: sessions(3),
      money: { refunds: [returned("s3")] },
      leave: 5_000,
      others: 5_000,
    },
    {
      name: "the same with the refund still settling",
      occurrences: sessions(3),
      money: { refunds: [returned("s3", "PENDING")] },
      leave: 5_000,
      others: 5_000,
    },
    {
      name: "the same paid by a hand refund recorded for the session",
      occurrences: sessions(3),
      money: {
        refunds: [
          {
            key: "admin-refund:ops:1",
            rupees: 1_000,
            metadata: {
              settledOwed: {
                key: ownKey("s3"),
                reason: "make-up skipped",
                owedPaise: 100_000,
                settledPaise: 100_000,
                stillOwedPaise: 0,
                note: "paid by hand",
              },
            },
          },
        ],
      },
      leave: 5_000,
      others: 5_000,
    },
    {
      name: "the same owed under its marker and not sent yet",
      occurrences: sessions(3),
      money: { marker: { key: ownKey("s3"), rupees: 1_000 } },
      leave: 5_000,
      others: 5_000,
    },
    {
      name: "a skipped make-up of session 3, held without them",
      occurrences: [...sessions(3, { 3: { missed: true } }), makeUp(3, -DAY)],
      money: { refunds: [returned("s3")] },
      leave: 5_000,
      others: 5_000,
    },
    {
      name: "still ahead in 12 hours, where notice pays half: no other session pays for it",
      occurrences: sessions(2, { 3: soon }),
      money: { refunds: [returned("s3")] },
      leave: 5_000,
      others: 5_000,
    },
    {
      name: "under way now: a leave forfeits it, a cancel does not",
      occurrences: sessions(2, { 3: { at: -HOUR / 2 } }),
      money: { refunds: [returned("s3")] },
      leave: 5_000,
      others: 5_000,
    },
    {
      name: "the only session held: the whole price comes back, never more",
      occurrences: sessions(1),
      money: { refunds: [returned("s1")] },
      leave: 7_000,
      others: 7_000,
    },
    {
      name: "refunded twice by mistake: only one session's price is theirs to keep",
      occurrences: [...sessions(3, { 3: { missed: true } }), makeUp(3, -DAY)],
      money: { refunds: [returned("s3"), returned("m3")] },
      leave: 4_000,
      others: 4_000,
    },
  ])("$name", async (c) => {
    expect(await figures(c)).toEqual(expected(c));
  });
});

it("a leave rounds once per notice tier: two half-price sessions taken back leave the last two whole", async () => {
  // Seven sessions for ₹8,000: 114,285 paise each and 5 more on the last, an odd unit whose halves do not add up alone.
  const unit = { rupees: 1_142.85 };
  world(
    sessions(3, { 4: { at: 12 * HOUR }, 5: { at: 20 * HOUR } }).slice(0, 7),
    {
      sold: [1, 2, 3, 4, 5, 6, 7],
      refunds: [
        { ...returned("s4"), ...unit },
        { ...returned("s5"), ...unit },
      ],
    },
  );
  await expect(quoteSeatLeave("class", "cls-1", "ada")).resolves.toMatchObject({
    refused: false,
    estimatedRefundPaise: 228_575,
  });
});

it("the exit right pays every session not given, with one taken back and held", async () => {
  // Three sessions the host cancelled open the exit right; 1 to 3 were held.
  const missed = { missed: true };
  world(sessions(3, { 6: missed, 7: missed, 8: missed }), {
    refunds: [returned("s3")],
  });
  await expect(
    quoteSeatLeave("class", "cls-1", "ada", { exit: true }),
  ).resolves.toMatchObject({ refused: false, estimatedRefundPaise: 500_000 });
});

it("a seat paid in credit is unchanged: the credits rail decides, returned session or not", async () => {
  const share = async (money: Money) => {
    const tx = world(sessions(3), { ...money, credit: true });
    return releasedSeatShareTx(tx, {
      appointmentId: "apt-1",
      userId: "ada",
      payment: await paymentOf(tx),
      releasedAt: NOW,
      cause: "moderation",
    });
  };
  const plain = await share({});
  expect(plain.kind).not.toBe("owe");
  await expect(share({ refunds: [returned("s3")] })).resolves.toEqual(plain);
});

describe("beside the other refunds a seat can carry", () => {
  // Sessions 1 and 2 held, 3 lost to an outage with its make-up an hour away: priced in full.
  const withOutageMakeUp = [
    ...lostToOutage(sessions(2, { 3: { at: -2 * DAY } }), 3),
    makeUp(3, HOUR),
  ];
  const seatShare = (rupees: number) => ({
    key: "seat-share:row-1:pay:pay-1",
    rupees,
  });

  it.each<Case>([
    {
      name: "an outage's make-up ahead, and session 2 taken back then held",
      occurrences: withOutageMakeUp,
      money: { refunds: [returned("s2")] },
      leave: 6_000,
      others: 6_000,
    },
    {
      name: "the outage's own make-up taken back: its full price comes off, once",
      occurrences: withOutageMakeUp,
      money: { refunds: [returned("s3")] },
      leave: 5_000,
      others: 5_000,
    },
    {
      name: "a share an operator already sent from the seat's row comes off whole",
      occurrences: sessions(3),
      money: { refunds: [returned("s3"), seatShare(2_000)] },
      leave: 3_000,
      others: 3_000,
    },
    {
      name: "an operator's share that paid everything leaves nothing",
      occurrences: sessions(3),
      money: { refunds: [returned("s3"), seatShare(5_000)] },
      leave: 0,
      others: 0,
    },
    {
      name: "goodwill sent again after it failed is no returned session and comes off nothing",
      occurrences: sessions(3),
      money: {
        refunds: [
          returned("s3"),
          { key: "goodwill-owed:r9", rupees: 1_000, purpose: "GOODWILL" },
        ],
      },
      leave: 5_000,
      others: 5_000,
    },
    {
      name: "goodwill by an operator's own key still leaves the seat to a person",
      occurrences: sessions(3),
      money: {
        refunds: [
          returned("s3"),
          { key: "admin-refund:ops:1", rupees: 1_000, purpose: "GOODWILL" },
        ],
      },
      leave: "person",
      others: "person",
    },
  ])("$name", async (c) => {
    expect(await figures(c)).toEqual(expected(c));
  });
});

describe("figures that do not change", () => {
  it.each<Case>([
    {
      name: "no session returned, 3 held",
      occurrences: sessions(3),
      money: {},
      leave: 5_000,
      others: 5_000,
    },
    {
      name: "no session returned, the next in 12 hours",
      occurrences: sessions(2, { 3: soon }),
      money: {},
      leave: 5_500,
      others: 6_000,
    },
    {
      name: "no session returned, one under way",
      occurrences: sessions(2, { 3: { at: -HOUR / 2 } }),
      money: {},
      leave: 5_000,
      others: 6_000,
    },
    {
      name: "session 3 cancelled and refunded, never made up",
      occurrences: sessions(3, { 3: { missed: true } }),
      money: { refunds: [returned("s3")] },
      leave: 5_000,
      others: 5_000,
    },
    {
      name: "a returned session far ahead, at full notice",
      occurrences: sessions(2),
      money: { refunds: [returned("s5")] },
      leave: 5_000,
      others: 5_000,
    },
    {
      name: "a failed session refund, which returned nothing",
      occurrences: sessions(3),
      money: { refunds: [returned("s3", "FAILED")] },
      leave: 5_000,
      others: 5_000,
    },
    {
      name: "an operator's refund that names no session",
      occurrences: sessions(3),
      money: { refunds: [{ key: "admin-refund:ops:1", rupees: 2_000 }] },
      leave: "person",
      others: "person",
    },
    {
      name: "an operator's whole-class refund made at 2 sessions, now 4 held",
      occurrences: sessions(4),
      money: {
        refunds: [{ key: "admin-event-refund:cls-1:pay:pay-1", rupees: 6_000 }],
      },
      leave: 0,
      others: 0,
    },
    {
      name: "a lost dispute whose bank returned ₹3,000",
      occurrences: sessions(3),
      money: { dispute: 3_000 },
      leave: 2_000,
      others: 2_000,
    },
    {
      name: "an incident's refund for a held session",
      occurrences: sessions(3),
      money: { refunds: [{ key: "incident:inc-1:s3:ada", rupees: 1_000 }] },
      leave: 5_000,
      others: 5_000,
    },
  ])("$name", async (c) => {
    expect(await figures(c)).toEqual(expected(c));
  });
});
