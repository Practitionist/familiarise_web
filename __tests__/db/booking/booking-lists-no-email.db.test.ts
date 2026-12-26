/**
 * The booking lists send their rows to the browser, so on real Postgres no
 * party's email appears anywhere in what either read returns, for any of the
 * five booking kinds.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import prisma from "../../../lib/prisma";
import { readExpertAppointmentsPage } from "../../../lib/data/expert-appointments";
import { readLearnerEvents } from "../../../lib/data/learner-events-read";
import {
  futureAt,
  seedDualRole,
  seedHost,
  seedLearner,
  seedOneToOne,
  type SeededLearner,
} from "./harness";

const PERSONAL = { kind: "personal" } as const;

/** One booking of every kind between a host and a learner, with a co-host and a second attendee. */
async function seedEveryKind() {
  const host = await seedDualRole();
  const coHost = await seedHost();
  const learner = await seedLearner();
  const other = await seedLearner();
  let day = 0;
  const window = () => {
    day += 1;
    return { startsAt: futureAt(day, 10), endsAt: futureAt(day, 11) };
  };
  const paid = { status: "SUCCEEDED" as const, expiresAt: null };
  const consultation = await seedOneToOne(
    "consultation",
    host,
    learner,
    window(),
    { status: "APPROVED", isTentative: false, payment: paid },
  );
  const mentorship = await seedOneToOne("mentorship", host, learner, window(), {
    status: "APPROVED",
    isTentative: false,
    payment: paid,
  });

  const occurrence = (appointmentId: string) =>
    prisma.appointmentOccurrence.create({
      data: {
        appointmentId,
        ordinal: 1,
        ...window(),
        expertProfileId: host.expertProfileId,
      },
    });
  const seats = (appointmentId: string, learners: SeededLearner[]) =>
    prisma.appointmentParticipant.createMany({
      data: learners.map((l) => ({
        appointmentId,
        userId: l.userId,
        role: "LEARNER" as const,
        status: "CONFIRMED" as const,
      })),
    });
  const coHostSeat = async (
    collaboratorType: "WEBINAR" | "CLASS",
    plan: { webinarPlanId?: string; classPlanId?: string },
  ) => {
    const seat = await prisma.collaborator.create({
      data: {
        ...plan,
        expertProfileId: coHost.expertProfileId,
        collaboratorType,
        role: collaboratorType === "WEBINAR" ? "CO_HOST" : "CO_INSTRUCTOR",
        tier: "PRESENTER",
        revenueShareBps: 1_000,
      },
    });
    await prisma.collaborator.update({
      where: { id: seat.id },
      data: { status: "ACCEPTED", acceptedAt: new Date() },
    });
  };
  const planData = {
    title: "Database tier group",
    pricePaise: BigInt(10_000),
    expertProfileId: host.expertProfileId,
  };

  const webinarPlan = await prisma.webinarPlan.create({ data: planData });
  await coHostSeat("WEBINAR", { webinarPlanId: webinarPlan.id });
  const webinar = await prisma.webinar.create({
    data: { webinarPlanId: webinarPlan.id },
  });
  const webinarAppointment = await prisma.appointment.create({
    data: { appointmentType: "WEBINAR", webinarId: webinar.id },
  });
  await occurrence(webinarAppointment.id);
  await seats(webinarAppointment.id, [learner, other]);

  const classPlan = await prisma.classPlan.create({ data: planData });
  await coHostSeat("CLASS", { classPlanId: classPlan.id });
  const klass = await prisma.class.create({
    data: { classPlanId: classPlan.id },
  });
  const classAppointment = await prisma.appointment.create({
    data: { appointmentType: "CLASS", classId: klass.id },
  });
  await occurrence(classAppointment.id);
  await seats(classAppointment.id, [learner, other]);

  const trialPlan = await prisma.mentorshipPlan.create({ data: planData });
  const trialAppointment = await prisma.appointment.create({
    data: { appointmentType: "TRIAL" },
  });
  await prisma.trial.create({
    data: {
      status: "SCHEDULED",
      learnerProfileId: learner.learnerProfileId,
      expertProfileId: host.expertProfileId,
      mentorshipPlanId: trialPlan.id,
      appointmentId: trialAppointment.id,
    },
  });
  await occurrence(trialAppointment.id);
  await seats(trialAppointment.id, [learner]);

  const emails = (
    await prisma.user.findMany({
      where: {
        id: {
          in: [host.userId, coHost.userId, learner.userId, other.userId],
        },
      },
      select: { email: true },
    })
  ).map((u) => u.email);
  expect(emails).toHaveLength(4);

  return {
    host,
    coHost,
    learner,
    emails,
    ids: {
      consultation: consultation.appointmentId,
      mentorship: mentorship.appointmentId,
      webinar: webinarAppointment.id,
      class: classAppointment.id,
      trial: trialAppointment.id,
    },
  };
}

function expectNoEmail(result: unknown, emails: string[]) {
  const sent = JSON.stringify(result);
  for (const email of emails) expect(sent).not.toContain(email);
  expect(sent).not.toContain('"email"');
}

describe("booking list reads", () => {
  it("send no party's email, to the learner or to either host", async () => {
    const w = await seedEveryKind();

    const events = await readLearnerEvents(
      w.learner.learnerProfileId,
      PERSONAL,
    );
    expect(events.consultations.map((r) => r.appointment?.id)).toEqual([
      w.ids.consultation,
    ]);
    expect(events.mentorships.map((r) => r.appointment?.id)).toEqual([
      w.ids.mentorship,
    ]);
    expect(events.webinars.map((r) => r.appointment?.id)).toEqual([
      w.ids.webinar,
    ]);
    expect(events.classes.map((r) => r.appointment?.id)).toEqual([w.ids.class]);
    expect(events.trials.map((r) => r.appointment?.id)).toEqual([w.ids.trial]);
    expectNoEmail(events, w.emails);
    expect(JSON.stringify(events)).toContain("Database tier expert");

    const hosted = await readExpertAppointmentsPage({
      expertProfileId: w.host.expertProfileId,
      scope: PERSONAL,
    });
    // The host's plan-side filter has no trial arm; the seat reads below carry it.
    expect(hosted.rows.map((r) => r.id).sort()).toEqual(
      [w.ids.consultation, w.ids.mentorship, w.ids.webinar, w.ids.class].sort(),
    );
    expectNoEmail(hosted, w.emails);
    expect(JSON.stringify(hosted)).toContain("Database tier learner");

    const coHosted = await readExpertAppointmentsPage({
      expertProfileId: w.coHost.expertProfileId,
      scope: PERSONAL,
    });
    expect(coHosted.rows.map((r) => r.id).sort()).toEqual(
      [w.ids.webinar, w.ids.class].sort(),
    );
    expectNoEmail(coHosted, w.emails);

    const attended = await readExpertAppointmentsPage({
      userId: w.learner.userId,
      scope: PERSONAL,
    });
    expect(attended.rows.map((r) => r.id).sort()).toEqual(
      Object.values(w.ids).sort(),
    );
    expectNoEmail(attended, w.emails);
  });
});
