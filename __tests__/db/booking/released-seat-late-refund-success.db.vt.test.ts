/**
 * A ₹1,000 hand refund with no record of what it paid for, failed when a ban
 * releases an ₹8,000 class seat of eight ₹1,000 sessions, two delivered, that
 * the gateway later reports processed: the ban sized the seat at ₹6,000
 * without it. The payment's seat row asks a person to size the rest; a ban's
 * refund not yet sent is held for them, and one already sent stays sent.
 */
import { describe, expect, it } from "vitest";
import { mockRefundAnswers } from "./harness-guard-mocks.vt";
import { banLearner } from "./harness-ban";
import { gateHolder } from "./harness-gates.vt";
import {
  classSeat,
  declinedHandRefund,
  failNextDrive,
  gatewayReportsProcessed,
  gatewayReportsReservationProcessed,
  lateSuccessWarnings,
  hostMissedThreeSessions,
  learnerLeaves,
  organiserRemoves,
  realWriterEachTest,
  refundedPaise,
  refusedHandRefund,
  seatShareRowKeys,
  stampOf,
  sweepNow,
  UNDELIVERED,
  UNIT,
} from "./harness-guard-races.vt";
import { seatShareRowKey } from "../../../lib/payments/operations/seat-share-row";

await realWriterEachTest();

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

describe("a hand refund that settled the ban's stamp, refused by the gateway and reported processed on its reservation", () => {
  /** The ban's ₹6,000 stamped and unsent, then a hand refund of `handPaise` that settles it and is refused. */
  async function settledThenRefused(handPaise: number) {
    const { userId, paymentId } = await classSeat();
    failNextDrive(paymentId);
    await banLearner(userId);
    const reservationId = await refusedHandRefund(paymentId, handPaise);
    return { paymentId, reservationId };
  }

  it("₹1,000 settling ₹1,000 of the ₹6,000 records its purpose: the late success takes the ₹1,000 off the stamp again, ₹5,000 still owed, no row and no warning", async () => {
    const { paymentId, reservationId } = await settledThenRefused(UNIT);
    expect((await stampOf(paymentId))?.paise).toBe(UNDELIVERED);

    await gatewayReportsReservationProcessed(paymentId, reservationId);

    expect({
      ...(await outcome(paymentId)),
      warnings: await lateSuccessWarnings(paymentId),
    }).toEqual({
      refundedInAllPaise: UNIT,
      stamp: {
        key: expect.stringMatching(/^moderation:/),
        paise: UNDELIVERED - UNIT,
      },
      rows: [],
      warnings: 0,
    });
  });

  it("₹7,000 settling all ₹6,000 gives it back under its restored key: the late success takes the give-back off again, ₹7,000 in all by the operator's hand, no row and no warning", async () => {
    const { paymentId, reservationId } = await settledThenRefused(
      UNDELIVERED + UNIT,
    );
    expect((await stampOf(paymentId))?.key).toMatch(/^moderation:.*:restored:/);

    await gatewayReportsReservationProcessed(paymentId, reservationId);

    expect({
      ...(await outcome(paymentId)),
      warnings: await lateSuccessWarnings(paymentId),
    }).toEqual({
      refundedInAllPaise: UNDELIVERED + UNIT,
      stamp: null,
      rows: [],
      warnings: 0,
    });
  });
});

describe("refund A failed before the ban, refund B gives the ban's stamp back, then A goes through", () => {
  /** A ₹1,000 with no purpose declined an hour ago, the ban's ₹6,000 stamped with its send failed, then B refused after settling all of it. */
  async function givenBackByAnotherRefund() {
    const seat = await classSeat();
    const late = await declinedHandRefund(seat.paymentId);
    failNextDrive(seat.paymentId);
    await banLearner(seat.userId);
    const b = await refusedHandRefund(seat.paymentId, UNDELIVERED);
    return { ...seat, late, b };
  }

  it("B's give-back still carries the ban's ₹6,000: it is held for a person and the sweep sends nothing, ₹1,000 back", async () => {
    const { paymentId, late, b } = await givenBackByAnotherRefund();
    expect((await stampOf(paymentId))?.key).toMatch(
      new RegExp(`^moderation:.*:restored:${b}$`),
    );

    await gatewayReportsProcessed(paymentId, late);
    await sweepNow(paymentId);

    expect(await outcome(paymentId)).toEqual({
      refundedInAllPaise: UNIT,
      stamp: null,
      rows: [seatShareRowKey(paymentId)],
    });
  });

  it("C then gives B's give-back back again, restored twice: the stamp is still the ban's ₹6,000 and is held, ₹1,000 back", async () => {
    const { paymentId, late, b } = await givenBackByAnotherRefund();
    const c = await refusedHandRefund(paymentId, UNDELIVERED);
    expect((await stampOf(paymentId))?.key).toMatch(
      new RegExp(`^moderation:.*:restored:${b}:restored:${c}$`),
    );

    await gatewayReportsProcessed(paymentId, late);
    await sweepNow(paymentId);

    expect(await outcome(paymentId)).toEqual({
      refundedInAllPaise: UNIT,
      stamp: null,
      rows: [seatShareRowKey(paymentId)],
    });
  });
});

describe("a hand refund failed when the learner left or was removed, then reported processed", () => {
  type Seat = Awaited<ReturnType<typeof classSeat>>;
  const doors: [string, (seat: Seat) => Promise<void>, RegExp][] = [
    ["the learner's leave", (seat) => learnerLeaves(seat), /^seat-leave:/],
    [
      "the class exit",
      async (seat) => {
        await hostMissedThreeSessions(seat);
        await learnerLeaves(seat, true);
      },
      /^seat-exit:/,
    ],
    ["the organiser's removal", organiserRemoves, /^seat-leave:/],
  ];

  /** The seat after a declined ₹1,000 hand refund and `release`, whose refund is sent or fails twice (the door's send and its drive). */
  async function releasedAfterDeclinedRefund(
    release: (seat: Seat) => Promise<void>,
    drive: "sent" | "failed",
  ) {
    const seat = await classSeat();
    const late = await declinedHandRefund(seat.paymentId);
    if (drive === "failed") failNextDrive(seat.paymentId, 2);
    await release(seat);
    return { ...seat, late };
  }

  it.each(doors)(
    "%s stamped and not yet sent: the late ₹1,000 holds the stamp for a person and the sweep sends nothing, ₹1,000 back",
    async (_, release, key) => {
      const { paymentId, late } = await releasedAfterDeclinedRefund(
        release,
        "failed",
      );
      const stamp = await stampOf(paymentId);
      expect(stamp?.key).toMatch(key);

      await gatewayReportsProcessed(paymentId, late);
      await sweepNow(paymentId);

      expect({ stamped: stamp?.paise, ...(await outcome(paymentId)) }).toEqual({
        stamped: UNDELIVERED,
        refundedInAllPaise: UNIT,
        stamp: null,
        rows: [seatShareRowKey(paymentId)],
      });
    },
  );

  it("the learner's leave already sent: the late ₹1,000 asks a person, ₹7,000 back", async () => {
    const { paymentId, late } = await releasedAfterDeclinedRefund(
      (seat) => learnerLeaves(seat),
      "sent",
    );
    expect(await refundedPaise(paymentId)).toBe(UNDELIVERED);

    await gatewayReportsProcessed(paymentId, late);

    expect(await outcome(paymentId)).toEqual({
      refundedInAllPaise: UNDELIVERED + UNIT,
      stamp: null,
      rows: [seatShareRowKey(paymentId)],
    });
  });
});
