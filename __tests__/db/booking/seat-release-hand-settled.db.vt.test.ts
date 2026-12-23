/**
 * Money an operator settled by hand counts once against a released seat, by
 * the key its record names. An ₹8,000 class seat, eight ₹1,000 sessions, two
 * delivered: the admin whole-event refund owed it ₹6,000, its drive failed
 * once, and an operator paid the ₹6,000 by hand recorded as settling that
 * marker. The learner's own leave then quotes and commits ₹0 more, and so does
 * an organiser's removal: ₹6,000 in all. A hand refund recorded against an
 * unrelated obligation does not reduce the leave. Real participant DELETE,
 * real Postgres.
 */
import { describe, expect, it } from "vitest";
import "./harness-seat-leave-route.vt";
import { randomUUID } from "node:crypto";
import {
  EIGHT_SESSIONS_TWO_HELD,
  paidClassSeat,
} from "./harness-release-doors.vt";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds.vt";
import { shownSeatTerms } from "./harness-seat-leave";
import {
  asHost,
  asLearner,
  handRefundRecordedAs as handSettled,
  seatAfter,
  sendSeatDelete,
} from "./harness-seat-leave-route.vt";

refundOnRowsEachTest();

async function seatUnderWay() {
  const { host, cls, seat } = await paidClassSeat(EIGHT_SESSIONS_TWO_HELD);
  return { host, cls, buyer: seat };
}

const send = (
  actor: Record<string, unknown>,
  classId: string,
  userId: string,
  body?: unknown,
) => sendSeatDelete(actor, { kind: "class", eventId: classId, userId }, body);

const seatStatus = async (appointmentId: string, userId: string) =>
  (await seatAfter(appointmentId, userId)).status;

describe("the admin event refund of ₹6,000, settled by hand after its drive failed", () => {
  const adminKey = (classId: string, paymentId: string) =>
    `admin-event-refund:${classId}:pay:${paymentId}`;

  it("the learner's leave quotes and commits ₹0 more: ₹6,000 in all", async () => {
    const { cls, buyer } = await seatUnderWay();
    const key = adminKey(cls.classId, buyer.paymentId);
    await handSettled(buyer.paymentId, key, 600_000, key);
    const seat = {
      kind: "class" as const,
      eventId: cls.classId,
      userId: buyer.userId,
    };
    const shown = await shownSeatTerms(seat);
    expect(shown).toEqual({
      expectedRefundPaise: 0,
      expectedCreditRestoresInFull: false,
      expectedPaid: true,
      expectedSupportDecides: false,
    });

    const left = await send(
      asLearner(buyer.userId),
      cls.classId,
      buyer.userId,
      shown,
    );

    expect(left.status).toBe(200);
    expect(await seatStatus(cls.appointmentId, buyer.userId)).toBe("CANCELLED");
    expect(await refundedPaise(buyer.paymentId)).toBe(600_000);
  });

  it("an organiser's removal sends ₹0 more: ₹6,000 in all", async () => {
    const { host, cls, buyer } = await seatUnderWay();
    const key = adminKey(cls.classId, buyer.paymentId);
    await handSettled(buyer.paymentId, key, 600_000, key);

    const removed = await send(asHost(host), cls.classId, buyer.userId);

    expect(removed.status).toBe(200);
    expect(await seatStatus(cls.appointmentId, buyer.userId)).toBe("CANCELLED");
    expect(await refundedPaise(buyer.paymentId)).toBe(600_000);
  });
});

it("a hand refund that settled an unrelated obligation does not reduce the leave: ₹6,000, ₹7,000 in all", async () => {
  const { cls, buyer } = await seatUnderWay();
  await handSettled(
    buyer.paymentId,
    `case-recommendation:${randomUUID()}:pay:${buyer.paymentId}`,
    100_000,
  );
  const seat = {
    kind: "class" as const,
    eventId: cls.classId,
    userId: buyer.userId,
  };
  const shown = await shownSeatTerms(seat);
  expect(shown.expectedRefundPaise).toBe(600_000);

  expect(
    (await send(asLearner(buyer.userId), cls.classId, buyer.userId, shown))
      .status,
  ).toBe(200);

  expect(await refundedPaise(buyer.paymentId)).toBe(700_000);
});
