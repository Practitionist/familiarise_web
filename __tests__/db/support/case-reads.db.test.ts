/** The support reads that run inside a transaction: none queues a query on its connection, and each returns the right rows. */
import { randomUUID } from "node:crypto";
import type {
  CollaboratorRole,
  DisputeStatus,
  ParticipantStatus,
} from "@prisma/client";
import prisma from "../../../lib/prisma";
import {
  quoteCaseRefund,
  readCaseResolution,
} from "../../../lib/support/case-actions";
import {
  CASE_CHAT_SELECT,
  resolveCaseChat,
} from "../../../lib/support/chat-access";
import { getDmChannelId } from "../../../lib/stream-utils";
import { deliveringPartiesByAppointment } from "../../../lib/support/evidence-parties";
import {
  futureAt,
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "../booking/harness";
import { seedCardPayment } from "../booking/harness-plans";
import { seedHeldSeat, seedWebinar } from "../booking/harness-seats";
import { failOnQueuedPgQueries } from "../pg-queue-guard";
import { seedCase, seedUser } from "../seed";

failOnQueuedPgQueries();

const PRICE_PAISE = 100_000;

type OneToOne = "consultation" | "subscription";

async function seedPaidBooking(
  kind: OneToOne,
  participantStatus?: ParticipantStatus,
) {
  const host = await seedHost();
  const learner = await seedConsultee();
  const startsAt = futureAt(5, 9);
  const booking = await seedOneToOne(
    kind,
    host,
    learner,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      participantStatus,
      payment: { status: "SUCCEEDED", amount: PRICE_PAISE, expiresAt: null },
    },
  );
  if (!booking.payment) throw new Error("The booking has no payment");
  return { host, learner, booking, paymentId: booking.payment.id };
}

const addRefund = (
  paymentId: string,
  amountPaise: number,
  status: "SUCCEEDED" | "PENDING" | "FAILED",
) =>
  prisma.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(amountPaise),
      status,
      refundId: `rfnd_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });

const addDispute = (
  paymentId: string,
  amountPaise: number,
  status: DisputeStatus,
) =>
  prisma.dispute.create({
    data: {
      paymentId,
      amountPaise: BigInt(amountPaise),
      status,
      reason: "fraudulent",
      disputeId: `disp_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });

/** A host invited to the plan's team; `accepted` also takes the invitation. */
async function seedCollaborator(
  plan: { webinarPlanId: string } | { classPlanId: string },
  role: CollaboratorRole,
  accepted: boolean,
) {
  const member = await seedHost();
  const invitation = await prisma.collaborator.create({
    data: {
      ...plan,
      consultantProfileId: member.consultantProfileId,
      collaboratorType: "webinarPlanId" in plan ? "WEBINAR" : "CLASS",
      role,
      tier:
        role === "CO_HOST" || role === "CO_INSTRUCTOR" ? "PRESENTER" : "CREW",
      revenueShareBps: 1000,
    },
  });
  if (accepted)
    await prisma.collaborator.update({
      where: { id: invitation.id },
      data: { status: "ACCEPTED" },
    });
  return member.userId;
}

/** A payment by its own payer on the booking, hosted by its own organization. */
async function seedHostedPayment(
  appointmentId: string,
  state: { paymentStatus?: "PENDING"; deletedAt?: Date } = {},
) {
  const payer = await seedUser();
  const payment = await seedCardPayment(payer.userId, appointmentId, 50_000);
  const org = await prisma.organization.create({
    data: { name: "Host org", slug: `db-tier-${randomUUID()}` },
  });
  await prisma.payment.update({
    where: { id: payment.id },
    data: { hostOrganizationId: org.id, ...state },
  });
  return org.id;
}

/** The chat of a case on the booking, resolved on one transaction as the grant doors do. */
async function chatOnTransaction(requesterId: string, appointmentId: string) {
  const { id } = await seedCase(requesterId, { appointmentId });
  return prisma.$transaction(async (tx) =>
    resolveCaseChat(
      tx,
      await tx.supportCase.findUniqueOrThrow({
        where: { id },
        select: CASE_CHAT_SELECT,
      }),
    ),
  );
}

/** The refund quote of a case opened on the payment itself. */
async function quoteOnPaymentCase(userId: string, paymentId: string) {
  const { id } = await seedCase(userId, {
    category: "PAYMENT_ISSUE",
    subjects: [
      { subjectType: "PAYMENT", subjectId: paymentId, isPrimary: true },
    ],
  });
  return quoteCaseRefund(prisma, id, { id: "", paymentId });
}

it("reads a case's decisions, remedies, holds, evidence requests and recipients for an admin", async () => {
  const { host, learner, booking, paymentId } =
    await seedPaidBooking("consultation");
  const admin = await seedUser("ADMIN");
  const supportCase = await seedCase(learner.userId, {
    appointmentId: booking.appointmentId,
  });
  const own = { caseId: supportCase.id, clientActionId: randomUUID() };
  await prisma.supportCaseDecision.create({
    data: {
      ...own,
      decidedById: admin.userId,
      outcome: "NO_REMEDY",
      explanation: "The session ran in full",
      appealUntil: futureAt(14, 9),
    },
  });
  const refund = await addRefund(paymentId, 40_000, "SUCCEEDED");
  await prisma.supportFinancialRecommendation.create({
    data: {
      ...own,
      paymentId,
      proposedById: admin.userId,
      amountPaise: BigInt(40_000),
      reason: "The session dropped halfway",
      approved: true,
      decidedAt: new Date(),
      decidedById: admin.userId,
      refundId: refund.id,
    },
  });
  await prisma.supportCaseEvidenceRequest.create({
    data: {
      ...own,
      recipientUserId: host.userId,
      requestedById: admin.userId,
      prompt: "Send the session notes",
      dueAt: futureAt(2, 9),
    },
  });
  await prisma.supportCaseEvent.create({
    data: {
      caseId: supportCase.id,
      actorId: admin.userId,
      kind: "HOLD_APPLIED",
      toValue: paymentId,
    },
  });
  await prisma.consultantEarnings.create({
    data: {
      consultantProfileId: host.consultantProfileId,
      paymentId,
      grossAmount: BigInt(PRICE_PAISE),
      platformFeePaise: BigInt(20_000),
      consultantSharePaise: BigInt(80_000),
      status: "HELD",
      holds: { create: { reason: "SUPPORT_CASE", sourceRef: supportCase.id } },
    },
  });

  expect(await readCaseResolution(supportCase.id, admin)).toMatchObject({
    decisions: [{ outcome: "NO_REMEDY", decidedById: admin.userId }],
    recommendations: [
      {
        amountPaise: 40_000,
        refund: { id: refund.id, status: "SUCCEEDED", amountPaise: 40_000 },
      },
    ],
    holds: [{ paymentId, releasedAt: null, earningsHeld: 1 }],
    evidenceRequests: [{ recipientUserId: host.userId }],
    recipients: [{ id: host.userId }],
  });
});

it("resolves a webinar's chat and its parties on the grant door's transaction", async () => {
  const webinar = await seedWebinar({ capacity: 20 });
  const presenterId = await seedCollaborator(
    { webinarPlanId: webinar.planId },
    "CO_HOST",
    true,
  );
  const { buyer } = await seedHeldSeat(webinar, {
    status: "SUCCEEDED",
    expiresAt: null,
  });

  const chat = await chatOnTransaction(buyer.userId, webinar.appointmentId);

  expect(chat).toMatchObject({
    kind: "GROUP",
    channelId: `webinar-${webinar.webinarId}`,
    attendeeIds: [buyer.userId],
    reporterId: buyer.userId,
  });
  expect(new Set(chat.deliveringIds)).toEqual(
    new Set([webinar.host.userId, presenterId]),
  );
});

it.each<OneToOne>(["consultation", "subscription"])(
  "resolves a %s's direct chat from its plan's expert on the grant door's transaction",
  async (kind) => {
    const { host, learner, booking } = await seedPaidBooking(kind);

    expect(
      await chatOnTransaction(learner.userId, booking.appointmentId),
    ).toMatchObject({
      kind: "DM",
      channelId: getDmChannelId(host.userId, learner.userId, null),
      dmPair: [learner.userId, host.userId],
      deliveringIds: [host.userId],
      reporterId: learner.userId,
    });
  },
);

it("counts only confirmed delivery seats, the plan owner, accepted presenters and captured payments as parties", async () => {
  const webinar = await seedWebinar({ capacity: 20 });
  const onWebinar = { webinarPlanId: webinar.planId };
  const presenterId = await seedCollaborator(onWebinar, "CO_HOST", true);
  await seedCollaborator(onWebinar, "MODERATOR", true);
  const seated = await seedUser();
  const unseated = await seedUser();
  const seat = {
    appointmentId: webinar.appointmentId,
    role: "CONSULTANT",
  } as const;
  await prisma.appointmentParticipant.createMany({
    data: [
      { ...seat, userId: seated.userId, status: "ATTENDED" },
      { ...seat, userId: unseated.userId, status: "CANCELLED" },
    ],
  });
  await seedHeldSeat(webinar, { status: "SUCCEEDED", expiresAt: null });
  const hostOrgId = await seedHostedPayment(webinar.appointmentId);
  await seedHostedPayment(webinar.appointmentId, { paymentStatus: "PENDING" });
  await seedHostedPayment(webinar.appointmentId, { deletedAt: new Date() });

  const classHost = await seedHost();
  const classPlan = await prisma.classPlan.create({
    data: {
      title: "Database tier class",
      pricePaise: BigInt(50_000),
      totalSessions: 4,
      consultantProfileId: classHost.consultantProfileId,
    },
  });
  const cls = await prisma.class.create({
    data: { classPlanId: classPlan.id, status: "SCHEDULED" },
  });
  const classBooking = await prisma.appointment.create({
    data: { appointmentType: "CLASS", classId: cls.id },
  });
  // A plan has one live presenter, so the invitation still open sits on the class.
  await seedCollaborator({ classPlanId: classPlan.id }, "CO_INSTRUCTOR", false);

  // With no live expert seat, only the plan names the expert.
  const consultation = await seedPaidBooking("consultation", "CANCELLED");
  const subscription = await seedPaidBooking("subscription", "CANCELLED");
  const ownerOnly = [
    { id: classBooking.id, host: classHost },
    { id: consultation.booking.appointmentId, host: consultation.host },
    { id: subscription.booking.appointmentId, host: subscription.host },
  ];

  const parties = await deliveringPartiesByAppointment(prisma, [
    webinar.appointmentId,
    ...ownerOnly.map((booking) => booking.id),
  ]);

  expect(parties.get(webinar.appointmentId)).toEqual({
    deliveringIds: new Set([webinar.host.userId, seated.userId, presenterId]),
    presenterIds: new Set([presenterId]),
    hostOrganizationIds: new Set([hostOrgId]),
  });
  for (const { id, host } of ownerOnly)
    expect(parties.get(id)).toEqual({
      deliveringIds: new Set([host.userId]),
      presenterIds: new Set(),
      hostOrganizationIds: new Set(),
    });
});

it("quotes a refund in exact paise on a payment with refunds and disputes", async () => {
  const { learner, paymentId } = await seedPaidBooking("consultation");
  await addRefund(paymentId, 12_345, "SUCCEEDED");
  await addRefund(paymentId, 10_000, "PENDING");
  await addRefund(paymentId, 5_000, "FAILED");
  await addDispute(paymentId, 20_001, "LOST");
  await addDispute(paymentId, 7_000, "WON");

  // 100,000 less the 12,345 and 10,000 refunds and the lost 20,001 dispute.
  expect(await quoteOnPaymentCase(learner.userId, paymentId)).toMatchObject({
    refundablePaise: 57_654,
    committedPaise: 22_345,
    blocked: null,
  });
});

// Without its usage rows the payment would read as a 100% discount, which carries a note.
it.each([
  { stillUsed: 30_000, blocked: null },
  { stillUsed: 0, blocked: { code: "ALREADY_FULLY_REFUNDED" } },
])(
  "quotes a credit-funded payment with $stillUsed paise of credit still spent",
  async ({ stillUsed, blocked }) => {
    const { userId } = await seedUser();
    const payment = await prisma.payment.create({
      data: {
        amountPaise: BigInt(0),
        originalAmountPaise: BigInt(30_000),
        paymentMethod: "credits",
        paymentIntent: `free_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "SUCCEEDED",
        userId,
      },
    });
    await prisma.referralCredit.create({
      data: {
        userId,
        amountPaise: BigInt(30_000),
        usedAmountPaise: BigInt(stillUsed),
        remainingAmountPaise: BigInt(30_000 - stillUsed),
        source: "REFEREE_BONUS",
        state: "VESTED",
        vestedAt: new Date(),
        usages: {
          create: {
            paymentId: payment.id,
            amountPaise: BigInt(stillUsed),
            originalAmountPaise: BigInt(30_000),
            restoredAmountPaise: BigInt(30_000 - stillUsed),
          },
        },
      },
    });

    expect(await quoteOnPaymentCase(userId, payment.id)).toMatchObject({
      rail: "CREDITS",
      blocked,
      note: null,
    });
  },
);
