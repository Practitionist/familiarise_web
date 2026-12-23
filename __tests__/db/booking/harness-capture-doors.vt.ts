/**
 * Import first in a database-tier suite that drives a held seat's capture through every door: it registers the
 * edges those doors reach (the route's after(), the gateway, Novu, channels, auth, the rate limiter, consent and
 * the cron lock), then gives each door a driver, a controlled clock and what the buyer was charged.
 */
import { vi, type Mock } from "vitest";
vi.mock("next/server", async () =>
  (
    await vi.importActual<typeof import("./harness-webhook.vt")>(
      "./harness-webhook.vt",
    )
  ).afterCollectorMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/payments/core/razorpay", async () =>
  (
    await vi.importActual<typeof import("./harness-webhook.vt")>(
      "./harness-webhook.vt",
    )
  ).razorpayClientMock(),
);
vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/auth-helpers", async () => {
  const edges =
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    );
  return {
    ...(await edges.authHelpersMock()),
    requireBackofficeSurface: (
      (await edges.opsAdminAuthMock()) as { requireBackofficeSurface: unknown }
    ).requireBackofficeSurface,
  };
});
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).consentGrantedMock(),
);
vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).cronLockPassThroughMock(),
);

import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import * as bookingRefund from "../../../lib/payments/operations/booking-refund";
import { POST as verifySignature } from "../../../app/api/checkout/verify-signature/route";
import { GET as verifyPoll } from "../../../app/api/checkout/verify/route";
import { POST as recover } from "../../../app/api/payments/[paymentId]/recover/route";
import { reconcilePaymentStatus } from "../../../scripts/payments/reconcile-payment-status";
import {
  afterWork,
  gatewayOrders,
  seatOutcome,
  signedReturnRequest,
  syncPollRequest,
  type SeatHold,
} from "./harness-webhook.vt";
import { opsAdmin, sessionUser } from "./harness-edges.vt";
import { seedUser } from "../seed";
import { freezeDateAt } from "../../fixtures/frozen-date.vt";

const MIN = 60_000;

/** The client's return through verify-signature, its after() pipeline run to the end. */
export async function returnThroughVerifySignature(seat: SeatHold) {
  const res = await verifySignature(signedReturnRequest(seat));
  for (const work of afterWork.splice(0)) await work();
  return res.json();
}

/** The success page's poll with a gateway sync. */
export const pollWithSync = (seat: SeatHold) =>
  verifyPoll(syncPollRequest(seat));

// A later clock makes every order other suites left behind stale too; each run must still reach this one.
export const reconcileEveryStaleOrder = () =>
  reconcilePaymentStatus({ limit: 1_000 });

/** The hold's capture recorded SUCCEEDED at `capturedAt` by a door that lost the booking link, for the admin recover door. */
export async function unlinkedCapture<T extends SeatHold>(
  seat: T,
  capturedAt: Date = new Date(Date.now() - MIN),
): Promise<T> {
  await prisma.payment.update({
    where: { id: seat.order.id },
    data: {
      paymentStatus: "SUCCEEDED",
      appointmentId: null,
      gatewayPaymentId: seat.paymentId,
      capturedAt,
    },
  });
  opsAdmin.id = (await seedUser("ADMIN")).userId;
  return seat;
}

/** The admin recover door on the seat's order, with the gateway order's notes as its metadata. */
export async function recoverSeat(seat: SeatHold) {
  const res = await recover(
    new NextRequest(`http://localhost/api/payments/${seat.order.id}/recover`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        metadata: gatewayOrders.get(seat.order.paymentIntent)?.notes,
        reason: "lost link",
      }),
    }),
    { params: Promise.resolve({ paymentId: seat.order.id }) },
  );
  return { status: res.status, body: await res.json() };
}

/** Only Date is faked: the database driver's timers and microtasks stay real. */
export const fakeDateAt = (now: Date) => freezeDateAt(now.toISOString());

/** A clock read in minutes from 10:00; `placeNowAt` puts 10:00 so the real clock reads that many minutes past it. */
export function tenOClock() {
  let ten = 0;
  const at = (minutesFromTen: number) => new Date(ten + minutesFromTen * MIN);
  return {
    at,
    clockAt: (minutesFromTen: number) => vi.setSystemTime(at(minutesFromTen)),
    placeNowAt: (minutesFromTen: number) => {
      ten = Math.floor(Date.now() / MIN) * MIN - minutesFromTen * MIN;
    },
  };
}

/** The seat's buyer signed in and its order closed when the suite ends; with `now`, Date then reads it. */
export function atTheDoors<T extends SeatHold>(
  seat: T,
  seatedOn: string[],
  now?: Date,
): T {
  seatedOn.push(seat.appointmentId);
  sessionUser.current = { id: seat.buyer.userId, role: "LEARNER" };
  if (now) fakeDateAt(now);
  return seat;
}

/** Gateway refunds the confirmation pipeline asked for on this order. */
const refundCalls = (seat: SeatHold) =>
  (
    bookingRefund as unknown as { refundBookingPayment: Mock }
  ).refundBookingPayment.mock.calls.filter(
    ([args]) => args?.paymentId === seat.order.id,
  ).length;

/** What the buyer was charged: the order's status, its booking journals and the money refunded on it. */
export async function charged(seat: SeatHold) {
  const order = await prisma.payment.findUniqueOrThrow({
    where: { id: seat.order.id },
    select: { paymentStatus: true },
  });
  return {
    paymentStatus: order.paymentStatus,
    bookingJournals: await prisma.ledgerTransaction.count({
      where: { idempotencyKey: `booking:${seat.order.id}` },
    }),
    refundedPaise: (await seatOutcome(seat)).refundedPaise,
    refundCalls: refundCalls(seat),
  };
}

/** {@link charged} for a seat confirmed once, released with one full refund of `pricePaise`, or held uncharged. */
export function chargedOnce(pricePaise: number) {
  return {
    confirmedOnce: {
      paymentStatus: "SUCCEEDED",
      bookingJournals: 1,
      refundedPaise: 0,
      refundCalls: 0,
    },
    releasedOnce: {
      paymentStatus: "SUCCEEDED",
      bookingJournals: 0,
      refundedPaise: pricePaise,
      refundCalls: 1,
    },
    heldUncharged: {
      paymentStatus: "PENDING",
      bookingJournals: 0,
      refundedPaise: 0,
      refundCalls: 0,
    },
  };
}
