/** The free rebook of an outage-voided 1:1, or its refund brought forward, on real Postgres. */
import { describe, expect, it } from "vitest";
import "./harness-incident-walk";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  bringIncidentRefundForward,
  readOpenIncidentRemedies,
  rebookIncidentRemedy,
} from "../../../lib/booking/incident-rebook";
import { seedUser } from "../seed";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
  type SeededLearner,
  type SeededHost,
} from "./harness";
import { declareOver } from "./harness-incident";

const PRICE = 200_000;

// Every case takes its own past day, so one incident never voids another case's session.
let daysAgo = 300;
const voidedWindow = () => {
  const startsAt = futureAt(-(daysAgo += 1), 3, 30);
  return { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) };
};

/** An expert whose only published time is 09:00 to 18:00 UTC on the day the learner rebooks into. */
async function openExpert() {
  const host = await seedHost();
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: {
      scheduleType: "CUSTOM",
      availabilityWindowsCustom: {
        create: { startsAt: futureAt(4, 9), endsAt: futureAt(4, 18) },
      },
    },
  });
  return host;
}

const earn = (host: SeededHost, paymentId: string, holdUntilAt: Date) =>
  prisma.expertEarnings.create({
    data: {
      expertProfileId: host.expertProfileId,
      paymentId,
      grossAmountPaise: BigInt(PRICE),
      platformFeePaise: BigInt(40_000),
      expertSharePaise: BigInt(PRICE - 40_000),
      status: "PENDING",
      holdUntilAt,
    },
  });

async function theRemedy(occurrenceId: string, userId: string) {
  return prisma.incidentRemedy.findFirstOrThrow({
    where: { occurrenceId, userId },
  });
}

/** A paid consultation whose session an incident has voided, with the learner's remedy open. */
async function seedVoidedConsultation() {
  const host = await openExpert();
  const buyer = await seedLearner();
  const window = voidedWindow();
  const booking = await seedOneToOne("consultation", host, buyer, window, {
    status: "APPROVED",
    isTentative: false,
    payment: { status: "SUCCEEDED", amount: PRICE },
  });
  const paymentId = booking.payment?.id ?? "";
  await earn(host, paymentId, window.endsAt);
  await declareOver(window.startsAt, (await seedUser("ADMIN")).userId);
  const remedy = await theRemedy(booking.occurrenceId, buyer.userId);
  return { host, buyer, booking, paymentId, remedyId: remedy.id };
}
type Voided = Awaited<ReturnType<typeof seedVoidedConsultation>>;

async function stateOf(v: Voided) {
  const [occurrences, remedy, consultation, payment, earnings, refunds] =
    await Promise.all([
      prisma.appointmentOccurrence.findMany({
        where: { appointmentId: v.booking.appointmentId },
        orderBy: { createdAt: "asc" },
      }),
      prisma.incidentRemedy.findUniqueOrThrow({ where: { id: v.remedyId } }),
      prisma.consultation.findUniqueOrThrow({
        where: { id: v.booking.consultationId ?? "" },
      }),
      prisma.payment.findUniqueOrThrow({ where: { id: v.paymentId } }),
      prisma.expertEarnings.findMany({ where: { paymentId: v.paymentId } }),
      prisma.refund.count({ where: { paymentId: v.paymentId } }),
    ]);
  return {
    sessions: occurrences.map((o) => ({
      id: o.id,
      status: o.completionStatus,
      settled: o.seatsSettledAt !== null,
      startsAt: o.startsAt.toISOString(),
    })),
    done: remedy.doneAt !== null,
    rebooked: remedy.rebookedOccurrenceId,
    consultation: consultation.status,
    payment: [payment.paymentStatus, payment.amountPaise],
    holds: earnings.map((e) => e.holdUntilAt),
    refunds,
  };
}

const rebook = (v: Voided, startsAt: Date, userId = v.buyer.userId) =>
  rebookIncidentRemedy({ remedyId: v.remedyId, userId, startsAt });

describe("rebooking a voided 1:1 free", () => {
  it("places the session on the same booking and payment, reopens it and moves the earning's hold", async () => {
    const v = await seedVoidedConsultation();
    await prisma.consultation.update({
      where: { id: v.booking.consultationId ?? "" },
      data: { status: "COMPLETED" },
    });
    const before = await stateOf(v);
    const startsAt = futureAt(4, 10);

    const result = await rebook(v, startsAt);

    const after = await stateOf(v);
    expect(after).toMatchObject({
      sessions: [
        { id: v.booking.occurrenceId, status: "VOIDED", settled: true },
        {
          id: result.occurrenceId,
          status: "SCHEDULED",
          startsAt: startsAt.toISOString(),
        },
      ],
      done: true,
      rebooked: result.occurrenceId,
      consultation: "APPROVED",
      payment: ["SUCCEEDED", PRICE],
      refunds: 0,
    });
    expect(after.holds).toHaveLength(1);
    expect(after.holds[0]?.getTime()).toBeGreaterThan(
      startsAt.getTime() + HOUR_MS,
    );
    expect(before.holds[0]?.getTime()).toBeLessThan(Date.now());
  });

  it("places one session when two rebooks of the same remedy race", async () => {
    const v = await seedVoidedConsultation();

    const results = await Promise.allSettled([
      rebook(v, futureAt(4, 10)),
      rebook(v, futureAt(4, 14)),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const { sessions, rebooked } = await stateOf(v);
    expect(sessions).toHaveLength(2);
    expect(sessions[1].id).toBe(rebooked);
  });

  it("writes nothing for a stranger, an unpublished time or a time the expert is busy", async () => {
    const v = await seedVoidedConsultation();
    const busy = futureAt(4, 15);
    await seedOneToOne(
      "consultation",
      v.host,
      await seedLearner(),
      { startsAt: busy, endsAt: new Date(busy.getTime() + HOUR_MS) },
      { status: "APPROVED", isTentative: false },
    );
    const before = await stateOf(v);

    await expect(
      rebook(v, futureAt(4, 10), (await seedLearner()).userId),
    ).rejects.toMatchObject({ code: "INCIDENT_REMEDY_NOT_FOUND" });
    await expect(rebook(v, futureAt(4, 20))).rejects.toMatchObject({
      code: "INCIDENT_REBOOK_SLOT_UNAVAILABLE",
    });
    await expect(rebook(v, busy)).rejects.toMatchObject({
      code: "INCIDENT_REBOOK_SLOT_UNAVAILABLE",
    });

    expect(await stateOf(v)).toEqual(before);
  });
});

describe("taking the refund now", () => {
  const dueAt = async (v: Voided) =>
    (
      await prisma.incidentRemedy.findUniqueOrThrow({
        where: { id: v.remedyId },
      })
    ).dueAt;
  const openIds = async (buyer: SeededLearner) =>
    (await readOpenIncidentRemedies(buyer.userId)).map((r) => r.id);

  it("moves the due time once, closes the free rebook and ignores a stranger", async () => {
    const v = await seedVoidedConsultation();
    const args = { remedyId: v.remedyId, userId: v.buyer.userId };
    const original = await dueAt(v);
    expect(await openIds(v.buyer)).toEqual([v.remedyId]);

    await expect(
      bringIncidentRefundForward({ ...args, userId: randomUUID() }),
    ).rejects.toMatchObject({ code: "INCIDENT_REMEDY_NOT_FOUND" });
    expect(await dueAt(v)).toEqual(original);

    const [first, second] = await Promise.all([
      bringIncidentRefundForward(args),
      bringIncidentRefundForward(args),
    ]);

    expect(first).toEqual(second);
    const moved = await dueAt(v);
    expect(moved.getTime()).toBeLessThanOrEqual(Date.now());
    expect(first.dueAt).toBe(moved.toISOString());
    expect(await openIds(v.buyer)).toEqual([]);
    await expect(rebook(v, futureAt(4, 10))).rejects.toMatchObject({
      code: "INCIDENT_REMEDY_CLOSED",
    });
    expect((await stateOf(v)).sessions).toHaveLength(1);
  });

  it("keeps the time another request saved while this one waited", async () => {
    const v = await seedVoidedConsultation();
    const saved = new Date(Date.now() + 5_000);

    let waiting: ReturnType<typeof bringIncidentRefundForward> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.incidentRemedy.update({
        where: { id: v.remedyId },
        data: { dueAt: saved },
      });
      waiting = bringIncidentRefundForward({
        remedyId: v.remedyId,
        userId: v.buyer.userId,
      });
      await tx.$queryRaw`SELECT 1 FROM pg_sleep(0.5)`;
    });

    expect((await waiting)?.dueAt).toBe(saved.toISOString());
    expect(await dueAt(v)).toEqual(saved);
  });
});

describe("rebooking a completed paid trial", () => {
  it("returns the trial to scheduled and clears the earning's hold for its next completion", async () => {
    const host = await openExpert();
    const buyer = await seedLearner();
    const window = voidedWindow();
    const plan = await prisma.mentorshipPlan.create({
      data: {
        title: "Database tier trial plan",
        pricePaise: BigInt(PRICE),
        expertProfileId: host.expertProfileId,
      },
    });
    // Both seats predate the session, or the incident does not count them.
    const createdAt = new Date(window.startsAt.getTime() - 24 * HOUR_MS);
    const seat = { status: "CONFIRMED", createdAt } as const;
    const appointment = await prisma.appointment.create({
      data: {
        appointmentType: "TRIAL",
        occurrences: {
          create: {
            ordinal: 1,
            ...window,
            isTentative: false,
            expertProfileId: host.expertProfileId,
          },
        },
        participants: {
          create: [
            { userId: host.userId, role: "EXPERT", ...seat },
            { userId: buyer.userId, role: "LEARNER", ...seat },
          ],
        },
      },
      include: { occurrences: true },
    });
    const payment = await prisma.payment.create({
      data: {
        amountPaise: BigInt(PRICE),
        originalAmountPaise: BigInt(PRICE),
        paymentMethod: "CARD",
        paymentIntent: `order_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "SUCCEEDED",
        userId: buyer.userId,
        appointmentId: appointment.id,
        isMockPayment: true,
        legs: { create: [{ source: "CARD", amountPaise: BigInt(PRICE) }] },
      },
    });
    const trial = await prisma.trial.create({
      data: {
        learnerProfileId: buyer.learnerProfileId,
        expertProfileId: host.expertProfileId,
        mentorshipPlanId: plan.id,
        status: "SCHEDULED",
        appointmentId: appointment.id,
        paymentId: payment.id,
      },
    });
    await earn(host, payment.id, window.endsAt);
    await declareOver(window.startsAt, (await seedUser("ADMIN")).userId);
    await prisma.trial.update({
      where: { id: trial.id },
      data: { status: "COMPLETED", completedAt: new Date() },
    });
    const remedy = await theRemedy(appointment.occurrences[0].id, buyer.userId);

    const result = await rebookIncidentRemedy({
      remedyId: remedy.id,
      userId: buyer.userId,
      startsAt: futureAt(4, 11),
    });

    expect(
      await prisma.trial.findUniqueOrThrow({ where: { id: trial.id } }),
    ).toMatchObject({ status: "SCHEDULED", completedAt: null });
    expect(
      await prisma.expertEarnings.findFirstOrThrow({
        where: { paymentId: payment.id },
      }),
    ).toMatchObject({ status: "PENDING", holdUntilAt: null });
    expect(
      await prisma.appointmentOccurrence.findUniqueOrThrow({
        where: { id: result.occurrenceId },
      }),
    ).toMatchObject({
      appointmentId: appointment.id,
      completionStatus: "SCHEDULED",
    });
  });
});
