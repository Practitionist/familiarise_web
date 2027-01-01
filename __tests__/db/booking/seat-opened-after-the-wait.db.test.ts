/**
 * Every door that frees a held seat tells the waitlist at the instant it has
 * the seat, never at one read before it waited. On real Postgres, a one-seat
 * webinar with one waiter, and a second connection that holds the seat's row
 * while the door runs: let go after the start, no one is told a seat opened;
 * let go before it, the waiter is told once.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/email", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).noFlushMock(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(null),
);
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  cancelRazorpayOrder: async () => "no_live_payment",
  readRazorpayOrderHolding: async () => ({ kind: "empty", onlyFailed: false }),
}));

import prisma from "../../../lib/prisma";
import { abandonBooking } from "../../../lib/booking/abandon";
import { removeAttendeeForConduct } from "../../../lib/booking/conduct-removal";
import { closeOrderForRequestAgain } from "../../../lib/booking/request-again";
import { NOVU_WORKFLOWS } from "../../../lib/novu/workflows";
import { cancelPendingCheckout } from "../../../lib/payments/operations/cancel-pending";
import { freezeDateAt } from "../../fixtures/frozen-date";
import { holdOpen } from "../erasure-harness";
import { seedUser, waitForLockWaiters } from "../seed";
import { HOUR_MS } from "./harness";
import { seedHeldSeat, seedWebinar } from "./harness-seats";

afterEach(() => vi.useRealTimers());

interface HeldSeat {
  appointmentId: string;
  userId: string;
  paymentId: string;
  hostUserId: string;
}

const DOORS: [string, (seat: HeldSeat) => Promise<unknown>][] = [
  ["giving up an unpaid seat", (seat) => abandonBooking(seat)],
  ["asking for the booking again", (seat) => closeOrderForRequestAgain(seat)],
  ["cancelling the checkout", (seat) => cancelPendingCheckout(seat)],
  [
    "a removal for conduct",
    async (seat) => ({
      ok:
        (await removeAttendeeForConduct({
          appointmentId: seat.appointmentId,
          targetUserId: seat.userId,
          actorUserId: seat.hostUserId,
          reason: "HARASSMENT",
          authorizeTx: async () => true,
        })) !== null,
    }),
  ],
];

/** Runs `door` 30 s before the start behind another writer of the seat's row, which lets go `secondsAfterStart`. */
async function waitedDoor(
  door: (seat: HeldSeat) => Promise<unknown>,
  secondsAfterStart: number,
) {
  const startsAt = new Date(Date.now() + 24 * HOUR_MS);
  const webinar = await seedWebinar({ capacity: 1, startsAt });
  freezeDateAt(new Date(startsAt.getTime() - 30_000).toISOString());
  // The pay window has closed, which "Request again" needs; no sweep has run.
  const { buyer, payment } = await seedHeldSeat(webinar, {
    status: "PENDING",
    expiresAt: new Date(Date.now() - 60_000),
  });
  const { userId } = await seedUser("USER", "learner");
  const waiter = await prisma.appointmentWaitlist.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId,
      planKind: "WEBINAR",
      planId: randomUUID(),
    },
    select: { id: true },
  });
  const seatRow = await holdOpen(
    (tx) =>
      tx.$queryRaw`SELECT 1 FROM "AppointmentParticipant" WHERE "appointmentId" = ${webinar.appointmentId} AND "userId" = ${buyer.userId} FOR UPDATE`,
  );
  const freed = door({
    appointmentId: webinar.appointmentId,
    userId: buyer.userId,
    paymentId: payment.id,
    hostUserId: webinar.host.userId,
  });
  try {
    await waitForLockWaiters(1);
    vi.setSystemTime(new Date(startsAt.getTime() + secondsAfterStart * 1_000));
  } finally {
    await seatRow.release();
  }
  expect(await freed).toMatchObject({ ok: true });

  const bells = await prisma.notificationOutbox.count({
    where: {
      entityRef: `appointment:${webinar.appointmentId}`,
      workflowId: NOVU_WORKFLOWS.EVENT_SEAT_OPENED,
    },
  });
  const { status } = await prisma.appointmentWaitlist.findUniqueOrThrow({
    where: { id: waiter.id },
    select: { status: true },
  });
  return { bells, status };
}

describe.each(DOORS)("%s", (_name, door) => {
  it("that waited past the start tells no one", async () => {
    expect(await waitedDoor(door, 30)).toEqual({ bells: 0, status: "WAITING" });
  });

  it("that waited but has the seat before the start tells the waiter once", async () => {
    expect(await waitedDoor(door, -10)).toEqual({
      bells: 1,
      status: "NOTIFIED",
    });
  });
});
