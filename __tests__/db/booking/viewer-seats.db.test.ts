/**
 * A seat held on an unfinished payment is not a registration: the plan pages
 * read it as the viewer's own open order, and the explore cards leave it out.
 */
import { expect, it, vi } from "vitest";
import { seedHeldSeat, seedWebinar } from "./harness-seats";

const viewer = vi.hoisted(() => ({ id: "" }));
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: { id: viewer.id } } }),
}));

import { GET as eventSeats } from "../../../app/api/participants/event-seats/route";
import { viewerSeats } from "../../../lib/data/viewer-seats";

const MIN = 60_000;

async function cardsOf(userId: string) {
  viewer.id = userId;
  return (await (await eventSeats()).json()).data;
}

it.each([
  ["a running hold is unfinished", "PENDING", 9, "unfinished"],
  ["a hold that has ended is neither", "PENDING", -1, "neither"],
  ["a paid seat is registered", "SUCCEEDED", null, "registered"],
] as const)(
  "%s",
  async (_name, status, minutes, reads) => {
    const webinar = await seedWebinar();
    const expiresAt =
      minutes === null ? null : new Date(Date.now() + minutes * MIN);
    const { buyer, payment } = await seedHeldSeat(webinar, {
      status,
      expiresAt,
    });

    expect(await viewerSeats(buyer.userId, [webinar.appointmentId])).toEqual({
      registered: reads === "registered" ? [webinar.appointmentId] : [],
      unfinished:
        reads === "unfinished"
          ? [
              {
                appointmentId: webinar.appointmentId,
                paymentId: payment.id,
                heldUntil: expiresAt,
              },
            ]
          : [],
    });
    expect(await cardsOf(buyer.userId)).toEqual({
      webinarPlanIds: reads === "registered" ? [webinar.planId] : [],
      classPlanIds: [],
    });
  },
  30_000,
);
