/**
 * The org-funded readers on real Postgres find an organisation's money through
 * the payment's legs: a wallet- or licence-funded booking stores no instrument
 * (`NONE`) and a WALLET or LICENSE leg, and a card payment merely tagged to the
 * org is the member's own.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { PaymentLegSource, PaymentMethod } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { orgOwnedAppointmentWhere } from "../../../lib/api/scope/list-appointments";
import { isOrgFundedByOrg } from "../../../lib/booking/org-actor";
import { orgFundedPaymentWhere } from "../../../lib/data/org-sponsored-seats";
import { readConsulteeMoneySummary } from "../../../lib/data/consultee-payments";
import { financialYearPaymentWhere } from "../../../lib/compliance/gst-turnover";
import { istFinancialYearStart } from "../../../lib/compliance/ist-period";
import { seedConsultee, seedHost } from "../booking/harness";

type Funding = {
  method: PaymentMethod;
  leg: PaymentLegSource | null;
  amountPaise: number;
  isMock: boolean;
};

async function seedFundedBooking(
  hostProfileId: string,
  learner: { userId: string; learnerProfileId: string },
  orgId: string,
  funding: Funding,
) {
  const plan = await prisma.consultationPlan.create({
    data: {
      title: `Rail ${randomUUID().slice(0, 6)}`,
      pricePaise: BigInt(100_000),
      expertProfileId: hostProfileId,
      durationInHours: 1,
    },
  });
  const consultation = await prisma.consultation.create({
    data: {
      consultationPlanId: plan.id,
      requestedById: learner.learnerProfileId,
      status: "APPROVED",
      bookingSource: "REQUEST_SUBMITTED",
    },
  });
  const appointment = await prisma.appointment.create({
    data: {
      appointmentType: "CONSULTATION",
      consultationId: consultation.id,
      organizationId: orgId,
    },
  });
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(funding.amountPaise),
      originalAmountPaise: BigInt(100_000),
      paymentMethod: funding.method,
      paymentIntent: `rail_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      capturedAt: new Date(),
      userId: learner.userId,
      appointmentId: appointment.id,
      organizationId: orgId,
      isMockPayment: funding.isMock,
      ...(funding.leg
        ? {
            legs: {
              create: [
                {
                  source: funding.leg,
                  amountPaise: BigInt(
                    funding.leg === "LICENSE" ? 0 : funding.amountPaise,
                  ),
                },
              ],
            },
          }
        : {}),
    },
  });
  return {
    paymentId: payment.id,
    appointmentId: appointment.id,
    consultationId: consultation.id,
  };
}

const WALLET: Funding = {
  method: "NONE",
  leg: "WALLET",
  amountPaise: 100_000,
  isMock: true,
};
// A licensed seat keeps the list price; its LICENSE leg carries 0 paise.
const LICENSE: Funding = {
  method: "NONE",
  leg: "LICENSE",
  amountPaise: 100_000,
  isMock: true,
};
const OWN_CARD: Funding = {
  method: "UPI",
  leg: "CARD",
  amountPaise: 118_000,
  isMock: false,
};
const MOCK_CARD: Funding = {
  method: "CARD",
  leg: "CARD",
  amountPaise: 118_000,
  isMock: true,
};

describe("org-funded readers read the legs", () => {
  it("find the wallet and licence bookings and leave the member's own card", async () => {
    const host = await seedHost();
    const learner = await seedConsultee();
    const org = await prisma.organization.create({
      data: {
        name: `Rail ${randomUUID().slice(0, 6)}`,
        slug: `rail-${randomUUID()}`,
        status: "ACTIVE",
      },
    });
    const seed = (funding: Funding) =>
      seedFundedBooking(host.expertProfileId, learner, org.id, funding);
    const wallet = await seed(WALLET);
    const licence = await seed(LICENSE);
    const ownCard = await seed(OWN_CARD);
    const mockCard = await seed(MOCK_CARD);
    const all = [wallet, licence, ownCard, mockCard];
    const paymentIds = all.map((b) => b.paymentId);
    const sorted = (...ids: string[]) => [...ids].sort();

    // The sponsored-seats reader's payment predicate.
    const funded = await prisma.payment.findMany({
      where: {
        AND: [orgFundedPaymentWhere(org.id), { id: { in: paymentIds } }],
      },
      select: { id: true },
    });
    expect(funded.map((p) => p.id).sort()).toEqual(
      sorted(wallet.paymentId, licence.paymentId),
    );

    // The org list owns the funded bookings; the tagged card ones are not its own.
    const owned = await prisma.appointment.findMany({
      where: {
        AND: [
          orgOwnedAppointmentWhere(org.id),
          { id: { in: all.map((b) => b.appointmentId) } },
        ],
      },
      select: { id: true },
    });
    expect(owned.map((a) => a.id).sort()).toEqual(
      sorted(wallet.appointmentId, licence.appointmentId),
    );

    // The act-for-org gate.
    const gate = (b: { consultationId: string }) =>
      isOrgFundedByOrg(
        {
          organizationId: org.id,
          consultationId: b.consultationId,
          mentorshipId: null,
        },
        org.id,
      );
    await expect(gate(wallet)).resolves.toBe(true);
    await expect(gate(licence)).resolves.toBe(true);
    await expect(gate(ownCard)).resolves.toBe(false);

    // The learner's month spend counts only their own money.
    const summary = await readConsulteeMoneySummary({
      consulteeId: learner.learnerProfileId,
      userId: learner.userId,
    });
    expect(summary.spentThisMonth).toEqual([
      { currency: "INR", paise: OWN_CARD.amountPaise + MOCK_CARD.amountPaise },
    ]);

    // GST turnover: a checkout-confirmed rail counts, flagged as older rows are or not; a
    // licensed seat (billed by its licence invoice) and a mock card do not.
    const walletNow = await seed({ ...WALLET, isMock: false });
    const licenceNow = await seed({ ...LICENSE, isMock: false });
    const turnoverIds = [
      ...paymentIds,
      walletNow.paymentId,
      licenceNow.paymentId,
    ];
    const turnover = await prisma.payment.findMany({
      where: {
        AND: [
          financialYearPaymentWhere(istFinancialYearStart(new Date())),
          { id: { in: turnoverIds } },
        ],
      },
      select: { id: true },
    });
    expect(turnover.map((p) => p.id).sort()).toEqual(
      sorted(wallet.paymentId, walletNow.paymentId, ownCard.paymentId),
    );
  });
});
