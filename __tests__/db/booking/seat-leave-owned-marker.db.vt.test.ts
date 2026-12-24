/**
 * A seat leave owns the refund it drives: its marker commits with the release,
 * or the release does not happen.
 *  - another door's refund still owed on the seat's payment refuses the leave
 *    (409 REFUND_IN_PROGRESS, or REFUND_NEEDS_SUPPORT when that marker spent
 *    its attempts) and the seat stays;
 *  - a leave that commits and dies before the refund leaves its marker for
 *    the retry sweep.
 */
import { describe, expect, it, vi, type Mock } from "vitest";
import prisma from "../../../lib/prisma";
import { isRefusal } from "../../../lib/errors/refusal";
import { seedHeldSeat, seedWebinar } from "./harness-seats";

vi.mock("../../../lib/novu", () => {
  const noop = vi.fn(async () => []);
  return new Proxy(
    {},
    {
      // Vitest refuses a read of an export the mock does not have.
      has: (_target, prop) => prop !== "then",
      // Not a thenable, so the factory result stays the module.
      get: (_target, prop) =>
        prop === "then" ? undefined : prop === "__esModule" ? true : noop,
    },
  );
});
/** The seat intent is written for real; only the Stream drive is stubbed. */
vi.mock("../../../lib/stream/access-revocation", async () => ({
  revokeEndedSeatAccess: vi.fn(async () => undefined),
  persistSeatRevocation: vi.fn(async () => undefined),
  persistSeatRevocationInTx: (
    await vi.importActual<
      typeof import("../../../lib/stream/access-revocation")
    >("../../../lib/stream/access-revocation")
  ).persistSeatRevocationInTx,
}));
/** The seat refund door; a test makes it die after the release committed. */
vi.mock("../../../lib/payments/operations/event-refunds", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/operations/event-refunds")
  >("../../../lib/payments/operations/event-refunds")),
  refundRemovedAttendeeSeat: vi.fn(async function () {
    return {
      amountRefundedPaise: 0,
      refundPct: 100,
      rail: null,
    };
  }),
}));

import { leaveAsShown } from "./harness-seat-leave";

const seatDoor =
  (await import("../../../lib/payments/operations/event-refunds")) as unknown as {
    refundRemovedAttendeeSeat: Mock;
  };

async function seatedBuyer() {
  const webinar = await seedWebinar({ capacity: 5 });
  const { buyer, payment } = await seedHeldSeat(webinar, {
    status: "SUCCEEDED",
    expiresAt: null,
  });
  return { webinar, buyer, payment };
}

const leave = (webinarId: string, userId: string) =>
  leaveAsShown({ kind: "webinar", eventId: webinarId, userId });

const openSeatIntents = (appointmentId: string, userId: string) =>
  prisma.streamRevocationOutbox.count({
    where: {
      kind: "SEAT_ACCESS_REVOKE",
      planId: appointmentId,
      userId,
      status: { not: "SENT" },
    },
  });

const seatStatus = async (appointmentId: string, userId: string) =>
  (
    await prisma.appointmentParticipant.findFirstOrThrow({
      where: { appointmentId, userId, role: "LEARNER" },
      select: { status: true },
    })
  ).status;

describe("seat leave and a refund another door owes", () => {
  it.each([
    [1, "REFUND_IN_PROGRESS"],
    [3, "REFUND_NEEDS_SUPPORT"],
  ])(
    "a held marker with %i attempts refuses with %s and keeps the seat",
    async (attempts, code) => {
      const { webinar, buyer, payment } = await seatedBuyer();
      await prisma.payment.update({
        where: { id: payment.id },
        data: {
          refundOwedKey: `incident:inc-1:occ-1:${buyer.userId}`,
          refundOwedPaise: BigInt(10_000),
          refundOwedReason: "incident refund",
          refundOwedAt: new Date(),
          refundOwedAttempts: attempts,
        },
      });

      const refused = await leave(webinar.webinarId, buyer.userId).catch(
        (error: unknown) => error,
      );

      expect(isRefusal(refused) && refused.code).toBe(code);
      expect(await seatStatus(webinar.appointmentId, buyer.userId)).toBe(
        "CONFIRMED",
      );
      expect(
        (await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } }))
          .refundOwedKey,
      ).toBe(`incident:inc-1:occ-1:${buyer.userId}`);
      expect(seatDoor.refundRemovedAttendeeSeat).not.toHaveBeenCalled();
      // The seat intent was written before the refusal and rolled back with it.
      expect(await openSeatIntents(webinar.appointmentId, buyer.userId)).toBe(
        0,
      );
    },
  );

  it("a leave that dies after its commit leaves its own marker for the sweep", async () => {
    const { webinar, buyer, payment } = await seatedBuyer();
    seatDoor.refundRemovedAttendeeSeat.mockRejectedValueOnce(
      new Error("instance recycled"),
    );

    await expect(leave(webinar.webinarId, buyer.userId)).rejects.toThrow(
      "instance recycled",
    );

    expect(await seatStatus(webinar.appointmentId, buyer.userId)).not.toBe(
      "CONFIRMED",
    );
    const row = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
    });
    expect(row.refundOwedKey).toMatch(/^seat-leave:.*:pay:/);
    expect(await openSeatIntents(webinar.appointmentId, buyer.userId)).toBe(1);
  });
});
