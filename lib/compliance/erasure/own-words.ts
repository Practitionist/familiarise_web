import { Prisma } from "@prisma/client";
import type { Db, Tx } from "@/lib/prisma";
import { isLockTimeout } from "@/lib/db/pg-errors";
import { reportSentryError } from "@/lib/observability/report";
import { personalPlanOf } from "./personal-plans";

/** Bookings cleared in one transaction: few enough that their locks are held for about a second. */
const BOOKINGS_PER_PASS = 20;

/** Everybody the person has reported or been reported by, whatever became of the report. */
async function reportedWith(tx: Tx, userId: string): Promise<string[]> {
  const reports = await tx.moderationReport.findMany({
    where: { OR: [{ reportedById: userId }, { targetUserId: userId }] },
    select: { reportedById: true, targetUserId: true },
  });
  const people = reports.flatMap((r) => [r.reportedById, r.targetUserId]);
  return [...new Set(people)].filter((id) => id !== userId);
}

/**
 * Which of these bookings ever had a dispute, refund, support case or moderation case opened on
 * them, decided or not: what either side wrote there is evidence.
 */
async function contestedAmong(
  tx: Tx,
  userId: string,
  bookingIds: string[],
): Promise<string[]> {
  const opponents = await reportedWith(tx, userId);
  const among = { id: { in: bookingIds } };
  const contested = await tx.appointment.findMany({
    where: {
      ...among,
      OR: [
        { payments: { some: { disputes: { some: {} } } } },
        { payments: { some: { refunds: { some: {} } } } },
        { supportCases: { some: {} } },
        { occurrences: { some: { supportCases: { some: {} } } } },
        { feedbackEntries: { some: { moderationActions: { some: {} } } } },
        { expertReviews: { some: { moderationReports: { some: {} } } } },
        { expertReviews: { some: { moderationActions: { some: {} } } } },
        { participants: { some: { userId: { in: opponents } } } },
      ],
    },
    select: { id: true },
  });

  // A support case can also name a booking, a session or a payment as its subject.
  const bookings = await tx.appointment.findMany({
    where: among,
    select: {
      id: true,
      occurrences: { select: { id: true } },
      payments: { select: { id: true } },
    },
  });
  const bookingOf = new Map(
    bookings.flatMap((booking) =>
      [booking, ...booking.occurrences, ...booking.payments].map(
        ({ id }) => [id, booking.id] as const,
      ),
    ),
  );
  const subjects = await tx.supportCaseSubject.findMany({
    where: { subjectId: { in: [...bookingOf.keys()] } },
    select: { subjectId: true },
  });
  return [
    ...contested.map(({ id }) => id),
    ...subjects.flatMap(({ subjectId }) => bookingOf.get(subjectId) ?? []),
  ];
}

/** `resolutionNote` is not here: it is a marker our own code reads, never somebody's words. */
const rescheduleReasonOf = (userId: string) =>
  ({
    initiatedById: userId,
    initiatorRole: { not: "OPERATOR" },
  }) satisfies Prisma.RescheduleRequestWhereInput;

/** Only a side of the booking: an operator's note on somebody else's booking is our record. */
const cancelledConsultationOf = (userId: string) =>
  ({
    cancelledById: userId,
    OR: [
      { requestedBy: { userId } },
      { consultationPlan: { expertProfile: { userId } } },
    ],
  }) satisfies Prisma.ConsultationWhereInput;

const cancelledMentorshipOf = (userId: string) =>
  ({
    cancelledById: userId,
    OR: [
      { requestedBy: { userId } },
      { mentorshipPlan: { expertProfile: { userId } } },
    ],
  }) satisfies Prisma.MentorshipWhereInput;

/** Clears what the person wrote on the requests whose booking matches, or that have none. */
async function clearRequestWords(
  tx: Tx,
  userId: string,
  appointment: { id: { in: string[] } } | null,
): Promise<void> {
  const requested = { requestedBy: { userId }, appointment };
  await tx.trial.updateMany({
    where: { learnerProfile: { userId }, appointment },
    data: { notes: null },
  });
  await tx.consultation.updateMany({
    where: requested,
    data: { requestNotes: null },
  });
  await tx.mentorship.updateMany({
    where: requested,
    data: { requestNotes: null },
  });
  await tx.consultation.updateMany({
    where: { ...cancelledConsultationOf(userId), appointment },
    data: { cancellationNotes: null },
  });
  await tx.mentorship.updateMany({
    where: { ...cancelledMentorshipOf(userId), appointment },
    data: { cancellationNotes: null },
  });
}

/** In the scrub transaction: clears what the person wrote on requests that never became a booking. */
export async function scrubUnbookedWordsTx(
  tx: Tx,
  userId: string,
): Promise<void> {
  await clearRequestWords(tx, userId, null);
}

/** The bookings that still carry something the person wrote. */
async function bookingsWithWords(db: Db, userId: string): Promise<string[]> {
  const written = { not: null };
  const requested = { requestedBy: { userId }, requestNotes: written };
  const bookings = await db.appointment.findMany({
    where: {
      OR: [
        { feedbackEntries: { some: { userId, comment: written } } },
        {
          rescheduleRequests: {
            some: { ...rescheduleReasonOf(userId), reason: written },
          },
        },
        { trial: { learnerProfile: { userId }, notes: written } },
        { consultation: requested },
        { mentorship: requested },
        {
          consultation: {
            ...cancelledConsultationOf(userId),
            cancellationNotes: written,
          },
        },
        {
          mentorship: {
            ...cancelledMentorshipOf(userId),
            cancellationNotes: written,
          },
        },
      ],
    },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  return bookings.map(({ id }) => id);
}

/**
 * Locks every row that new evidence about these bookings has to point at, and every row the clearing
 * writes. An insert under way holds a key share on one of them, so this fails at once instead of
 * missing it. It never waits, so it cannot be part of a deadlock.
 */
async function holdBookingsTx(
  tx: Tx,
  userId: string,
  bookingIds: string[],
): Promise<void> {
  const ids = Prisma.sql`${bookingIds}::uuid[]`;
  const held = [
    Prisma.sql`"User" WHERE "id" = ${userId}::uuid`,
    Prisma.sql`"Appointment" WHERE "id" = ANY(${ids})`,
    Prisma.sql`"Payment" WHERE "appointmentId" = ANY(${ids})`,
    Prisma.sql`"AppointmentFeedback" WHERE "appointmentId" = ANY(${ids})`,
    Prisma.sql`"ExpertReview" WHERE "appointmentId" = ANY(${ids})`,
    Prisma.sql`"RescheduleRequest" WHERE "appointmentId" = ANY(${ids})`,
    Prisma.sql`"Trial" WHERE "appointmentId" = ANY(${ids})`,
    Prisma.sql`"Consultation" WHERE "id" IN (SELECT "consultationId" FROM "Appointment" WHERE "id" = ANY(${ids}))`,
    Prisma.sql`"Mentorship" WHERE "id" IN (SELECT "mentorshipId" FROM "Appointment" WHERE "id" = ANY(${ids}))`,
  ];
  for (const rows of held) {
    await tx.$queryRaw`SELECT 1 FROM ${rows} FOR UPDATE NOWAIT`;
  }
}

/** Clears the person's words on these bookings, except where a read under their locks finds evidence. */
async function clearBookingsTx(
  tx: Tx,
  userId: string,
  bookingIds: string[],
): Promise<void> {
  await holdBookingsTx(tx, userId, bookingIds);
  const contested = new Set(await contestedAmong(tx, userId, bookingIds));
  const clearable = { in: bookingIds.filter((id) => !contested.has(id)) };
  await tx.appointmentFeedback.updateMany({
    where: { userId, appointmentId: clearable },
    data: { comment: null },
  });
  await tx.rescheduleRequest.updateMany({
    where: { ...rescheduleReasonOf(userId), appointmentId: clearable },
    data: { reason: null },
  });
  await clearRequestWords(tx, userId, { id: clearable });
}

/**
 * After the scrub commits, and on each retry: clears what the erased person wrote on their bookings,
 * except where it is evidence. What the other side or our staff wrote there stays. Never throws: a
 * booking somebody is writing to is left for the next pass, and the failure line asks for it.
 */
export async function clearBookingWords(
  db: Db,
  userId: string,
): Promise<string[]> {
  let left = 0;
  let fault: unknown;
  try {
    const ids = await bookingsWithWords(db, userId);
    for (let i = 0; i < ids.length; i += BOOKINGS_PER_PASS) {
      const batch = ids.slice(i, i + BOOKINGS_PER_PASS);
      try {
        await db.$transaction((tx) => clearBookingsTx(tx, userId, batch));
      } catch (error) {
        left += batch.length;
        if (!isLockTimeout(error)) fault = error;
      }
    }
  } catch (error) {
    fault = error;
  }
  if (fault) {
    reportSentryError(fault, {
      subsystem: "compliance",
      op: "scrubUser.clearBookingWords",
      extra: { userId, left },
    });
  }
  if (left === 0 && !fault) return [];
  return ["booking_words: text on bookings not all cleared — re-run required"];
}

const PLAN_TEXT_CLEARED = {
  title: "Erased plan",
  subtitle: null,
  slug: null,
  description: null,
  prerequisites: null,
  materialProvided: null,
  learningOutcomes: [],
  targetAudience: [],
  whatsIncluded: [],
};

/**
 * In the scrub transaction: clears the text of the personal plans nobody ever booked. A plan an
 * organisation shares or somebody else co-hosted keeps it, and so does every plan of a person who
 * was ever reported, because the text may be what the report is about.
 */
export async function scrubUnbookedPlansTx(
  tx: Tx,
  userId: string,
): Promise<void> {
  const reported = await tx.moderationReport.count({
    where: { targetUserId: userId },
  });
  if (reported > 0) return;
  const personal = personalPlanOf(userId);
  const solo = { collaborators: { none: { acceptedAt: { not: null } } } };
  const taken: Prisma.AppointmentWhereInput = {
    OR: [
      { participants: { some: { role: "LEARNER" } } },
      { payments: { some: {} } },
    ],
  };
  const select = { id: true } as const;
  const consultations = await tx.consultationPlan.findMany({
    where: { ...personal, consultations: { none: {} } },
    select,
  });
  const mentorships = await tx.mentorshipPlan.findMany({
    where: { ...personal, mentorships: { none: {} }, trials: { none: {} } },
    select,
  });
  const webinars = await tx.webinarPlan.findMany({
    where: {
      ...personal,
      ...solo,
      webinars: { none: { appointment: taken } },
    },
    select,
  });
  const classes = await tx.classPlan.findMany({
    where: { ...personal, ...solo, classes: { none: { appointment: taken } } },
    select,
  });
  const idsOf = (rows: { id: string }[]) => ({ in: rows.map((r) => r.id) });
  const data = PLAN_TEXT_CLEARED;

  await tx.consultationPlan.updateMany({
    where: { id: idsOf(consultations) },
    data,
  });
  await tx.mentorshipPlan.updateMany({
    where: { id: idsOf(mentorships) },
    data,
  });
  await tx.webinarPlan.updateMany({ where: { id: idsOf(webinars) }, data });
  await tx.classPlan.updateMany({ where: { id: idsOf(classes) }, data });
  await tx.mentorshipContent.deleteMany({
    where: { mentorshipPlanId: idsOf(mentorships) },
  });
  await tx.classContent.deleteMany({ where: { classPlanId: idsOf(classes) } });
  await tx.planFaq.deleteMany({
    where: {
      OR: [
        { consultationPlanId: idsOf(consultations) },
        { mentorshipPlanId: idsOf(mentorships) },
        { webinarPlanId: idsOf(webinars) },
        { classPlanId: idsOf(classes) },
      ],
    },
  });
}
