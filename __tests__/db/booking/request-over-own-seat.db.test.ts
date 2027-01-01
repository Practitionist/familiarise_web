/**
 * A learner asks an expert for a 1:1 at the time of a webinar seat they hold, on
 * real Postgres: asked first, then sent, approved and paid. Nobody else places a
 * session over that seat.
 */
import "./harness-request-doors";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { futureAt, HOUR_MS, seedHost, seedOneToOne } from "./harness";
import { sessionUser } from "./harness-edges";
import { halfHourStarts, publishEveryHour, seedBuyer } from "./harness-host";
import { seedWebinar } from "./harness-seats";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
);

import { POST as requestForApproval } from "../../../app/api/scheduling/request-for-approval/route";
import { allocate } from "../../../lib/booking/allocation/allocate";
import { assertHeldTimesStillFree } from "../../../lib/booking/approve-recheck";
import { confirmExistingAppointment } from "../../../lib/payments/webhooks/handlers";

const STARTS_AT = futureAt(6, 9);
const LATER = new Date(STARTS_AT.getTime() + 3 * HOUR_MS);

/** A learner with a confirmed webinar seat at `STARTS_AT`, and an expert who takes requests then. */
async function learnerAndExpert() {
  const learner = await seedBuyer();
  const webinar = await seedWebinar({ capacity: 5, startsAt: STARTS_AT });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId: learner.userId,
      role: "LEARNER",
      status: "CONFIRMED",
    },
  });
  const host = await seedHost();
  await publishEveryHour(host);
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { isAcceptingRequests: true, bookingMode: "REQUEST" },
  });
  const plan = await prisma.consultationPlan.create({
    data: {
      title: "Asked over a seat",
      pricePaise: BigInt(150_000),
      expertProfileId: host.expertProfileId,
      durationInHours: 1,
    },
  });
  const window = await prisma.availabilityWindowCustom.findFirstOrThrow({
    where: { expertProfileId: host.expertProfileId },
    select: { id: true },
  });
  const ask = async (startsAt: Date, acceptSeatClash?: boolean) => {
    sessionUser.current = { id: learner.userId };
    const res = await requestForApproval(
      new NextRequest("https://x.test/api/scheduling/request-for-approval", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": randomUUID(),
        },
        body: JSON.stringify({
          expertProfileId: host.expertProfileId,
          consultationPlanId: plan.id,
          availabilityWindowCustomId: window.id,
          startsAt: startsAt.toISOString(),
          endsAt: new Date(startsAt.getTime() + HOUR_MS).toISOString(),
          acceptSeatClash,
        }),
      }),
    );
    return { status: res.status, body: await res.json() };
  };
  const requests = () =>
    prisma.consultation.findMany({
      where: { consultationPlanId: plan.id },
      select: { id: true, status: true, appointment: { select: { id: true } } },
    });
  return { learner, host, webinar, ask, requests };
}

it("asks first with the webinar and its time, then the request is sent, approved and paid", async () => {
  const c = await learnerAndExpert();
  expect(await c.ask(STARTS_AT)).toMatchObject({
    status: 409,
    body: {
      code: "SEAT_CLASH_UNCONFIRMED",
      seat: { event: "webinar", startsAt: STARTS_AT.toISOString() },
    },
  });
  expect(await c.requests()).toEqual([]);

  expect(await c.ask(STARTS_AT, true)).toMatchObject({ status: 201 });
  const [request] = await c.requests();
  const approved = await allocate({
    eventType: "consultation",
    eventId: request.id,
    mode: "requested",
  });
  expect(approved).toMatchObject({ success: true });
  const appointmentId = request.appointment!.id;
  await prisma.$transaction((tx) =>
    assertHeldTimesStillFree(tx, appointmentId),
  );
  const paid = await prisma.$transaction((tx) =>
    confirmExistingAppointment(tx, appointmentId, c.learner.userId),
  );
  expect(paid.doubleBookingBlocked).toBeUndefined();
});

it("the yes covers the asked time alone: the expert cannot move the request onto another seat", async () => {
  const c = await learnerAndExpert();
  expect(await c.ask(STARTS_AT, true)).toMatchObject({ status: 201 });
  const [request] = await c.requests();
  const other = await seedWebinar({ capacity: 5, startsAt: LATER });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: other.appointmentId,
      userId: c.learner.userId,
      role: "LEARNER",
      status: "CONFIRMED",
    },
  });
  const place = (startsAt: Date) =>
    allocate({
      eventType: "consultation",
      eventId: request.id,
      mode: "manual",
      slots: halfHourStarts(startsAt),
    });
  expect(await place(LATER)).toMatchObject({ success: false });
  expect(await place(STARTS_AT)).toMatchObject({ success: true });
});

it("a session of another kind at that time still refuses, whatever they confirm", async () => {
  const c = await learnerAndExpert();
  await seedOneToOne(
    "consultation",
    await seedHost(),
    c.learner,
    { startsAt: LATER, endsAt: new Date(LATER.getTime() + HOUR_MS) },
    { status: "APPROVED", isTentative: false },
  );
  expect(await c.ask(LATER, true)).toMatchObject({
    status: 409,
    body: { code: "SLOT_TAKEN" },
  });
});
