/**
 * A class with one host-cancelled session keeps selling seats, on real Postgres:
 * an ₹8,000 class of 8 sessions (₹1,000 each), sessions 1 and 2 held, session 5
 * cancelled by the host, a buyer before session 3. Inside the make-up window the
 * buyer is sold sessions 3 to 8 for ₹6,000 and session 5 settles like every
 * other seat's; once the window lapsed into refunds they are sold the five that
 * will run for ₹5,000. Real quote, checkout, capture, sweep and leave.
 */
import "./harness-seat-leave-route";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { futureAt, HOUR_MS, seedHost } from "./harness";
import { seedBuyer } from "./harness-host";
import { classCheckoutInput, seedClassUnderWay } from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { shownSeatTerms } from "./harness-seat-leave";
import {
  atClock,
  DAY_MS,
  leaveSeat,
  seatPaidWith,
} from "./harness-seat-leave-route";

jest.mock("../../../lib/payments/index", () =>
  jest.requireActual("./harness-edges").orderGatewayMock(),
);
jest.mock("../../../lib/payments/webhooks/ensure-channels", () =>
  jest.requireActual("./harness-edges").channelsEnsuredMock(),
);
jest.mock("../../../lib/compliance/dpdp", () =>
  jest.requireActual("./harness-edges").consentGrantedMock(),
);
jest.mock("../../../lib/cron/with-cron-lock", () =>
  jest.requireActual("./harness-edges").cronLockPassThroughMock(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);

import { handleCheckout } from "../../../lib/payments/checkout";
import { calculateAmountAndValidate } from "../../../lib/payments/checkout/pricing";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import {
  cancelClassSession,
  readHostedClass,
  scheduleClassMakeUp,
} from "../../../lib/booking/class-sessions";
import { seatLedger } from "../../../lib/booking/class-series";

refundOnRowsEachTest();
afterEach(() => jest.useRealTimers());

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

/** The ₹8,000 class with sessions 1–2 held and session 5 cancelled by the host; `lapsed` runs its make-up window out into refunds. */
async function classWithSession5Cancelled(opts: { lapsed: boolean }) {
  const { host, hosted, ...cls } = await verifiedClass(2);
  const session5 = cls.occurrenceIds[4];
  await cancelClassSession(hosted, session5, host.userId);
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
async function buySeat(
  cls: Pick<Cls, "classId" | "classPlanId" | "appointmentId">,
) {
  const buyer = await seedBuyer();
  const input = classCheckoutInput(cls, `cancelled-5-${randomUUID()}`);
  const quoted = await calculateAmountAndValidate(input, buyer.userId);
  await handleCheckout(input, buyer.userId);
  const order = await prisma.payment.findFirstOrThrow({
    where: { userId: buyer.userId, appointmentId: cls.appointmentId },
  });
  await handlePaymentSuccess(
    order.paymentIntent,
    {
      appointmentId: "pending",
      appointmentType: "CLASS",
      userId: buyer.userId,
      planId: cls.classPlanId,
      eventId: cls.classId,
    },
    Number(order.amountPaise),
    undefined,
    { captureTime: { kind: "signed_event", at: new Date() } },
  );
  const seat = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: cls.appointmentId, userId: buyer.userId },
    select: {
      status: true,
      sessionsPurchased: true,
      createdAt: true,
      holdStartedAt: true,
    },
  });
  return { buyer, quoted, order, seat };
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
    expect(seat).toMatchObject({ status: "CONFIRMED", sessionsPurchased: 6 });
    const ledger = await seatLedger(
      prisma,
      {
        appointmentId: cls.appointmentId,
        createdAt: seat.holdStartedAt ?? seat.createdAt,
        sessionsPurchased: seat.sessionsPurchased,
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

  it("a leave before the lapse refunds the owed session with the rest, and the sweep then refunds nothing more", async () => {
    const cls = await classWithSession5Cancelled({ lapsed: false });
    const { buyer, order } = await buySeat(cls);

    expect(await leaveWithNotice(cls, buyer.userId)).toBe(200);
    expect(await refundedPaise(order.id)).toBe(6 * UNIT);
    jest.useRealTimers();

    await lapseSession5(cls);
    expect(await refundedPaise(order.id)).toBe(6 * UNIT);
  });
});

describe("after session 5's make-up window lapsed into refunds", () => {
  it("quotes and sells the five sessions that will run for ₹5,000, owes nothing for session 5, and a leave with notice refunds ₹5,000", async () => {
    const cls = await classWithSession5Cancelled({ lapsed: true });

    const { buyer, quoted, order, seat } = await buySeat(cls);

    expect(quoted).toMatchObject({ amount: 5 * UNIT, classSessionsQuoted: 5 });
    expect(seat).toMatchObject({ status: "CONFIRMED", sessionsPurchased: 5 });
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
  const input = classCheckoutInput(cls, `unplaced-${randomUUID()}`);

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
    // Hand-set: the sessions were placed before the class began.
    await prisma.appointmentOccurrence.updateMany({
      where: { appointmentId: cls.appointmentId },
      data: { createdAt: new Date(Date.now() - 20 * DAY_MS) },
    });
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
    expect(seat).toMatchObject({ status: "CONFIRMED", sessionsPurchased: 7 });
    const makeUp = await makeUpAhead(cls, cls.session2);
    const ledger = await seatLedger(
      prisma,
      {
        appointmentId: cls.appointmentId,
        createdAt: seat.holdStartedAt ?? seat.createdAt,
        sessionsPurchased: seat.sessionsPurchased,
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
    expect(seat).toMatchObject({ sessionsPurchased: 6 });
    expect((await settleCancelledSessionForOne(cls.session2)).scanned).toBe(0);
    expect(await refundedPaise(order.id)).toBe(0);
  });

  it("a seat sold sessions 3 to 8 before this rule never counts session 2's make-up: ₹3,000 after sessions 3 to 5", async () => {
    const cls = await classWithSession2Owed(5);
    // Hand-set: the seat checkout sold before this rule, sessions 3 to 8, joined after session 2's time.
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
