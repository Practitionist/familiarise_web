/**
 * What the checkout page tells a buyer about their own calendar, on real
 * Postgres: the windows checkout itself would refuse, and no others.
 */
import { expect, it } from "vitest";
import prisma from "../../../lib/prisma";
import { readBuyerClashes } from "../../../lib/payments/checkout/buyer-clashes";
import { createCheckoutData } from "../../../schemas/checkout";
import { HOUR_MS, futureAt, seedHost, seedOneToOne } from "./harness";
import { seedBuyer } from "./harness-host";
import { seedLateJoinClass } from "./harness-class-series";
import { seedWebinar } from "./harness-seats";

type Buyer = Awaited<ReturnType<typeof seedBuyer>>;

const book = async (buyer: Buyer, startsAt: Date) =>
  seedOneToOne(
    "consultation",
    await seedHost(),
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "APPROVED", isTentative: false },
  );
const ask = (
  buyer: Buyer,
  item: Omit<Parameters<typeof createCheckoutData>[0], "paymentGateway">,
) =>
  readBuyerClashes(
    buyer.userId,
    createCheckoutData({ ...item, paymentGateway: "RAZORPAY" }),
  );

it("a consultation: an overlap is named with the buyer's own time, an adjacent one is not", async () => {
  const buyer = await seedBuyer();
  const startsAt = futureAt(6, 9);
  const mine = await book(buyer, startsAt);
  const at = (minutes: number) =>
    new Date(startsAt.getTime() + minutes * 60_000).toISOString();
  const consultation = (from: number) => ({
    appointmentType: "CONSULTATION" as const,
    planId: "0198f000-0000-7000-8000-000000000001",
    startsAt: at(from),
    endsAt: at(from + 60),
  });

  expect(await ask(buyer, consultation(30))).toEqual([
    {
      startsAt: new Date(at(30)),
      endsAt: new Date(at(90)),
      own: {
        appointmentId: mine.appointmentId,
        startsAt,
        endsAt: new Date(at(60)),
        isSeat: false,
        seatIn: null,
      },
    },
  ]);
  expect(await ask(buyer, consultation(60))).toEqual([]);
  expect(await ask(await seedBuyer(), consultation(30))).toEqual([]);
});

it("a webinar: the buyer's other booking counts, their seat in this webinar does not", async () => {
  const startsAt = futureAt(7, 9);
  const webinar = await seedWebinar({ capacity: 5, startsAt });
  const buyer = await seedBuyer();
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId: buyer.userId,
      role: "LEARNER",
      status: "CONFIRMED",
    },
  });
  const item = {
    appointmentType: "WEBINAR" as const,
    planId: webinar.planId,
    eventId: webinar.webinarId,
  };
  expect(await ask(buyer, item)).toEqual([]);
  await book(buyer, startsAt);
  expect(await ask(buyer, item)).toHaveLength(1);
});

it("a class: a late joiner is told only of the sessions they would be sold", async () => {
  const cls = await seedLateJoinClass(await seedHost(), 100_000);
  const [first, second] = cls.occurrenceIds;
  const yesterday = new Date(Date.now() - 24 * HOUR_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: first },
    data: {
      startsAt: yesterday,
      endsAt: new Date(yesterday.getTime() + HOUR_MS),
    },
  });
  const buyer = await seedBuyer();
  await book(buyer, yesterday);
  const item = {
    appointmentType: "CLASS" as const,
    planId: cls.classPlanId,
    eventId: cls.classId,
  };
  expect(await ask(buyer, item)).toEqual([]);

  const next = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: second },
    select: { startsAt: true },
  });
  await book(buyer, next.startsAt);
  expect(await ask(buyer, item)).toMatchObject([{ startsAt: next.startsAt }]);
});
