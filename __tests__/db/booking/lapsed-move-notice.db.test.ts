/**
 * A move an older build opened by releasing its session, which nobody answered
 * and whose original time was taken meanwhile, on real rows:
 * the learner and the expert each get the bell and the email whatever their
 * switches say, and a trial, which no one can place again, says how it ends.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { Liquid } from "liquidjs";
import { PARKED_MAX_DAYS } from "../../../lib/booking/parked-booking";
import { NOVU_WORKFLOW_TEMPLATES } from "../../../lib/novu/templates";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost, seedLearner, seedOneToOne } from "./harness";
import { hoursAhead, seedScheduledFreeTrial } from "./harness-host";

const trigger = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/novu/client", () => ({
  __esModule: true,
  isNovuConfigured: () => true,
  getNovuClient: () => ({ trigger, triggerBulk: vi.fn() }),
}));
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).markupEmailMock(),
);
vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).cronLockPassThroughMock(),
);

import { expireRescheduleProposals } from "../../../scripts/appointments/expire-reschedule-proposals";

const bellBody = NOVU_WORKFLOW_TEMPLATES.find(
  (t) => t.workflowId === "appointment-rescheduled",
)!.inApp.body;

const confirmed = {
  status: "APPROVED",
  isTentative: false,
  payment: { status: "SUCCEEDED", expiresAt: null },
} as const;

interface Booking {
  appointmentId: string;
  occurrenceId: string;
  host: Awaited<ReturnType<typeof seedHost>>;
  learnerUserId: string;
  startsAt: Date;
}

async function oneToOne(kind: "consultation" | "mentorship"): Promise<Booking> {
  const host = await seedHost();
  const learner = await seedLearner();
  const startsAt = hoursAhead(24 * 5);
  const booking = await seedOneToOne(
    kind,
    host,
    learner,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    confirmed,
  );
  return {
    appointmentId: booking.appointmentId,
    occurrenceId: booking.occurrenceId,
    host,
    learnerUserId: learner.userId,
    startsAt,
  };
}

async function trialBooking(): Promise<Booking> {
  const { host, buyer, trial, startsAt } =
    await seedScheduledFreeTrial("Lapsed move trial");
  const occurrence = await prisma.appointmentOccurrence.findFirstOrThrow({
    where: { appointmentId: trial.appointmentId },
    select: { id: true },
  });
  return {
    appointmentId: trial.appointmentId,
    occurrenceId: occurrence.id,
    host,
    learnerUserId: buyer.userId,
    startsAt,
  };
}

/** The expert asked for another time, nobody answered, and the old time went to another buyer. */
async function lapseWithTimeTaken(booking: Booking) {
  const { appointmentId, occurrenceId, host, startsAt } = booking;
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { completionStatus: "RESCHEDULED", isTentative: true },
  });
  await prisma.rescheduleRequest.create({
    data: {
      appointmentId,
      initiatorRole: "EXPERT",
      initiatedById: host.userId,
      releasedOccurrenceIds: [occurrenceId],
      originStatus: "APPROVED",
      expiresAt: new Date(Date.now() - 60_000),
      openForAppointmentId: appointmentId,
    },
  });
  await seedOneToOne(
    "consultation",
    host,
    await seedLearner(),
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    confirmed,
  );
  await prisma.notificationPreference.createMany({
    data: [host.userId, booking.learnerUserId].map((userId) => ({
      userId,
      allNotifications: false,
      inAppEnabled: false,
      emailEnabled: false,
    })),
  });
}

/** What the lapse told the two parties. */
async function told(booking: Booking) {
  const both = [booking.learnerUserId, booking.host.userId];
  const [bells, emails] = await Promise.all([
    prisma.notificationOutbox.findMany({
      where: {
        workflowId: "appointment-rescheduled",
        recipients: { hasSome: both },
      },
      select: { recipients: true, payload: true },
    }),
    prisma.emailOutbox.findMany({
      where: {
        emailType: "APPOINTMENT_RESCHEDULED",
        deliveryUserId: { in: both },
      },
      select: { deliveryUserId: true, subject: true, htmlBody: true },
    }),
  ]);
  return { both, bells, emails };
}

beforeEach(() => {
  trigger.mockReset();
  trigger.mockResolvedValue({ result: { acknowledged: true } });
});

it.each([
  [
    "consultation",
    () => oneToOne("consultation"),
    "The expert sets the new time next.",
  ],
  [
    "mentorship session",
    () => oneToOne("mentorship"),
    "The expert sets the new time next.",
  ],
  [
    "trial session",
    trialBooking,
    `No new time was agreed, so it ends in ${PARKED_MAX_DAYS} days and anything paid is refunded in full.`,
  ],
])("a lapsed %s tells both parties", async (label, seed, next) => {
  const booking = await seed();
  await lapseWithTimeTaken(booking);

  const run = await expireRescheduleProposals({ maxPerRun: 25 });

  expect(run.proposalsExpiredUnrestored).toBe(1);
  const { both, bells, emails } = await told(booking);
  expect(bells.flatMap((bell) => bell.recipients).sort()).toEqual(
    [...both].sort(),
  );
  for (const bell of bells) {
    expect(bell.payload).toMatchObject({
      outcome: "RELEASED",
      oldDateTimeIso: booking.startsAt.toISOString(),
    });
    const words = new Liquid().parseAndRenderSync(bellBody, {
      payload: bell.payload,
    });
    expect(words).toMatch(new RegExp(`^The ${label} for .* was released\\. `));
    expect(words).toContain(next);
  }
  expect(emails.map((email) => email.deliveryUserId).sort()).toEqual(
    [...both].sort(),
  );
  for (const email of emails) {
    expect(email.htmlBody).toContain("was released. " + next);
  }
});

it("says nothing when no session is left without a time", async () => {
  const booking = await oneToOne("consultation");
  await lapseWithTimeTaken(booking);
  await prisma.appointmentOccurrence.update({
    where: { id: booking.occurrenceId },
    data: { completionStatus: "CANCELLED" },
  });

  const { stageMoveEnding } =
    await import("../../../lib/booking/reschedule-outcome-notice");
  const request = await prisma.rescheduleRequest.update({
    where: { openForAppointmentId: booking.appointmentId },
    data: { status: "EXPIRED", openForAppointmentId: null },
    select: { id: true },
  });
  await prisma.$transaction((tx) =>
    stageMoveEnding(tx, { requestId: request.id, outcome: "RELEASED" }),
  );

  const { bells, emails } = await told(booking);
  expect({ bells, emails }).toEqual({ bells: [], emails: [] });
});
