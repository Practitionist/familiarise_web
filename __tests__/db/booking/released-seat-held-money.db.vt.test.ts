/**
 * What a released seat's figure settles, and what holds the expert's earning
 * while a person sizes the seat: an ₹8,000 class seat of eight ₹1,000
 * sessions, two delivered. Real Postgres, through the real doors: the host's
 * cancel, a ban, class end, the refund sweep, the operator's refund and
 * "Nothing owed" doors and the release job.
 */
import { describe, expect, it } from "vitest";
import "./harness-guard-mocks.vt";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { POST as refundShare } from "../../../app/api/admin/refunds/unrecorded-share/route";
import { POST as closeShare } from "../../../app/api/admin/refunds/unrecorded-share/close/route";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { releaseHeldEarnings } from "../../../lib/payments/payouts/earnings-hold-ops";
import { oweStartedSessions } from "../../../lib/payments/webhooks/late-class-sessions";
import { stampOwedOrHeld } from "../../../lib/payments/operations/refund-owed";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import { autoCompleteAppointments } from "../../../scripts/appointments/auto-complete-appointments";
import { banLearner } from "./harness-ban";
import { hostCancels } from "./harness-class-series.vt";
import { opsAdmin } from "./harness-edges.vt";
import { mockRefundAnswers } from "./harness-guard-mocks.vt";
import {
  CLASS,
  classSeat,
  heldRows,
  issue,
  payPreset,
  queueRows,
  realWriterEachTest,
  refundedPaise,
  refundsOf,
  sweepNow,
  UNDELIVERED,
  UNIT,
} from "./harness-guard-races.vt";
import { holdNextSessions } from "./harness-release-doors.vt";

await realWriterEachTest();

type Seat = Awaited<ReturnType<typeof classSeat>>;

/** Sessions 3 and 4 had started when the payment landed: session 3's share is sent, session 4's waits for a person, and both have now run. */
async function lateSharesThenHeld(): Promise<Seat> {
  const seat = await classSeat();
  const [third, fourth] = await prisma.appointmentOccurrence.findMany({
    where: { id: { in: seat.cls.occurrenceIds.slice(2, 4) } },
    orderBy: { ordinal: "asc" },
    select: { id: true, ordinal: true, startsAt: true, completionStatus: true },
  });
  await prisma.$transaction((tx) =>
    oweStartedSessions(
      tx,
      {
        id: seat.paymentId,
        amountPaise: CLASS.price,
        paymentIntent: "order_late",
      },
      {
        started: [third, fourth],
        sold: Array.from({ length: CLASS.sessions }, (_, i) => i + 1),
      },
    ),
  );
  await sweepNow(seat.paymentId);
  expect(await refundedPaise(seat.paymentId)).toBe(UNIT);
  await holdNextSessions(seat.cls.appointmentId, 2);
  return seat;
}

const earningOf = (paymentId: string) =>
  prisma.expertEarnings.findFirstOrThrow({
    where: { paymentId },
    select: { id: true, status: true },
  });

/** The earning's hold date has passed and the release job runs. */
async function releaseJobRuns(paymentId: string) {
  await prisma.expertEarnings.updateMany({
    where: { paymentId },
    data: { holdUntilAt: new Date(Date.now() - 60_000) },
  });
  expect((await releaseEarningsFromHold()).success).toBe(true);
  return (await earningOf(paymentId)).status;
}

const door = async (
  post: typeof refundShare,
  body: { rowId: string; paymentId: string; amountPaise?: number },
) =>
  (
    await post(
      new NextRequest("https://x.test/api/admin/refunds/unrecorded-share", {
        method: "POST",
        body: JSON.stringify({ reason: "sized by hand", ...body }),
      }),
      { params: Promise.resolve({}) },
    )
  ).status;

const parkedRow = async (paymentId: string) => {
  const row = (await queueRows(paymentId)).find(
    (r) => r.kind === "seat-share-unrecorded",
  );
  if (!row) throw new Error("the seat has no row");
  return row;
};

/** ₹100 by hand with no record, then a ban: the seat's ₹6,000 is left to a person. */
async function parkedSeat(): Promise<Seat> {
  const seat = await classSeat();
  expect(
    (await issue({ paymentId: seat.paymentId, amountPaise: 10_000 })).status,
  ).toBe(200);
  expect((await banLearner(seat.userId)).failures).toEqual([]);
  return seat;
}

describe("a held share the released seat's own figure leaves out", () => {
  it("the host cancels after sessions 3 and 4 ran: ₹4,000 is sent for the four ahead, and session 4's ₹1,000 is still offered and still holds the earning", async () => {
    const seat = await lateSharesThenHeld();

    expect((await hostCancels(seat.host, seat.cls.appointmentId)).status).toBe(
      200,
    );
    await sweepNow(seat.paymentId);

    expect((await refundsOf(seat.paymentId)).map((r) => r.amountPaise)).toEqual(
      [UNIT, 4 * UNIT],
    );
    const [held] = await heldRows(seat.paymentId);
    expect(held?.amountPaise).toBe(UNIT);
    expect(await releaseJobRuns(seat.paymentId)).toBe("HELD");

    await payPreset(seat.paymentId, held);
    expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
    expect(await queueRows(seat.paymentId)).toEqual([
      expect.objectContaining({ kind: "owed-already-held", releasable: true }),
    ]);
  });

  it("the same seat left to a person: its row sizes the four ahead, session 4's ₹1,000 keeps its own row, before and after the answer", async () => {
    const seat = await lateSharesThenHeld();
    expect(
      (await issue({ paymentId: seat.paymentId, amountPaise: 10_000 })).status,
    ).toBe(200);
    const [before] = await heldRows(seat.paymentId);

    expect((await banLearner(seat.userId)).failures).toEqual([]);
    const row = await parkedRow(seat.paymentId);
    expect("sharePaise" in row && row.sharePaise).toBe(4 * UNIT);
    expect((await heldRows(seat.paymentId)).map((r) => r.amountPaise)).toEqual([
      before.amountPaise,
    ]);

    expect(
      await door(refundShare, {
        rowId: row.id,
        paymentId: seat.paymentId,
        amountPaise: 4 * UNIT,
      }),
    ).toBe(200);
    expect((await heldRows(seat.paymentId)).map((r) => r.amountPaise)).toEqual([
      before.amountPaise,
    ]);
    expect(await releaseJobRuns(seat.paymentId)).toBe("HELD");
  });

  it("an incident's held refund of a session the figure returns is inside it, and is not offered again", async () => {
    const seat = await classSeat();
    const [third, fourth] = seat.cls.occurrenceIds.slice(2, 4);
    await prisma.appointmentOccurrence.updateMany({
      where: { id: { in: [third, fourth] } },
      data: {
        completionStatus: "VOIDED",
        outcome: "PLATFORM_OUTAGE",
        voidedAt: new Date(),
      },
    });
    for (const id of [third, fourth]) {
      await prisma.$transaction((tx) =>
        stampOwedOrHeld(tx, {
          paymentId: seat.paymentId,
          amountPaise: UNIT,
          key: `incident:inc-1:${id}:${seat.userId}`,
          reason: "platform incident",
        }),
      );
    }
    await sweepNow(seat.paymentId);

    expect((await banLearner(seat.userId)).failures).toEqual([]);
    await sweepNow(seat.paymentId);

    expect(await refundedPaise(seat.paymentId)).toBe(UNDELIVERED);
    expect(await heldRows(seat.paymentId)).toEqual([]);
  });
});

describe("a seat left to a person holds its earning until the answer", () => {
  it("held through the release job, not released by hand, and free once the share's refund settles", async () => {
    const seat = await parkedSeat();
    expect(await releaseJobRuns(seat.paymentId)).toBe("HELD");
    await expect(
      releaseHeldEarnings(
        prisma,
        (await earningOf(seat.paymentId)).id,
        "released by hand",
        opsAdmin.id,
      ),
    ).rejects.toMatchObject({ code: "EARNING_HELD_FOR_SHARE" });

    const row = await parkedRow(seat.paymentId);
    expect(
      await door(refundShare, {
        rowId: row.id,
        paymentId: seat.paymentId,
        amountPaise: 5 * UNIT,
      }),
    ).toBe(200);
    expect(await releaseJobRuns(seat.paymentId)).toBe("READY");
  });

  it("free once a person records nothing owed", async () => {
    const seat = await parkedSeat();
    const row = await parkedRow(seat.paymentId);
    expect(await releaseJobRuns(seat.paymentId)).toBe("HELD");
    expect(
      await door(closeShare, { rowId: row.id, paymentId: seat.paymentId }),
    ).toBe(200);
    expect(await releaseJobRuns(seat.paymentId)).toBe("READY");
  });

  it("a share refund the gateway has not settled keeps the hold, and one that fails reopens the row still held", async () => {
    const seat = await parkedSeat();
    const row = await parkedRow(seat.paymentId);
    const refundId = `rfnd_slow_${seat.paymentId}`;
    mockRefundAnswers.push({ status: "PENDING", refundId });
    await door(refundShare, {
      rowId: row.id,
      paymentId: seat.paymentId,
      amountPaise: 5 * UNIT,
    });
    expect(await releaseJobRuns(seat.paymentId)).toBe("HELD");

    const { paymentIntent } = await prisma.payment.findUniqueOrThrow({
      where: { id: seat.paymentId },
      select: { paymentIntent: true },
    });
    await handleRefundCreated(
      refundId,
      paymentIntent,
      5 * UNIT,
      "INR",
      "failed",
    );
    expect((await parkedRow(seat.paymentId)).id).toBe(row.id);
    expect(await releaseJobRuns(seat.paymentId)).toBe("HELD");
  });

  it("an earning in a payout not yet sent comes back out of it and is held", async () => {
    const seat = await classSeat();
    const { id } = await earningOf(seat.paymentId);
    const payout = await prisma.expertPayout.create({
      data: {
        expertProfileId: seat.host.expertProfileId,
        provider: "RAZORPAY",
        amountPaise: BigInt(640_000),
        status: "PENDING",
        method: "BANK_TRANSFER",
        idempotencyKey: `dbtier-payout:${seat.paymentId}`,
      },
    });
    await prisma.expertEarnings.update({
      where: { id },
      data: { status: "BATCHED", payoutId: payout.id },
    });
    await issue({ paymentId: seat.paymentId, amountPaise: 10_000 });
    expect((await banLearner(seat.userId)).failures).toEqual([]);

    expect((await earningOf(seat.paymentId)).status).toBe("HELD");
    expect(
      await prisma.expertPayout.findUniqueOrThrow({
        where: { id: payout.id },
        select: { status: true },
      }),
    ).toEqual({ status: "CANCELLED" });
  });

  it("a class end left to a person holds the earning until nothing owed is recorded", async () => {
    const seat = await classSeat();
    await issue({ paymentId: seat.paymentId, amountPaise: 10_000 });
    await holdNextSessions(seat.cls.appointmentId, 4);
    await prisma.appointmentOccurrence.deleteMany({
      where: {
        appointmentId: seat.cls.appointmentId,
        completionStatus: "SCHEDULED",
      },
    });
    await autoCompleteAppointments({ startedAt: Date.now() });

    const row = await parkedRow(seat.paymentId);
    expect(await releaseJobRuns(seat.paymentId)).toBe("HELD");
    expect(
      await door(closeShare, { rowId: row.id, paymentId: seat.paymentId }),
    ).toBe(200);
    expect(await releaseJobRuns(seat.paymentId)).toBe("READY");
  });
});
