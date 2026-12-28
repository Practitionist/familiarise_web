/**
 * A seat held on an unfinished payment is not a registration: the plan pages
 * read it as the viewer's own open order, and the explore cards leave it out.
 */
import { expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { seedOrg } from "../stream/harness-chat";
import { seedHeldSeat, seedWebinar } from "./harness-seats";

const viewer = vi.hoisted(() => ({ id: "" }));
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: { id: viewer.id } } }),
}));

import { GET as eventSeats } from "../../../app/api/participants/event-seats/route";
import { ownSeatPaymentId, viewerSeats } from "../../../lib/data/viewer-seats";
import { resolvePayPage } from "../../../lib/payments/pay-page";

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

it("a held seat taken for an organisation is still found as the buyer's own, and only theirs", async () => {
  const webinar = await seedWebinar();
  const seat = {
    status: "PENDING",
    expiresAt: new Date(Date.now() + 9 * MIN),
  } as const;
  const { buyer, payment } = await seedHeldSeat(webinar, seat);
  const { buyer: other, payment: othersOrder } = await seedHeldSeat(
    webinar,
    seat,
  );
  await prisma.payment.update({
    where: { id: payment.id },
    data: { organizationId: (await seedOrg()).id },
  });
  const event = { webinarId: webinar.webinarId };

  expect(await ownSeatPaymentId(buyer.userId, event)).toBe(payment.id);
  expect(await ownSeatPaymentId(other.userId, event)).toBe(othersOrder.id);
  expect(await ownSeatPaymentId(webinar.host.userId, event)).toBeNull();
}, 30_000);

it("the pay page opens a held seat as checkout does, and never once the webinar is cancelled", async () => {
  const webinar = await seedWebinar();
  const expiresAt = new Date(Date.now() + 15 * MIN);
  const { buyer, payment } = await seedHeldSeat(webinar, {
    status: "PENDING",
    expiresAt,
  });
  const { title } = await prisma.webinarPlan.findUniqueOrThrow({
    where: { id: webinar.planId },
    select: { title: true },
  });

  expect(await resolvePayPage(payment.id, buyer.userId)).toMatchObject({
    kind: "open",
    summary: { title, payBy: new Date(expiresAt.getTime() - 3 * MIN) },
  });

  await prisma.webinar.update({
    where: { id: webinar.webinarId },
    data: { status: "CANCELLED" },
  });
  expect(await resolvePayPage(payment.id, buyer.userId)).toMatchObject({
    kind: "unpayable",
    doneHref: `/explore/programs/plans/webinars/${webinar.planId}`,
  });
}, 30_000);
