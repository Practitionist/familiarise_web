/** Disputed bookings, the rulings on their sessions and what each side owes, for the bank fee suites. */
import { randomUUID } from "node:crypto";
import type { OccurrenceOutcome } from "@prisma/client";
import { handleDisputeCreated } from "../../../app/api/webhooks/utils";
import {
  outstandingClawbackPaise,
  recoverClawbackOnPayout,
  type ClawbackPayee,
} from "../../../lib/payments/payouts/clawback-recovery";
import prisma from "../../../lib/prisma";
import { HOUR_MS } from "./harness";
import {
  CONSULTATION_PRICE_PAISE,
  seedCapturedConsultation,
} from "./harness-discovery";
import { balancePaise } from "./harness-payouts";

export const FEE = 300_000;
export const fee = (over: Record<string, unknown> = {}) => ({
  phase: "pre_arbitration",
  amount: FEE,
  currency: "INR",
  reversed: false,
  ...over,
});

export const seedShare = (paymentId: string, expertProfileId: string) =>
  prisma.expertEarnings.create({
    data: {
      expertProfileId,
      paymentId,
      grossAmountPaise: BigInt(50_000),
      platformFeePaise: BigInt(10_000),
      expertSharePaise: BigInt(40_000),
      status: "PENDING",
      holdUntilAt: new Date(Date.now() + 7 * 24 * HOUR_MS),
    },
  });

export async function dispute(gatewayPaymentId: string) {
  const disputeId = `disp_dbtier_${randomUUID()}`;
  await handleDisputeCreated(
    disputeId,
    gatewayPaymentId,
    CONSULTATION_PRICE_PAISE,
    "INR",
    "goods_not_received",
    "open",
    Math.floor(Date.now() / 1000) + 5 * 24 * 3600,
    false,
    { phase: "chargeback", webhookEventId: `evt_dbtier_${randomUUID()}` },
  );
  return disputeId;
}

/** A disputed paid consultation whose expert is paid by this payment. */
export async function disputedConsultation() {
  const { host, payment, gatewayPaymentId } = await seedCapturedConsultation();
  await seedShare(payment.id, host.expertProfileId);
  return {
    host,
    payment,
    gatewayPaymentId,
    disputeId: await dispute(gatewayPaymentId),
  };
}

/** The same booking hosted by a salaried expert: their organisation is paid for it. */
export async function salariedConsultation() {
  const booking = await disputedConsultation();
  const { id: orgId } = await prisma.organization.create({
    data: {
      name: "Salaried org",
      slug: `salaried-${randomUUID()}`,
      status: "ACTIVE",
    },
  });
  await prisma.expertEarnings.updateMany({
    where: { paymentId: booking.payment.id },
    data: { expertSharePaise: 0 },
  });
  await prisma.organizationEarnings.create({
    data: {
      organizationId: orgId,
      paymentId: booking.payment.id,
      expertProfileId: booking.host.expertProfileId,
      grossAmountPaise: 50_000,
      platformFeePaise: 10_000,
      orgSharePaise: 40_000,
      expertSharePaise: 0,
      status: "PENDING",
    },
  });
  return { ...booking, orgId };
}

export const orgOwes = (organizationId: string) =>
  outstandingClawbackPaise(prisma, { rail: "ORG", organizationId });

/** What building the payee's next payout takes of what they owe. */
export const takeFromPayout = (
  payee: ClawbackPayee,
  recoverablePaise: number,
) =>
  prisma.$transaction((tx) =>
    recoverClawbackOnPayout(tx, {
      payee,
      payoutId: randomUUID(),
      recoverablePaise,
    }),
  );

export const rule = (
  appointmentId: string,
  outcome: OccurrenceOutcome,
  confirmed: boolean,
  ordinal = 1,
) =>
  prisma.appointmentOccurrence.updateMany({
    where: { appointmentId, ordinal },
    data: {
      completionStatus: "VOIDED",
      outcome,
      outcomeAt: new Date(),
      outcomeConfirmedAt: confirmed ? new Date() : null,
    },
  });

export const owedBy = (expertProfileId: string) =>
  balancePaise("EXPERT_RECEIVABLE", expertProfileId);
