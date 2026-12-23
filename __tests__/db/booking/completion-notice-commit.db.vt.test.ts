/**
 * A completion's email commits with the completion, on real Postgres:
 * auto-complete's consultation, subscription and trial passes and the trial
 * PATCH write it in the completing transaction, so a failed write or a template
 * that throws leaves the booking open for the next run, the next run completes it with one email, and
 * a run after that writes nothing more. The learner's copy is required mail,
 * on an organisation-funded booking too; the expert's follows their switch.
 */
import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedConsultee, seedHost, seedOneToOne } from "./harness";
import { sessionUser } from "./harness-edges.vt";
import {
  bellRows,
  EMAIL_FAULTS,
  emailRows,
  expectEmailCommitsWithChange,
  expectedRows,
  requiredFor,
  seedFundingOrg,
  type EmailCommitCase,
} from "./harness-email-commit.vt";

vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).authHelpersMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).renderedEmailMock(),
);
vi.mock("../../../lib/email/deliver", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).stageFaultMock(),
);
// Another suite's past SCHEDULED session is left undecided rather than asked of Stream.
vi.mock("../../../lib/booking/session-outcome-sweep", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/booking/session-outcome-sweep")
  >("../../../lib/booking/session-outcome-sweep")),
  decideSlotOutcome: vi.fn(async function () {
    return {
      kind: "deferred",
      reason: "attendance-unsettled",
    };
  }),
  alertStaleNeedsHuman: vi.fn(async () => undefined),
}));

import { autoCompleteAppointments } from "../../../scripts/appointments/auto-complete-appointments";
import { PATCH } from "../../../app/api/trials/[trialId]/route";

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
  const status = async () =>
    (await prisma.trial.findUniqueOrThrow({ where: { id: trial.id } })).status;
  return {
    host,
    trialId: trial.id,
    status,
    rows: () => emailRows("TRIAL_COMPLETED", `trial:${trial.id}`),
    bells: bellRows("trial-session-completed", [learner.userId, host.userId]),
    // The learner is emailed; the expert hears by bell only.
    expected: requiredFor([learner.userId]),
  };
}

const sweep = () => autoCompleteAppointments({ startedAt: Date.now() });
/** A run of the sweep answers once it has recorded a booking it could not complete. */
const sweepAnswers = async (outcome: Promise<unknown>) => {
  await outcome;
};

/** A booking auto-complete completes from `before`, emailing as `emailType`. */
const swept = (
  emailType: string,
  before: string,
  readBack: Pick<EmailCommitCase, "status" | "rows" | "expected" | "bells">,
): EmailCommitCase => ({
  ...readBack,
  emailType,
  run: sweep,
  before,
  after: "COMPLETED",
  failed: sweepAnswers,
  again: sweepAnswers,
});

/** The learner's required copy and the expert's switchable one, on the booking. */
async function completedOneToOne(
  kind: "consultation" | "subscription",
): Promise<{
  seeded: Awaited<ReturnType<typeof deliveredOneToOne>>;
  status: () => Promise<string>;
  rows: () => Promise<unknown[][]>;
  expected: unknown[][];
}> {
  const seeded = await deliveredOneToOne(kind);
  const { booking, host, learner } = seeded;
  const status = async () =>
    kind === "consultation"
      ? (
          await prisma.consultation.findUniqueOrThrow({
            where: { id: booking.consultationId! },
          })
        ).status
      : (
          await prisma.mentorship.findUniqueOrThrow({
            where: { id: booking.mentorshipId! },
          })
        ).status;
  return {
    seeded,
    status,
    rows: () =>
      emailRows(
        "CLASS_SESSION_COMPLETED",
        `appointment:${booking.appointmentId}`,
      ),
    expected: expectedRows([
      [learner.userId, null],
      [host.userId, "APPOINTMENTS"],
    ]),
  };
}

const SWEPT: {
  name: string;
  arrange: () => Promise<EmailCommitCase>;
}[] = [
  {
    name: "an organisation-funded consultation",
    arrange: async () => {
      const done = await completedOneToOne("consultation");
      const org = await seedFundingOrg();
      await prisma.appointment.update({
        where: { id: done.seeded.booking.appointmentId },
        data: { organizationId: org.id },
      });
      return swept("CLASS_SESSION_COMPLETED", "APPROVED", done);
    },
  },
  {
    name: "a subscription whose last session was delivered",
    arrange: async () => {
      const done = await completedOneToOne("subscription");
      await prisma.mentorship.update({
        where: { id: done.seeded.booking.mentorshipId! },
        data: { sessionsTotal: 1, schedulingTimezone: "UTC" },
      });
      return swept("CLASS_SESSION_COMPLETED", "APPROVED", done);
    },
  },
  {
    name: "a trial",
    arrange: async () =>
      swept("TRIAL_COMPLETED", "SCHEDULED", await deliveredTrial()),
  },
];

it.each(SWEPT.flatMap((c) => EMAIL_FAULTS.map((fault) => ({ ...c, fault }))))(
  "auto-complete, $name: a failed email $fault keeps it open; the next run completes it with one email per recipient",
  async ({ arrange, fault }) => {
    const change = await arrange();
    await expectEmailCommitsWithChange(change, fault);
    // The run after the completion leaves it completed.
    expect(await change.status()).toBe(change.after);
  },
);

it.each(EMAIL_FAULTS)(
  "the trial PATCH: a failed email %s answers 500 and keeps the trial; the retry completes it with the learner's one email",
  async (fault) => {
    const trial = await deliveredTrial();
    sessionUser.current = {
      id: trial.host.userId,
      role: "CONSULTANT",
      expertProfileId: trial.host.expertProfileId,
      learnerProfileId: null,
      name: "Expert",
    };
    const complete = async () =>
      (
        await PATCH(
          new NextRequest(`http://localhost/api/trials/${trial.trialId}`, {
            method: "PATCH",
            body: JSON.stringify({ status: "COMPLETED" }),
            headers: { "Content-Type": "application/json" },
          }),
          { params: Promise.resolve({ trialId: trial.trialId }) },
        )
      ).status;
    await expectEmailCommitsWithChange(
      {
        ...trial,
        emailType: "TRIAL_COMPLETED",
        run: complete,
        before: "SCHEDULED",
        after: "COMPLETED",
        failed: async (outcome) => expect(await outcome).toBe(500),
        retried: (outcome) => expect(outcome).toBe(200),
        // A completed trial is refused another completion.
        again: async (outcome) => expect(await outcome).toBe(400),
      },
      fault,
    );
  },
);
