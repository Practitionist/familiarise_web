/**
 * What an erasure must clear and what it must keep, side by side: tax identity, the referral code,
 * the person's own words on bookings, and the text of plans nobody booked.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import "../fixtures/erasure-vendors-succeed.vt";
import prisma, { type Tx } from "../../lib/prisma";
import { fakeStorage, PDF_BYTES } from "../fixtures/fake-object-storage";
import type { Subject } from "../fixtures/erasure-inventory";
import {
  seedConsultee,
  seedHost,
  seedOneToOne,
  type SeededHost,
} from "./booking/harness";
import {
  clientOf,
  holdOpen,
  seedSubject,
  someoneWaits,
} from "./erasure-harness";
import { relaxedInsert } from "./relaxed-insert-harness";
import { inRolledBackTransaction } from "./rollback-harness";
import { pastHour } from "./stream/harness-rooms.vt";
import { seedUser } from "./seed";

import {
  redriveErasedUserStoredFiles,
  scrubUser,
} from "../../lib/compliance/erasure/scrub-user";
import { createOrReuseSupportCase } from "../../lib/support/case-service";

/** Erases `userId` after `seed`, and answers what `read` finds; nothing is committed. */
function afterErasing<T>(
  userId: string,
  seed: (tx: Tx) => Promise<unknown>,
  read: (tx: Tx) => Promise<T>,
): Promise<T> {
  return inRolledBackTransaction(async (tx) => {
    await seed(tx);
    await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = origin`);
    await scrubUser(clientOf(tx), userId, { selfService: true });
    return read(tx);
  });
}

describe("tax identity", () => {
  async function identityAfter(seed: (tx: Tx, host: SeededHost) => unknown) {
    const host = await seedHost();
    await prisma.expertProfile.update({
      where: { id: host.expertProfileId },
      data: { udyamNumber: "UDYAM-MH-01-0000001" },
    });
    await prisma.expertTaxInfo.create({
      data: {
        expertProfileId: host.expertProfileId,
        panEncrypted: Buffer.from("secret"),
        panLast4: "123A",
        gstin: "27ABCDE1234F1Z5",
      },
    });
    return afterErasing(
      host.userId,
      async (tx) => seed(tx, host),
      async (tx) => ({
        rows: await tx.expertTaxInfo.count({
          where: { expertProfileId: host.expertProfileId },
        }),
        udyam: (
          await tx.expertProfile.findUniqueOrThrow({
            where: { id: host.expertProfileId },
            select: { udyamNumber: true },
          })
        ).udyamNumber,
      }),
    );
  }

  it("goes when nothing was ever earned", async () => {
    expect(await identityAfter(() => undefined)).toEqual({
      rows: 0,
      udyam: null,
    });
  });

  it("goes though the only payment was refunded", async () => {
    const result = await identityAfter(async (tx, host) => {
      const booking = await paidBooking(host);
      await relaxedInsert(tx, "Refund", { paymentId: booking.payment!.id });
    });
    expect(result).toEqual({ rows: 0, udyam: null });
  });

  it.each([
    "ExpertEarnings",
    "OrganizationEarnings",
    "ExpertPayout",
    "TDSRecord",
    "TdsAdjustment",
  ])("stays with a row in %s", async (table) => {
    const result = await identityAfter((tx, host) =>
      relaxedInsert(tx, table, { expertProfileId: host.expertProfileId }),
    );
    expect(result).toEqual({ rows: 1, udyam: "UDYAM-MH-01-0000001" });
  });

  it.each([
    ["a session", async (_tx: Tx, host: SeededHost) => paidBooking(host)],
    [
      "a product",
      async (tx: Tx, host: SeededHost) => {
        const productId = randomUUID();
        await relaxedInsert(tx, "DigitalProduct", {
          id: productId,
          expertProfileId: host.expertProfileId,
          slug: productId,
          title: "Sold",
        });
        await relaxedInsert(tx, "DigitalProductPurchase", {
          productId,
          buyerId: (await seedUser()).userId,
          amountPaise: 50_000,
          status: "SUCCEEDED",
        });
      },
    ],
  ])(
    "stays when %s was paid for and its earning is not posted yet",
    async (_what, sell) => {
      expect(await identityAfter(sell)).toMatchObject({ rows: 1 });
    },
  );
});

function paidBooking(host: SeededHost) {
  return seedConsultee().then((learner) =>
    seedOneToOne("consultation", host, learner, pastHour(30), {
      status: "COMPLETED",
      isTentative: false,
      completionStatus: "COMPLETED",
      payment: { status: "SUCCEEDED", expiresAt: null },
    }),
  );
}

describe("the referral code", () => {
  async function codeAfter(used: boolean) {
    const { userId } = await seedUser();
    const { id } = await prisma.referralCode.create({
      data: {
        userId,
        code: `ASHA${randomUUID().slice(0, 8)}`,
        customCode: `ASHARAO${randomUUID().slice(0, 8)}`,
        totalEarnedPaise: 0,
      },
    });
    const referred = await seedUser();
    return afterErasing(
      userId,
      async (tx) => {
        if (used) {
          await tx.referral.create({
            data: { referralCodeId: id, referredUserId: referred.userId },
          });
        }
      },
      async (tx) => ({
        code: await tx.referralCode.findUnique({
          where: { id },
          select: { code: true, customCode: true, isActive: true },
        }),
        referrals: await tx.referral.count({ where: { referralCodeId: id } }),
      }),
    );
  }

  it("goes when nobody used it", async () => {
    expect(await codeAfter(false)).toEqual({ code: null, referrals: 0 });
  });

  it("is random and off when a referral points at it, and the referral stays", async () => {
    const { code, referrals } = await codeAfter(true);
    expect(code).toEqual({
      code: expect.not.stringMatching(/asha/i),
      customCode: null,
      isActive: false,
    });
    expect(referrals).toBe(1);
  });
});

const MINE = "The person's own words";
const THEIRS = "The other party's words";

type Kind = "consultation" | "subscription";
type Side = "learner" | "host";

/** A finished, paid booking on which both sides have written, and the person is on `side`. */
async function writtenBooking(kind: Kind, side: Side) {
  const host = await seedHost();
  const learner = await seedConsultee();
  const booking = await seedOneToOne(kind, host, learner, pastHour(30), {
    status: "COMPLETED",
    isTentative: false,
    completionStatus: "COMPLETED",
    payment: { status: "SUCCEEDED", expiresAt: null },
  });
  const [me, other] =
    side === "learner"
      ? [learner.userId, host.userId]
      : [host.userId, learner.userId];
  const words = {
    requestNotes: side === "learner" ? MINE : THEIRS,
    cancellationNotes: MINE,
    cancelledById: me,
  };
  if (booking.consultationId) {
    await prisma.consultation.update({
      where: { id: booking.consultationId },
      data: words,
    });
  } else {
    await prisma.mentorship.update({
      where: { id: booking.mentorshipId! },
      data: words,
    });
  }
  const { appointmentId, occurrenceId: appointmentOccurrenceId } = booking;
  const feedback = [];
  for (const [userId, comment] of [
    [me, MINE],
    [other, THEIRS],
  ]) {
    const isHost = userId === host.userId;
    feedback.push(
      await prisma.appointmentFeedback.create({
        data: {
          userId,
          appointmentId,
          appointmentOccurrenceId,
          rating: 2,
          comment,
          raterRole: isHost ? "PROVIDER" : "LEARNER",
        },
      }),
    );
    await prisma.rescheduleRequest.create({
      data: {
        appointmentId,
        initiatorRole: isHost ? "EXPERT" : "LEARNER",
        initiatedById: userId,
        reason: comment,
        resolvedById: me,
        resolutionNote: "A marker of ours",
        status: "WITHDRAWN",
        expiresAt: new Date(),
      },
    });
  }
  return {
    me,
    other,
    feedbackId: feedback[0].id,
    paymentId: booking.payment!.id,
    appointmentId,
    occurrenceId: appointmentOccurrenceId,
    texts: async (tx: Tx) => {
      const request = {
        select: { requestNotes: true, cancellationNotes: true },
      };
      const row = await tx.appointment.findUniqueOrThrow({
        where: { id: appointmentId },
        select: {
          consultation: request,
          mentorship: request,
          feedbackEntries: { select: { userId: true, comment: true } },
          rescheduleRequests: {
            select: { initiatedById: true, reason: true, resolutionNote: true },
          },
        },
      });
      const by = (userId: string) => ({
        comment: row.feedbackEntries.find((f) => f.userId === userId)?.comment,
        reason: row.rescheduleRequests.find((r) => r.initiatedById === userId)
          ?.reason,
      });
      return {
        mine: by(me),
        theirs: by(other),
        marker: row.rescheduleRequests.map((r) => r.resolutionNote),
        ...(row.consultation ?? row.mentorship),
      };
    },
  };
}

const CLEARED = { comment: null, reason: null };
const KEPT = { comment: MINE, reason: MINE };
const OTHERS = {
  theirs: { comment: THEIRS, reason: THEIRS },
  marker: ["A marker of ours", "A marker of ours"],
};

describe("the person's words on a booking", () => {
  it.each<[Kind, Side]>([
    ["consultation", "learner"],
    ["subscription", "learner"],
    ["consultation", "host"],
    ["subscription", "host"],
  ])(
    "go from a %s, as its %s, and the other party's stay",
    async (kind, side) => {
      const booking = await writtenBooking(kind, side);
      expect(
        await afterErasing(booking.me, async () => undefined, booking.texts),
      ).toEqual({
        mine: CLEARED,
        ...OTHERS,
        requestNotes: side === "learner" ? null : THEIRS,
        cancellationNotes: null,
      });
    },
  );

  it("stay when somebody else cancelled", async () => {
    const booking = await writtenBooking("consultation", "learner");
    const after = await afterErasing(
      booking.me,
      (tx) =>
        tx.consultation.updateMany({
          where: { appointment: { id: booking.appointmentId } },
          data: { cancelledById: booking.other, cancellationNotes: THEIRS },
        }),
      booking.texts,
    );
    expect(after).toMatchObject({ mine: CLEARED, cancellationNotes: THEIRS });
  });

  type Written = Awaited<ReturnType<typeof writtenBooking>>;
  const report = (status: string) => (tx: Tx, b: Written) =>
    relaxedInsert(tx, "ModerationReport", {
      reportedById: b.other,
      targetUserId: b.me,
      status,
    });
  const evidence: [string, (tx: Tx, b: Written) => Promise<unknown>][] = [
    [
      "a dispute",
      (tx, b) => relaxedInsert(tx, "Dispute", { paymentId: b.paymentId }),
    ],
    [
      "a refund",
      (tx, b) => relaxedInsert(tx, "Refund", { paymentId: b.paymentId }),
    ],
    [
      "a support case about the booking",
      (tx, b) =>
        relaxedInsert(tx, "SupportCase", { appointmentId: b.appointmentId }),
    ],
    [
      "a closed support case about its session",
      (tx, b) =>
        relaxedInsert(tx, "SupportCase", {
          appointmentOccurrenceId: b.occurrenceId,
          status: "CLOSED",
        }),
    ],
    ...(["APPOINTMENT", "OCCURRENCE", "PAYMENT"] as const).map(
      (subjectType): [string, (tx: Tx, b: Written) => Promise<unknown>] => [
        `a support case that names its ${subjectType}`,
        (tx, b) =>
          relaxedInsert(tx, "SupportCaseSubject", {
            subjectType,
            subjectId: {
              APPOINTMENT: b.appointmentId,
              OCCURRENCE: b.occurrenceId,
              PAYMENT: b.paymentId,
            }[subjectType],
          }),
      ],
    ),
    ["an undecided report between the two", report("PENDING")],
    ["a decided report between the two", report("ACTION_TAKEN")],
    [
      "a report the person filed about the other",
      (tx, b) =>
        relaxedInsert(tx, "ModerationReport", {
          reportedById: b.me,
          targetUserId: b.other,
          status: "DISMISSED",
        }),
    ],
    [
      "a moderation action on their comment",
      (tx, b) =>
        relaxedInsert(tx, "ModerationAction", { feedbackId: b.feedbackId }),
    ],
  ];

  it.each(evidence)("stay as evidence in %s", async (_what, file) => {
    const booking = await writtenBooking("consultation", "learner");
    expect(
      await afterErasing(booking.me, (tx) => file(tx, booking), booking.texts),
    ).toEqual({
      mine: KEPT,
      ...OTHERS,
      requestNotes: MINE,
      cancellationNotes: MINE,
    });
  });

  it.each(evidence)(
    "go when %s is about another booking",
    async (_what, file) => {
      const booking = await writtenBooking("consultation", "learner");
      const elsewhere = await writtenBooking("consultation", "learner");
      expect(
        await afterErasing(
          booking.me,
          (tx) => file(tx, elsewhere),
          booking.texts,
        ),
      ).toMatchObject({ mine: CLEARED, requestNotes: null });
    },
  );
});

describe("evidence that another transaction is writing during the erasure", () => {
  type Written = Awaited<ReturnType<typeof writtenBooking>>;
  const racing: [string, (tx: Tx, b: Written) => Promise<unknown>][] = [
    [
      "a support case",
      (tx, b) => supportCase(tx, { appointmentId: b.appointmentId }, b.other),
    ],
    [
      "a refund",
      (tx, b) =>
        tx.refund.create({
          data: {
            paymentId: b.paymentId,
            amountPaise: BigInt(100),
            status: "PENDING",
            refundId: `rfnd_${randomUUID()}`,
            paymentGateway: "RAZORPAY",
          },
        }),
    ],
    [
      "a moderation action on their comment",
      (tx, b) =>
        tx.moderationAction.create({
          data: {
            feedbackId: b.feedbackId,
            actionType: "FEEDBACK_EXCLUDED_FROM_AGGREGATE",
          },
        }),
    ],
  ];

  it.each(racing)(
    "keeps the words when %s commits after the scrub",
    async (_what, file) => {
      const booking = await writtenBooking("consultation", "learner");
      const filing = await holdOpen((tx) => file(tx, booking));
      await scrubUser(prisma, booking.me, { selfService: true });
      await filing.release();
      await redriveErasedUserStoredFiles(prisma, booking.me);

      expect(await booking.texts(prisma as unknown as Tx)).toEqual({
        mine: KEPT,
        ...OTHERS,
        requestNotes: MINE,
        cancellationNotes: MINE,
      });
    },
  );

  it("clears the words on the next pass when the other transaction left nothing", async () => {
    const booking = await writtenBooking("consultation", "learner");
    const busy = await holdOpen(
      (tx) =>
        tx.$queryRaw`SELECT 1 FROM "Payment" WHERE "id" = ${booking.paymentId}::uuid FOR UPDATE`,
    );
    const { vendorFailures } = await scrubUser(prisma, booking.me, {
      selfService: true,
    });
    expect(vendorFailures).toContainEqual(
      expect.stringMatching(/^booking_words: /),
    );
    await busy.release();
    await redriveErasedUserStoredFiles(prisma, booking.me);

    expect(await booking.texts(prisma as unknown as Tx)).toMatchObject({
      mine: CLEARED,
      requestNotes: null,
      cancellationNotes: null,
    });
  });

  it("a case that only names the payment waits while its booking's words are cleared", async () => {
    const booking = await writtenBooking("consultation", "learner");
    const clearing = await holdOpen(
      (tx) =>
        tx.$queryRaw`SELECT 1 FROM "Appointment" WHERE "id" = ${booking.appointmentId}::uuid FOR UPDATE`,
    );
    const filing = createOrReuseSupportCase({
      requesterUserId: booking.other,
      submitterUserId: booking.other,
      title: "About a payment",
      description: "I was charged twice",
      category: "GENERAL_INQUIRY",
      activeChannel: "HUMAN",
      subjects: [{ subjectType: "PAYMENT", subjectId: booking.paymentId }],
    });
    await someoneWaits();
    await clearing.release();
    await expect(filing).resolves.toMatchObject({ reused: false });
  });
});

/** A case somebody opened; `about` says what about, and whether it is over. */
function supportCase(
  tx: Tx,
  about: Partial<Prisma.SupportCaseUncheckedCreateInput>,
  requesterUserId: string,
) {
  return tx.supportCase.create({
    data: {
      referenceNumber: randomUUID().slice(0, 18),
      title: "A case",
      category: "GENERAL_INQUIRY",
      description: "What happened",
      requesterUserId,
      submitterUserId: requesterUserId,
      ...about,
    },
  });
}

describe("a file the person gave as support evidence", () => {
  it.each([
    ["an open case", {}],
    [
      "a closed case under legal hold",
      { closedAt: new Date("2020-01-01"), legalHoldAt: new Date() },
    ],
    ["a case that closed yesterday", { closedAt: new Date() }],
  ])("outlives the scrub and the retry on %s", async (_what, about) => {
    const { userId } = await seedUser();
    const { id: caseId } = await prisma.$transaction((tx) =>
      supportCase(tx, about, userId),
    );
    const storagePath = `support-cases/${caseId}/${randomUUID()}`;
    fakeStorage.put("support-attachments", storagePath, PDF_BYTES);
    const { id } = await prisma.supportCaseAttachment.create({
      data: {
        caseId,
        uploadedById: userId,
        originalName: "asha-statement.pdf",
        mimeType: "application/pdf",
        fileSize: PDF_BYTES.length,
        storagePath,
        completedAt: new Date(),
      },
    });

    await scrubUser(prisma, userId, { selfService: true });
    await redriveErasedUserStoredFiles(prisma, userId);

    expect(
      await prisma.supportCaseAttachment.findUniqueOrThrow({ where: { id } }),
    ).toMatchObject({ deletedAt: null, originalName: "[erased]" });
    expect(fakeStorage.has("support-attachments", storagePath)).toBe(true);
  });

  it("is tombstoned by the scrub while still unconfirmed", async () => {
    const { userId } = await seedUser();
    const { id: caseId } = await prisma.$transaction((tx) =>
      supportCase(tx, {}, userId),
    );
    const { id } = await prisma.supportCaseAttachment.create({
      data: {
        caseId,
        uploadedById: userId,
        originalName: "asha-statement.pdf",
        mimeType: "application/pdf",
        fileSize: PDF_BYTES.length,
        storagePath: `support-cases/${caseId}/${randomUUID()}`,
      },
    });

    await scrubUser(prisma, userId, { selfService: true });

    expect(
      await prisma.supportCaseAttachment.findUniqueOrThrow({ where: { id } }),
    ).toMatchObject({
      completedAt: null,
      deletedAt: expect.any(Date),
      originalName: "[erased]",
    });
  });
});

describe("the text of a report the person filed", () => {
  const ERASED = { reason: "[erased]", description: null, contentText: null };
  const TEXT = {
    reason: "Harassment",
    description: "She shouted at me",
    contentText: "A copied message",
  };

  it.each([
    ["stays until staff decide it", "ESCALATED" as const, TEXT],
    ["goes once they have", "DISMISSED" as const, ERASED],
  ])("%s", async (_what, status, left) => {
    const { userId } = await seedUser();
    const target = await seedUser();
    const { id } = await prisma.moderationReport.create({
      data: {
        ...TEXT,
        type: "PROFILE",
        status,
        reportedById: userId,
        targetUserId: target.userId,
      },
    });
    await scrubUser(prisma, userId, { selfService: true });
    expect(
      await prisma.moderationReport.findUniqueOrThrow({ where: { id } }),
    ).toMatchObject(left);
  });

  it.each([
    ["stays until the product is taken down", null, "Copied from my book"],
    ["goes once it was", new Date(), "[erased]"],
  ])("about a product %s", async (_what, resolvedAt, left) => {
    const { userId } = await seedUser();
    const subject = await prisma.$transaction((tx) => seedSubject(tx));
    const { id } = await prisma.digitalProductReport.create({
      data: {
        reason: "Copied from my book",
        productId: subject.product,
        reporterId: userId,
        resolvedAt,
      },
    });
    await scrubUser(prisma, userId, { selfService: true });
    expect(
      await prisma.digitalProductReport.findUniqueOrThrow({ where: { id } }),
    ).toMatchObject({ reason: left });
  });
});

describe("the text of a personal plan", () => {
  const PLAN = "Asha's plan";
  const text = {
    title: PLAN,
    subtitle: PLAN,
    description: PLAN,
    prerequisites: PLAN,
    materialProvided: PLAN,
    learningOutcomes: [PLAN],
    targetAudience: [PLAN],
    whatsIncluded: [PLAN],
    pricePaise: BigInt(50_000),
  };
  const faqs = { create: { question: PLAN, answer: PLAN } };
  const content = {
    title: PLAN,
    description: PLAN,
    order: 1,
    hoursAllotted: 1,
  };
  async function seedPlans(subject: Subject, organizationId?: string) {
    const own = {
      ...text,
      expertProfileId: subject.expert,
      organizationId,
      faqs,
    };
    const slug = () => `asha-${randomUUID()}`;
    return {
      consultationPlan: (
        await prisma.consultationPlan.create({ data: { ...own, slug: slug() } })
      ).id,
      mentorshipPlan: (
        await prisma.mentorshipPlan.create({
          data: {
            ...own,
            slug: slug(),
            mentorshipContents: { create: content },
          },
        })
      ).id,
      webinarPlan: (
        await prisma.webinarPlan.create({ data: { ...own, slug: slug() } })
      ).id,
      classPlan: (
        await prisma.classPlan.create({
          data: { ...own, slug: slug(), classContents: { create: content } },
        })
      ).id,
    };
  }
  type Plans = Awaited<ReturnType<typeof seedPlans>>;

  /** The plans whose own row, questions or contents still hold the words, after the erasure. */
  async function wordsLeft(
    seed: (tx: Tx, plans: Plans, subject: Subject) => Promise<unknown>,
    organizationId?: string,
  ) {
    const subject = await prisma.$transaction((tx) => seedSubject(tx));
    const plans = await seedPlans(subject, organizationId);
    return afterErasing(
      subject.user,
      (tx) => seed(tx, plans, subject),
      async (tx) => {
        const left: string[] = [];
        for (const [name, id] of Object.entries(plans)) {
          const table = name[0].toUpperCase() + name.slice(1);
          const found = await tx.$queryRawUnsafe<{ n: number }[]>(
            `SELECT (SELECT count(*) FROM "${table}" p WHERE p."id" = $1 AND (to_jsonb(p)::text LIKE '%Asha%' OR p."slug" LIKE 'asha%'))::int
                  + (SELECT count(*) FROM "PlanFaq" f WHERE f."${name}Id" = $1)::int
                  + (SELECT count(*) FROM "MentorshipContent" m WHERE m."mentorshipPlanId" = $1)::int
                  + (SELECT count(*) FROM "ClassContent" c WHERE c."classPlanId" = $1)::int AS n`,
            id,
          );
          if (found[0].n > 0) left.push(name);
        }
        return left;
      },
    );
  }
  const ALL = [
    "consultationPlan",
    "mentorshipPlan",
    "webinarPlan",
    "classPlan",
  ];

  it("goes when nobody ever booked it", async () => {
    expect(await wordsLeft(async () => undefined)).toEqual([]);
  });

  it("goes from an event nobody took a seat on", async () => {
    expect(
      await wordsLeft(async (tx, plans) => {
        const webinarId = randomUUID();
        await relaxedInsert(tx, "Webinar", {
          id: webinarId,
          webinarPlanId: plans.webinarPlan,
        });
        await relaxedInsert(tx, "Appointment", {
          webinarId,
          appointmentType: "WEBINAR",
        });
      }),
    ).toEqual([]);
  });

  it("stays on an organisation's plan", async () => {
    const org = await prisma.organization.create({
      data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
    });
    expect(await wordsLeft(async () => undefined, org.id)).toEqual(ALL);
  });

  const seat =
    (
      plan: "webinar" | "class",
      extra: (tx: Tx, appointmentId: string) => Promise<unknown>,
    ) =>
    async (tx: Tx, plans: Plans) => {
      const eventId = randomUUID();
      const appointmentId = randomUUID();
      const planId = plan === "webinar" ? plans.webinarPlan : plans.classPlan;
      await relaxedInsert(tx, plan === "webinar" ? "Webinar" : "Class", {
        id: eventId,
        status: "COMPLETED",
        [`${plan}PlanId`]: planId,
      });
      await relaxedInsert(tx, "Appointment", {
        id: appointmentId,
        [`${plan}Id`]: eventId,
        appointmentType: plan.toUpperCase(),
      });
      await extra(tx, appointmentId);
    };
  const learnerOn = (status: string) => async (tx: Tx, appointmentId: string) =>
    relaxedInsert(tx, "AppointmentParticipant", {
      appointmentId,
      userId: (await seedUser()).userId,
      role: "LEARNER",
      status,
    });
  const stays: [
    string,
    string,
    (tx: Tx, p: Plans, s: Subject) => Promise<unknown>,
  ][] = [
    [
      "a consultation, though cancelled,",
      "consultationPlan",
      (tx, p) =>
        relaxedInsert(tx, "Consultation", {
          consultationPlanId: p.consultationPlan,
          status: "CANCELLED",
        }),
    ],
    [
      "a mentorship",
      "mentorshipPlan",
      (tx, p) =>
        relaxedInsert(tx, "Mentorship", {
          mentorshipPlanId: p.mentorshipPlan,
          status: "COMPLETED",
        }),
    ],
    [
      "a trial",
      "mentorshipPlan",
      (tx, p) =>
        relaxedInsert(tx, "Trial", {
          mentorshipPlanId: p.mentorshipPlan,
          status: "COMPLETED",
        }),
    ],
    ["a webinar seat", "webinarPlan", seat("webinar", learnerOn("CANCELLED"))],
    ["a class seat", "classPlan", seat("class", learnerOn("CONFIRMED"))],
    [
      "a class payment",
      "classPlan",
      seat("class", (tx, appointmentId) =>
        relaxedInsert(tx, "Payment", { appointmentId }),
      ),
    ],
    [
      "somebody else's accepted co-hosting",
      "webinarPlan",
      (tx, p) =>
        relaxedInsert(tx, "Collaborator", {
          webinarPlanId: p.webinarPlan,
          collaboratorType: "WEBINAR",
          acceptedAt: new Date(),
        }),
    ],
  ];
  it.each(stays)("stays after %s", async (_what, plan, book) => {
    expect(await wordsLeft(book)).toEqual([plan]);
  });

  it("stays everywhere while a report against the expert may be about it", async () => {
    expect(
      await wordsLeft(async (tx, _plans, subject) => {
        const reporter = await seedUser();
        await relaxedInsert(tx, "ModerationReport", {
          reportedById: reporter.userId,
          targetUserId: subject.user,
          status: "ACTION_TAKEN",
        });
      }),
    ).toEqual(ALL);
  });
});
