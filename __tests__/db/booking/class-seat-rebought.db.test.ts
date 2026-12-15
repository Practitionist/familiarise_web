/**
 * A class seat bought again after its first hold lapsed is dated from the hold that was paid, on real Postgres:
 * a session that started before that hold is not the seat's to report on or to be refunded for. A seat held
 * before the start and paid inside its hold after it is the control.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";
import { seedBuyer } from "./harness-host";
import { classCheckoutInput, seedLateJoinClass } from "./harness-class-series";
import { refundOnRowsEachTest } from "./harness-refunds";

jest.mock("../../../lib/payments/index", () =>
  jest.requireActual("./harness-edges").orderGatewayMock(),
);
jest.mock("../../../lib/payments/webhooks/ensure-channels", () =>
  jest.requireActual("./harness-edges").channelsEnsuredMock(),
);
// The sweep reads the order at the gateway before it expires a hold: this one holds no money.
jest.mock("../../../lib/payments/core/razorpay", () => ({
  ...jest.requireActual("../../../lib/payments/core/razorpay"),
  cancelRazorpayOrder: jest.fn(async () => "no_live_payment"),
}));
jest.mock("../../../lib/compliance/dpdp", () =>
  jest.requireActual("./harness-edges").consentGrantedMock(),
);
jest.mock("../../../lib/cron/with-cron-lock", () =>
  jest.requireActual("./harness-edges").cronLockPassThroughMock(),
);
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);

import { handleCheckout } from "../../../lib/payments/checkout";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import { cleanupAbandonedPayments } from "../../../scripts/payments/cleanup-abandoned-payments";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { buildSupportContext } from "../../../lib/support/context";
import {
  classSeriesLedgers,
  releasedSeatOwedTx,
  stampWholeEventRefundsOwed,
} from "../../../lib/payments/operations/event-refunds";

refundOnRowsEachTest();

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const PRICE = 100_000;
/** Every hand-set time is measured back from one anchor taken when the case starts. */
let anchor = 0;
const ago = (minutes: number) => new Date(anchor - minutes * MIN);

const seedTwoSessionClass = async () =>
  seedLateJoinClass(await seedHost(), PRICE);

type Cls = Awaited<ReturnType<typeof seedTwoSessionClass>>;

const checkout = (cls: Cls, userId: string) =>
  handleCheckout(classCheckoutInput(cls, `rebought-${randomUUID()}`), userId);

const orderOf = (cls: Cls, userId: string) =>
  prisma.payment.findFirstOrThrow({
    where: { userId, appointmentId: cls.appointmentId },
  });

const capture = async (cls: Cls, userId: string, capturedAt: Date) => {
  const order = await orderOf(cls, userId);
  await handlePaymentSuccess(
    order.paymentIntent,
    {
      appointmentId: "pending",
      appointmentType: "CLASS",
      userId,
      planId: cls.classPlanId,
      eventId: cls.classId,
    },
    Number(order.amountPaise),
    undefined,
    { captureTime: { kind: "signed_event", at: capturedAt } },
  );
};

/** The checkout's own rows for one buyer, moved to when that hold was taken. */
async function heldAt(
  cls: Cls,
  userId: string,
  at: { heldAt: Date; expiresAt: Date },
) {
  const order = await orderOf(cls, userId);
  await prisma.payment.update({
    where: { id: order.id },
    data: { createdAt: at.heldAt, expiresAt: at.expiresAt },
  });
  await prisma.appointmentParticipant.updateMany({
    where: { appointmentId: cls.appointmentId, userId },
    data: { createdAt: at.heldAt, holdStartedAt: at.heldAt },
  });
}

/**
 * A ₹1,000 two-session class: the lapsed buyer held at 09:30 and lapsed, session 1 ran 10:00 to 10:15, and at
 * 10:20 the lapsed buyer bought session 2 again for ₹500 and paid; the control held at 09:55 and paid at 10:02.
 */
async function rebuyAfterSession1() {
  anchor = Date.now();
  const cls = await seedTwoSessionClass();
  const [first] = cls.occurrenceIds;
  const lapsed = await seedBuyer();
  const control = await seedBuyer();

  // Both hold a ₹1,000 seat through the real checkout while the class is ahead.
  await checkout(cls, lapsed.userId);
  await checkout(cls, control.userId);
  // Hand-set: the holds were taken at 09:30 and 09:55, and session 1 ran 10:00 to 10:15.
  await heldAt(cls, lapsed.userId, { heldAt: ago(50), expiresAt: ago(35) });
  await heldAt(cls, control.userId, { heldAt: ago(25), expiresAt: ago(10) });
  const session1 = await prisma.appointmentOccurrence.update({
    where: { id: first },
    data: { startsAt: ago(20), endsAt: ago(5) },
  });
  // The control paid at 10:02, inside its hold.
  await capture(cls, control.userId, ago(18));
  // The lapsed buyer's unpaid hold is swept.
  await cleanupAbandonedPayments();
  expect((await orderOf(cls, lapsed.userId)).paymentStatus).toBe("EXPIRED");

  // 10:20: the lapsed buyer buys again, for session 2 only, and pays.
  await checkout(cls, lapsed.userId);
  const rebought = await orderOf(cls, lapsed.userId);
  expect(Number(rebought.amountPaise)).toBe(PRICE / 2);
  await capture(cls, lapsed.userId, new Date());
  return { cls, first, session1, lapsed, control };
}

it("a seat bought again after session 1 started is no party to it and is refunded nothing for it; a seat held before it is", async () => {
  const { cls, first, session1, lapsed, control } = await rebuyAfterSession1();
  const seatOf = (userId: string) =>
    prisma.appointmentParticipant.findFirstOrThrow({
      where: { appointmentId: cls.appointmentId, userId },
      select: { status: true, createdAt: true, holdStartedAt: true },
    });
  const lapsedSeat = await seatOf(lapsed.userId);
  expect(lapsedSeat.status).toBe("CONFIRMED");
  // The first attempt's row time is kept; the paid hold began after session 1 started.
  expect(lapsedSeat.createdAt.getTime()).toBeLessThan(
    session1.startsAt.getTime(),
  );
  expect(lapsedSeat.holdStartedAt!.getTime()).toBeGreaterThan(
    session1.startsAt.getTime(),
  );

  const offered = async (userId: string) =>
    (
      await buildSupportContext(
        "db-tier",
        cls.appointmentId,
        userId,
        "NO_SHOW",
        first,
      )
    )?.reportOccurrenceId;
  expect(await offered(lapsed.userId)).toBeNull();
  expect(await offered(control.userId)).toBe(first);

  // Session 1 is voided by an outage. Hand-set: the void is dated 15 days back so it is in the refund cohort.
  await prisma.appointmentOccurrence.update({
    where: { id: first },
    data: {
      completionStatus: "VOIDED",
      outcome: "PLATFORM_OUTAGE",
      outcomeAt: ago((15 * DAY) / MIN),
      voidedAt: ago((15 * DAY) / MIN),
    },
  });
  expect((await settleCancelledSessionForOne(first)).scanned).toBe(1);

  const refundedFor = async (userId: string) =>
    (
      await prisma.refund.findMany({
        where: { payment: { userId, appointmentId: cls.appointmentId } },
        select: { dedupeKey: true, amountPaise: true },
      })
    ).map((r) => [r.dedupeKey?.split(":pay:")[0], Number(r.amountPaise)]);
  expect(await refundedFor(lapsed.userId)).toEqual([]);
  expect(await refundedFor(control.userId)).toEqual([
    [`occ:${first}`, PRICE / 2],
  ]);
});

/** Carries a rolled-back transaction's answer out of it. */
class ProbeAnswer {
  constructor(readonly value: unknown) {}
}

it("a series cancel and a release owe the re-bought seat the session it paid for, not the one before its paid hold", async () => {
  const { cls, first, lapsed } = await rebuyAfterSession1();
  await prisma.appointmentOccurrence.update({
    where: { id: first },
    data: { completionStatus: "COMPLETED" },
  });
  const rebought = await orderOf(cls, lapsed.userId);

  // A release sizes it the same way; the probe rolls back, so the series cancel below releases the seat once.
  const owed = await prisma
    .$transaction(async (tx) => {
      throw new ProbeAnswer(
        await releasedSeatOwedTx(tx, {
          appointmentId: cls.appointmentId,
          userId: lapsed.userId,
          payment: { ...rebought, refunds: [], disputes: [] },
          releasedAt: new Date(),
          cause: "database tier",
          key: `seat-leave:database-tier:pay:${rebought.id}`,
        }),
      );
    })
    .catch((answer: unknown) => {
      if (answer instanceof ProbeAnswer) return answer.value;
      throw answer;
    });
  expect(owed).toEqual({ amountPaise: PRICE / 2 });

  // The series cancel's own stamp sizes the re-bought seat from the hold it paid.
  const plans = await prisma.$transaction(async (tx) =>
    stampWholeEventRefundsOwed(tx, {
      kind: "class",
      eventId: cls.classId,
      reason: "host cancelled",
      ledgers: await classSeriesLedgers(cls.classId, tx),
      releasedAt: new Date(),
    }),
  );
  expect(plans.get(rebought.id)).toMatchObject({
    kind: "owe",
    marker: { amountPaise: PRICE / 2 },
  });
});
