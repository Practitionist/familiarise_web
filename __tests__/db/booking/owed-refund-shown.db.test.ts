/**
 * A refund recorded with a cancel and not sent yet: the learner's booking page and Billing
 * say it is on its way, from the stored amount, and once it is sent it is not counted twice.
 */
import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { readAppointmentDetail } from "../../../lib/data/appointment-detail";
import { readConsulteePayments } from "../../../lib/data/consultee-payments";
import { toPresentationInput } from "../../../lib/appointments/presentation-input";
import {
  deriveBookingPresentation,
  derivePaymentPresentation,
} from "../../../lib/dashboard/money-state";
import {
  futureAt,
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "./harness";

const zone = { viewerZone: "Asia/Kolkata" };

async function cancelledWithOwed(owedPaise: number | null) {
  const learner = await seedConsultee();
  const startsAt = futureAt(4, 13);
  const booking = await seedOneToOne(
    "consultation",
    await seedHost(),
    learner,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "CANCELLED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  const payment = await prisma.payment.update({
    where: { id: booking.payment!.id },
    data: {
      refundOwedPaise: owedPaise,
      refundOwedKey: `cancel:${booking.appointmentId}`,
      refundOwedAt: new Date(),
    },
  });
  return { learner, booking, payment };
}

async function shown(s: Awaited<ReturnType<typeof cancelledWithOwed>>) {
  const detail = await readAppointmentDetail(s.booking.appointmentId);
  const billing = (status: "paid" | "refunded" | null) =>
    readConsulteePayments({
      consulteeId: s.learner.learnerProfileId,
      userId: s.learner.userId,
      orgScope: { kind: "personal" },
      query: { status },
    });
  const [all, paid, refunded] = await Promise.all([
    billing(null),
    billing("paid"),
    billing("refunded"),
  ]);
  return {
    page: deriveBookingPresentation(
      toPresentationInput(detail!, {
        viewerId: s.learner.userId,
        names: { payer: "you", consultant: "Asha" },
        sponsorOrgName: null,
      }),
      "LEARNER",
      zone,
    ).moneyState,
    billing: derivePaymentPresentation(
      all.payments[0].presentation,
      "LEARNER",
      zone,
    ).moneyState,
    chips: { paid: paid.total, refunded: refunded.total },
  };
}

it("a whole refund not sent yet reads as on its way on the booking and in Billing", async () => {
  const s = await cancelledWithOwed(100_000);
  const onItsWay = {
    state: "REFUND_PENDING",
    line: expect.stringMatching(/^₹1,000\.00 refund on its way/),
  };
  const sent = {
    page: onItsWay,
    billing: onItsWay,
    chips: { paid: 0, refunded: 1 },
  };
  expect(await shown(s)).toMatchObject(sent);

  await prisma.refund.create({
    data: {
      paymentId: s.payment.id,
      amountPaise: BigInt(100_000),
      status: "PENDING",
      refundId: `rfnd_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });
  expect(await shown(s)).toMatchObject(sent);
});

it("part of the charge owed reads as partly refunded, and nothing owed as paid", async () => {
  expect(await shown(await cancelledWithOwed(50_000))).toMatchObject({
    billing: {
      state: "PARTIALLY_REFUNDED",
      line: expect.stringContaining("₹500.00 refund on its way"),
    },
  });
  expect(await shown(await cancelledWithOwed(null))).toMatchObject({
    billing: { state: "PAID" },
    chips: { paid: 1, refunded: 0 },
  });
});
