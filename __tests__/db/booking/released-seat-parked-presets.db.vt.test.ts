/**
 * A released seat left to a person, and the held top-up row of one of its own
 * sessions, read through the Refunds queue: an ₹8,000 class seat of eight
 * ₹1,000 sessions, two delivered, owes ₹6,000 in all. Session 3's ₹1,000 is
 * sent, session 4's ₹1,000 waits as a held top-up, then ₹300 goes by hand with
 * no record, which the queue books to the top-up: its row offers ₹700. A ban
 * then parks the seat. Whichever row the operator acts on first, the seat gets
 * ₹6,000 in all.
 */
import { describe, expect, it } from "vitest";
import "./harness-guard-mocks.vt";
import { banLearner } from "./harness-ban";
import {
  classSeat,
  heldRows,
  issue,
  payPreset,
  realWriterEachTest,
  refundedPaise,
  sizeParkedSeat,
  sweepNow,
  UNDELIVERED,
  UNIT,
  voidOwed,
} from "./harness-guard-races.vt";

await realWriterEachTest();

/** The seat with session 3 sent, session 4 held and ₹300 by hand with no record: ₹1,300 back, a ₹700 preset offered. */
async function heldTopUpAndUnrecordedRefund() {
  const seat = await classSeat();
  await voidOwed(seat.cls.occurrenceIds[2], seat.paymentId, 16);
  await voidOwed(seat.cls.occurrenceIds[3], seat.paymentId, 15);
  await sweepNow(seat.paymentId);
  expect(
    (await issue({ paymentId: seat.paymentId, amountPaise: 30_000 })).status,
  ).toBe(200);
  const [held] = await heldRows(seat.paymentId);
  expect(held.amountPaise).toBe(UNIT - 30_000);
  return { ...seat, held };
}

describe("a released seat parked for a person while a held top-up of its own sessions is open", () => {
  it("after the ban the held row offers no preset and points to the seat's row, which leaves ₹4,700 after the ₹1,300 refunded: ₹6,000 in all", async () => {
    const { userId, paymentId } = await heldTopUpAndUnrecordedRefund();

    expect((await banLearner(userId)).failures).toEqual([]);
    await sweepNow(paymentId);
    const [held] = await heldRows(paymentId);
    const sent = await sizeParkedSeat(paymentId);

    expect({
      held: { amountPaise: held.amountPaise, message: held.message },
      sent,
      refundedInAllPaise: await refundedPaise(paymentId),
    }).toEqual({
      held: {
        amountPaise: null,
        message: expect.stringContaining(
          "This session is inside the seat's refund left to a person; size it there.",
        ),
      },
      sent: 470_000,
      refundedInAllPaise: UNDELIVERED,
    });
  });

  it("the ₹700 preset read before the ban and paid after it: the seat's row then lists ₹2,000 refunded and leaves ₹4,000, ₹6,000 in all", async () => {
    const { userId, paymentId, held } = await heldTopUpAndUnrecordedRefund();

    expect((await banLearner(userId)).failures).toEqual([]);
    await sweepNow(paymentId);
    await payPreset(paymentId, held);
    const sent = await sizeParkedSeat(paymentId);

    expect({
      sent,
      refundedInAllPaise: await refundedPaise(paymentId),
    }).toEqual({ sent: 400_000, refundedInAllPaise: UNDELIVERED });
  });
});
