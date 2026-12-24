/**
 * A seat's sold class session is refunded at most once, whichever occurrence carried its number, on real
 * Postgres through the real skip, sweep and operator doors: the ₹8,000 class of 8 sessions, session 2
 * cancelled by the host and owed its make-up, and Ada's ₹7,000 seat sold sessions 2 to 8 (₹1,000 each).
 */
import { expect, it, vi, type Mock } from "vitest";
import "./harness-cancel-route.vt";
import "./harness-incident-walk.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { futureAt } from "./harness";
import {
  refundedPaise,
  refundOnRows,
  refundOnRowsEachTest,
} from "./harness-refunds.vt";
import {
  declareIncident,
  sessionHeldDaysAgo,
} from "./harness-release-doors.vt";
import {
  ADA_SOLD,
  BEN_SOLD,
  classWithSession2Owed,
  daysAgo,
  paidSeat,
  UNIT,
  type Cls,
} from "./harness-sold-seats.vt";

vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).cronLockPassThroughMock(),
);
vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).orderGatewayMock(),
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
import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";
import { findDedupedRefund } from "../../../lib/payments/operations/refund";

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

it("session 2's refund is answered PENDING and later fails at the bank, after the make-up's lapse stepped aside: a person is told once", async () => {
  const cls = await classWithSession2Owed();
  const ada = await paidSeat(cls, 7 * UNIT, ADA_SOLD);
  const makeUp = await makeUpOf(cls, cls.session2, 2);
  await hostCancels(cls, makeUp.id);
  // The gateway takes session 2's refund but has not settled it.
  const door =
    (await import("../../../lib/payments/operations/booking-refund")) as unknown as {
      refundBookingPayment: Mock;
    };
  door.refundBookingPayment.mockImplementationOnce(
    async (args: {
      paymentId: string;
      amountPaise: number;
      dedupeKey: string;
    }) => {
      const row = await prisma.refund.create({
        data: {
          paymentId: args.paymentId,
          amountPaise: BigInt(args.amountPaise),
          status: "PENDING",
          refundId: `rfnd_pending_${randomUUID()}`,
          dedupeKey: args.dedupeKey,
          paymentGateway: "RAZORPAY",
        },
      });
      return {
        refundId: row.id,
        amountRefundedPaise: args.amountPaise,
        rail: "GATEWAY" as const,
        status: "PENDING" as const,
      };
    },
  );
  expect((await lapse(cls.session2)).stamped).toBe(1);
  expect((await lapse(makeUp.id)).stamped).toBe(1);
  const pending = await prisma.refund.findFirstOrThrow({
    where: { paymentId: ada.paymentId },
    select: { id: true, refundId: true },
  });
  const order = await prisma.payment.findUniqueOrThrow({
    where: { id: ada.paymentId },
    select: { paymentIntent: true },
  });

  for (let i = 0; i < 2; i += 1) {
    await handleRefundCreated(
      pending.refundId,
      order.paymentIntent,
      UNIT,
      "INR",
      "failed",
    );
  }

  expect(await refundedPaise(ada.paymentId)).toBe(0);
  const items = await prisma.systemEvent.findMany({
    where: { correlationId: `session-refund-failed:${pending.id}` },
    select: { message: true, context: true },
  });
  const key = occurrenceRefundKey(cls.session2, ada.paymentId);
  expect(items).toEqual([
    {
      message: `A ₹1,000.00 refund for one class or plan session failed at the bank after it was sent, and it is not retried automatically. Refund it by hand from the session's refund door. Refund key: ${key}`,
      context: expect.objectContaining({
        paymentId: ada.paymentId,
        occurrenceId: cls.session2,
        unitPaise: UNIT,
      }),
    },
  ]);
  expect(
    await prisma.refund.count({ where: { paymentId: ada.paymentId } }),
  ).toBe(1);

  // Listed once on the Refunds needs-a-person list, beside an unrelated held paid seat.
  const heldSeat = await paidSeat(cls, 6 * UNIT, BEN_SOLD);
  await prisma.systemEvent.create({
    data: {
      category: "BOOKING",
      severity: "WARN",
      message: "A paid seat was still held when session 3 settled",
      context: {
        paymentId: heldSeat.paymentId,
        occurrenceId: cls.occurrenceIds[2],
        unitPaise: UNIT,
      },
      correlationId: `held-paid-seat:${cls.occurrenceIds[2]}:${heldSeat.paymentId}`,
    },
  });
  const listed = async (paymentId: string) =>
    (await readRefundNeedsHuman()).filter((i) => i.paymentId === paymentId);
  expect(await listed(ada.paymentId)).toEqual([
    expect.objectContaining({
      kind: "held-paid-seat",
      message: items[0].message,
      occurrenceId: cls.session2,
      unitPaise: UNIT,
    }),
  ]);
  expect(await listed(heldSeat.paymentId)).toHaveLength(1);

  // The operator's hand refund from the session's door retries the same key, and the item leaves the list.
  await assertSessionRefundable({
    paymentId: ada.paymentId,
    occurrenceId: cls.session2,
    dedupeKey: key,
    amountPaise: UNIT,
  });
  expect(
    await findDedupedRefund(key, {
      paymentId: ada.paymentId,
      amountPaise: UNIT,
    }),
  ).toBeNull();
  await refundOnRows({
    paymentId: ada.paymentId,
    amountPaise: UNIT,
    dedupeKey: key,
  });

  expect(await refundedPaise(ada.paymentId)).toBe(UNIT);
  expect(await listed(ada.paymentId)).toEqual([]);
  expect(await listed(heldSeat.paymentId)).toHaveLength(1);
});

it("an operator's general hand refund recorded as paying session 2's owed refund keeps session 2 refunded at the session's own door and at its skip", async () => {
  const cls = await classWithSession2Owed();
  const ada = await paidSeat(cls, 7 * UNIT, ADA_SOLD);
  await makeUpOf(cls, cls.session2, 2);
  const key = occurrenceRefundKey(cls.session2, ada.paymentId);
  // Hand-set: the sweep's owed ₹1,000 for session 2 was paid by a general hand refund that recorded it, and its marker cleared.
  await prisma.refund.create({
    data: {
      paymentId: ada.paymentId,
      amountPaise: BigInt(UNIT),
      status: "SUCCEEDED",
      refundId: `rfnd_hand_${randomUUID()}`,
      dedupeKey: `admin-refund:ops:${ada.paymentId}:${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      metadata: {
        settledOwed: {
          key,
          reason: "database tier",
          owedPaise: UNIT,
          settledPaise: UNIT,
          stillOwedPaise: 0,
          note: "The owed ₹1,000.00 is fully settled.",
        },
      },
    },
  });

  await expect(
    assertSessionRefundable({
      paymentId: ada.paymentId,
      occurrenceId: cls.session2,
      dedupeKey: key,
      amountPaise: UNIT,
    }),
  ).rejects.toMatchObject({ code: "SESSION_ALREADY_REFUNDED" });
  await expect(skip(cls, ada.userId, cls.session2)).rejects.toMatchObject({
    code: "MAKEUP_NOT_SKIPPABLE",
  });
  expect(await refundedPaise(ada.paymentId)).toBe(UNIT);
});
