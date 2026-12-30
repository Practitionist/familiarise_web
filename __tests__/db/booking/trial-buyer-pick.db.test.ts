/**
 * The buyer's trial pick against real Postgres: two buyers racing for the
 * same free trial time end with one confirmed session (the overlap
 * constraint is the backstop under the slot atoms); a paid hold occupies its
 * time for everyone else until it is paid or lapses; and the capture confirms
 * the hold in place.
 */
import { describe, expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { transitionTrial } from "../../../lib/booking/transitions";
import { isExclusionViolation } from "../../../lib/db/pg-errors";
import {
  bookTrialInTx,
  FreeTrialLimitError,
  TrialTimeRefusedError,
} from "../../../lib/trials/book-trial";
import { futureAt, seedHost, type SeededHost } from "./harness";
import { publishEveryHour, seedBuyer } from "./harness-host";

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

import { confirmExistingAppointment } from "../../../lib/payments/webhooks/handlers";

async function seedTrialPlan(host: SeededHost, trialPricePaise: number) {
  return prisma.mentorshipPlan.create({
    data: {
      title: "Trial pick plan",
      pricePaise: BigInt(400_000),
      expertProfileId: host.expertProfileId,
      sessionsPerWeek: 1,
      durationInMonths: 1,
      sessionDurationInHours: 1,
      totalSessions: 4,
      trialEnabled: true,
      trialDurationMinutes: 30,
      trialPricePaise: BigInt(trialPricePaise),
    },
  });
}

async function pick(
  host: SeededHost,
  plan: { id: string },
  buyer: { userId: string; learnerProfileId: string },
  startsAt: Date,
  paid: boolean,
) {
  return prisma.$transaction((tx) =>
    bookTrialInTx(tx, {
      learnerProfileId: buyer.learnerProfileId,
      expertProfileId: host.expertProfileId,
      mentorshipPlanId: plan.id,
      organizationId: null,
      learnerUserId: buyer.userId,
      expertUserId: host.userId,
      paid,
      agreedPricePaise: paid ? 49_900 : 0,
      startsAt,
      endsAt: new Date(startsAt.getTime() + 30 * 60_000),
    }),
  );
}

const lostTheRace = (error: unknown) =>
  isExclusionViolation(error) ||
  (error instanceof TrialTimeRefusedError && error.code === "SLOT_TAKEN");

describe("trial buyer pick", () => {
  it("two buyers racing for one free trial time: exactly one is confirmed", async () => {
    const host = await seedHost();
    await publishEveryHour(host);
    const plan = await seedTrialPlan(host, 0);
    const [a, b] = [await seedBuyer(), await seedBuyer()];
    const startsAt = futureAt(3, 10);

    const results = await Promise.allSettled([
      pick(host, plan, a, startsAt, false),
      pick(host, plan, b, startsAt, false),
    ]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lostTheRace(lost[0].reason)).toBe(true);

    const confirmed = await prisma.appointmentOccurrence.count({
      where: {
        expertProfileId: host.expertProfileId,
        startsAt,
        isTentative: false,
        deletedAt: null,
      },
    });
    expect(confirmed).toBe(1);
    // The loser's trial rolled back with its session.
    expect(
      await prisma.trial.count({
        where: { expertProfileId: host.expertProfileId },
      }),
    ).toBe(1);
  });

  it("a paid hold occupies its time: the next buyer is refused SLOT_TAKEN", async () => {
    const host = await seedHost();
    await publishEveryHour(host);
    const plan = await seedTrialPlan(host, 50_000);
    const [a, b] = [await seedBuyer(), await seedBuyer()];
    const startsAt = futureAt(3, 12);

    const held = await pick(host, plan, a, startsAt, true);
    expect(held.status).toBe("AWAITING_PAYMENT");

    const err = await pick(host, plan, b, startsAt, true).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TrialTimeRefusedError);
    expect((err as TrialTimeRefusedError).code).toBe("SLOT_TAKEN");
  });

  it("the capture confirms a paid hold in place: SCHEDULED, a confirmed session, CONFIRMED seats", async () => {
    const host = await seedHost();
    await publishEveryHour(host);
    const plan = await seedTrialPlan(host, 50_000);
    const buyer = await seedBuyer();
    const startsAt = futureAt(4, 9);
    const held = await pick(host, plan, buyer, startsAt, true);

    const trial = await prisma.trial.findUniqueOrThrow({
      where: { id: held.id },
      select: { paymentDueAt: true },
    });
    expect(trial.paymentDueAt).not.toBeNull();
    expect(trial.paymentDueAt!.getTime()).toBeLessThanOrEqual(
      startsAt.getTime() - 15 * 60_000,
    );

    await prisma.$transaction(async (tx) => {
      await transitionTrial(tx, {
        where: { id: held.id },
        to: "SCHEDULED",
        fromIn: ["AWAITING_PAYMENT"],
      });
      await confirmExistingAppointment(tx, held.appointmentId, buyer.userId);
    });

    const after = await prisma.trial.findUniqueOrThrow({
      where: { id: held.id },
      include: {
        appointment: { include: { occurrences: true, participants: true } },
      },
    });
    expect(after.status).toBe("SCHEDULED");
    expect(after.appointment?.occurrences).toEqual([
      expect.objectContaining({ isTentative: false, startsAt }),
    ]);
    expect(
      after.appointment?.participants.every((p) => p.status === "CONFIRMED"),
    ).toBe(true);
  });
});

it("a fourth free trial in 30 days is refused until the learner buys, and one the expert cancelled does not count", async () => {
  const buyer = await seedBuyer();
  const day = 24 * 3_600_000;
  const book = async (hour: number) => {
    const host = await seedHost();
    await publishEveryHour(host);
    const plan = await seedTrialPlan(host, 0);
    return pick(host, plan, buyer, futureAt(5, hour), false);
  };
  const trials = [await book(6), await book(8), await book(10)];
  // Spread over the last days, so the daily limit is not what answers.
  for (const [i, trial] of trials.entries()) {
    await prisma.trial.update({
      where: { id: trial.id },
      data: { requestedAt: new Date(Date.now() - (i + 2) * day) },
    });
  }
  await expect(book(12)).rejects.toBeInstanceOf(FreeTrialLimitError);

  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(50_000),
      originalAmountPaise: BigInt(50_000),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${trials[0].id}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      appointmentId: trials[0].appointmentId,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(50_000) }] },
    },
  });
  expect((await book(12)).status).toBe("SCHEDULED");

  // Without the purchase again, and with one of the four cancelled by nobody but the system.
  await prisma.payment.update({
    where: { id: payment.id },
    data: { createdAt: new Date(Date.now() - 20 * day) },
  });
  await expect(book(14)).rejects.toBeInstanceOf(FreeTrialLimitError);
  for (const trial of trials.slice(0, 2)) {
    await prisma.$transaction((tx) =>
      transitionTrial(tx, {
        where: { id: trial.id },
        to: "CANCELLED",
        reason: "the expert cancelled",
      }),
    );
  }
  expect((await book(14)).status).toBe("SCHEDULED");
});
