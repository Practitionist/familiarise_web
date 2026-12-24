/**
 * An invoice-funded booking whose sponsor was unverified parks its earnings
 * PENDING_TRUST, where the member-overage hold never reaches them. On real
 * Postgres: while the member's overage is unpaid, neither the sponsor's trust
 * release, the release run nor a batch moves either rail's earning; once it
 * is paid the release run does.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedConsultee, seedHost, seedOneToOne } from "./harness";
import { seedUnpaidMemberOverage } from "./harness-overage";

vi.mock("../../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/cron/with-cron-lock")>(
    "../../../lib/cron/with-cron-lock",
  )),
  withCronLock: (
    await vi.importActual<typeof import("../../fixtures/lock-mocks.vt")>(
      "../../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
}));

import { releaseSponsorTrustPark } from "../../../lib/payments/payouts/trust-park";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import { checkPayoutEligibility } from "../../../lib/payments/payouts/payout-service";
import { getOrgPayoutEligibility } from "../../../lib/payments/payouts/org-payout-service";

const PRICE = 100_000;

/**
 * A delivered ₹1,000 consultation the sponsor's invoice funds, with a matured
 * PENDING_TRUST earning on each rail and the member's ₹236 overage unpaid.
 */
async function seedTrustParkedParent() {
  const host = await seedHost();
  const buyer = await seedConsultee();
  const startsAt = new Date(Date.now() - 3 * 24 * HOUR_MS);
  const booking = await seedOneToOne(
    "consultation",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "COMPLETED", isTentative: false, completionStatus: "COMPLETED" },
  );
  const sponsor = await prisma.organization.create({
    data: { name: "Sponsor", slug: `sponsor-${randomUUID()}` },
    select: { id: true },
  });
  const hostOrg = await prisma.organization.create({
    data: { name: "Host org", slug: `host-${randomUUID()}` },
    select: { id: true },
  });
  const parent = await prisma.payment.create({
    data: {
      amountPaise: BigInt(PRICE),
      originalAmountPaise: BigInt(PRICE),
      paymentMethod: "NONE",
      paymentIntent: `invoice_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      appointmentId: booking.appointmentId,
      organizationId: sponsor.id,
      isMockPayment: true,
      legs: {
        create: [{ source: "INVOICE_ACCRUAL", amountPaise: BigInt(PRICE) }],
      },
      expiresAt: null,
    },
    select: { id: true, amountPaise: true },
  });
  const matured = new Date(Date.now() - HOUR_MS);
  const consultantEarning = await prisma.expertEarnings.create({
    data: {
      expertProfileId: host.expertProfileId,
      paymentId: parent.id,
      grossAmountPaise: BigInt(PRICE),
      platformFeePaise: BigInt(20_000),
      expertSharePaise: BigInt(70_000),
      status: "PENDING_TRUST",
      holdUntilAt: matured,
    },
    select: { id: true },
  });
  const orgEarning = await prisma.organizationEarnings.create({
    data: {
      organizationId: hostOrg.id,
      paymentId: parent.id,
      grossAmountPaise: BigInt(PRICE),
      platformFeePaise: BigInt(20_000),
      orgSharePaise: BigInt(10_000),
      expertSharePaise: BigInt(70_000),
      status: "PENDING_TRUST",
      holdUntilAt: matured,
    },
    select: { id: true },
  });
  const side = await seedUnpaidMemberOverage(
    { id: parent.id, amountPaise: Number(parent.amountPaise) },
    buyer.userId,
  );
  return {
    sponsorId: sponsor.id,
    hostOrgId: hostOrg.id,
    expertProfileId: host.expertProfileId,
    consultantEarningId: consultantEarning.id,
    orgEarningId: orgEarning.id,
    sideId: side.id,
  };
}

type Seeded = Awaited<ReturnType<typeof seedTrustParkedParent>>;

const statuses = async (s: Seeded) => ({
  consultant: (
    await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: s.consultantEarningId },
      select: { status: true },
    })
  ).status,
  org: (
    await prisma.organizationEarnings.findUniqueOrThrow({
      where: { id: s.orgEarningId },
      select: { status: true },
    })
  ).status,
});

it("an unpaid member overage keeps both rails' trust-parked earnings out of READY and out of a batch until it is paid", async () => {
  const s = await seedTrustParkedParent();

  const trust = await prisma.$transaction((tx) =>
    releaseSponsorTrustPark(tx, s.sponsorId),
  );
  expect(trust.ready).toBe(0);
  expect(await statuses(s)).toEqual({ consultant: "PENDING", org: "PENDING" });

  await releaseEarningsFromHold();
  expect(await statuses(s)).toEqual({ consultant: "PENDING", org: "PENDING" });

  // A row already READY when the overage was recorded is not batched either.
  await prisma.expertEarnings.update({
    where: { id: s.consultantEarningId },
    data: { status: "READY" },
    select: { id: true },
  });
  await prisma.organizationEarnings.update({
    where: { id: s.orgEarningId },
    data: { status: "READY" },
    select: { id: true },
  });
  await prisma.organizationPayoutAccount.create({
    data: {
      organizationId: s.hostOrgId,
      accountHolderName: "Host org",
      accountNumberLast4: "1234",
      bankName: "Database tier bank",
      status: "VERIFIED",
    },
    select: { id: true },
  });
  expect((await checkPayoutEligibility(s.expertProfileId)).readyAmount).toBe(0);
  expect((await getOrgPayoutEligibility(s.hostOrgId)).readyAmount).toBe(0);

  // The member pays: the overage is charged and nothing holds the parent any more.
  await prisma.payment.update({
    where: { id: s.sideId },
    data: { paymentStatus: "SUCCEEDED" },
    select: { id: true },
  });
  await prisma.overageEvent.updateMany({
    where: { paymentId: s.sideId, chargeStatus: "PENDING" },
    data: { chargeStatus: "CHARGED", settledAt: new Date() },
  });
  expect(
    (await checkPayoutEligibility(s.expertProfileId)).readyAmount,
  ).toBeGreaterThan(0);
  expect(
    (await getOrgPayoutEligibility(s.hostOrgId)).readyAmount,
  ).toBeGreaterThan(0);
});

it("once the overage is paid, the trust release moves a matured row to READY on both rails", async () => {
  const s = await seedTrustParkedParent();
  await prisma.payment.update({
    where: { id: s.sideId },
    data: { paymentStatus: "SUCCEEDED" },
    select: { id: true },
  });
  await prisma.overageEvent.updateMany({
    where: { paymentId: s.sideId, chargeStatus: "PENDING" },
    data: { chargeStatus: "CHARGED", settledAt: new Date() },
  });

  const trust = await prisma.$transaction((tx) =>
    releaseSponsorTrustPark(tx, s.sponsorId),
  );

  expect(trust.ready).toBe(2);
  expect(await statuses(s)).toEqual({ consultant: "READY", org: "READY" });
});
