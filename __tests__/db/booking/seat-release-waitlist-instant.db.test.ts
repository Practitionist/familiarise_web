/**
 * A released seat tells the waitlist a seat opened, decided at the same
 * instant the release is priced at: the one read after the seat and payment
 * rows are held. Through the real participant DELETE on real Postgres, an
 * organiser removing an attendee from a one-seat webinar with one waiter:
 *  - a removal that waited on the seat row across the webinar's start tells
 *    no one, because the webinar is no longer on sale;
 *  - an ordinary removal stages exactly one notice;
 *  - a removal whose first attempt is aborted (the payment row changed while
 *    it waited) and retried stages one notice, at the retried attempt's
 *    instant, even when that instant falls in the next renotice bucket;
 *  - the buyer's own ways out of an unpaid seat (giving it up, cancelling its
 *    checkout) wait and decide the same way.
 */
import { afterEach, expect, it, vi } from "vitest";
import "./harness-seat-leave-route";
vi.mock("../../../lib/cron/run-counters", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/cron/run-counters")
  >("../../../lib/cron/run-counters");
  return { ...actual, noteRunCounter: vi.fn(actual.noteRunCounter) };
});
import { HOUR_MS } from "./harness";
import { refundOnRowsEachTest } from "./harness-refunds";
import {
  asHost,
  atClock,
  DAY_MS,
  seatOpenedNotices,
  seedWaiter,
  sendSeatDelete,
  waitOnRowAcross,
  waiterAfter,
} from "./harness-seat-leave-route";
import { seedHeldSeat, seedWebinar } from "./harness-seats";
import prisma from "../../../lib/prisma";
import { abandonBooking } from "../../../lib/booking/abandon";
import { cancelPendingCheckout } from "../../../lib/payments/operations/cancel-pending";
import { noteRunCounter } from "../../../lib/cron/run-counters";

refundOnRowsEachTest();

/** Transactions retried after a serialization failure so far. */
const serializationRetries = () =>
  vi
    .mocked(noteRunCounter)
    .mock.calls.filter(([c]) => c === "serializationRetry").length;

afterEach(() => vi.useRealTimers());

/** A paid one-seat webinar starting at `startsAt`, its attendee, and one learner waiting for the seat. */
async function fullWebinarWithWaiter(startsAt: Date) {
  const webinar = await seedWebinar({ capacity: 1, startsAt });
  const { buyer, payment } = await seedHeldSeat(webinar, {
    status: "SUCCEEDED",
    expiresAt: null,
  });
  const participant = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: webinar.appointmentId, userId: buyer.userId },
    select: { id: true },
  });
  const waiter = await seedWaiter(webinar.appointmentId, "WEBINAR");
  const remove = () =>
    sendSeatDelete(asHost(webinar.host), {
      kind: "webinar",
      eventId: webinar.webinarId,
      userId: buyer.userId,
    });
  return { webinar, paymentId: payment.id, participant, waiter, remove };
}

it("a removal that waited on the seat row across the start tells no one a seat opened", async () => {
  const startsAt = new Date(Date.now() + DAY_MS);
  atClock(startsAt.getTime() - 30_000);
  const { webinar, participant, waiter, remove } =
    await fullWebinarWithWaiter(startsAt);

  const answer = await waitOnRowAcross(
    { table: "AppointmentParticipant", id: participant.id },
    new Date(startsAt.getTime() + 30_000),
    remove,
  );

  expect(answer.status).toBe(200);
  expect(await seatOpenedNotices(webinar.appointmentId)).toBe(0);
  expect((await waiterAfter(waiter.id)).status).toBe("WAITING");
});

it.each([
  [
    "giving the seat up",
    (seat: { appointmentId: string; userId: string }) => abandonBooking(seat),
  ],
  [
    "cancelling its checkout",
    (seat: { userId: string; paymentId: string }) =>
      cancelPendingCheckout({ paymentId: seat.paymentId, userId: seat.userId }),
  ],
])(
  "%s after waiting on the seat row across the start tells no one a seat opened",
  async (_door, leave) => {
    const startsAt = new Date(Date.now() + DAY_MS);
    atClock(startsAt.getTime() - 30_000);
    const webinar = await seedWebinar({ capacity: 1, startsAt });
    const { buyer, payment } = await seedHeldSeat(webinar, {
      status: "PENDING",
      expiresAt: new Date(startsAt.getTime() + HOUR_MS),
    });
    const participant = await prisma.appointmentParticipant.findFirstOrThrow({
      where: { appointmentId: webinar.appointmentId, userId: buyer.userId },
      select: { id: true },
    });
    const waiter = await seedWaiter(webinar.appointmentId, "WEBINAR");

    const answer = await waitOnRowAcross(
      { table: "AppointmentParticipant", id: participant.id },
      new Date(startsAt.getTime() + 30_000),
      async () => {
        const body = await leave({
          appointmentId: webinar.appointmentId,
          userId: buyer.userId,
          paymentId: payment.id,
        });
        return { status: body.ok ? 200 : 409, body };
      },
    );

    expect(answer).toMatchObject({ status: 200 });
    expect(await seatOpenedNotices(webinar.appointmentId)).toBe(0);
    expect((await waiterAfter(waiter.id)).status).toBe("WAITING");
  },
);

it("an ordinary removal stages exactly one notice", async () => {
  const { webinar, waiter, remove } = await fullWebinarWithWaiter(
    new Date(Date.now() + DAY_MS),
  );

  expect((await remove()).status).toBe(200);
  expect(await seatOpenedNotices(webinar.appointmentId)).toBe(1);
  expect((await waiterAfter(waiter.id)).status).toBe("NOTIFIED");
});

it("a retried removal stages one notice, at the retried attempt's instant across a renotice bucket", async () => {
  const bucketMs = 12 * HOUR_MS;
  const boundary = Math.ceil((Date.now() + DAY_MS) / bucketMs) * bucketMs;
  atClock(boundary - 30_000);
  const { webinar, paymentId, waiter, remove } = await fullWebinarWithWaiter(
    new Date(boundary + 3 * DAY_MS),
  );
  const after = new Date(boundary + 30_000);
  const retriesBefore = serializationRetries();

  const answer = await waitOnRowAcross(
    { table: "Payment", id: paymentId },
    after,
    remove,
    true,
  );

  expect(answer.status).toBe(200);
  expect(serializationRetries() - retriesBefore).toBe(1);
  expect(await seatOpenedNotices(webinar.appointmentId)).toBe(1);
  expect(await waiterAfter(waiter.id)).toEqual({
    status: "NOTIFIED",
    notifiedAt: after,
  });
});
