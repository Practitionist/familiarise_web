/** Chat-channel seeds for the database tier: organisations, paid and sponsored seats, and presenters. */
import { randomUUID } from "node:crypto";
import type { ParticipantStatus, PaymentStatus } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { seedSeatBuyer, type SeededWebinar } from "../booking/harness-seats";

export async function seedOrg(status: "ACTIVE" | "DEACTIVATED" = "ACTIVE") {
  return prisma.organization.create({
    data: {
      name: "Database tier org",
      slug: `db-tier-${randomUUID()}`,
      status,
    },
    select: { id: true },
  });
}

/** A buyer's seat on the webinar, with its payment when given, paid for by `sponsorOrganizationId` when set. */
export async function seat(
  webinar: SeededWebinar,
  status: ParticipantStatus,
  payment?: { status: PaymentStatus; refundOwed?: boolean },
  sponsorOrganizationId: string | null = null,
) {
  const buyer = await seedSeatBuyer();
  const paid = payment
    ? await prisma.payment.create({
        data: {
          amountPaise: 50_000,
          originalAmountPaise: 50_000,
          paymentMethod: "CARD",
          paymentIntent: `order_dbtier_${randomUUID()}`,
          paymentGateway: "RAZORPAY",
          paymentStatus: payment.status,
          userId: buyer.userId,
          appointmentId: webinar.appointmentId,
          isMockPayment: true,
          refundOwedKey: payment.refundOwed ? `owed-${randomUUID()}` : null,
          legs: { create: [{ source: "CARD", amountPaise: 50_000 }] },
        },
      })
    : null;
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId: buyer.userId,
      role: "LEARNER",
      status,
      paymentId: paid?.id ?? null,
      organizationId: sponsorOrganizationId,
    },
  });
  return buyer.userId;
}

/** A paid seat a new organisation sponsored for one of its active members, on a plan in `hostOrganizationId`. */
export async function sponsoredSeat(
  webinar: SeededWebinar,
  hostOrganizationId: string | null,
) {
  const sponsor = await seedOrg();
  if (hostOrganizationId) {
    await prisma.webinarPlan.update({
      where: { id: webinar.planId },
      data: { organizationId: hostOrganizationId },
    });
  }
  const buyer = await seat(
    webinar,
    "CONFIRMED",
    { status: "SUCCEEDED" },
    sponsor.id,
  );
  const learner = await prisma.learnerProfile.findUniqueOrThrow({
    where: { userId: buyer },
    select: { id: true },
  });
  const membership = await prisma.orgMembership.create({
    data: {
      organizationId: sponsor.id,
      userId: buyer,
      role: "MEMBER",
      persona: "LEARNER",
      learnerProfileId: learner.id,
      status: "ACTIVE",
    },
    select: { id: true },
  });
  const leave = (status: "REMOVED" | "SUSPENDED" | "PENDING" = "REMOVED") =>
    prisma.orgMembership.update({
      where: { id: membership.id },
      data: { status },
    });
  return { sponsor, buyer, leave };
}

/** A co-host invited to present on the webinar plan, not yet answered. */
export async function invitePresenter(
  webinarPlanId: string,
  expertProfileId: string,
) {
  const collaborator = await prisma.collaborator.create({
    data: {
      expertProfileId,
      collaboratorType: "WEBINAR",
      webinarPlanId,
      role: "CO_HOST",
      tier: "PRESENTER",
      revenueShareBps: 1000,
    },
  });
  return collaborator.id;
}

/** An accepted co-host who presents on the webinar plan. */
export async function acceptedPresenter(
  webinarPlanId: string,
  expertProfileId: string,
) {
  await prisma.collaborator.update({
    where: { id: await invitePresenter(webinarPlanId, expertProfileId) },
    data: { status: "ACCEPTED" },
  });
}
