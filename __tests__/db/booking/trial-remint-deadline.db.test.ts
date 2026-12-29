/**
 * An unpaid trial whose pay link is made again keeps one deadline: the new
 * order runs to the trial's own `paymentDueAt`, so the list, the booking page
 * and the unpaid-trial sweep all name the same time.
 */
import { expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";
import { publishEveryHour, seedPaidTrialHold } from "./harness-host";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
);

import { trialHoldFacts } from "../../../lib/appointments/list-status-facts";
import { holdDeadlineOf } from "../../../lib/appointments/presentation-input";
import { remintTrialPayLink } from "../../../lib/trials/pay-link";

it("a pay link made again two hours later ends when the trial does", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Paid trial plan",
      pricePaise: BigInt(400_000),
      expertProfileId: host.expertProfileId,
      trialEnabled: true,
      trialDurationMinutes: 30,
      trialPricePaise: BigInt(20_000),
    },
  });
  const { trial, payment, buyer } = await seedPaidTrialHold(
    host,
    plan.id,
    new Date(Date.now() - 60_000),
  );
  // Booked two hours ago: 22 of its 24 hours to pay are left.
  const dueAt = new Date(Date.now() + 22 * 3_600_000);
  await prisma.trial.update({
    where: { id: trial.id },
    data: { paymentDueAt: dueAt, pendingPaymentUrl: null },
  });

  const link = await remintTrialPayLink({
    id: trial.id,
    status: "AWAITING_PAYMENT",
    pendingPaymentUrl: null,
    paymentDueAt: dueAt,
    mentorshipPlanId: plan.id,
    learnerProfile: { userId: buyer.userId },
    appointment: { id: trial.appointmentId, occurrences: [] },
  });

  expect(link).toContain(payment.id);
  const booking = await prisma.appointment.findUniqueOrThrow({
    where: { id: trial.appointmentId },
    include: { trial: true, occurrences: true, payments: true },
  });
  expect(booking.payments.map((p) => p.paymentStatus)).toEqual(["PENDING"]);
  const list = trialHoldFacts({
    paymentDueAt: booking.trial?.paymentDueAt,
    appointment: booking as Parameters<typeof trialHoldFacts>[0]["appointment"],
  }).payDeadline;
  const detail = holdDeadlineOf({
    payments: booking.payments,
    trialDueAt: booking.trial?.paymentDueAt,
    request: null,
    source: null,
  });
  expect(detail).toEqual(dueAt);
  expect(list).toEqual(dueAt);
});
