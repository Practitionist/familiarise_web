/**
 * A class with one host-cancelled session keeps selling seats, on real Postgres:
 * an ₹8,000 class of 8 sessions (₹1,000 each), sessions 1 and 2 held, session 5
 * cancelled by the host, a buyer before session 3. Inside the make-up window the
 * buyer is sold sessions 3 to 8 for ₹6,000 and session 5 settles like every
 * other seat's; once the window lapsed into refunds they are sold the five that
 * will run for ₹5,000. Real quote, checkout, capture, sweep and leave.
 */
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import "./harness-seat-leave-route.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { futureAt, HOUR_MS, seedHost } from "./harness";
import { seedBuyer } from "./harness-host";
import {
  classCheckoutInput,
  seedClassUnderWay,
} from "./harness-class-series.vt";
import {
  refundedPaise,
  refundOnRows,
  refundOnRowsEachTest,
} from "./harness-refunds.vt";
import { shownSeatTerms } from "./harness-seat-leave";
import {
  atClock,
  DAY_MS,
  leaveSeat,
  seatPaidWith,
} from "./harness-seat-leave-route.vt";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).consentGrantedMock(),
);
vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).cronLockPassThroughMock(),
);
/** The op of every error report sent, so a run's report can be counted. */
const mockReported: string[] = vi.hoisted(() => []);
vi.mock("../../../lib/observability/report", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/observability/report")
  >("../../../lib/observability/report");
  return {
    ...actual,
    reportSentryError: (
      error: unknown,
      opts: Parameters<typeof actual.reportSentryError>[1] & { op: string },
    ) => {
      mockReported.push(opts.op);
      return actual.reportSentryError(error, opts);
    },
  };
});
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);

import { handleCheckout } from "../../../lib/payments/checkout";
import { calculateAmountAndValidate } from "../../../lib/payments/checkout/pricing";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import {
  cancelClassSession,
  HOST_CANCELLED_SESSION_REASON,
  readHostedClass,
  scheduleClassMakeUp,
} from "../../../lib/booking/class-sessions";
import { retimeClassSeries } from "../../../lib/booking/class-retime";
import { seatLedger } from "../../../lib/booking/class-series";
import { transitionOccurrenceCompletion } from "../../../lib/booking/transitions";

refundOnRowsEachTest();
afterEach(() => vi.useRealTimers());

const UNIT = 100_000;

/** The ₹8,000 class with sessions 1–2 held and session 5 cancelled by the host; `lapsed` runs its make-up window out into refunds. */
async function verifiedClass(delivered: number) {
  const host = await seedHost();
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { verificationStatus: "VERIFIED" },
  });
  const cls = await seedClassUnderWay(host, {
    price: 8 * UNIT,
    sessions: 8,
    delivered,
  });
  const { classPlanId } = await prisma.class.findUniqueOrThrow({
    where: { id: cls.classId },
    select: { classPlanId: true },
  });
  await prisma.classPlan.update({
    where: { id: classPlanId },
    data: { lateJoinUntilSession: 8 },
  });
  const hosted = await readHostedClass(cls.appointmentId);
  if (!hosted.found) throw new Error("class not found");
  return { ...cls, classPlanId, host, hosted };
}

type VerifiedClass = Awaited<ReturnType<typeof verifiedClass>>;

/**
 * Hand-set: a host's cancel of one session on a class with no learner seat, as
 * the cancel door wrote it; the door itself refuses such a class.
 */
const cancelledWithNoSeat = (cls: VerifiedClass, occurrenceId: string) =>
  prisma.$transaction((tx) =>
    transitionOccurrenceCompletion(tx, {
      where: { id: occurrenceId, appointmentId: cls.appointmentId },
      to: "CANCELLED",
      fromIn: ["SCHEDULED"],
      data: { hostCancelledAt: new Date() },
      reason: HOST_CANCELLED_SESSION_REASON,
      actorUserId: cls.host.userId,
    }),
  );

/** The ₹8,000 class with sessions 1–2 held and session 5 cancelled by the host; `lapsed` runs its make-up window out into refunds. */
async function classWithSession5Cancelled(opts: { lapsed: boolean }) {
  const verified = await verifiedClass(2);
  const { host: _host, hosted: _hosted, ...cls } = verified;
  const session5 = cls.occurrenceIds[4];
  await cancelledWithNoSeat(verified, session5);
  if (opts.lapsed) {
    // Hand-set: the cancel is dated 15 days back, so the sweep settles it.
    await prisma.appointmentOccurrence.update({
      where: { id: session5 },
      data: { hostCancelledAt: new Date(Date.now() - 15 * DAY_MS) },
    });
    expect((await settleCancelledSessionForOne(session5)).stamped).toBe(1);
  }
  return { ...cls, session5 };
}

type Cls = Awaited<ReturnType<typeof classWithSession5Cancelled>>;

/** The quote, then the checkout and the capture, for one buyer: what the quote priced and the seat it sold. */
type Sold = Pick<Cls, "classId" | "classPlanId" | "appointmentId">;

/** The quote, then the checkout that holds the seat: what the quote priced and the open order. */
async function holdSeat(cls: Sold) {
  const buyer = await seedBuyer();
  const input = await classCheckoutInput(cls, `cancelled-5-${randomUUID()}`);
  const quoted = await calculateAmountAndValidate(input, buyer.userId);
  await handleCheckout(input, buyer.userId);
  const order = await prisma.payment.findFirstOrThrow({
    where: { userId: buyer.userId, appointmentId: cls.appointmentId },
  });
  return { buyer, quoted, order };
}

/** The gateway's capture of the held seat's order, inside its hold, and the seat it leaves. */
async function captureSeat(
  cls: Sold,
  held: Awaited<ReturnType<typeof holdSeat>>,
) {
  await handlePaymentSuccess(
    held.order.paymentIntent,
    {
      appointmentId: "pending",
      appointmentType: "CLASS",
      userId: held.buyer.userId,
      planId: cls.classPlanId,
      eventId: cls.classId,
    },
    Number(held.order.amountPaise),
    undefined,
    { captureTime: { kind: "signed_event", at: new Date() } },
  );
  return prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: cls.appointmentId, userId: held.buyer.userId },
    select: {
      id: true,
      status: true,
      sessionsPurchased: true,
      sessionsSold: true,
      createdAt: true,
      holdStartedAt: true,
    },
  });
}

/** The quote, then the checkout and the capture, for one buyer: what the quote priced and the seat it sold. */
async function buySeat(cls: Sold) {
  const held = await holdSeat(cls);
  return { ...held, seat: await captureSeat(cls, held) };
}

/** Ages the cancel past its make-up window and runs the sweep for session 5. */
async function lapseSession5(cls: Cls) {
  await prisma.appointmentOccurrence.update({
    where: { id: cls.session5 },
    data: { hostCancelledAt: new Date(Date.now() - 15 * DAY_MS) },
  });
  return settleCancelledSessionForOne(cls.session5);
}

/** Leaves 30 hours before `next` (session 3 by default), with every session left 24 hours or more away. */
const leaveWithNotice = async (
  cls: Pick<Cls, "classId" | "occurrenceIds">,
  userId: string,
  next?: Date,
) => {
  const seat = { kind: "class" as const, eventId: cls.classId, userId };
  const third = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: cls.occurrenceIds[2] },
    select: { startsAt: true },
  });
  atClock((next ?? third.startsAt).getTime() - 30 * HOUR_MS);
  const shown = await shownSeatTerms(seat);
  return (await leaveSeat(seat, shown)).status;
};

describe("inside session 5's make-up window", () => {
  it("quotes ₹6,000 for sessions 3 to 8 and sells exactly that seat at a ₹1,000 unit", async () => {
    const cls = await classWithSession5Cancelled({ lapsed: false });

    const { quoted, order, seat } = await buySeat(cls);

    expect(quoted).toMatchObject({ amount: 6 * UNIT, classSessionsQuoted: 6 });
    expect(Number(order.amountPaise)).toBe(6 * UNIT);
    expect(seat).toMatchObject({
      status: "CONFIRMED",
      sessionsPurchased: 6,
      sessionsSold: [3, 4, 5, 6, 7, 8],
    });
    const ledger = await seatLedger(
      prisma,
      {
        appointmentId: cls.appointmentId,
        createdAt: seat.holdStartedAt ?? seat.createdAt,
        sessionsSold: seat.sessionsSold,
      },
      order.amountPaise,
    );
    expect(ledger).toMatchObject({
      heldCount: 6,
      unitPaise: BigInt(UNIT),
      deliveredHeld: 0,
      neverScheduled: 1,
      unplaced: 0,
    });
    expect(ledger.remaining).toHaveLength(5);
    // The seat's earning is released from the class's last live session, as every seat's is.
    const last = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: cls.occurrenceIds[7] },
      select: { endsAt: true },
    });
    const earning = await prisma.expertEarnings.findFirstOrThrow({
      where: { paymentId: order.id },
      select: { holdUntilAt: true },
    });
    expect(earning.holdUntilAt!.getTime()).toBeGreaterThanOrEqual(
      last.endsAt.getTime() + 24 * HOUR_MS,
    );
  });

  it("when the window lapses the sweep refunds the seat one ₹1,000 unit, and a later leave pays the rest once", async () => {
    const cls = await classWithSession5Cancelled({ lapsed: false });
    const { buyer, order } = await buySeat(cls);

    expect((await lapseSession5(cls)).stamped).toBe(1);
    expect(await refundedPaise(order.id)).toBe(UNIT);

    expect(await leaveWithNotice(cls, buyer.userId)).toBe(200);
    expect(await refundedPaise(order.id)).toBe(6 * UNIT);
  });

  it("when the window lapses a seat paid in referral credit is queued once for a person's partial credit return, and nothing is sent", async () => {
    const cls = await classWithSession5Cancelled({ lapsed: false });
    const credit = await seatPaidWith(cls.appointmentId, {
      amount: 0,
      originalAmount: 8 * UNIT,
      paymentIntent: `free_${randomUUID()}`,
      creditPaise: 8 * UNIT,
      sessionsPurchased: 8,
    });

    expect((await lapseSession5(cls)).stamped).toBe(1);
    expect((await settleCancelledSessionForOne(cls.session5)).scanned).toBe(0);

    const items = await prisma.systemEvent.findMany({
      where: { correlationId: `partial-credit:${credit.paymentId}` },
      select: { context: true },
    });
    expect(items).toEqual([
      {
        context: expect.objectContaining({
          occurrenceId: cls.session5,
          delivered: 2,
        }),
      },
    ]);
    expect(await refundedPaise(credit.paymentId)).toBe(0);
  });

  it("a leave before the lapse refunds the owed session with the rest, and the sweep then refunds nothing more", async () => {
    const cls = await classWithSession5Cancelled({ lapsed: false });
    const { buyer, order } = await buySeat(cls);

    expect(await leaveWithNotice(cls, buyer.userId)).toBe(200);
    expect(await refundedPaise(order.id)).toBe(6 * UNIT);
    vi.useRealTimers();

    await lapseSession5(cls);
    expect(await refundedPaise(order.id)).toBe(6 * UNIT);
  });
});

describe("after session 5's make-up window lapsed into refunds", () => {
  it("quotes and sells the five sessions that will run for ₹5,000, owes nothing for session 5, and a leave with notice refunds ₹5,000", async () => {
    const cls = await classWithSession5Cancelled({ lapsed: true });

    const { buyer, quoted, order, seat } = await buySeat(cls);

    expect(quoted).toMatchObject({ amount: 5 * UNIT, classSessionsQuoted: 5 });
    expect(seat).toMatchObject({
      status: "CONFIRMED",
      sessionsPurchased: 5,
      sessionsSold: [3, 4, 6, 7, 8],
    });
    expect((await settleCancelledSessionForOne(cls.session5)).scanned).toBe(0);
    expect(await refundedPaise(order.id)).toBe(0);

    expect(await leaveWithNotice(cls, buyer.userId)).toBe(200);
    expect(await refundedPaise(order.id)).toBe(5 * UNIT);
  });
});

it("a class whose host never placed every session is refused by the quote and the checkout alike", async () => {
  const cls = await classWithSession5Cancelled({ lapsed: false });
  // Hand-set: session 8 was never placed.
  await prisma.appointmentOccurrence.delete({
    where: { id: cls.occurrenceIds[7] },
  });
  const buyer = await seedBuyer();
  const input = await classCheckoutInput(cls, `unplaced-${randomUUID()}`);

  const refusals = [
    await calculateAmountAndValidate(input, buyer.userId).catch(
      (e: unknown) => e,
    ),
    await handleCheckout(input, buyer.userId).catch((e: unknown) => e),
  ];

  for (const refusal of refusals) {
    expect(refusal).toMatchObject({ code: "CLASS_NOT_SCHEDULED" });
  }
  expect(
    await prisma.payment.count({
      where: { userId: buyer.userId, appointmentId: cls.appointmentId },
    }),
  ).toBe(0);
});

describe("a session cancelled before the buyer joined, still owed its make-up", () => {
  /**
   * The class with `delivered` sessions run and session 2 cancelled by the host
   * before it began, its make-up owed; `settled` lets the sweep refund it first.
   */
  async function classWithSession2Owed(delivered: number, settled = false) {
    const cls = await verifiedClass(delivered);
    const session2 = cls.occurrenceIds[1];
    // Hand-set: the host cancelled session 2 a day before it was due, nine days ago.
    await prisma.appointmentOccurrence.update({
      where: { id: session2 },
      data: {
        completionStatus: "CANCELLED",
        hostCancelledAt: new Date(Date.now() - (settled ? 15 : 9.5) * DAY_MS),
      },
    });
    if (settled) {
      expect((await settleCancelledSessionForOne(session2)).stamped).toBe(1);
    }
    return { ...cls, session2 };
  }

  const makeUpAhead = async (
    cls: Awaited<ReturnType<typeof verifiedClass>>,
    session2: string,
  ) => {
    const startsAt = futureAt(2, 9);
    await scheduleClassMakeUp(cls.hosted, session2, startsAt);
    return startsAt;
  };

  it("is sold with its make-up right: ₹7,000 for sessions 2 to 8, and a leave before anything is held refunds ₹7,000", async () => {
    const cls = await classWithSession2Owed(2);

    const { buyer, quoted, order, seat } = await buySeat(cls);

    expect(quoted).toMatchObject({ amount: 7 * UNIT, classSessionsQuoted: 7 });
    expect(Number(order.amountPaise)).toBe(7 * UNIT);
    expect(seat).toMatchObject({
      status: "CONFIRMED",
      sessionsPurchased: 7,
      sessionsSold: [2, 3, 4, 5, 6, 7, 8],
    });
    const makeUp = await makeUpAhead(cls, cls.session2);
    const ledger = await seatLedger(
      prisma,
      {
        appointmentId: cls.appointmentId,
        createdAt: seat.holdStartedAt ?? seat.createdAt,
        sessionsSold: seat.sessionsSold,
      },
      order.amountPaise,
    );
    expect(ledger.remaining.map((r) => r.startsAt)).toContainEqual(makeUp);
    expect(ledger).toMatchObject({ heldCount: 7, neverScheduled: 0 });

    expect(await leaveWithNotice(cls, buyer.userId, makeUp)).toBe(200);
    expect(await refundedPaise(order.id)).toBe(7 * UNIT);
  });

  it("when its window lapses the sweep refunds the seat one ₹1,000 unit, once", async () => {
    const cls = await classWithSession2Owed(2);
    const { order } = await buySeat(cls);
    await prisma.appointmentOccurrence.update({
      where: { id: cls.session2 },
      data: { hostCancelledAt: new Date(Date.now() - 15 * DAY_MS) },
    });

    expect((await settleCancelledSessionForOne(cls.session2)).stamped).toBe(1);
    expect((await settleCancelledSessionForOne(cls.session2)).scanned).toBe(0);

    expect(await refundedPaise(order.id)).toBe(UNIT);
  });

  it("is not sold once the sweep settled it: ₹6,000 for sessions 3 to 8, and nothing is owed for session 2", async () => {
    const cls = await classWithSession2Owed(2, true);

    const { quoted, order, seat } = await buySeat(cls);

    expect(quoted).toMatchObject({ amount: 6 * UNIT, classSessionsQuoted: 6 });
    expect(seat).toMatchObject({
      sessionsPurchased: 6,
      sessionsSold: [3, 4, 5, 6, 7, 8],
    });
    expect((await settleCancelledSessionForOne(cls.session2)).scanned).toBe(0);
    expect(await refundedPaise(order.id)).toBe(0);
  });

  it("a refunded miss does not use up the cut-off: joining allowed until session 2, sessions 3 to 8 still sell for ₹6,000", async () => {
    const cls = await classWithSession2Owed(2, true);
    await prisma.classPlan.update({
      where: { id: cls.classPlanId },
      data: { lateJoinUntilSession: 2 },
    });

    const { quoted, seat } = await buySeat(cls);

    expect(quoted).toMatchObject({ amount: 6 * UNIT, classSessionsQuoted: 6 });
    expect(seat).toMatchObject({
      status: "CONFIRMED",
      sessionsSold: [3, 4, 5, 6, 7, 8],
    });
  });

  it("a seat's leave never counts a session it was not sold: sold 3 to 8, it leaves after 3 to 5 with session 2's make-up ahead for ₹3,000", async () => {
    const cls = await classWithSession2Owed(5);
    // Hand-set: a seat that stores sessions 3 to 8, joined after session 2's time.
    const paid = await seatPaidWith(cls.appointmentId, {
      amount: 6 * UNIT,
      originalAmount: 6 * UNIT,
      paymentIntent: `order_dbtier_old_seat_${cls.appointmentId}`,
      sessionsPurchased: 6,
    });
    await prisma.appointmentParticipant.update({
      where: { id: paid.participantId },
      data: { holdStartedAt: new Date(Date.now() - 8.5 * DAY_MS) },
    });
    const makeUp = await makeUpAhead(cls, cls.session2);

    expect(await leaveWithNotice(cls, paid.userId, makeUp)).toBe(200);
    expect(await refundedPaise(paid.paymentId)).toBe(3 * UNIT);
  });
});

describe("the sessions a seat stores at purchase", () => {
  it("a series move after the purchase leaves the seat's list, holdings and refund as they were", async () => {
    const cls = await verifiedClass(2);
    await prisma.appointmentOccurrence.update({
      where: { id: cls.occurrenceIds[1] },
      data: {
        completionStatus: "CANCELLED",
        hostCancelledAt: new Date(Date.now() - 9.5 * DAY_MS),
      },
    });
    const { buyer, order, seat } = await buySeat(cls);
    const held = () =>
      seatLedger(
        prisma,
        {
          appointmentId: cls.appointmentId,
          createdAt: seat.holdStartedAt ?? seat.createdAt,
          sessionsSold: seat.sessionsSold,
        },
        order.amountPaise,
      );
    const before = await held();

    // The host moves sessions 3 to 8, every one at least a day away, to later times.
    await retimeClassSeries({
      hosted: cls.hosted,
      starts: [10, 11, 12, 13, 14, 15].map((day) => futureAt(day, 9)),
      actorUserId: cls.host.userId,
    });

    const after = await prisma.appointmentParticipant.findUniqueOrThrow({
      where: { id: seat.id },
      select: { sessionsSold: true },
    });
    expect(after.sessionsSold).toEqual([2, 3, 4, 5, 6, 7, 8]);
    expect(await held()).toMatchObject({
      heldCount: before.heldCount,
      unitPaise: before.unitPaise,
      neverScheduled: before.neverScheduled,
    });
    expect((await held()).remaining).toHaveLength(before.remaining.length);
    expect(await leaveWithNotice(cls, buyer.userId)).toBe(200);
    expect(await refundedPaise(order.id)).toBe(7 * UNIT);
  });

  it("the database refuses a list whose length differs from the count", async () => {
    const cls = await verifiedClass(2);
    const paid = await seatPaidWith(cls.appointmentId, {
      amount: 6 * UNIT,
      originalAmount: 6 * UNIT,
      paymentIntent: `order_dbtier_check_${cls.appointmentId}`,
      sessionsPurchased: 6,
    });

    await expect(
      prisma.appointmentParticipant.update({
        where: { id: paid.participantId },
        data: { sessionsSold: [3, 4, 5, 6, 7] },
      }),
    ).rejects.toThrow(/participant_sessions_sold_match_count/);
  });

  it("the database refuses a list with a NULL member and keeps the empty list", async () => {
    const cls = await verifiedClass(2);
    const paid = await seatPaidWith(cls.appointmentId, {
      amount: 2 * UNIT,
      originalAmount: 2 * UNIT,
      paymentIntent: `order_dbtier_null_${cls.appointmentId}`,
      sessionsPurchased: 2,
    });

    // Raw SQL: the client cannot send a NULL member.
    await expect(
      prisma.$executeRaw`UPDATE "AppointmentParticipant" SET "sessionsSold" = ARRAY[3, NULL]::integer[] WHERE id = ${paid.participantId}`,
    ).rejects.toThrow(/participant_sessions_sold_match_count/);
    await expect(
      prisma.appointmentParticipant.update({
        where: { id: paid.participantId },
        data: { sessionsSold: [] },
      }),
    ).resolves.toMatchObject({ sessionsSold: [] });
  });

  it("the database refuses a list that names a session twice", async () => {
    const cls = await verifiedClass(2);
    const paid = await seatPaidWith(cls.appointmentId, {
      amount: 2 * UNIT,
      originalAmount: 2 * UNIT,
      paymentIntent: `order_dbtier_twice_${cls.appointmentId}`,
      sessionsPurchased: 2,
    });

    await expect(
      prisma.appointmentParticipant.update({
        where: { id: paid.participantId },
        data: { sessionsSold: [3, 3] },
      }),
    ).rejects.toThrow(/participant_sessions_sold_match_count/);
    await expect(
      prisma.appointmentParticipant.update({
        where: { id: paid.participantId },
        data: { sessionsSold: [3, 4] },
      }),
    ).resolves.toMatchObject({ sessionsSold: [3, 4] });
  });

  it("a held class seat whose list is missing at its capture is refused, released and refunded whole", async () => {
    const cls = await classWithSession5Cancelled({ lapsed: false });
    const held = await holdSeat(cls);
    // Hand-set: a hold taken before seats stored their list.
    await prisma.appointmentParticipant.updateMany({
      where: { appointmentId: cls.appointmentId, userId: held.buyer.userId },
      data: { sessionsSold: [] },
    });

    const seat = await captureSeat(cls, held);

    expect(seat.status).toBe("CANCELLED");
    expect(await refundedPaise(held.order.id)).toBe(6 * UNIT);
  });

  it("a paid class seat that stores no list is refused at the leave and left unpaid by the sweep, reported once", async () => {
    const cls = await verifiedClass(2);
    const session5 = cls.occurrenceIds[4];
    const seats = await Promise.all(
      ["a", "b"].map((tag) =>
        seatPaidWith(cls.appointmentId, {
          amount: 8 * UNIT,
          originalAmount: 8 * UNIT,
          paymentIntent: `order_dbtier_nolist_${tag}_${cls.appointmentId}`,
          sessionsPurchased: 8,
          sessionsSold: [],
        }),
      ),
    );
    const seat = {
      kind: "class" as const,
      eventId: cls.classId,
      userId: seats[0].userId,
    };

    const refused = await leaveSeat(seat, await shownSeatTerms(seat));
    expect(refused).toMatchObject({
      status: 409,
      body: {
        code: "SEAT_SESSIONS_UNKNOWN",
        error:
          "We can't work out this seat's refund automatically. Our team has been told and will sort it out.",
      },
    });
    expect(
      await prisma.systemEvent.count({
        where: {
          correlationId: `seat-sessions-unknown:${seats[0].participantId}`,
        },
      }),
    ).toBe(1);

    mockReported.length = 0;
    await cancelClassSession(cls.hosted, session5, cls.host.userId);
    await prisma.appointmentOccurrence.update({
      where: { id: session5 },
      data: { hostCancelledAt: new Date(Date.now() - 15 * DAY_MS) },
    });
    const run = await settleCancelledSessionForOne(session5);

    expect(run.stamped).toBe(0);
    for (const s of seats) expect(await refundedPaise(s.paymentId)).toBe(0);
    expect(
      mockReported.filter((op) => op.includes("seat-sessions-unknown")),
    ).toHaveLength(1);
  });
});

/** How session 5 is missed, and how its make-up window is aged out so the sweep settles it. */
const SESSION_5_MISSES = {
  "cancelled by the host": {
    miss: (cls: VerifiedClass, id: string) => cancelledWithNoSeat(cls, id),
    lapse: (id: string) =>
      prisma.appointmentOccurrence.update({
        where: { id },
        data: { hostCancelledAt: new Date(Date.now() - 15 * DAY_MS) },
      }),
  },
  "voided on a confirmed host no-show": {
    // Hand-set: the confirmed verdict a judged session leaves.
    miss: (_cls: unknown, id: string) =>
      prisma.appointmentOccurrence.update({
        where: { id },
        data: {
          completionStatus: "VOIDED",
          voidedAt: new Date(),
          outcome: "HOST_ABSENT",
          outcomeConfirmedAt: new Date(),
        },
      }),
    lapse: (id: string) =>
      prisma.appointmentOccurrence.update({
        where: { id },
        data: {
          voidedAt: new Date(Date.now() - 15 * DAY_MS),
          outcomeConfirmedAt: new Date(Date.now() - 15 * DAY_MS),
        },
      }),
  },
};

describe.each(Object.entries(SESSION_5_MISSES))(
  "a sold session %s, settled between checkout and capture",
  (_how, { miss, lapse }) => {
    /** An ₹8,000 class of 8 sessions, none held, session 5 missed and owed. */
    async function classWithSession5Owed() {
      const cls = await verifiedClass(0);
      const session5 = cls.occurrenceIds[4];
      await miss(cls, session5);
      return { ...cls, session5 };
    }

    it("the sweep settles session 5 before the capture: the capture is refused, the seat released and the ₹8,000 refunded", async () => {
      const cls = await classWithSession5Owed();
      const held = await holdSeat(cls);
      expect(held.quoted).toMatchObject({ amount: 8 * UNIT });
      await lapse(cls.session5);
      expect((await settleCancelledSessionForOne(cls.session5)).stamped).toBe(
        1,
      );

      const seat = await captureSeat(cls, held);

      expect(seat.status).toBe("CANCELLED");
      expect(await refundedPaise(held.order.id)).toBe(8 * UNIT);
    });

    it("the capture lands while the sweep is settling session 5: the sweep waits a run, then refunds the seat ₹1,000", async () => {
      const cls = await classWithSession5Owed();
      // Another seat, paid before, whose refund is where the capture overtakes the sweep.
      const other = await seatPaidWith(cls.appointmentId, {
        amount: 8 * UNIT,
        originalAmount: 8 * UNIT,
        paymentIntent: `order_dbtier_other_${cls.appointmentId}`,
        sessionsPurchased: 8,
      });
      const held = await holdSeat(cls);
      await lapse(cls.session5);
      const door =
        (await import("../../../lib/payments/operations/booking-refund")) as unknown as {
          refundBookingPayment: Mock;
        };
      door.refundBookingPayment.mockImplementationOnce(
        async (args: Parameters<typeof refundOnRows>[0]) => {
          await captureSeat(cls, held);
          return refundOnRows(args);
        },
      );

      const first = await settleCancelledSessionForOne(cls.session5);
      expect(first.stamped).toBe(0);
      const second = await settleCancelledSessionForOne(cls.session5);
      expect(second.stamped).toBe(1);

      const seat = await prisma.appointmentParticipant.findFirstOrThrow({
        where: { appointmentId: cls.appointmentId, userId: held.buyer.userId },
        select: { status: true },
      });
      expect(seat.status).toBe("CONFIRMED");
      expect(await refundedPaise(held.order.id)).toBe(UNIT);
      expect(await refundedPaise(other.paymentId)).toBe(UNIT);
    });
  },
);

describe("a sold session missed twice, its first miss settled between checkout and capture", () => {
  /** An ₹8,000 class of 8 sessions, none held; the host cancels session 5, then its make-up. */
  async function classWithSession5MissedTwice() {
    const cls = await verifiedClass(0);
    const session5 = cls.occurrenceIds[4];
    await cancelledWithNoSeat(cls, session5);
    await scheduleClassMakeUp(cls.hosted, session5, futureAt(1, 3));
    const makeUp = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: {
        appointmentId: cls.appointmentId,
        ordinal: 5,
        completionStatus: "SCHEDULED",
      },
      select: { id: true },
    });
    await cancelledWithNoSeat(cls, makeUp.id);
    return { ...cls, session5, makeUp: makeUp.id };
  }
  /** Ages the host's cancel of `occurrenceId` past its window and runs the sweep for it. */
  const lapse = async (occurrenceId: string) => {
    await prisma.appointmentOccurrence.update({
      where: { id: occurrenceId },
      data: { hostCancelledAt: new Date(Date.now() - 15 * DAY_MS) },
    });
    return settleCancelledSessionForOne(occurrenceId);
  };

  it("with the make-up's miss still owed, the capture confirms the seat, and the make-up's lapse refunds it ₹1,000 once", async () => {
    const cls = await classWithSession5MissedTwice();
    const held = await holdSeat(cls);
    expect(held.quoted).toMatchObject({ amount: 8 * UNIT });
    expect((await lapse(cls.session5)).stamped).toBe(1);

    const seat = await captureSeat(cls, held);
    expect(seat.status).toBe("CONFIRMED");

    expect((await lapse(cls.makeUp)).stamped).toBe(1);
    expect(await refundedPaise(held.order.id)).toBe(UNIT);
  });

  it("with both misses settled before the capture, the capture is refused, the seat released and the ₹8,000 refunded", async () => {
    const cls = await classWithSession5MissedTwice();
    const held = await holdSeat(cls);
    await lapse(cls.session5);
    await lapse(cls.makeUp);

    const seat = await captureSeat(cls, held);

    expect(seat.status).toBe("CANCELLED");
    expect(await refundedPaise(held.order.id)).toBe(8 * UNIT);
  });
});
