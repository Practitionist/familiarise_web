/**
 * One sold class session's share, on real Postgres through the real doors: a
 * part a person returned leaves the rest owed on every door, the shares of a
 * price that does not divide add up to it, and the limit of a refund left to a
 * person counts only what was refunded for it.
 */
import { describe, expect, it } from "vitest";
import "./harness-guard-mocks.vt";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { POST as issueRefund } from "../../../app/api/admin/refunds/issue/route";
import { POST as refundShare } from "../../../app/api/admin/refunds/unrecorded-share/route";
import { moveClassSessions } from "../../../lib/booking/class-session-move";
import {
  occurrenceRefundKey,
  skipClassMakeUp,
} from "../../../lib/booking/class-sessions";
import {
  giveUpMovedSession,
  readSeatMovedSessions,
  seatsWithShareIn,
} from "../../../lib/booking/moved-session-share";
import { readSeatOrder } from "../../../lib/booking/seat-session-refund";
import { stampOwedOrHeld } from "../../../lib/payments/operations/refund-owed";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { banLearner } from "./harness-ban";
import { hostCancels } from "./harness-class-series.vt";
import {
  classSeat,
  issue,
  organiserRemoves,
  queueRows,
  realWriterEachTest,
  refundedPaise,
  refundsOf,
  stampOf,
  sweepNow,
  UNDELIVERED,
  UNIT,
} from "./harness-guard-races.vt";
import {
  classEndsAfter,
  declareIncident,
  openTwentyDaysAhead,
  paidClassSeat,
  plainRefund,
  sessionHeldDaysAgo,
} from "./harness-release-doors.vt";
import {
  classWithSession2Owed,
  daysAgo,
  makeUpAhead,
  paidSeat,
} from "./harness-sold-seats.vt";

await realWriterEachTest();

const PART = 25_000;
const REST = UNIT - PART;

/** The operator's refund of one named session; a repeat of the click sends the same key. */
async function issueForSession(
  body: { paymentId: string; occurrenceId: string; amountPaise: number },
  idempotencyKey: string = randomUUID(),
) {
  const res = await issueRefund(
    new NextRequest("https://x.test/api/admin/refunds/issue", {
      method: "POST",
      body: JSON.stringify({
        ...body,
        idempotencyKey,
        reason: "operator refund",
        confirm: "REFUND",
      }),
    }),
    { params: Promise.resolve({}) },
  );
  const answer = (await res.json()) as { code?: string };
  return { status: res.status, code: answer.code };
}

const amounts = async (paymentId: string) =>
  (await refundsOf(paymentId)).map((r) => r.amountPaise);

/** The seat's session 3, moved by the host twenty days ahead. */
async function sessionThreeMoved() {
  const seat = await classSeat();
  const { host, cls } = seat;
  const session3 = cls.occurrenceIds[2];
  const { hosted, startsAt } = await openTwentyDaysAhead(host, cls);
  await moveClassSessions({
    hosted,
    moves: [{ occurrenceId: session3, startsAt }],
    actorUserId: host.userId,
  });
  const offered = async () =>
    (
      await readSeatMovedSessions(
        prisma,
        cls.appointmentId,
        await readSeatOrder(prisma, cls.appointmentId, seat.userId),
      )
    ).find((s) => s.occurrenceId === session3)?.share;
  const giveUp = (amountPaise: number) =>
    giveUpMovedSession({
      appointmentId: cls.appointmentId,
      occurrenceId: session3,
      userId: seat.userId,
      shown: { amountPaise, credit: false },
    });
  return { ...seat, session3, offered, giveUp };
}

/** The host cancelled the session and its make-up window has lapsed; the sweep settles it. */
async function cancelledAndLapsed(occurrenceId: string) {
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { completionStatus: "CANCELLED", hostCancelledAt: daysAgo(15) },
  });
  await settleCancelledSessionForOne(occurrenceId);
}

describe("₹250 of a ₹1,000 session returned by a person leaves ₹750 of it owed", () => {
  it("the learner of a moved session is offered ₹750 and takes it once; a repeated click of the person's refund sends nothing", async () => {
    const seat = await sessionThreeMoved();
    const { paymentId, session3: occurrenceId } = seat;
    const key = randomUUID();
    const part = { paymentId, occurrenceId, amountPaise: PART };
    expect((await issueForSession(part, key)).status).toBe(200);
    expect((await issueForSession(part, key)).status).toBe(200);

    expect(await seat.offered()).toEqual({
      amountPaise: REST,
      credit: false,
      taken: null,
    });
    expect(
      await seatsWithShareIn(prisma, seat.cls.appointmentId, [occurrenceId]),
    ).toEqual(new Set([seat.userId]));
    await seat.giveUp(REST);
    await seat.giveUp(REST);

    expect(await amounts(paymentId)).toEqual([PART, REST]);
    expect(await seat.offered()).toMatchObject({
      amountPaise: UNIT,
      taken: "refunded",
    });
  });

  it("a person returns the session in parts, never past its price", async () => {
    const { paymentId, cls } = await classSeat();
    const session = { paymentId, occurrenceId: cls.occurrenceIds[2] };
    const send = (amountPaise: number) =>
      issueForSession({ ...session, amountPaise });

    expect((await send(PART)).status).toBe(200);
    expect(await send(REST + 1)).toEqual({
      status: 422,
      code: "AMOUNT_OVER_SESSION",
    });
    expect((await send(PART)).status).toBe(200);
    expect((await send(UNIT - 2 * PART)).status).toBe(200);
    expect((await send(PART)).status).not.toBe(200);

    expect(await amounts(paymentId)).toEqual([PART, PART, UNIT - 2 * PART]);
  });

  it("two parts racing for the same rest never pass the price", async () => {
    const { paymentId, cls } = await classSeat();
    const session = { paymentId, occurrenceId: cls.occurrenceIds[2] };
    await Promise.all([
      issueForSession({ ...session, amountPaise: 60_000 }),
      issueForSession({ ...session, amountPaise: 60_000 }),
    ]);
    expect(await amounts(paymentId)).toEqual([60_000]);
  });

  it("the session is cancelled and never made up: the sweep refunds ₹750", async () => {
    const { paymentId, cls } = await classSeat();
    const occurrenceId = cls.occurrenceIds[2];
    await issueForSession({ paymentId, occurrenceId, amountPaise: PART });
    await cancelledAndLapsed(occurrenceId);
    expect(await amounts(paymentId)).toEqual([PART, REST]);
  });

  it("the learner skips its make-up: ₹750", async () => {
    const cls = await classWithSession2Owed();
    const seat = await paidSeat(cls, 7 * UNIT, [2, 3, 4, 5, 6, 7, 8]);
    await makeUpAhead(cls);
    const { paymentId } = seat;
    await issueForSession({
      paymentId,
      occurrenceId: cls.session2,
      amountPaise: PART,
    });
    await skipClassMakeUp({
      appointmentId: cls.appointmentId,
      sourceOccurrenceId: cls.session2,
      userId: seat.userId,
    });
    expect(await amounts(paymentId)).toEqual([PART, REST]);
  });

  it("the ₹1,000 already owed for it, waiting to be sent: ₹750 is sent", async () => {
    const { paymentId, cls } = await classSeat();
    const occurrenceId = cls.occurrenceIds[2];
    const key = occurrenceRefundKey(occurrenceId, paymentId);
    await prisma.$transaction((tx) =>
      stampOwedOrHeld(tx, {
        paymentId,
        amountPaise: UNIT,
        key,
        reason: "owed for the session",
      }),
    );
    expect(
      (await issueForSession({ paymentId, occurrenceId, amountPaise: PART }))
        .status,
    ).toBe(200);
    expect(await stampOf(paymentId)).toEqual({ key, paise: REST });
    await sweepNow(paymentId);
    expect(await amounts(paymentId)).toEqual([PART, REST]);
  });

  it.each([
    [
      "the class is cancelled",
      async (seat: Awaited<ReturnType<typeof classSeat>>) => {
        expect(
          (await hostCancels(seat.host, seat.cls.appointmentId)).status,
        ).toBe(200);
      },
    ],
    ["the learner is removed", organiserRemoves],
    [
      "the learner is banned",
      async (seat: Awaited<ReturnType<typeof classSeat>>) => {
        expect((await banLearner(seat.userId)).failures).toEqual([]);
      },
    ],
  ])("%s: ₹6,000 in all, sized without a person", async (_name, release) => {
    const seat = await classSeat();
    const { paymentId, cls } = seat;
    await issueForSession({
      paymentId,
      occurrenceId: cls.occurrenceIds[2],
      amountPaise: PART,
    });
    await release(seat);
    await sweepNow(paymentId);
    expect(await refundedPaise(paymentId)).toBe(UNDELIVERED);
    expect(await queueRows(paymentId)).toEqual([]);
  });

  it("the session is voided and then found lost to a platform problem: the seat is still owed its make-up", async () => {
    const { paymentId, cls, host } = await classSeat();
    const occurrenceId = cls.occurrenceIds[2];
    await issueForSession({ paymentId, occurrenceId, amountPaise: PART });
    const startsAt = await sessionHeldDaysAgo(occurrenceId, 5);
    await prisma.appointmentOccurrence.update({
      where: { id: occurrenceId },
      data: {
        completionStatus: "VOIDED",
        outcome: "CUT_SHORT",
        outcomeConfirmedAt: daysAgo(4),
        voidedAt: daysAgo(4),
      },
    });
    await declareIncident(
      new Date(startsAt.getTime() + 60_000),
      new Date(startsAt.getTime() + 2 * 60_000),
      host.userId,
    );
    expect(
      await prisma.incidentRemedy.count({ where: { occurrenceId, paymentId } }),
    ).toBe(1);
  });
});

describe("a price that does not divide over its sessions", () => {
  const PRICE = 100_000;
  const THREE = { price: PRICE, sessions: 3, delivered: 0 };

  it("three sessions refunded one by one return exactly ₹1,000", async () => {
    const { cls, seat } = await paidClassSeat(THREE);
    for (const id of cls.occurrenceIds) await cancelledAndLapsed(id);
    expect(await amounts(seat.paymentId)).toEqual([33_333, 33_333, 33_334]);
  });

  it.each([0, 1, 2])(
    "with session index %i already refunded at the plain floor, the other two bring it to exactly ₹1,000",
    async (index) => {
      const { cls, seat } = await paidClassSeat(THREE);
      const first = cls.occurrenceIds[index];
      await plainRefund(seat.paymentId, 33_333, {
        dedupeKey: occurrenceRefundKey(first, seat.paymentId),
      });
      for (const id of cls.occurrenceIds) {
        if (id !== first) await cancelledAndLapsed(id);
      }
      expect(await refundedPaise(seat.paymentId)).toBe(PRICE);
    },
  );

  it("session 1 refunded on its own, then the class is cancelled: exactly ₹1,000", async () => {
    const { host, cls, seat } = await paidClassSeat(THREE);
    await cancelledAndLapsed(cls.occurrenceIds[0]);
    expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);
    await sweepNow(seat.paymentId);
    expect(await amounts(seat.paymentId)).toEqual([33_333, 66_667]);
  });

  it("the class ends with session 3 never placed: its share carries the last paisa", async () => {
    const { cls, seat } = await paidClassSeat(THREE);
    await classEndsAfter(cls, 2, seat.paymentId);
    expect(await amounts(seat.paymentId)).toEqual([33_334]);
  });
});

describe("the limit of a released seat's refund left to a person", () => {
  /** ₹100 by hand with no record, then a ban: the seat's ₹6,000 is left to a person. */
  async function parkedSeat() {
    const seat = await classSeat();
    expect(
      (await issue({ paymentId: seat.paymentId, amountPaise: 10_000 })).status,
    ).toBe(200);
    return seat;
  }
  const parkedRow = async (paymentId: string) => {
    const row = (await queueRows(paymentId)).find(
      (r) => r.kind === "seat-share-unrecorded",
    );
    if (!row || !("share" in row)) throw new Error("the seat has no row");
    return row;
  };

  it("an outage refund for a session the seat had leaves it whole, and the whole share can be sent", async () => {
    const seat = await parkedSeat();
    const { paymentId, cls, host } = seat;
    const startsAt = await sessionHeldDaysAgo(cls.occurrenceIds[1], 6);
    expect((await banLearner(seat.userId)).failures).toEqual([]);
    await declareIncident(
      new Date(startsAt.getTime() + 60_000),
      new Date(startsAt.getTime() + 2 * 60_000),
      host.userId,
    );
    await sweepNow(paymentId);
    expect(await refundedPaise(paymentId)).toBe(10_000 + UNIT);

    const row = await parkedRow(paymentId);
    expect(row.share).toMatchObject({
      refundedPaise: 10_000 + UNIT,
      capPaise: UNDELIVERED,
    });
    const res = await refundShare(
      new NextRequest("https://x.test/api/admin/refunds/unrecorded-share", {
        method: "POST",
        body: JSON.stringify({
          reason: "sized by hand",
          rowId: row.id,
          paymentId,
          amountPaise: UNDELIVERED,
          confirm: "REFUND",
        }),
      }),
      { params: Promise.resolve({}) },
    );
    expect(res.status).toBe(200);
  });

  it("a session of the share already refunded comes off it, and a refund with no record made after the row still does", async () => {
    const seat = await parkedSeat();
    const { paymentId, cls } = seat;
    await cancelledAndLapsed(cls.occurrenceIds[2]);
    expect((await banLearner(seat.userId)).failures).toEqual([]);
    expect((await parkedRow(paymentId)).share).toMatchObject({
      capPaise: UNDELIVERED - UNIT,
    });
    await issue({ paymentId, amountPaise: UNIT });
    expect((await parkedRow(paymentId)).share).toMatchObject({
      capPaise: UNDELIVERED - 2 * UNIT,
    });
  });
});
