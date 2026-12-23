/**
 * Seeds and doors for the released-seat guard suites on the database tier: an
 * ₹8,000 class seat of eight ₹1,000 sessions, two delivered, the operator's
 * issue door, the refund sweep and the Refunds queue. Import
 * `harness-guard-mocks.ts` before it.
 */
import { beforeAll, beforeEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { stampOwedOrHeld } from "../../../lib/payments/operations/refund-owed";
import { occurrenceRefundKey } from "../../../lib/booking/class-sessions";
import { SEAT_SHARE_UNRECORDED_PREFIX } from "../../../lib/payments/operations/refund-purpose";
import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";
import { retryAutoRefunds } from "../../../scripts/payments/retry-auto-refunds";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { seedUser } from "../seed";
import { seedHost } from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series.vt";
import { opsAdmin, refundDoor } from "./harness-edges.vt";
import { mockRefundAnswers } from "./harness-guard-mocks.vt";
import { POST as issueRefund } from "../../../app/api/admin/refunds/issue/route";
import { DELETE as removeClassParticipant } from "../../../app/api/participants/class/[classId]/route";
import { sessionUser } from "./harness-session.vt";
import { shownSeatTerms } from "./harness-seat-leave";

/** ₹8,000 a seat, eight ₹1,000 sessions, two delivered: ₹6,000 undelivered. */
export const CLASS = { price: 800_000, sessions: 8, delivered: 2 };
export const UNIT = CLASS.price / CLASS.sessions;
export const UNDELIVERED = UNIT * (CLASS.sessions - CLASS.delivered);

/** A class seat whose host has an earning the top-ups' holds can take. */
export async function classSeat() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, CLASS);
  const bought = await seatClassBuyer(cls, CLASS);
  await prisma.expertEarnings.create({
    data: {
      expertProfileId: host.expertProfileId,
      paymentId: bought.paymentId,
      grossAmountPaise: BigInt(CLASS.price),
      platformFeePaise: BigInt(160_000),
      expertSharePaise: BigInt(640_000),
      cycleOrdinal: 0,
      status: "PENDING",
      holdUntilAt: null,
    },
  });
  return { host, cls, ...bought };
}

/** Voids a past session as an outage and stamps its ₹1,000 owed, or holds it behind the refund already owed. */
export async function voidOwed(
  occurrenceId: string,
  paymentId: string,
  daysAgo: number,
) {
  const startsAt = new Date(Date.now() - daysAgo * 86_400_000);
  const voidedAt = new Date(startsAt.getTime() + 86_400_000);
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: {
      startsAt,
      endsAt: new Date(startsAt.getTime() + 60 * 60_000),
      completionStatus: "VOIDED",
      outcome: "PLATFORM_OUTAGE",
      outcomeAt: voidedAt,
      voidedAt,
    },
  });
  await prisma.$transaction((tx) =>
    stampOwedOrHeld(tx, {
      paymentId,
      amountPaise: UNIT,
      key: occurrenceRefundKey(occurrenceId, paymentId),
      reason: "session voided by a platform outage",
    }),
  );
}

/** The operator's issue door, as the Ops panel sends it; `paysTopUp` names a held top-up row. */
export async function issue(body: {
  paymentId: string;
  amountPaise: number;
  paysTopUp?: string;
}) {
  const res = await issueRefund(
    new NextRequest("https://x.test/api/admin/refunds/issue", {
      method: "POST",
      body: JSON.stringify({
        ...body,
        idempotencyKey: randomUUID(),
        reason: "operator refund",
        confirm: "REFUND",
      }),
    }),
    { params: Promise.resolve({}) },
  );
  const answer: unknown = await res.json();
  return { status: res.status, body: answer };
}

/** Live refunds on the payment, oldest first, with the key and record of each. */
export const refundsOf = async (paymentId: string) =>
  (
    await prisma.refund.findMany({
      where: { paymentId, status: { in: ["SUCCEEDED", "PENDING"] } },
      orderBy: { createdAt: "asc" },
      select: { dedupeKey: true, amountPaise: true, metadata: true },
    })
  ).map((r) => ({ ...r, amountPaise: Number(r.amountPaise) }));

/** Money returned on the payment, from its live Refund rows. */
export const refundedPaise = async (paymentId: string) =>
  (await refundsOf(paymentId)).reduce((sum, r) => sum + r.amountPaise, 0);

/** The rows a released seat left for a person, as stored. */
export const seatShareRowKeys = async (paymentId: string) =>
  (
    await prisma.systemEvent.findMany({
      where: { correlationId: `${SEAT_SHARE_UNRECORDED_PREFIX}${paymentId}` },
      select: { correlationId: true },
    })
  ).map((r) => r.correlationId);

/** The payment whose next door refunds fail before reaching the gateway, so its marker stays stamped. */
const failingDrive: { paymentId: string | null; left: number } = {
  paymentId: null,
  left: 0,
};

/** The payment's next `times` door refunds (never an operator's hand refund) fail; other payments' go through. */
export function failNextDrive(paymentId: string, times = 1): void {
  failingDrive.paymentId = paymentId;
  failingDrive.left = times;
}

/**
 * For every test of the suite: the operator is a seeded admin, the gateway
 * answers each refund processed unless told otherwise, and every refund goes
 * through the real writer, a door's refund failing where `failNextDrive` says.
 */
export function realWriterEachTest(): void {
  let writer: typeof import("../../../lib/payments/operations/booking-refund");
  beforeAll(async () => {
    writer = await vi.importActual<
      typeof import("../../../lib/payments/operations/booking-refund")
    >("../../../lib/payments/operations/booking-refund");
    opsAdmin.id = (await seedUser("ADMIN")).userId;
  });
  beforeEach(() => {
    failingDrive.left = 0;
    mockRefundAnswers.length = 0;
    refundDoor.refundBookingPayment.mockReset();
    refundDoor.refundBookingPayment.mockImplementation(
      async (input: Parameters<typeof writer.refundBookingPayment>[0]) => {
        if (
          !input.settlesOwedByHand &&
          input.paymentId === failingDrive.paymentId &&
          failingDrive.left > 0
        ) {
          failingDrive.left -= 1;
          throw new Error("gateway unavailable");
        }
        return writer.refundBookingPayment(input);
      },
    );
  });
}

/** The sweep's grace and backoff have passed for the payment's marker, and the sweep runs. */
export async function sweepNow(paymentId: string) {
  await prisma.payment.updateMany({
    where: { id: paymentId, refundOwedKey: { not: null } },
    data: {
      refundOwedAt: new Date(Date.now() - 20 * 60_000),
      refundOwedNextAt: null,
    },
  });
  await retryAutoRefunds({ limit: 50 });
}

/** The payment's owed stamp, or null. */
export const stampOf = async (paymentId: string) => {
  const row = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { refundOwedKey: true, refundOwedPaise: true },
  });
  return row.refundOwedKey
    ? { key: row.refundOwedKey, paise: Number(row.refundOwedPaise) }
    : null;
};

/** The Refunds queue's rows on the payment, read through its real reader. */
export const queueRows = async (paymentId: string) =>
  (await readRefundNeedsHuman()).filter((row) => row.paymentId === paymentId);

/** A held top-up row the queue lists on the payment, with its preset or none. */
export const heldRows = async (paymentId: string) =>
  (await queueRows(paymentId)).flatMap((row) =>
    row.kind === "owed-already-held" && row.holdRef
      ? [
          {
            ref: row.holdRef,
            amountPaise: row.amountPaise,
            message: row.message,
          },
        ]
      : [],
  );

/** The operator pays a held top-up row's preset through the issue door. */
export async function payPreset(
  paymentId: string,
  row: { ref: string; amountPaise: number | null },
) {
  if (row.amountPaise === null) throw new Error("the row offers no preset");
  const res = await issue({
    paymentId,
    amountPaise: row.amountPaise,
    paysTopUp: row.ref,
  });
  if (res.status !== 200) throw new Error(`preset refused: ${res.status}`);
}

/**
 * The operator sizes a parked seat from its row as the queue shows it now,
 * undelivered less what it lists as refunded so far, and sends that through
 * the issue door; answers what was sent.
 */
export async function sizeParkedSeat(paymentId: string): Promise<number> {
  const row = (await queueRows(paymentId)).find(
    (r) => r.kind === "seat-share-unrecorded",
  );
  if (!row) throw new Error("the parked seat has no row");
  const paise = (rupees: string) => Math.round(Number(rupees) * 100);
  const facts =
    /Refunded so far: (.*?)\. Undelivered when released: ₹([\d.]+)\./.exec(
      row.message,
    );
  if (!facts) throw new Error(`not a parked seat's row: ${row.message}`);
  const refunded = [...facts[1].matchAll(/₹([\d.]+) under/g)].reduce(
    (sum, m) => sum + paise(m[1]),
    0,
  );
  const sends = paise(facts[2]) - refunded;
  if (sends > 0) {
    const res = await issue({ paymentId, amountPaise: sends });
    if (res.status !== 200)
      throw new Error(`seat refund refused: ${res.status}`);
  }
  return sends;
}

/** A ₹1,000 hand refund through the issue door that the gateway declined an hour ago; answers its gateway id. */
export async function declinedHandRefund(paymentId: string) {
  const refundId = `rfnd_late_${randomUUID()}`;
  mockRefundAnswers.push({ status: "FAILED", refundId });
  const res = await issue({ paymentId, amountPaise: UNIT });
  if (res.status === 200) throw new Error("the gateway was to decline it");
  const anHourAgo = new Date(Date.now() - 60 * 60_000);
  await prisma.refund.update({
    where: { refundId },
    data: { createdAt: anHourAgo, failedAt: anHourAgo },
  });
  return refundId;
}

/** The gateway's webhook reports a refund processed. */
export async function gatewayReportsProcessed(
  paymentId: string,
  refundId: string,
) {
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { paymentIntent: true },
  });
  await handleRefundCreated(
    refundId,
    payment.paymentIntent,
    UNIT,
    "INR",
    "processed",
  );
}

/**
 * A hand refund through the issue door that the gateway refuses outright: its
 * reservation is failed under its `pending_` id, and what it settled of the
 * payment's owed refund is given back. Answers the reservation's row id.
 */
export async function refusedHandRefund(
  paymentId: string,
  amountPaise: number,
) {
  mockRefundAnswers.push({ refusal: "BAD_REQUEST_ERROR" });
  const res = await issue({ paymentId, amountPaise });
  if (res.status === 200) throw new Error("the gateway was to refuse it");
  const row = await prisma.refund.findFirstOrThrow({
    where: {
      paymentId,
      status: "FAILED",
      refundId: { startsWith: "pending_" },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  return row.id;
}

/** The gateway's webhook reports the reservation's refund processed after all, naming the reservation in its notes. */
export async function gatewayReportsReservationProcessed(
  paymentId: string,
  reservationId: string,
) {
  const [payment, reservation] = await Promise.all([
    prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { paymentIntent: true },
    }),
    prisma.refund.findUniqueOrThrow({
      where: { id: reservationId },
      select: { amountPaise: true },
    }),
  ]);
  await handleRefundCreated(
    `rfnd_late_${randomUUID()}`,
    payment.paymentIntent,
    Number(reservation.amountPaise),
    "INR",
    "processed",
    undefined,
    { reservationId },
  );
}

/** The warnings that a late success found its given-back owed refund moved on. */
export const lateSuccessWarnings = (paymentId: string) =>
  prisma.systemEvent.count({
    where: {
      message: { contains: `on payment ${paymentId} succeeded after its` },
    },
  });

type ClassSeat = Awaited<ReturnType<typeof classSeat>>;

/** The class's participant DELETE for the seat's learner, as the signed-in `actor` sends it. */
async function deleteParticipant(
  seat: ClassSeat,
  actor: Record<string, unknown>,
  opts: { exit?: boolean; body?: unknown },
) {
  sessionUser.current = actor;
  const query = `userId=${seat.userId}${opts.exit ? "&mode=exit" : ""}`;
  const res = await removeClassParticipant(
    new NextRequest(
      `http://localhost/api/participants/class/${seat.cls.classId}?${query}`,
      {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
      },
    ),
    { params: Promise.resolve({ classId: seat.cls.classId }) },
  );
  if (res.status !== 200) throw new Error(`DELETE answered ${res.status}`);
}

/** The learner leaves the class, or takes its exit, bound to the terms the dialog showed. */
export async function learnerLeaves(seat: ClassSeat, exit = false) {
  const profile = await prisma.learnerProfile.findFirstOrThrow({
    where: { userId: seat.userId },
    select: { id: true },
  });
  const body = await shownSeatTerms({
    kind: "class",
    eventId: seat.cls.classId,
    userId: seat.userId,
    exit,
  });
  await deleteParticipant(
    seat,
    {
      id: seat.userId,
      role: "LEARNER",
      learnerProfileId: profile.id,
      expertProfileId: null,
      name: "Learner",
    },
    { exit, body },
  );
}

/** The host removes the learner from the class. */
export function organiserRemoves(seat: ClassSeat) {
  return deleteParticipant(
    seat,
    {
      id: seat.host.userId,
      role: "CONSULTANT",
      expertProfileId: seat.host.expertProfileId,
      learnerProfileId: null,
      name: "Host",
    },
    {},
  );
}

/** Sessions 3 to 5 voided as host-absent, confirmed, in the last three days: the seat has the class exit right. */
export async function hostMissedThreeSessions(seat: ClassSeat) {
  for (const [i, id] of seat.cls.occurrenceIds.slice(2, 5).entries()) {
    await prisma.appointmentOccurrence.update({
      where: { id },
      data: {
        completionStatus: "VOIDED",
        voidedAt: new Date(Date.now() - (i + 1) * 86_400_000),
        outcome: "HOST_ABSENT",
        outcomeConfirmedAt: new Date(),
      },
    });
  }
}
