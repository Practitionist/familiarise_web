/**
 * A learner may book a 1:1 over a class or webinar seat they hold, but only
 * once they have confirmed it: the server asks, whatever the page showed.
 */
import { expect, it } from "vitest";
import "../booking-algorithm/setup";

import { assertLearnerHasNoOverlappingSession } from "../../lib/payments/checkout/occupancy-validate";
import type { Tx } from "../../lib/prisma";
import {
  COHOST,
  eventAppointment,
  HOST,
  occupancyDb,
  SESSION,
} from "../fixtures/draft-hold-world";
import type { Row } from "../fixtures/mem-db";

const LEARNER = "buyer";
const BUSY = "You already have a session booked during this time.";

const seatIn = (kind: "class" | "webinar", status = "CONFIRMED"): Row => {
  const row = eventAppointment({
    id: `seat-${kind}`,
    kind,
    status: "SCHEDULED",
    cohostProfileIds: [COHOST.profileId],
  });
  (row.participants as Row[]).push({
    userId: LEARNER,
    role: "LEARNER",
    status,
    payment: null,
  });
  return row;
};
/** The learner's own 1:1 at the same hour. */
const oneToOne = (): Row => ({
  ...seatIn("class"),
  id: "one-to-one",
  class: null,
  classId: null,
  consultation: { id: "c-1", status: "APPROVED" },
});

const ask = (
  held: Row[],
  seatClash?: { accepted: boolean },
  userId: string = LEARNER,
) =>
  assertLearnerHasNoOverlappingSession(
    occupancyDb(held) as unknown as Tx,
    { userId, windows: [SESSION], selfHoldAppointmentIds: [] },
    seatClash,
  );

it.each(["class", "webinar"] as const)(
  "a held %s seat: asks first, then lets the 1:1 through once confirmed",
  async (kind) => {
    await expect(
      ask([seatIn(kind)], { accepted: false }),
    ).rejects.toMatchObject({
      code: "SEAT_CLASH_UNCONFIRMED",
      httpStatus: 409,
    });
    await expect(
      ask([seatIn(kind)], { accepted: true }),
    ).resolves.toBeUndefined();
  },
);

it("a door that sells seats keeps refusing, confirmed or not asked", async () => {
  await expect(ask([seatIn("class")])).rejects.toThrow(BUSY);
});

it.each([
  ["their own 1:1", [oneToOne()], LEARNER],
  ["a 1:1 beside a seat", [seatIn("webinar"), oneToOne()], LEARNER],
  ["a seat they have not paid for yet", [seatIn("class", "HELD")], LEARNER],
  ["a session they host", [seatIn("class")], HOST.userId],
  ["a session they co-host", [seatIn("class")], COHOST.userId],
])("a confirmation never covers %s", async (_what, held, userId) => {
  await expect(ask(held, { accepted: true }, userId)).rejects.toThrow(BUSY);
});
