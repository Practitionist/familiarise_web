/**
 * A learner who left a class, was removed or was banned, and paid for a session later ruled not held, gets that
 * session's share back once its verdict is confirmed, by itself and once, and the expert's unsent pay for it is taken
 * back. Real Postgres: a ₹6,000 seat of four ₹1,500 sessions, the expert's ₹1,200 of each, session 1 held.
 */
import { describe, expect, it } from "vitest";
import "./harness-guard-mocks";
import "./harness-incident-walk";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { handleDisputeCreated } from "../../../app/api/webhooks/utils";
import { sessionRefundCharges } from "../../../lib/backoffice/session-refund-charges";
import { confirmClosedOutcomes } from "../../../lib/booking/session-outcome-sweep";
import { removeAttendeeForConduct } from "../../../lib/booking/conduct-removal";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import { HOUR_MS, seedHost } from "./harness";
import { banLearner, sweepOwed } from "./harness-ban";
import {
  expertRows,
  realRefundsEachTest,
  ruled,
  rulesHeld,
  soloClassWithSeat,
} from "./harness-class-pay";
import { seatClassBuyer } from "./harness-class-series";
import { refundedPaise } from "./harness-refunds";
import { removalLapses } from "./harness-release-doors";
import { leaveAsShown } from "./harness-seat-leave";
import { settledRoomWithStay } from "./harness-verdicts";

realRefundsEachTest();

const UNIT = 150_000;
const SHARE = 120_000;
type World = Awaited<ReturnType<typeof soloClassWithSeat>>;

const removedForConduct = (w: World) =>
  removeAttendeeForConduct({
    appointmentId: w.cls.appointmentId,
    targetUserId: w.seat.userId,
    actorUserId: w.host.userId,
    reason: "HARASSMENT",
    authorizeTx: async () => true,
    note: "Abusive messages in chat",
  });

/** The learner is gone after session 1, by each door. */
const GOES: Record<string, (w: World) => Promise<unknown>> = {
  left: (w) =>
    leaveAsShown({
      kind: "class",
      eventId: w.cls.classId,
      userId: w.seat.userId,
    }),
  "was banned": async (w) =>
    expect((await banLearner(w.seat.userId)).failures).toEqual([]),
  "was removed for conduct": async (w) => {
    await removedForConduct(w);
    expect(await removalLapses()).toEqual([]);
  },
};

async function classWithSessionOneHeld() {
  const w = await soloClassWithSeat(await seedHost(), 600_000);
  await rulesHeld(w.cls, 1);
  await releaseEarningsFromHold();
  return w;
}

/** Every refund the payment owes, sent, however often the job runs. */
async function total({ seat }: World) {
  await sweepOwed(seat.paymentId);
  await sweepOwed(seat.paymentId);
  return refundedPaise(seat.paymentId);
}

/** Session 1 is judged expert absent with the learner waiting, its report window still open; or closed by now. */
async function judgedAbsent(w: World, open: boolean) {
  const occurrenceId = w.cls.occurrenceIds[0];
  const at = new Date(Date.now() - (open ? 3 : 49) * HOUR_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: {
      completionStatus: "VOIDED",
      outcome: "HOST_ABSENT",
      outcomeAt: at,
      outcomeConfirmedAt: null,
      voidedAt: at,
    },
  });
  await settledRoomWithStay(occurrenceId, w.seat.userId, at);
}
const windowCloses = async (w: World) => {
  await prisma.appointmentOccurrence.update({
    where: { id: w.cls.occurrenceIds[0] },
    data: { outcomeAt: new Date(Date.now() - 49 * HOUR_MS) },
  });
  await confirmClosedOutcomes(new Date(), () => false);
};

/** Each share as the status it has, or had when a removal's hold froze it, and what it still owes. */
const pay = async (w: World) =>
  (await expertRows(w.seat.paymentId)).map((r) => [
    r.status === "HELD" ? r.preHoldStatus : r.status,
    Number(r.expertSharePaise) - Number(r.refundedSharePaise),
  ]);

describe.each(Object.keys(GOES))("a learner who %s", (how) => {
  it("gets session 1's ₹1,500 back once when it is ruled cut short, and the expert's ₹1,200 is taken back", async () => {
    const w = await classWithSessionOneHeld();
    await GOES[how](w);
    expect(await total(w)).toBe(3 * UNIT);
    await releaseEarningsFromHold();
    expect((await pay(w))[0]).toEqual(["READY", SHARE]);

    // The staff limit judges the ₹1,500 the ruling is about to send.
    expect(
      await sessionRefundCharges(prisma, w.cls.occurrenceIds[0], "CUT_SHORT"),
    ).toEqual([
      expect.objectContaining({ paymentId: w.seat.paymentId, newPaise: UNIT }),
    ]);
    await ruled(w.cls, 1, "CUT_SHORT");
    expect((await pay(w))[0]).toEqual(["PENDING", SHARE]);

    expect(await total(w)).toBe(4 * UNIT);
    await ruled(w.cls, 1, "PLATFORM_OUTAGE");
    expect(await total(w)).toBe(4 * UNIT);
    expect(await pay(w)).toEqual(
      Array.from({ length: 4 }, () => ["REFUNDED", 0]),
    );
  });

  it("gets nothing for an absence not yet confirmed, and its ₹1,500 once it is", async () => {
    const w = await classWithSessionOneHeld();
    // The learner's own leave waits for the verdict; the other doors do not.
    if (how === "left") {
      await GOES[how](w);
      await judgedAbsent(w, true);
    } else {
      await judgedAbsent(w, true);
      await GOES[how](w);
    }
    await confirmClosedOutcomes(new Date(), () => false);
    expect(await total(w)).toBe(3 * UNIT);

    await windowCloses(w);
    expect(await total(w)).toBe(4 * UNIT);
    await windowCloses(w);
    expect(await total(w)).toBe(4 * UNIT);
  });
});

it("an absence confirmed between a conduct removal and its lapse is refunded once: the lapse pays the other three", async () => {
  const w = await classWithSessionOneHeld();
  await judgedAbsent(w, true);
  await removedForConduct(w);
  await windowCloses(w);
  expect(await total(w)).toBe(UNIT);
  expect(await removalLapses()).toEqual([]);
  expect(await total(w)).toBe(4 * UNIT);
});

it("a ban and the confirmation of an absence at the same moment refund all four sessions, however they interleave", async () => {
  for (let round = 0; round < 6; round += 1) {
    const w = await classWithSessionOneHeld();
    await judgedAbsent(w, true);
    await prisma.appointmentOccurrence.update({
      where: { id: w.cls.occurrenceIds[0] },
      data: { outcomeAt: new Date(Date.now() - 49 * HOUR_MS) },
    });
    await Promise.all([
      GOES["was banned"](w),
      confirmClosedOutcomes(new Date(), () => false),
    ]);
    await confirmClosedOutcomes(new Date(), () => false);
    await sweepOwed(w.seat.paymentId);
    await confirmClosedOutcomes(new Date(), () => false);
    expect(await total(w)).toBe(4 * UNIT);
  }
}, 120_000);

it("a ban over an absence later ruled held refunds nothing for it, and the expert is paid", async () => {
  const w = await classWithSessionOneHeld();
  await judgedAbsent(w, true);
  await GOES["was banned"](w);
  await ruled(w.cls, 1, "HELD");
  expect(await total(w)).toBe(3 * UNIT);
  await releaseEarningsFromHold();
  expect((await pay(w)).filter(([status]) => status !== "REFUNDED")).toEqual([
    [expect.stringMatching(/^(PENDING|READY)$/), SHARE],
  ]);
});

describe("a learner whose payment dispute the bank decides, taking ₹1,500, over an absence not yet confirmed", () => {
  async function bankTakesOneSession() {
    const w = await classWithSessionOneHeld();
    await judgedAbsent(w, true);
    const chargeId = `pay_${randomUUID()}`;
    await prisma.payment.update({
      where: { id: w.seat.paymentId },
      data: { gatewayPaymentId: chargeId },
    });
    await handleDisputeCreated(
      `disp_${randomUUID()}`,
      chargeId,
      UNIT,
      "INR",
      "service_not_received",
      "lost",
      null,
      true,
      { amountDeductedPaise: UNIT },
    );
    expect(await total(w)).toBe(2 * UNIT);
    return w;
  }

  it("gets the ₹1,500 of that session once the absence is confirmed", async () => {
    const w = await bankTakesOneSession();
    await windowCloses(w);
    expect(await total(w)).toBe(3 * UNIT);
    await windowCloses(w);
    expect(await total(w)).toBe(3 * UNIT);
  });

  it("gets nothing more when the session is ruled held", async () => {
    const w = await bankTakesOneSession();
    await ruled(w.cls, 1, "HELD");
    expect(await total(w)).toBe(2 * UNIT);
  });
});

it("a learner who stays is not refunded by the ruling: their make-up window comes first", async () => {
  const w = await classWithSessionOneHeld();
  const stays = await seatClassBuyer(w.cls, { price: 600_000, sessions: 4 });
  await GOES.left(w);
  await ruled(w.cls, 1, "CUT_SHORT");
  expect(await total(w)).toBe(4 * UNIT);
  await sweepOwed(stays.paymentId);
  expect(await refundedPaise(stays.paymentId)).toBe(0);
});
