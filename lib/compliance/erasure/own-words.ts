import type { Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import { personalPlanOf } from "./personal-plans";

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
 * The person's bookings on which a dispute, refund, support case or moderation case was ever
 * opened, decided or not: what either side wrote there is evidence.
 */
async function contestedBookings(tx: Tx, userId: string): Promise<string[]> {
  const opponents = await reportedWith(tx, userId);
  const mine: Prisma.AppointmentWhereInput = {
    OR: [
      { participants: { some: { userId } } },
      { feedbackEntries: { some: { userId } } },
      { rescheduleRequests: { some: { initiatedById: userId } } },
      { consultation: { requestedBy: { userId } } },
      { consultation: { cancelledById: userId } },
      { mentorship: { requestedBy: { userId } } },
      { mentorship: { cancelledById: userId } },
      { trial: { learnerProfile: { userId } } },
    ],
  };
  const contested = await tx.appointment.findMany({
    where: {
      AND: [
        mine,
        {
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
      ],
    },
    select: { id: true },
  });

  // A support case can also name a booking, a session or a payment as its subject.
  const bookings = await tx.appointment.findMany({
    where: mine,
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

/**
 * In the scrub transaction: clears what the person wrote on their bookings, except where it is
 * evidence. What the other side or our staff wrote there stays.
 */
export async function scrubBookingWordsTx(
  tx: Tx,
  userId: string,
): Promise<void> {
  const contested = await contestedBookings(tx, userId);
  const uncontested = { appointmentId: { notIn: contested } };
  await tx.appointmentFeedback.updateMany({
    where: { userId, ...uncontested },
    data: { comment: null },
  });
  // `resolutionNote` is a marker our own code reads, never somebody's words.
  await tx.rescheduleRequest.updateMany({
    where: {
      initiatedById: userId,
      initiatorRole: { not: "OPERATOR" },
      ...uncontested,
    },
    data: { reason: null },
  });
  await tx.trial.updateMany({
    where: {
      learnerProfile: { userId },
      OR: [{ appointmentId: null }, uncontested],
    },
    data: { notes: null },
  });

  const unbookedOrUncontested = [
    { appointment: null },
    { appointment: { id: { notIn: contested } } },
  ];
  const requested = {
    requestedBy: { userId },
    OR: unbookedOrUncontested,
  };
  await tx.consultation.updateMany({
    where: requested,
    data: { requestNotes: null },
  });
  await tx.mentorship.updateMany({
    where: requested,
    data: { requestNotes: null },
  });
  // Only a side of the booking: an operator's note on somebody else's booking is our record.
  await tx.consultation.updateMany({
    where: {
      cancelledById: userId,
      AND: [
        { OR: unbookedOrUncontested },
        {
          OR: [
            { requestedBy: { userId } },
            { consultationPlan: { expertProfile: { userId } } },
          ],
        },
      ],
    },
    data: { cancellationNotes: null },
  });
  await tx.mentorship.updateMany({
    where: {
      cancelledById: userId,
      AND: [
        { OR: unbookedOrUncontested },
        {
          OR: [
            { requestedBy: { userId } },
            { mentorshipPlan: { expertProfile: { userId } } },
          ],
        },
      ],
    },
    data: { cancellationNotes: null },
  });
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
