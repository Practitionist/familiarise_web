/** @vitest-environment node */
/** A member paid a whole seat themselves and their bank took it back: the seat ends as one its learner bought does. */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
  cancelAs,
  CHARGE,
  DOORS,
  endFirst,
  expertOf,
  KINDS,
  moveFirst,
  PAY,
  type PaidWhole,
  refundRows,
  stateOf,
} from "./harness-member-paid";
import { disputed } from "./harness-member-dispute";
import { notifyDisputeResolved } from "../../../lib/novu";
import { goodwillOwedKey } from "../../../lib/payments/operations/owed-refund-failure";
import prisma from "../../../lib/prisma";
import { persistSeatRevocationInTx } from "../../../lib/stream/access-revocation";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { futureAt } from "../booking/harness";
import { soldSessions } from "../booking/harness-class-series";
import { liveSeatCount, seedSeatBuyer } from "../booking/harness-seats";
import { seedUser } from "../seed";

runAsRegisteredPlatform();

const SESSION = 118_000;
const MINUTE_MS = 60_000;
type Seat = Pick<PaidWhole, "appointmentId" | "userId">;

/** A learner on the same event who paid its price, ₹1,180 a session with GST, with their own card. */
async function buyerBeside(c: PaidWhole, sessions: number) {
  const { userId } = await seedSeatBuyer();
  const amountPaise = BigInt(SESSION * sessions);
  const mine = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: c.appointmentId, userId: c.userId },
    select: { createdAt: true },
  });
  const payment = await prisma.payment.create({
    data: {
      amountPaise,
      originalAmountPaise: amountPaise,
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      gatewayPaymentId: `pay_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId,
      appointmentId: c.appointmentId,
      isMockPayment: true,
      createdAt: mine.createdAt,
      legs: { create: [{ source: "CARD", amountPaise }] },
    },
    select: { id: true },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: c.appointmentId,
      userId,
      role: "LEARNER",
      status: "CONFIRMED",
      paymentId: payment.id,
      ...(c.kind === "class" && soldSessions(sessions)),
      createdAt: mine.createdAt,
    },
  });
  return { appointmentId: c.appointmentId, userId, paymentId: payment.id };
}

/** A learner who waits for a seat on the event. */
async function waiterOf(c: PaidWhole) {
  const { userId } = await seedUser("USER", "learner");
  await prisma.appointmentWaitlist.create({
    data: {
      appointmentId: c.appointmentId,
      userId,
      planKind: c.kind === "class" ? "CLASS" : "WEBINAR",
      planId: randomUUID(),
    },
  });
  const told = async () =>
    (
      await prisma.appointmentWaitlist.findFirstOrThrow({
        where: { appointmentId: c.appointmentId, userId },
        select: { status: true },
      })
    ).status;
  return { userId, told };
}

/** What a seat is, what its history says of its end, whether its room and chat closed, and what its learner was told of it. */
async function seatOf({ appointmentId, userId }: Seat) {
  const seat = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId, userId, role: "LEARNER" },
    select: { id: true, status: true },
  });
  const ends = await prisma.bookingStatusHistory.findMany({
    where: { entityId: seat.id, reason: "payment_dispute_lost" },
    select: { toStatus: true },
  });
  const closed = vi
    .mocked(persistSeatRevocationInTx)
    .mock.calls.some(
      ([, at, users]) => at === appointmentId && users?.includes(userId),
    );
  const told = await prisma.notificationOutbox.findMany({
    where: {
      workflowId: "general-announcement",
      recipients: { has: userId },
      entityRef: `appointment:${appointmentId}`,
    },
    select: { payload: true },
  });
  return {
    status: seat.status,
    ends: ends.map((e) => e.toStatus),
    closed,
    told: told.map((t) => t.payload),
  };
}
const KEPT = { status: "CONFIRMED", ends: [], closed: false, told: [] };

/** An owner of the organisation that pays for the booking. */
async function sponsorsOwner(c: PaidWhole) {
  const { organizationId } = await prisma.payment.findUniqueOrThrow({
    where: { id: c.parentId },
    select: { organizationId: true },
  });
  const { userId } = await seedUser("USER", "sponsor owner");
  await prisma.orgMembership.create({
    data: {
      userId,
      organizationId: organizationId!,
      role: "OWNER",
      status: "ACTIVE",
    },
  });
  return userId;
}

/** Who of `people` a bell or email went to since `from`; other suites write to the same outboxes. */
async function toldSince(from: Date, people: string[]) {
  const since = { createdAt: { gte: from } };
  const bells = await prisma.notificationOutbox.findMany({
    where: { ...since, recipients: { hasSome: people } },
    select: { recipients: true },
  });
  const emails = await prisma.emailOutbox.findMany({
    where: { ...since, deliveryUserId: { in: people } },
    select: { deliveryUserId: true },
  });
  return new Set([
    ...bells.flatMap((b) => b.recipients),
    ...emails.map((e) => e.deliveryUserId),
  ]);
}

describe("the bank takes back a whole seat its member paid", () => {
  it.each([
    ["webinar", "INVOICE"],
    ["webinar", "WALLET"],
    ["class", "INVOICE"],
  ] as const)(
    "%s, a sponsor that pays by %s: the seat ends as its neighbour's does, its place is free, and only the member and who waited are told",
    async (kind, rail) => {
      const c = await KINDS[kind](true, rail);
      const beside = await buyerBeside(c, kind === "class" ? 4 : 1);
      const neighbour = await disputed(beside.paymentId, SESSION);
      await neighbour.lose();
      const waiter = await waiterOf(c);
      const owner = await sponsorsOwner(c);
      const before = await stateOf(c);
      const seats = await liveSeatCount(c.appointmentId);
      const from = new Date();
      const dispute = await disputed(c.sideId, c.chargePaise);
      expect(await seatOf(c)).toEqual(KEPT);
      expect(await waiter.told()).toBe("WAITING");

      await dispute.lose();
      await dispute.lose();

      const ended = await seatOf(c);
      expect(ended).toMatchObject({
        status: "CANCELLED",
        ends: ["CANCELLED"],
        closed: true,
      });
      const { told, ...asNeighbour } = await seatOf(beside);
      expect(ended).toMatchObject(asNeighbour);
      expect(told).toHaveLength(1);
      expect(ended.told).toEqual([
        {
          title: "Your seat has ended",
          content: expect.stringContaining(
            kind === "class" ? "₹5,276.96" : "₹1,319.24",
          ),
          linkUrl: expect.any(String),
          requiredNotice: "SEAT_RELEASED",
        },
      ]);
      expect(await liveSeatCount(c.appointmentId)).toBe(seats - 1);
      expect(await waiter.told()).toBe("NOTIFIED");
      const learners = [c.userId, waiter.userId];
      const others = [owner, c.host.userId, beside.userId];
      expect(await toldSince(from, [...learners, ...others])).toEqual(
        new Set(learners),
      );
      // No more money goes back, and the seat no longer counts in the sponsor's limit, as when its learner leaves it.
      expect(before).toMatchObject({ used: kind === "class" ? 4 : 1, past: 1 });
      expect(await stateOf(c)).toEqual({
        ...before,
        memberBack: c.chargePaise,
        pay: 0,
        used: 0,
        past: 0,
      });
    },
  );

  it("a class of 4, the first held, half taken back: the seat ends, the rest of the 3 sessions not held goes back once, and the expert keeps the pay of one", async () => {
    const c = await KINDS.class(true);
    await endFirst(c);
    await (await disputed(c.sideId, 2 * CHARGE)).lose();
    expect(await seatOf(c)).toMatchObject({ ends: ["CANCELLED"] });
    expect(await stateOf(c)).toMatchObject({
      memberBack: 3 * CHARGE,
      pay: PAY,
      used: 1,
      owed: null,
      findings: [],
    });
  });

  it("a class of 4, the first held, all of it taken back: nothing more is owed, and the place in the class's free extra session goes too", async () => {
    const c = await KINDS.class(true);
    await endFirst(c);
    const startsAt = futureAt(40, 3);
    const extra = await prisma.appointment.create({
      data: {
        appointmentType: "EXTRA_SESSION",
        extraOfAppointmentId: c.appointmentId,
        occurrences: {
          create: {
            ordinal: 1,
            startsAt,
            endsAt: new Date(startsAt.getTime() + 30 * MINUTE_MS),
            isTentative: false,
            completionStatus: "SCHEDULED",
            expertProfileId: c.host.expertProfileId,
          },
        },
        participants: {
          create: { userId: c.userId, role: "LEARNER", status: "CONFIRMED" },
        },
      },
      select: { participants: { select: { id: true } } },
    });
    await (await disputed(c.sideId, 4 * CHARGE)).lose();
    expect(
      await prisma.appointmentParticipant.findUniqueOrThrow({
        where: { id: extra.participants[0].id },
        select: { status: true },
      }),
    ).toMatchObject({ status: "CANCELLED" });
    expect(await seatOf(c)).toMatchObject({ ends: ["CANCELLED"] });
    expect(await stateOf(c)).toMatchObject({
      memberBack: 4 * CHARGE,
      pay: 0,
      used: 1,
      findings: [],
    });
  });

  it("they left a class of 4 too late for one session while the dispute was open, then half is taken back: what we owed comes off by it, and the expert keeps the pay of one", async () => {
    const c = await KINDS.class(true);
    const dispute = await disputed(c.sideId, 2 * CHARGE);
    await moveFirst(c, 1);
    await DOORS["the learner leaves"](c);
    await dispute.lose();
    expect(await stateOf(c)).toMatchObject({
      memberBack: 3 * CHARGE,
      pay: PAY,
      findings: [],
    });
  });

  it("goodwill we still owe them is theirs on top: the bank's return takes nothing off it", async () => {
    const c = await KINDS.webinar(true);
    const owed = {
      refundOwedKey: goodwillOwedKey(randomUUID()),
      refundOwedPaise: 20_000,
    };
    await prisma.payment.update({
      where: { id: c.sideId },
      data: { ...owed, refundOwedReason: "sorry", refundOwedAt: new Date() },
    });
    await (await disputed(c.sideId, CHARGE / 2)).lose();
    expect(
      await prisma.payment.findUniqueOrThrow({
        where: { id: c.sideId },
        select: { refundOwedKey: true, refundOwedPaise: true },
      }),
    ).toMatchObject(owed);
  });

  it.each([
    [
      "on a dispute known before",
      async (c: PaidWhole) => {
        const dispute = await disputed(c.sideId, CHARGE);
        return () => dispute.lose();
      },
    ],
    [
      "on one first seen already lost",
      async (c: PaidWhole) => () => disputed(c.sideId, CHARGE, "lost", CHARGE),
    ],
  ])(
    "%s, waits for another writer of the seat without holding the booking's payment, the order a ban takes them in",
    async (_, ready) => {
      const c = await KINDS.webinar(true);
      const lose = await ready(c);
      const verdict = await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "AppointmentParticipant" WHERE "paymentId" = ${c.parentId} FOR UPDATE`;
          const losing = lose();
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${c.parentId} FOR UPDATE NOWAIT`;
          return { losing };
        },
        { timeout: 30_000 },
      );
      await verdict.losing;
      expect(await seatOf(c)).toMatchObject({ ends: ["CANCELLED"] });
    },
  );

  it("taken back in two halves: the first ends the seat and the rest is refunded, so the second takes nothing more from the expert", async () => {
    const c = await KINDS.webinar(true);
    const second = await disputed(c.sideId, CHARGE / 2);
    await (await disputed(c.sideId, CHARGE / 2)).lose();
    expect(await seatOf(c)).toMatchObject({ ends: ["CANCELLED"] });
    await second.lose();
    expect(await seatOf(c)).toMatchObject({ ends: ["CANCELLED"] });
    expect(await stateOf(c)).toMatchObject({
      memberBack: CHARGE,
      pay: 0,
      findings: [],
    });
  });

  it.each([1, 4])(
    "the event of %i is over when the bank decides: the seat ends as its neighbour's, and nothing more goes back",
    async (sessions) => {
      const c = await KINDS[sessions === 1 ? "webinar" : "class"](true);
      await endFirst(c);
      const all = await prisma.appointmentOccurrence.findMany({
        where: { appointmentId: c.appointmentId },
        select: { id: true },
      });
      for (const [at, { id }] of all.entries()) {
        const startsAt = new Date(Date.now() - (at + 2) * 120 * MINUTE_MS);
        await prisma.appointmentOccurrence.update({
          where: { id },
          data: {
            startsAt,
            endsAt: new Date(startsAt.getTime() + 60 * MINUTE_MS),
            completionStatus: "COMPLETED",
          },
        });
      }
      const beside = await buyerBeside(c, sessions);
      await (await disputed(beside.paymentId, SESSION * sessions)).lose();
      await (await disputed(c.sideId, c.chargePaise)).lose();
      const { status, ends } = await seatOf(beside);
      expect(await seatOf(c)).toMatchObject({ status, ends });
      expect(await refundRows(c)).toEqual([]);
    },
  );

  it("the member reads their bank's decision from their own side, in the app", async () => {
    const c = await KINDS.webinar(true);
    const dispute = await disputed(c.sideId, CHARGE);
    await dispute.lose();
    expect(notifyDisputeResolved).toHaveBeenCalledWith(
      [c.userId],
      expect.objectContaining({
        disputeId: dispute.id,
        outcome:
          "Your bank decided in your favour and gave you back ₹1,319.24.",
      }),
      expect.anything(),
    );
  });

  it("won changes nothing, and a win told after the loss gives no seat back", async () => {
    const won = await KINDS.webinar(true);
    await (await disputed(won.sideId, CHARGE)).win();
    expect(await seatOf(won)).toEqual(KEPT);

    const c = await KINDS.webinar(true);
    const dispute = await disputed(c.sideId, CHARGE);
    await dispute.lose();
    const ended = await seatOf(c);
    await dispute.win();
    expect(ended.status).toBe("CANCELLED");
    expect(await seatOf(c)).toEqual(ended);
  });

  it("the expert then cancels the webinar: nobody is asked to refund the member again", async () => {
    const c = await KINDS.webinar(true);
    await buyerBeside(c, 1);
    await (await disputed(c.sideId, CHARGE)).lose();
    await cancelAs(c, expertOf(c));
    expect(await stateOf(c)).toMatchObject({ pay: 0, findings: [] });
  });
});

it("a single session stays booked, as one its learner bought does", async () => {
  const c = await KINDS.consultation(true);
  await (await disputed(c.sideId, CHARGE)).lose();
  const { consultation } = await prisma.appointment.findUniqueOrThrow({
    where: { id: c.appointmentId },
    select: { consultation: { select: { status: true } } },
  });
  expect(consultation?.status).toBe("APPROVED");
});
