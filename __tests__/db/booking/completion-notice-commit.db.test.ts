/**
 * A completion's email commits with the completion, on real Postgres:
 * auto-complete's consultation, subscription and trial passes and the trial
 * PATCH write it in the completing transaction, so a failed write leaves the
 * booking open for the next run, the next run completes it with one email, and
 * a run after that writes nothing more. The learner's copy is required mail,
 * on an organisation-funded booking too; the expert's follows their switch.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedConsultee, seedHost, seedOneToOne } from "./harness";
import { sessionUser, stageFault } from "./harness-edges";

jest.mock("../../../lib/auth-helpers", () =>
  jest.requireActual("./harness-edges").authHelpersMock(),
);
jest.mock("../../../lib/rate-limit", () =>
  jest.requireActual("./harness-edges").rateLimitMock(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/email/render", () =>
  jest.requireActual("./harness-edges").renderedEmailMock(),
);
jest.mock("../../../lib/email/deliver", () =>
  jest.requireActual("./harness-edges").stageFaultMock(),
);
// Another suite's past SCHEDULED session is left undecided rather than asked of Stream.
jest.mock("../../../lib/booking/session-outcome-sweep", () => ({
  ...jest.requireActual("../../../lib/booking/session-outcome-sweep"),
  decideSlotOutcome: jest.fn(async () => ({
    kind: "deferred",
    reason: "attendance-unsettled",
  })),
  alertStaleNeedsHuman: jest.fn(async () => undefined),
}));

import { autoCompleteAppointments } from "../../../scripts/appointments/auto-complete-appointments";
import { PATCH } from "../../../app/api/trials/[trialId]/route";

afterEach(() => {
  stageFault.emailType = null;
});

/** Ended three hours ago: past the one-hour completion buffer. */
const pastWindow = () => {
  const startsAt = new Date(Date.now() - 4 * HOUR_MS);
  return { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) };
};

/** A 1:1 booking whose one session was delivered three hours ago. */
async function deliveredOneToOne(kind: "consultation" | "subscription") {
  const host = await seedHost();
  const learner = await seedConsultee();
  const booking = await seedOneToOne(kind, host, learner, pastWindow(), {
    status: "APPROVED",
    isTentative: false,
    completionStatus: "COMPLETED",
    payment: { status: "SUCCEEDED", expiresAt: null },
  });
  return { host, learner, booking };
}

/** A scheduled trial whose session was delivered three hours ago. */
async function deliveredTrial() {
  const host = await seedHost();
  const learner = await seedConsultee();
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Trial plan",
      pricePaise: BigInt(100_000),
      expertProfileId: host.expertProfileId,
    },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "TRIAL" },
  });
  const trial = await prisma.trial.create({
    data: {
      learnerProfileId: learner.learnerProfileId,
      expertProfileId: host.expertProfileId,
      mentorshipPlanId: plan.id,
      status: "SCHEDULED",
      appointmentId: appointment.id,
    },
  });
  await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: appointment.id,
      ordinal: 1,
      ...pastWindow(),
      isTentative: false,
      expertProfileId: host.expertProfileId,
      completionStatus: "COMPLETED",
    },
  });
  return { host, learner, trialId: trial.id };
}

/** Each `emailType` row on `entityRef` as [recipient, category]; a null category is required mail. */
async function emailRows(emailType: string, entityRef: string) {
  const rows = await prisma.emailOutbox.findMany({
    where: { emailType, entityRef },
    select: { deliveryUserId: true, deliveryCategory: true },
  });
  return rows
    .map((row) => [row.deliveryUserId, row.deliveryCategory])
    .sort(([a], [b]) => String(a).localeCompare(String(b)));
}

const sorted = (rows: unknown[][]) =>
  [...rows].sort(([a], [b]) => String(a).localeCompare(String(b)));

const sweep = () => autoCompleteAppointments({ startedAt: Date.now() });

describe("auto-complete writes the completion email in the completing transaction", () => {
  it("an organisation-funded consultation: a failed write keeps it APPROVED; the next run completes it once", async () => {
    const { host, learner, booking } = await deliveredOneToOne("consultation");
    const org = await prisma.organization.create({
      data: { name: "Funding org", slug: `db-tier-${randomUUID()}` },
    });
    await prisma.appointment.update({
      where: { id: booking.appointmentId },
      data: { organizationId: org.id },
    });
    const status = async () =>
      (
        await prisma.consultation.findUniqueOrThrow({
          where: { id: booking.consultationId! },
        })
      ).status;
    const rows = () =>
      emailRows(
        "CLASS_SESSION_COMPLETED",
        `appointment:${booking.appointmentId}`,
      );

    stageFault.emailType = "CLASS_SESSION_COMPLETED";
    await sweep();
    expect(await status()).toBe("APPROVED");
    expect(await rows()).toEqual([]);

    stageFault.emailType = null;
    await sweep();
    expect(await status()).toBe("COMPLETED");
    const once = sorted([
      [learner.userId, null],
      [host.userId, "APPOINTMENTS"],
    ]);
    expect(await rows()).toEqual(once);

    await sweep();
    expect(await rows()).toEqual(once);
  });

  it("a subscription whose last session was delivered: a failed write keeps it APPROVED; the next run completes it once", async () => {
    const { host, learner, booking } = await deliveredOneToOne("subscription");
    await prisma.mentorship.update({
      where: { id: booking.mentorshipId! },
      data: { sessionsTotal: 1, schedulingTimezone: "UTC" },
    });
    const status = async () =>
      (
        await prisma.mentorship.findUniqueOrThrow({
          where: { id: booking.mentorshipId! },
        })
      ).status;
    const rows = () =>
      emailRows(
        "CLASS_SESSION_COMPLETED",
        `appointment:${booking.appointmentId}`,
      );

    stageFault.emailType = "CLASS_SESSION_COMPLETED";
    await sweep();
    expect(await status()).toBe("APPROVED");
    expect(await rows()).toEqual([]);

    stageFault.emailType = null;
    await sweep();
    expect(await status()).toBe("COMPLETED");
    const once = sorted([
      [learner.userId, null],
      [host.userId, "APPOINTMENTS"],
    ]);
    expect(await rows()).toEqual(once);

    await sweep();
    expect(await rows()).toEqual(once);
  });

  it("a trial: a failed write keeps it SCHEDULED; the next run completes it with the learner's one email", async () => {
    const { learner, trialId } = await deliveredTrial();
    const status = async () =>
      (await prisma.trial.findUniqueOrThrow({ where: { id: trialId } }))
        .status;
    const rows = () => emailRows("TRIAL_COMPLETED", `trial:${trialId}`);

    stageFault.emailType = "TRIAL_COMPLETED";
    await sweep();
    expect(await status()).toBe("SCHEDULED");
    expect(await rows()).toEqual([]);

    stageFault.emailType = null;
    await sweep();
    expect(await status()).toBe("COMPLETED");
    expect(await rows()).toEqual([[learner.userId, null]]);

    await sweep();
    expect(await rows()).toEqual([[learner.userId, null]]);
  });
});

it("the trial PATCH: a failed email write answers 500 and keeps the trial; the retry completes it with the learner's one email", async () => {
  const { host, learner, trialId } = await deliveredTrial();
  sessionUser.current = {
    id: host.userId,
    role: "CONSULTANT",
    expertProfileId: host.expertProfileId,
    learnerProfileId: null,
    name: "Expert",
  };
  const complete = async () =>
    (
      await PATCH(
        new NextRequest(`http://localhost/api/trials/${trialId}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "COMPLETED" }),
          headers: { "Content-Type": "application/json" },
        }),
        { params: Promise.resolve({ trialId }) },
      )
    ).status;
  const status = async () =>
    (await prisma.trial.findUniqueOrThrow({ where: { id: trialId } })).status;
  const rows = () => emailRows("TRIAL_COMPLETED", `trial:${trialId}`);

  stageFault.emailType = "TRIAL_COMPLETED";
  expect(await complete()).toBe(500);
  expect(await status()).toBe("SCHEDULED");
  expect(await rows()).toEqual([]);

  stageFault.emailType = null;
  expect(await complete()).toBe(200);
  expect(await status()).toBe("COMPLETED");
  expect(await rows()).toEqual([[learner.userId, null]]);

  expect(await complete()).toBe(400);
  expect(await rows()).toEqual([[learner.userId, null]]);
});
