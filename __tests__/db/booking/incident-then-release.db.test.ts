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
import "./harness-cancel-route";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "./harness";
import {
  hostCancels,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { banLearner, sweepOwed } from "./harness-ban";

jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/stream-client", () => ({
  ...jest.requireActual("../../../lib/stream-client"),
  isStreamConfigured: () => false,
}));
jest.mock("../../../lib/stream/event-channel-service", () => ({
  ...jest.requireActual("../../../lib/stream/event-channel-service"),
  removeUsersFromEventChannel: jest.fn(async () => ({ failedUserIds: [] })),
}));

import { enumerateIncident } from "../../../lib/booking/platform-incidents";
import { settleOwedByHand } from "../../../lib/payments/operations/refund-owed";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "../../../lib/payments/refundable-balance";
import { removeAttendeeForConduct } from "../../../lib/booking/conduct-removal";
import { sweepConductRemovalDeadlines } from "../../../lib/support/conduct-removal-case";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { INCIDENT_REFUND_KEY_PREFIX } from "../../../lib/booking/incident-keys";
import {
  classSeriesLedgers,
  quoteWholeEventRefunds,
} from "../../../lib/payments/operations/event-refunds";

refundOnRowsEachTest();

/** Session 1 held ten days ago, session 2 held yesterday, 3 to 8 ahead. */
const CLASS = { price: 800_000, sessions: 8, delivered: 2 };
const UNIT = CLASS.price / CLASS.sessions;

/** Session 2 a few minutes long in a random early-hours window `daysAgo` back, so no other suite's incident overlaps it; held. */
async function heldDaysAgo(occurrenceId: string, daysAgo: number) {
  const startsAt = new Date(Date.now() - daysAgo * 86_400_000);
  startsAt.setUTCHours(
    3,
    Math.floor(Math.random() * 55),
    Math.floor(Math.random() * 60),
  );
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: {
      startsAt,
      endsAt: new Date(startsAt.getTime() + 3 * 60_000),
      completionStatus: "COMPLETED",
    },
  });
  return startsAt;
}

/** Declares an incident over session 2 and walks it as a run two hours later would. */
async function incidentOver(startsAt: Date, declaredBy: string) {
  const incident = await prisma.platformIncident.create({
    data: {
      startsAt: new Date(startsAt.getTime() + 60_000),
      endsAt: new Date(startsAt.getTime() + 2 * 60_000),
      reason: `db tier ${randomUUID()}`,
      declaredByUserId: declaredBy,
    },
  });
  const failures: unknown[] = [];
  expect(
    await enumerateIncident(
      incident,
      {
        limit: 10,
        pastDeadline: () => false,
        now: new Date(Date.now() + 2 * HOUR_MS),
      },
      {
        voided: 0,
        remediesCreated: 0,
        failed: (_id, error) => failures.push(error),
      },
    ),
  ).toBe(true);
  expect(failures).toEqual([]);
}

const refundsOn = async (paymentId: string, prefix: string) =>
  (
    await prisma.refund.findMany({
      where: { paymentId, dedupeKey: { startsWith: prefix } },
      select: { amountPaise: true },
    })
  ).map((r) => Number(r.amountPaise));

/** A live class: the incident voids session 2 and, its make-up window past, the session's unit is refunded under its own key. */
async function liveSeatWithSession2Repaid() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, CLASS);
  const seat = await seatClassBuyer(cls, CLASS);
  const s2 = cls.occurrenceIds[1];
  const startsAt = await heldDaysAgo(s2, 16);
  await incidentOver(startsAt, host.userId);
  // Hand-set: the void happened the day after the session, so its make-up window has passed.
  await prisma.appointmentOccurrence.update({
    where: { id: s2 },
    data: { voidedAt: new Date(startsAt.getTime() + 86_400_000) },
  });
  await settleCancelledSessionForOne(s2);
  await sweepOwed(seat.paymentId);
  expect(await refundsOn(seat.paymentId, "occ:")).toEqual([UNIT]);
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
  it("removed for conduct after session 2, the class cancelled, session 2 voided and refunded ₹1,000 by the incident, then the removal lapses: ₹6,000 more, ₹7,000 in all", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, CLASS);
    const seat = await seatClassBuyer(cls, CLASS);
    const startsAt = await heldDaysAgo(cls.occurrenceIds[1], 1);

    await removeAttendeeForConduct({
      appointmentId: cls.appointmentId,
      targetUserId: seat.userId,
      actorUserId: host.userId,
      reason: "HARASSMENT",
      authorizeTx: async () => true,
      note: "Abusive messages in chat",
    });
    expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);
    await incidentOver(startsAt, host.userId);
    await sweepOwed(seat.paymentId);
    expect(await refundsOn(seat.paymentId, INCIDENT_REFUND_KEY_PREFIX)).toEqual(
      [UNIT],
    );

    const errors: string[] = [];
    await sweepConductRemovalDeadlines({
      limit: 50,
      now: new Date(Date.now() + 73 * HOUR_MS),
      errors,
    });
    expect(errors).toEqual([]);
    await sweepOwed(seat.paymentId);

    expect(await refundedPaise(seat.paymentId)).toBe(7 * UNIT);
  }, 60_000);

  it("the same, with the incident's ₹1,000 owed refund settled by an operator by hand, then the removal lapses: ₹6,000 more, ₹7,000 in all", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, CLASS);
    const seat = await seatClassBuyer(cls, CLASS);
    const startsAt = await heldDaysAgo(cls.occurrenceIds[1], 1);

    await removeAttendeeForConduct({
      appointmentId: cls.appointmentId,
      targetUserId: seat.userId,
      actorUserId: host.userId,
      reason: "HARASSMENT",
      authorizeTx: async () => true,
      note: "Abusive messages in chat",
    });
    expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);
    await incidentOver(startsAt, host.userId);
    const settled = await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findUniqueOrThrow({
        where: { id: seat.paymentId },
        select: { amount: true, ...REFUNDABLE_BALANCE_SELECT },
      });
      const owed = await settleOwedByHand(tx, seat.paymentId, {
        kind: "amount",
        handPaise: UNIT,
        refundableBeforePaise: refundableBalancePaise(
          Number(payment.amount),
          payment,
        ),
      });
      await tx.refund.create({
        data: {
          paymentId: seat.paymentId,
          amountPaise: BigInt(UNIT),
          status: "SUCCEEDED",
          cascadedAt: new Date(),
          refundId: `rfnd_hand_${randomUUID()}`,
          dedupeKey: `admin-refund:ops:${seat.paymentId}:${randomUUID()}`,
          paymentGateway: "RAZORPAY",
          metadata: owed ? { settledOwed: owed } : {},
        },
      });
      return owed;
    });
    expect(settled?.key.startsWith(INCIDENT_REFUND_KEY_PREFIX)).toBe(true);

    const errors: string[] = [];
    await sweepConductRemovalDeadlines({
      limit: 50,
      now: new Date(Date.now() + 73 * HOUR_MS),
      errors,
    });
    expect(errors).toEqual([]);
    await sweepOwed(seat.paymentId);

    expect(await refundedPaise(seat.paymentId)).toBe(7 * UNIT);
  }, 60_000);
});
