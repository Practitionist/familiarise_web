/**
 * A free trial whose expert never came, confirmed by an operator on real Postgres: the pair's one-trial index lets the
 * learner ask the same expert again, one strike is on record, and confirming twice changes nothing. A paid one is also
 * refunded in full, once, and counts on the staff refund limit as that refund.
 */
import { expect, it, vi } from "vitest";
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).noFlushMock(),
);
// The rendered email is not this suite's subject.
vi.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));

import prisma from "../../../lib/prisma";
import { randomUUID } from "node:crypto";
import { confirmSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { sessionRefundCharges } from "../../../lib/backoffice/session-refund-charges";
import { HOUR_MS, seedLearner, seedHost } from "./harness";
import { refundOnRowsEachTest } from "./harness-refunds";

refundOnRowsEachTest();

async function missedTrial(paidPaise?: number) {
  const host = await seedHost();
  const learner = await seedLearner();
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Missed trial plan",
      pricePaise: BigInt(100_000),
      expertProfileId: host.expertProfileId,
    },
  });
  const request = (status: "SCHEDULED" | "COMPLETED", appointmentId?: string) =>
    prisma.trial.create({
      data: {
        learnerProfileId: learner.learnerProfileId,
        expertProfileId: host.expertProfileId,
        mentorshipPlanId: plan.id,
        status,
        appointmentId,
      },
    });
  const startsAt = new Date(Date.now() - 60 * HOUR_MS);
  const appointment = await prisma.appointment.create({
    data: {
      appointmentType: "TRIAL",
      occurrences: {
        create: {
          ordinal: 1,
          startsAt,
          endsAt: new Date(startsAt.getTime() + HOUR_MS / 2),
          isTentative: false,
          expertProfileId: host.expertProfileId,
          completionStatus: "VOIDED",
          voidedAt: new Date(startsAt.getTime() + HOUR_MS),
          outcome: "HOST_ABSENT",
          outcomeAt: new Date(startsAt.getTime() + HOUR_MS),
        },
      },
    },
    include: { occurrences: true },
  });
  const trial = await request("COMPLETED", appointment.id);
  if (paidPaise) {
    const price = BigInt(paidPaise);
    const payment = await prisma.payment.create({
      data: {
        amountPaise: price,
        originalAmountPaise: price,
        paymentMethod: "CARD",
        paymentIntent: `pay_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "SUCCEEDED",
        userId: learner.userId,
        appointmentId: appointment.id,
        isMockPayment: true,
        legs: { create: [{ source: "CARD", amountPaise: price }] },
      },
    });
    await prisma.trial.update({
      where: { id: trial.id },
      data: { paymentId: payment.id },
    });
  }
  const occurrenceId = appointment.occurrences[0].id;
  const confirm = () =>
    prisma.$transaction((tx) =>
      confirmSessionOutcome(tx, {
        occurrenceId,
        outcome: "HOST_ABSENT",
      }),
    );
  return { host, trial, request, confirm, occurrenceId };
}

it("frees the pair and strikes the expert once", async () => {
  const { host, trial, request, confirm } = await missedTrial();
  await expect(request("SCHEDULED")).rejects.toMatchObject({ code: "P2002" });

  await confirm();
  await expect(confirm()).rejects.toMatchObject({ code: "SESSION_MOVED" });

  await expect(
    prisma.trial.findUniqueOrThrow({ where: { id: trial.id } }),
  ).resolves.toMatchObject({ status: "CANCELLED" });
  await expect(request("SCHEDULED")).resolves.toMatchObject({
    status: "SCHEDULED",
  });
  expect(
    await prisma.systemEvent.count({
      where: { correlationId: `expert-reliability:${host.expertProfileId}` },
    }),
  ).toBe(1);
});

it("refunds a paid one in full once, cancels it, and settles its session", async () => {
  const { trial, request, confirm, occurrenceId } = await missedTrial(59_000);
  await expect(
    sessionRefundCharges(prisma, occurrenceId, "HOST_ABSENT"),
  ).resolves.toMatchObject([{ newPaise: 59_000 }]);

  const confirmed = await confirm();
  await confirmed.afterCommit?.();
  await expect(confirm()).rejects.toMatchObject({ code: "SESSION_MOVED" });

  const paid = await prisma.trial.findUniqueOrThrow({
    where: { id: trial.id },
    select: {
      status: true,
      payment: {
        select: {
          refundOwedKey: true,
          refunds: { select: { amountPaise: true } },
        },
      },
    },
  });
  expect(paid.status).toBe("CANCELLED");
  expect(paid.payment?.refundOwedKey).toBeNull();
  expect(paid.payment?.refunds.map((r) => Number(r.amountPaise))).toEqual([
    59_000,
  ]);
  await expect(
    prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: occurrenceId },
      select: { seatsSettledAt: true },
    }),
  ).resolves.toMatchObject({ seatsSettledAt: expect.any(Date) });
  await expect(
    sessionRefundCharges(prisma, occurrenceId, "HOST_ABSENT"),
  ).resolves.toEqual([]);
  await expect(request("SCHEDULED")).resolves.toMatchObject({
    status: "SCHEDULED",
  });
});
