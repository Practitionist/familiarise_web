/**
 * The two answers to a released seat's refund left to a person. An ₹8,000 class
 * seat of eight ₹1,000 sessions, two delivered: ₹2,000 goes by hand with no
 * record, then a ban parks the seat with ₹6,000 undelivered. "Refund the share"
 * sends the ₹4,000 still owed under the row's own key, once however often it is
 * clicked; "Nothing owed" sends nothing. Either closes the row.
 */
import { describe, expect, it, vi } from "vitest";
import "./harness-guard-mocks.vt";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { namesKnownObligation } from "../../../lib/payments/operations/refund-purpose";
import { POST as refundShare } from "../../../app/api/admin/refunds/unrecorded-share/route";
import { POST as closeShare } from "../../../app/api/admin/refunds/unrecorded-share/close/route";
import { banLearner } from "./harness-ban";
import { refundDoor } from "./harness-edges.vt";
import { gateHolder } from "./harness-gates.vt";
import {
  classSeat,
  issue,
  queueRows,
  realWriterEachTest,
  refundedPaise,
  refundsOf,
  sweepNow,
  UNDELIVERED,
  UNIT,
} from "./harness-guard-races.vt";

await realWriterEachTest();

/** A refund an operator sent with no record of what it paid for. */
const plainRefund = (paymentId: string, paise: number) =>
  prisma.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(paise),
      status: "SUCCEEDED",
      refundId: `rfnd_plain_${randomUUID()}`,
      dedupeKey: `admin-refund:ops:${paymentId}:${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });

const call = async (
  door: typeof refundShare,
  url: string,
  body: Record<string, unknown>,
) => {
  const res = await door(
    new NextRequest(`https://x.test${url}`, {
      method: "POST",
      body: JSON.stringify({
        reason: "sized from the payment's refunds",
        ...body,
      }),
    }),
    { params: Promise.resolve({}) },
  );
  const answer = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body: answer };
};

const shareRefund = (body: Record<string, unknown>) =>
  call(refundShare, "/api/admin/refunds/unrecorded-share", body);
const nothingOwed = (body: Record<string, unknown>) =>
  call(closeShare, "/api/admin/refunds/unrecorded-share/close", body);

/** The seat with ₹2,000, or `sentPaise`, refunded by hand and no record, then parked by a ban; answers its row. */
async function parkedSeat(sentPaise = 2 * UNIT) {
  const seat = await classSeat();
  expect(
    (await issue({ paymentId: seat.paymentId, amountPaise: sentPaise })).status,
  ).toBe(200);
  expect((await banLearner(seat.userId)).failures).toEqual([]);
  await sweepNow(seat.paymentId);
  const row = (await queueRows(seat.paymentId)).find(
    (r) => r.kind === "seat-share-unrecorded",
  );
  if (!row) throw new Error("the ban did not park the seat");
  return { ...seat, row };
}

describe("a released seat's refund left to a person", () => {
  it("refunds the share under the row's key once, however often it is clicked, and the row closes", async () => {
    const { paymentId, row } = await parkedSeat();
    expect("sharePaise" in row && row.sharePaise).toBe(UNDELIVERED);

    const over = await shareRefund({
      rowId: row.id,
      paymentId,
      amountPaise: UNDELIVERED + UNIT,
    });
    const first = await shareRefund({
      rowId: row.id,
      paymentId,
      amountPaise: UNDELIVERED - 2 * UNIT,
    });
    const second = await shareRefund({
      rowId: row.id,
      paymentId,
      amountPaise: UNDELIVERED - 2 * UNIT,
    });
    const key = `seat-share:${row.id}:pay:${paymentId}`;
    const underKey = (await refundsOf(paymentId)).filter(
      (r) => r.dedupeKey === key,
    );

    expect({
      over: [over.status, over.body.code],
      first: first.status,
      second: second.status,
      underKey: underKey.map((r) => r.amountPaise),
      purposeRecorded: namesKnownObligation(key),
      refundedInAllPaise: await refundedPaise(paymentId),
      listed: (await queueRows(paymentId)).some(
        (r) => r.kind === "seat-share-unrecorded",
      ),
    }).toEqual({
      over: [422, "AMOUNT_OVER_SHARE"],
      first: 200,
      second: 200,
      underKey: [UNDELIVERED - 2 * UNIT],
      purposeRecorded: true,
      refundedInAllPaise: UNDELIVERED,
      listed: false,
    });
  });

  it("answers nothing owed with no money, keeps the decision, and then refuses a refund from the row", async () => {
    const { paymentId, row } = await parkedSeat();

    const first = await nothingOwed({ rowId: row.id, paymentId });
    const second = await nothingOwed({ rowId: row.id, paymentId });
    const refund = await shareRefund({
      rowId: row.id,
      paymentId,
      amountPaise: UNIT,
    });
    const closes = await prisma.systemEvent.findMany({
      where: { correlationId: `unrecorded-share-closed:${row.id}` },
      select: { context: true },
    });
    const logged = await prisma.opsActionLog.findMany({
      where: { action: "refund.unrecorded-share.close", targetId: paymentId },
      select: { targetKind: true, reason: true },
    });

    expect({
      first: first.status,
      second: [
        second.status,
        (second.body.result as { alreadyClosed: boolean }).alreadyClosed,
      ],
      refund: [refund.status, refund.body.code],
      closes: closes.map((c) => (c.context as { outcome: string }).outcome),
      logged,
      refundedInAllPaise: await refundedPaise(paymentId),
      rowKept: await prisma.systemEvent.count({ where: { id: row.id } }),
      listed: (await queueRows(paymentId)).some(
        (r) => r.kind === "seat-share-unrecorded",
      ),
    }).toEqual({
      first: 200,
      second: [200, true],
      refund: [409, "ROW_CLOSED"],
      closes: ["NOTHING_OWED"],
      logged: [
        { targetKind: "Payment", reason: "sized from the payment's refunds" },
        { targetKind: "Payment", reason: "sized from the payment's refunds" },
      ],
      refundedInAllPaise: 2 * UNIT,
      rowKept: 1,
      listed: false,
    });
  });

  it("takes a refund made after the row was written off what the row may send, and lists the payment as it stands", async () => {
    const { paymentId, row } = await parkedSeat(UNIT);
    expect((await issue({ paymentId, amountPaise: 2 * UNIT })).status).toBe(
      200,
    );

    const listed = (await queueRows(paymentId)).find((r) => r.id === row.id);
    const askFor = (amountPaise: number) =>
      shareRefund({ rowId: row.id, paymentId, amountPaise });
    const over = await askFor(UNDELIVERED - UNIT);
    const within = await askFor(UNDELIVERED - 2 * UNIT);

    expect({
      share: listed && "share" in listed ? listed.share : null,
      message: listed?.message,
      over: [over.status, over.body.code],
      within: within.status,
      refundedInAllPaise: await refundedPaise(paymentId),
    }).toEqual({
      share: {
        refundedPaise: 3 * UNIT,
        refundedSincePaise: 2 * UNIT,
        balancePaise: 5 * UNIT,
        capPaise: UNDELIVERED - 2 * UNIT,
      },
      message: expect.stringContaining("Refundable balance: ₹5000.00."),
      over: [422, "AMOUNT_OVER_SHARE"],
      within: 200,
      refundedInAllPaise: UNDELIVERED + UNIT,
    });
  });

  it.each([
    ["the card", (intent: string) => intent],
    ["the organisation's balance", () => `org_dbtier_${randomUUID()}`],
  ])(
    "asks the limit again when the refund is written, on %s",
    async (_rail, intentOf) => {
      const { paymentId, row } = await parkedSeat(UNIT);
      const { paymentIntent } = await prisma.payment.findUniqueOrThrow({
        where: { id: paymentId },
        select: { paymentIntent: true },
      });
      await prisma.payment.update({
        where: { id: paymentId },
        data: { paymentIntent: intentOf(paymentIntent) },
      });
      const { refundBookingPayment } = await vi.importActual<
        typeof import("../../../lib/payments/operations/booking-refund")
      >("../../../lib/payments/operations/booking-refund");
      refundDoor.refundBookingPayment.mockImplementationOnce(
        async (input: Parameters<typeof refundBookingPayment>[0]) => {
          await plainRefund(paymentId, 3 * UNIT);
          return refundBookingPayment(input);
        },
      );

      // ₹4,000 is left on the payment, so only the row's own figure refuses it.
      const res = await shareRefund({
        rowId: row.id,
        paymentId,
        amountPaise: 4 * UNIT,
      });

      expect([res.status, res.body.code]).toEqual([422, "AMOUNT_OVER_SHARE"]);
      expect(await refundedPaise(paymentId)).toBe(4 * UNIT);
    },
  );

  it("counts as known only the refunds the row was written on, whatever their time", async () => {
    const seat = await classSeat();
    const { paymentId } = seat;
    expect((await issue({ paymentId, amountPaise: UNIT })).status).toBe(200);
    const watch = await gateHolder();
    const rows = new Client({ connectionString: process.env.DATABASE_URL });
    await rows.connect();
    try {
      // The ban reads the payment's refunds, then waits here to write the row.
      await rows.query('BEGIN; LOCK TABLE "SystemEvent"');
      const {
        rows: [{ pid }],
      } = await rows.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const banned = banLearner(seat.userId);
      const ban = await watch.waiterBehind(pid);
      // A Prisma query starts only once something waits on it.
      const refunded = plainRefund(paymentId, 2 * UNIT).then((r) => r);
      expect((await watch.waiterBehind(ban.pid)).query).toMatch(
        /INSERT INTO "public"."Refund"/,
      );
      await rows.query("COMMIT");
      expect((await banned).failures).toEqual([]);
      const refund = await refunded;
      const row = (await queueRows(paymentId)).find(
        (r) => r.kind === "seat-share-unrecorded",
      );
      if (!row || !("share" in row)) throw new Error("the seat has no row");
      expect(refund.createdAt.getTime()).toBeLessThan(row.createdAt.getTime());

      expect(row.share).toMatchObject({ capPaise: UNDELIVERED - 2 * UNIT });
      const over = await shareRefund({
        rowId: row.id,
        paymentId,
        amountPaise: UNDELIVERED - UNIT,
      });
      expect([over.status, over.body.code]).toEqual([422, "AMOUNT_OVER_SHARE"]);
    } finally {
      await rows.query("ROLLBACK");
      await rows.end();
      await watch.end();
    }
  });
});
