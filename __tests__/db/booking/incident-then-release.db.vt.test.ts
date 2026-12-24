/**
 * A session an incident voided is paid once, whichever comes first, on real
 * Postgres through the real incident walk and the real doors: an ₹8,000 class
 * seat, eight ₹1,000 sessions, session 1 held, session 2 held then voided.
 * On a live class the void is repaid under the session's own key, which the
 * share already counts; on a cancelled class the incident pays the session
 * under its own key, and a share sized afterwards (a conduct removal that
 * lapses) leaves it out. Either way the learner ends with ₹7,000. The other
 * order, the share first and then the incident, is pinned in
 * incident-released-seat.db.test.ts.
 */
import { describe, expect, it } from "vitest";
import "./harness-cancel-route.vt";
import "./harness-incident-walk.vt";
import prisma from "../../../lib/prisma";
import { hostCancels } from "./harness-class-series.vt";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds.vt";
import { banLearner, sweepOwed } from "./harness-ban";
import {
  declareIncident,
  EIGHT_SESSIONS_TWO_HELD as CLASS,
  handRefundSettlingOwed,
  paidClassSeat,
  refundsUnder,
  removalLapses,
  removedForConductThenClassCancelled,
  sessionHeldDaysAgo,
} from "./harness-release-doors.vt";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { INCIDENT_REFUND_KEY_PREFIX } from "../../../lib/booking/incident-keys";
import {
  classSeriesLedgers,
  quoteWholeEventRefunds,
} from "../../../lib/payments/operations/event-refunds";

refundOnRowsEachTest();

/** Session 1 held ten days ago, session 2 held then voided, 3 to 8 ahead. */
const UNIT = CLASS.price / CLASS.sessions;

/** Declares an incident over the session that started at `startsAt` and walks it. */
const incidentOver = (startsAt: Date, declaredBy: string) =>
  declareIncident(
    new Date(startsAt.getTime() + 60_000),
    new Date(startsAt.getTime() + 2 * 60_000),
    declaredBy,
  );

/** A live class: the incident voids session 2 and, its make-up window past, the session's unit is refunded under its own key. */
async function liveSeatWithSession2Repaid() {
  const { host, cls, seat } = await paidClassSeat(CLASS);
  const s2 = cls.occurrenceIds[1];
  const startsAt = await sessionHeldDaysAgo(s2, 16);
  await incidentOver(startsAt, host.userId);
  // Hand-set: the void happened the day after the session, so its make-up window has passed.
  await prisma.appointmentOccurrence.update({
    where: { id: s2 },
    data: { voidedAt: new Date(startsAt.getTime() + 86_400_000) },
  });
  await settleCancelledSessionForOne(s2);
  await sweepOwed(seat.paymentId);
  expect(await refundsUnder(seat.paymentId, "occ:")).toEqual([UNIT]);
  expect(await refundedPaise(seat.paymentId)).toBe(UNIT);
  return { host, cls, seat };
}

describe("on a live class the voided session is repaid under its own key, which the share counts", () => {
  it("the host's series cancel before session 3: ₹6,000 more, ₹7,000 in all, and the preview says ₹6,000", async () => {
    const { host, cls, seat } = await liveSeatWithSession2Repaid();

    const quote = await quoteWholeEventRefunds(
      "class",
      cls.classId,
      await classSeriesLedgers(cls.classId),
    );
    expect(quote.owedPaise).toBe(6 * UNIT);
    expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);

    expect(await refundedPaise(seat.paymentId)).toBe(7 * UNIT);
  }, 60_000);

  it("a ban of the learner before session 3: ₹6,000 more, ₹7,000 in all", async () => {
    const { seat } = await liveSeatWithSession2Repaid();

    expect((await banLearner(seat.userId)).failures).toEqual([]);
    await sweepOwed(seat.paymentId);
    await sweepOwed(seat.paymentId);

    expect(await refundedPaise(seat.paymentId)).toBe(7 * UNIT);
  }, 60_000);
});

describe("on a cancelled class the incident pays the session under its own key, and a share sized afterwards leaves it out", () => {
  /** Removed for conduct after session 2 was held, the class cancelled, then an incident voids session 2. */
  async function removedThenSession2Voided() {
    const { host, cls, seat } = await paidClassSeat(CLASS);
    const startsAt = await sessionHeldDaysAgo(cls.occurrenceIds[1], 1);
    await removedForConductThenClassCancelled(host, cls, seat);
    await incidentOver(startsAt, host.userId);
    return { seat };
  }

  it("removed for conduct after session 2, the class cancelled, session 2 voided and refunded ₹1,000 by the incident, then the removal lapses: ₹6,000 more, ₹7,000 in all", async () => {
    const { seat } = await removedThenSession2Voided();
    await sweepOwed(seat.paymentId);
    expect(
      await refundsUnder(seat.paymentId, INCIDENT_REFUND_KEY_PREFIX),
    ).toEqual([UNIT]);

    expect(await removalLapses()).toEqual([]);
    await sweepOwed(seat.paymentId);

    expect(await refundedPaise(seat.paymentId)).toBe(7 * UNIT);
  }, 60_000);

  it("the same, with the incident's ₹1,000 owed refund settled by an operator by hand, then the removal lapses: ₹6,000 more, ₹7,000 in all", async () => {
    const { seat } = await removedThenSession2Voided();
    const settled = await handRefundSettlingOwed(seat.paymentId, UNIT);
    expect(settled?.key.startsWith(INCIDENT_REFUND_KEY_PREFIX)).toBe(true);

    expect(await removalLapses()).toEqual([]);
    await sweepOwed(seat.paymentId);

    expect(await refundedPaise(seat.paymentId)).toBe(7 * UNIT);
  }, 60_000);
});
