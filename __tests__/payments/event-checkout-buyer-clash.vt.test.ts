/**
 * @vitest-environment node
 */

/**
 * A webinar or class checkout checks the buyer's calendar against the sessions
 * the seat is sold and any capture would still refuse on, under the lock and in
 * the commit, in as many reads for a long class as for a short one.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../booking-algorithm/setup.vt";
import {
  buildCheckoutInput,
  buyerRow,
  eventPlanLookup,
  mintOrder,
  mockCreatePaymentIntent as createPaymentIntent,
  silenceConsole,
  webinarPlan,
} from "../booking/repro/checkout-harness/mocks/setup.vt";

/** Runs at the commit's first read of its own, after the check under the lock. */
const mockAtCommit = vi.hoisted(() => ({ land: () => {} }));
vi.mock("../../lib/payments/operations/cancellation-policy-store", () => ({
  __esModule: true,
  ensurePlatformCancellationPolicy: vi.fn(async () => undefined),
  resolveCheckoutCancellationPolicyId: async () => {
    mockAtCommit.land();
    return "policy-1";
  },
}));

import { handleCheckout } from "../../lib/payments/checkout";
import { findConsulteeOverlaps } from "../../lib/payments/checkout/occupancy-validate";
import { classEnrolmentFrom } from "../../lib/booking/class-enrolment";
import type { Tx } from "../../lib/prisma";
import {
  calls,
  resetDouble,
  type Overrides,
} from "../booking/repro/checkout-harness/setup";
import {
  COHOST,
  eventAppointment,
  HOST,
  occupancyDb,
} from "../fixtures/draft-hold-world.vt";
import type { Row, Where } from "../fixtures/mem-db.vt";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LEARNER = "buyer";
const REFUSAL = "You already have a session booked during this time.";

/** The hour starting `hours` from the start of this test. */
const T0 = Date.now();
const hourAt = (hours: number) => ({
  startsAt: new Date(T0 + hours * HOUR),
  endsAt: new Date(T0 + (hours + 1) * HOUR),
});

type Session = Row & { ordinal: number; startsAt: Date; endsAt: Date };

const session = (ordinal: number, hours: number, over: Row = {}): Session => ({
  ordinal,
  ...hourAt(hours),
  completionStatus: "SCHEDULED",
  hostCancelledAt: null,
  voidedAt: null,
  seatsSettledAt: null,
  outcome: null,
  outcomeConfirmedAt: null,
  ...over,
});

/** `count` daily sessions, the first two days out. */
const upcoming = (count: number) =>
  Array.from({ length: count }, (_, i) => session(i + 1, 48 + i * 24));

/** Session 1 held yesterday, session 2 under way, sessions 3 and 4 ahead: a late joiner is sold 3 and 4. */
const UNDER_WAY = [
  session(1, -24, { completionStatus: "COMPLETED" }),
  session(2, -0.5),
  session(3, 48),
  session(4, 72),
];

/** Session 2 cancelled by the host at hour 72, its make-up placed at hour 120. */
const WITH_MAKE_UP = [
  session(1, 48),
  session(2, 72, {
    completionStatus: "CANCELLED",
    hostCancelledAt: new Date(T0 - DAY),
  }),
  session(3, 96),
  session(2, 120),
];

/** Session 2 voided before its time and made up at hour 120; capture still reads its first time. */
const WITH_VOID = [
  session(1, 48),
  session(2, 72, {
    completionStatus: "VOIDED",
    voidedAt: new Date(T0 - DAY),
  }),
  session(3, 96),
  session(2, 120),
];

/** Another live booking at `hours`: the learner attends it, HOST hosts it and COHOST co-hosts it. */
const otherBooking = (hours: number): Row => {
  const row = eventAppointment({
    id: "other-booking",
    status: "SCHEDULED",
    cohostProfileIds: [COHOST.profileId],
    sessions: [hourAt(hours)],
  });
  (row.participants as Row[]).push({
    userId: LEARNER,
    role: "LEARNER",
    status: "CONFIRMED",
    payment: null,
  });
  return row;
};

type Kind = "CLASS" | "WEBINAR";
type Phase = "under the lock" | "in the commit";

/** Runs one checkout; the other booking lands before it, or once its commit has begun. */
async function checkout(args: {
  kind?: Kind;
  sessions: Session[];
  clashAt?: number;
  phase?: Phase;
  buyer?: string;
}): Promise<unknown> {
  const { kind = "CLASS", sessions, clashAt, buyer = LEARNER } = args;
  const event = eventAppointment({
    id: "sold-event",
    kind: kind === "CLASS" ? "class" : "webinar",
    status: "SCHEDULED",
    sessions,
  });
  const world = [event];
  const land = () => {
    if (clashAt !== undefined) world.push(otherBooking(clashAt));
  };
  if (args.phase === "in the commit") {
    mockAtCommit.land = land;
  } else {
    land();
  }

  const plan = {
    ...webinarPlan,
    id: "plan-1",
    durationInHours: 1,
    totalSessions: new Set(sessions.map((s) => s.ordinal)).size,
    lateJoinUntilSession: 4,
  };
  const appointment = { ...event, participants: [] };
  const read = occupancyDb(world);
  type Args = { where: Where };
  resetDouble({
    "user.findUnique": () => buyerRow(buyer),
    "webinar.findUnique": () => ({
      id: "web-1",
      status: "SCHEDULED",
      webinarPlan: plan,
      appointment,
    }),
    "class.findUnique": () => ({
      id: "class-1",
      status: "SCHEDULED",
      classPlan: plan,
      appointment,
    }),
    "webinarPlan.findUnique": eventPlanLookup,
    "classPlan.findUnique": eventPlanLookup,
    "expertProfile.findUnique": (a) => {
      const { userId } = (a as Args).where;
      const expert = [HOST, COHOST].find((e) => e.userId === userId);
      return expert ? { id: expert.profileId } : null;
    },
    "appointment.findMany": (a) => read.appointment.findMany(a as Args),
    "appointmentOccurrence.findMany": (a) =>
      read.appointmentOccurrence.findMany(a as Args),
  } satisfies Overrides);

  const enrolment = classEnrolmentFrom({
    pricePaise: plan.pricePaise,
    N: plan.totalSessions,
    lateJoinUntilSession: plan.lateJoinUntilSession,
    sessions: sessions as never,
    now: new Date(),
  });
  return handleCheckout(
    buildCheckoutInput(
      kind === "CLASS"
        ? {
            appointmentType: "CLASS",
            eventId: "class-1",
            classSessionsShown:
              enrolment.state === "open" ? enrolment.soldOrdinals : [],
          }
        : { appointmentType: "WEBINAR", eventId: "web-1" },
    ),
    buyer,
  ).then(
    () => "sold",
    (error: unknown) => (error instanceof Error ? error.message : error),
  );
}

beforeEach(() => {
  mintOrder("order_1");
  mockAtCommit.land = () => {};
  silenceConsole();
});
afterEach(() => vi.restoreAllMocks());

describe.each(["under the lock", "in the commit"] as const)(
  "the buyer's calendar %s",
  (phase) => {
    it.each([
      ["a session already held", UNDER_WAY, -24],
      ["the session under way, which is not sold", UNDER_WAY, -1],
      ["a missed session's first time", WITH_MAKE_UP, 72],
      ["the hour just before a sold session", UNDER_WAY, 47],
      ["the hour just after a sold session", UNDER_WAY, 49],
      ["a gap between two sold sessions", UNDER_WAY, 60],
    ])("sells a class over a clash with %s", async (_what, sessions, hour) => {
      await expect(checkout({ sessions, clashAt: hour, phase })).resolves.toBe(
        "sold",
      );
    });

    it.each([
      ["a sold session", UNDER_WAY, 72.5],
      ["a missed session's make-up", WITH_MAKE_UP, 120],
      ["a session voided ahead of its time", WITH_VOID, 72],
    ])(
      "refuses a class over a clash with %s",
      async (_what, sessions, hour) => {
        await expect(
          checkout({ sessions, clashAt: hour, phase }),
        ).resolves.toBe(REFUSAL);
        expect(createPaymentIntent).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["hosts", HOST.userId],
      ["co-hosts", COHOST.userId],
    ])("refuses an expert who %s a session then", async (_how, buyer) => {
      await expect(
        checkout({ sessions: UNDER_WAY, clashAt: 48, phase, buyer }),
      ).resolves.toBe(REFUSAL);
    });

    it("checks a webinar's live session, not the time it moved from", async () => {
      const moved = [
        session(1, 72),
        session(1, 48, { completionStatus: "RESCHEDULED" }),
      ];
      const sale = (clashAt: number) =>
        checkout({ kind: "WEBINAR", sessions: moved, clashAt, phase });
      await expect(sale(72)).resolves.toBe(REFUSAL);
      await expect(sale(48)).resolves.toBe("sold");
    });
  },
);

it("makes as many reads for a 32-session class as for a 4-session one", async () => {
  await expect(checkout({ sessions: upcoming(4) })).resolves.toBe("sold");
  const four = calls.length;
  await expect(checkout({ sessions: upcoming(32) })).resolves.toBe("sold");
  expect(calls.length).toBe(four);
});

it("names the windows that clash, and reads nothing for none", async () => {
  const db = occupancyDb([otherBooking(48), otherBooking(96.5)]);
  const ask = (hours: number[]) =>
    findConsulteeOverlaps(db as unknown as Tx, {
      userId: HOST.userId,
      windows: hours.map((hour) => ({ hour, ...hourAt(hour) })),
      selfHoldAppointmentIds: [],
    });
  const clashing = await ask([24, 48, 72, 96, 97, 120]);
  expect(clashing.map((w) => w.hour)).toEqual([48, 96, 97]);
  expect(db.appointment.findMany).toHaveBeenCalledTimes(1);
  await expect(ask([])).resolves.toEqual([]);
  expect(db.appointment.findMany).toHaveBeenCalledTimes(1);
});
