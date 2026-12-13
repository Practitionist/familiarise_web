/**
 * A seat's sold class session is refunded at most once, whichever occurrence carried its number, on real
 * Postgres through the real skip, sweep and operator doors: the ₹8,000 class of 8 sessions, session 2
 * cancelled by the host and owed its make-up, and Ada's ₹7,000 seat sold sessions 2 to 8 (₹1,000 each).
 */
import "./harness-cancel-route";
import "./harness-incident-walk";
import prisma from "../../../lib/prisma";
import { futureAt } from "./harness";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { declareIncident, sessionHeldDaysAgo } from "./harness-release-doors";
import {
  ADA_SOLD,
  classWithSession2Owed,
  daysAgo,
  paidSeat,
  UNIT,
  type Cls,
} from "./harness-sold-seats";

jest.mock("../../../lib/cron/with-cron-lock", () =>
  jest.requireActual("./harness-edges").cronLockPassThroughMock(),
);

import {
  cancelClassSession,
  occurrenceRefundKey,
  readHostedClass,
  scheduleClassMakeUp,
  skipClassMakeUp,
} from "../../../lib/booking/class-sessions";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { assertSessionRefundable } from "../../../lib/backoffice/refund-doors";

refundOnRowsEachTest();

const hostedOf = async (cls: Cls) => {
  const hosted = await readHostedClass(cls.appointmentId);
  if (!hosted.found) throw new Error("class not found");
  return hosted;
};

/** The host places a make-up of `sourceId` `days` ahead; answers its row. */
async function makeUpOf(cls: Cls, sourceId: string, days: number) {
  await scheduleClassMakeUp(await hostedOf(cls), sourceId, futureAt(days, 9));
  return prisma.appointmentOccurrence.findFirstOrThrow({
    where: {
      appointmentId: cls.appointmentId,
      ordinal: 2,
      completionStatus: "SCHEDULED",
    },
    select: { id: true },
  });
}

const hostCancels = async (cls: Cls, occurrenceId: string) =>
  cancelClassSession(await hostedOf(cls), occurrenceId, cls.host.userId);

/** Ada skips the make-up of `sourceId`. */
const skip = (cls: Cls, userId: string, sourceId: string) =>
  skipClassMakeUp({
    appointmentId: cls.appointmentId,
    sourceOccurrenceId: sourceId,
    userId,
  });

/** Ages the host's cancel of `occurrenceId` past its make-up window and runs the sweep for it. */
async function lapse(occurrenceId: string) {
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { hostCancelledAt: daysAgo(15) },
  });
  return settleCancelledSessionForOne(occurrenceId);
}

it("Ada skips session 2's make-up for ₹1,000, the host then cancels the make-up, and nothing more is refunded for session 2", async () => {
  const cls = await classWithSession2Owed();
  const ada = await paidSeat(cls, 7 * UNIT, ADA_SOLD);
  const makeUp = await makeUpOf(cls, cls.session2, 2);
  expect(await skip(cls, ada.userId, cls.session2)).toMatchObject({
    amountRefundedPaise: UNIT,
  });

  await hostCancels(cls, makeUp.id);
  await lapse(makeUp.id);
  await lapse(cls.session2);

  expect(await refundedPaise(ada.paymentId)).toBe(UNIT);
  await expect(
    assertSessionRefundable({
      paymentId: ada.paymentId,
      occurrenceId: makeUp.id,
      dedupeKey: occurrenceRefundKey(makeUp.id, ada.paymentId),
      amountPaise: UNIT,
    }),
  ).rejects.toMatchObject({ code: "SESSION_ALREADY_REFUNDED" });
});

it("a make-up of a make-up: Ada skips the second make-up for ₹1,000, and the sweep of every cancelled occurrence of session 2 refunds nothing more", async () => {
  const cls = await classWithSession2Owed();
  const ada = await paidSeat(cls, 7 * UNIT, ADA_SOLD);
  const first = await makeUpOf(cls, cls.session2, 2);
  await hostCancels(cls, first.id);
  const second = await makeUpOf(cls, first.id, 3);
  expect(await skip(cls, ada.userId, first.id)).toMatchObject({
    amountRefundedPaise: UNIT,
  });

  await hostCancels(cls, second.id);
  for (const id of [cls.session2, first.id, second.id]) await lapse(id);

  expect(await refundedPaise(ada.paymentId)).toBe(UNIT);
});

it("the sweep refunds session 2 first; a skip of a later make-up of session 2 is then refused and refunds nothing", async () => {
  const cls = await classWithSession2Owed();
  const ada = await paidSeat(cls, 7 * UNIT, ADA_SOLD);
  const first = await makeUpOf(cls, cls.session2, 2);
  await hostCancels(cls, first.id);
  expect((await lapse(cls.session2)).stamped).toBe(1);
  expect(await refundedPaise(ada.paymentId)).toBe(UNIT);
  await makeUpOf(cls, first.id, 3);

  await expect(skip(cls, ada.userId, first.id)).rejects.toMatchObject({
    code: "MAKEUP_NOT_SKIPPABLE",
    message: "This session can no longer be refunded.",
  });

  expect(await refundedPaise(ada.paymentId)).toBe(UNIT);
});

it("an incident over session 2's make-up after the class was cancelled pays Ada nothing more when she was refunded session 2 by its skip", async () => {
  const cls = await classWithSession2Owed();
  const ada = await paidSeat(cls, 7 * UNIT, ADA_SOLD);
  const makeUp = await makeUpOf(cls, cls.session2, 2);
  await skip(cls, ada.userId, cls.session2);
  // Hand-set: the make-up ran five days ago without Ada, then the host cancelled the class.
  const startsAt = await sessionHeldDaysAgo(makeUp.id, 5);
  await prisma.class.update({
    where: { id: cls.classId },
    data: { status: "CANCELLED" },
  });

  await declareIncident(
    new Date(startsAt.getTime() + 60_000),
    new Date(startsAt.getTime() + 2 * 60_000),
    cls.host.userId,
  );

  const marker = await prisma.payment.findUniqueOrThrow({
    where: { id: ada.paymentId },
    select: { refundOwedKey: true },
  });
  expect(marker.refundOwedKey).toBeNull();
  expect(await refundedPaise(ada.paymentId)).toBe(UNIT);
});
