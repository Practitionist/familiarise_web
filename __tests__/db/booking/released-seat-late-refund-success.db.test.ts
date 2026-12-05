/**
 * A ₹1,000 hand refund with no record of what it paid for, failed when a ban
 * releases an ₹8,000 class seat of eight ₹1,000 sessions, two delivered, that
 * the gateway later reports processed: the ban sized the seat at ₹6,000
 * without it. The payment's seat row asks a person to size the rest; a ban's
 * refund not yet sent is held for them, and one already sent stays sent.
 */
import { mockRefundAnswers } from "./harness-guard-mocks";
import { banLearner } from "./harness-ban";
import { gateHolder } from "./harness-gates";
import {
  classSeat,
  declinedHandRefund,
  failNextDrive,
  gatewayReportsProcessed,
  realWriterEachTest,
  refundedPaise,
  seatShareRowKeys,
  stampOf,
  sweepNow,
  UNDELIVERED,
  UNIT,
} from "./harness-guard-races";
import { seatShareRowKey } from "../../../lib/payments/operations/seat-share-row";

realWriterEachTest();

/** The seat after a declined ₹1,000 hand refund and a ban whose ₹6,000 drive goes as `drive` says. */
async function bannedAfterDeclinedRefund(drive: "sent" | "failed" | "pending") {
  const seat = await classSeat();
  const late = await declinedHandRefund(seat.paymentId);
  if (drive === "failed") failNextDrive(seat.paymentId);
  if (drive === "pending") {
    mockRefundAnswers.push({
      status: "PENDING",
      refundId: `rfnd_dbtier_${globalThis.crypto.randomUUID()}`,
    });
  }
  expect((await banLearner(seat.userId)).failures).toHaveLength(
    drive === "failed" ? 1 : 0,
  );
  return { ...seat, late };
}

/** What the payment's refunds came to, its owed stamp, and the rows that ask a person. */
const outcome = async (paymentId: string) => ({
  refundedInAllPaise: await refundedPaise(paymentId),
  stamp: await stampOf(paymentId),
  rows: await seatShareRowKeys(paymentId),
});

describe("a hand refund failed at the ban that the gateway later reports processed", () => {
  it("the ban's ₹6,000 sent, then the ₹1,000 succeeds: ₹7,000 is back and the seat row asks a person", async () => {
    const { paymentId, late } = await bannedAfterDeclinedRefund("sent");
    expect(await refundedPaise(paymentId)).toBe(UNDELIVERED);

    await gatewayReportsProcessed(paymentId, late);

    expect(await outcome(paymentId)).toEqual({
      refundedInAllPaise: UNDELIVERED + UNIT,
      stamp: null,
      rows: [seatShareRowKey(paymentId)],
    });
  });

  it("the ban's ₹6,000 stamped and not yet sent, then the ₹1,000 succeeds: the stamp is held for a person and the sweep sends nothing more", async () => {
    const { paymentId, late } = await bannedAfterDeclinedRefund("failed");
    expect((await stampOf(paymentId))?.paise).toBe(UNDELIVERED);

    await gatewayReportsProcessed(paymentId, late);
    await sweepNow(paymentId);

    expect(await outcome(paymentId)).toEqual({
      refundedInAllPaise: UNIT,
      stamp: null,
      rows: [seatShareRowKey(paymentId)],
    });
  });

  it("the ban's ₹6,000 in flight at the gateway, then the ₹1,000 succeeds: the drive keeps its refund and the seat row asks a person", async () => {
    const { paymentId, late } = await bannedAfterDeclinedRefund("pending");

    await gatewayReportsProcessed(paymentId, late);

    expect(await outcome(paymentId)).toEqual({
      refundedInAllPaise: UNDELIVERED + UNIT,
      stamp: { key: expect.stringMatching(/^moderation:/), paise: UNDELIVERED },
      rows: [seatShareRowKey(paymentId)],
    });
  });

  it("the sweep's ₹6,000 drive has read the stamp when the ₹1,000 succeeds: the drive is retried onto the held stamp and sends nothing", async () => {
    const { paymentId, late } = await bannedAfterDeclinedRefund("failed");
    const holder = await gateHolder();
    try {
      await holder.hold("refund", paymentId);
      const swept = sweepNow(paymentId);
      await holder.waiterAtGate();
      await gatewayReportsProcessed(paymentId, late);
      await holder.letGo("refund");
      await swept;
    } finally {
      await holder.end();
    }

    expect(await outcome(paymentId)).toEqual({
      refundedInAllPaise: UNIT,
      stamp: null,
      rows: [seatShareRowKey(paymentId)],
    });
  });
});
