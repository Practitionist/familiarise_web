/**
 * Accepting a trial move through its real door while another transaction
 * holds the proposal's row: the accept is decided on the clock once the row is
 * granted. Inside the 24-hour lead by then, or past the proposal's deadline, it
 * is refused and the trial keeps its time; a wait that crosses neither moves it.
 */
import { Client } from "pg";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { bookTrialInTx } from "../../../lib/trials/book-trial";
import { trialProposalAtoms } from "../../../lib/trials/proposal-atoms";
import { HOUR_MS, seedHost, type SeededHost } from "./harness";
import { publishEveryHour, seedBuyer } from "./harness-host";

const sessionUser = { current: null as null | Record<string, unknown> };
jest.mock("../../../lib/auth-helpers", () => ({
  ...jest.requireActual("../../../lib/auth-helpers"),
  requireApiAuth: async () => ({ session: { user: sessionUser.current } }),
  isPrivileged: () => false,
}));
jest.mock("../../../lib/rate-limit", () => ({
  ...jest.requireActual("../../../lib/rate-limit"),
  applyRateLimit: async () => null,
}));
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/service", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);

import { POST as reschedule } from "../../../app/api/appointments/[appointmentId]/reschedule/route";
import { POST as respond } from "../../../app/api/appointments/[appointmentId]/reschedule/respond/route";

/** Only the application's clock is moved; timers and the database's clock stay real. */
const ONLY_DATE: Parameters<typeof jest.useFakeTimers>[0] = {
  doNotFake: [
    "hrtime",
    "nextTick",
    "performance",
    "queueMicrotask",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "requestIdleCallback",
    "cancelIdleCallback",
    "setImmediate",
    "clearImmediate",
    "setInterval",
    "clearInterval",
    "setTimeout",
    "clearTimeout",
  ],
};

afterEach(() => {
  jest.useRealTimers();
});

const hoursAhead = (hours: number) =>
  new Date(Math.ceil((Date.now() + hours * HOUR_MS) / HOUR_MS) * HOUR_MS);

const post = (
  handler: typeof reschedule,
  path: string,
  appointmentId: string,
  body: unknown,
) =>
  handler(
    new NextRequest(
      `http://localhost/api/appointments/${appointmentId}${path}`,
      {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
      },
    ),
    { params: Promise.resolve({ appointmentId }) },
  );

/**
 * A scheduled trial five days out whose expert has proposed `newStart`: the
 * session is released and the proposal waits for the learner's answer.
 */
async function trialWithOpenProposal(newStart: Date) {
  const host: SeededHost = await seedHost();
  await publishEveryHour(host);
  const buyer = await seedBuyer();
  const plan = await prisma.subscriptionPlan.create({
    data: {
      title: "Trial move plan",
      price: BigInt(400_000),
      consultantProfileId: host.consultantProfileId,
      sessionsPerWeek: 1,
      durationInMonths: 1,
      sessionDurationInHours: 1,
      totalSessions: 4,
      trialEnabled: true,
      trialDurationMinutes: 30,
    },
  });
  const startsAt = hoursAhead(24 * 5);
  const trial = await prisma.$transaction((tx) =>
    bookTrialInTx(tx, {
      consulteeProfileId: buyer.consulteeProfileId,
      consultantProfileId: host.consultantProfileId,
      subscriptionPlanId: plan.id,
      organizationId: null,
      consulteeUserId: buyer.userId,
      consultantUserId: host.userId,
      paid: false,
      agreedPricePaise: 0,
      startsAt,
      endsAt: new Date(startsAt.getTime() + 30 * 60_000),
    }),
  );
  sessionUser.current = {
    id: host.userId,
    role: "CONSULTANT",
    consulteeProfileId: null,
    consultantProfileId: host.consultantProfileId,
    name: "Expert",
  };
  const proposed = await post(reschedule, "/reschedule", trial.appointmentId, {
    proposedSlots: trialProposalAtoms(
      newStart,
      new Date(newStart.getTime() + 30 * 60_000),
    ),
  });
  expect(proposed.status).toBe(200);
  const proposal = await prisma.rescheduleRequest.findFirstOrThrow({
    where: { appointmentId: trial.appointmentId, status: "PENDING_REVIEW" },
    select: { id: true, expiresAt: true },
  });
  sessionUser.current = {
    id: buyer.userId,
    role: "CONSULTEE",
    consulteeProfileId: buyer.consulteeProfileId,
    consultantProfileId: null,
    name: "Learner",
  };
  return {
    appointmentId: trial.appointmentId,
    originalStart: startsAt,
    proposalId: proposal.id,
    proposalExpiresAt: proposal.expiresAt,
  };
}

/**
 * The learner's Accept, sent at `clocks.early` while a second connection holds
 * the proposal's row; once the accept's backend is seen waiting behind it, the
 * application clock moves to `clocks.granted` and the row is let go.
 */
async function acceptBehindHeldProposal(
  appointmentId: string,
  proposalId: string,
  clocks: { early: Date; granted: Date },
) {
  jest.useFakeTimers({ ...ONLY_DATE, now: clocks.early });
  const holder = new Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  try {
    await holder.query("BEGIN");
    await holder.query(
      'SELECT 1 FROM "RescheduleRequest" WHERE "id" = $1 FOR UPDATE',
      [proposalId],
    );
    const sent = post(respond, "/reschedule/respond", appointmentId, {
      action: "accept",
    });
    let waiting = false;
    for (let i = 0; i < 1_000 && !waiting; i += 1) {
      const { rows } = await holder.query<{ waiting: boolean }>(`
        SELECT EXISTS (
          SELECT 1 FROM pg_locks
          WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        ) AS waiting`);
      waiting = rows[0]?.waiting === true;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(waiting).toBe(true);
    jest.setSystemTime(clocks.granted);
    await holder.query("COMMIT");
    const res = await sent;
    return {
      status: res.status,
      code: ((await res.json()) as { code?: string }).code ?? null,
    };
  } finally {
    jest.useRealTimers();
    await holder.end();
  }
}

/** Where the trial's session and the proposal stand, against the two times in play. */
async function outcome(
  appointmentId: string,
  proposalId: string,
  times: { originalStart: Date; newStart: Date },
) {
  const session = await prisma.appointmentOccurrence.findFirstOrThrow({
    where: { appointmentId, deletedAt: null },
    select: { startsAt: true, completionStatus: true, isTentative: true },
  });
  const proposal = await prisma.rescheduleRequest.findUniqueOrThrow({
    where: { id: proposalId },
    select: { status: true },
  });
  return {
    atOriginalTime:
      session.startsAt.getTime() === times.originalStart.getTime(),
    atNewTime: session.startsAt.getTime() === times.newStart.getTime(),
    session: session.completionStatus,
    tentative: session.isTentative,
    proposal: proposal.status,
  };
}

const DAY_MS = 24 * HOUR_MS;

describe("accepting a trial move while the proposal's row is held", () => {
  it("is refused as too close when the row is granted inside the 24-hour lead, and the trial keeps its time", async () => {
    const newStart = hoursAhead(30);
    const trial = await trialWithOpenProposal(newStart);

    // 24 hours and 2 seconds before the new start; the row is held 5 seconds.
    const res = await acceptBehindHeldProposal(
      trial.appointmentId,
      trial.proposalId,
      {
        early: new Date(newStart.getTime() - DAY_MS - 2_000),
        granted: new Date(newStart.getTime() - DAY_MS + 3_000),
      },
    );

    expect({
      ...res,
      ...(await outcome(trial.appointmentId, trial.proposalId, {
        originalStart: trial.originalStart,
        newStart,
      })),
    }).toEqual({
      status: 409,
      code: "TOO_CLOSE_TO_START",
      atOriginalTime: true,
      atNewTime: false,
      session: "RESCHEDULED",
      tentative: true,
      proposal: "PENDING_REVIEW",
    });
  });

  it("is refused as expired when the proposal's deadline passes before the row is granted, and the trial keeps its time", async () => {
    const newStart = hoursAhead(24 * 6 + 2);
    const trial = await trialWithOpenProposal(newStart);

    // 2 seconds of the proposal's life are left; the row is held 5 seconds.
    const res = await acceptBehindHeldProposal(
      trial.appointmentId,
      trial.proposalId,
      {
        early: new Date(trial.proposalExpiresAt.getTime() - 2_000),
        granted: new Date(trial.proposalExpiresAt.getTime() + 3_000),
      },
    );

    expect({
      ...res,
      ...(await outcome(trial.appointmentId, trial.proposalId, {
        originalStart: trial.originalStart,
        newStart,
      })),
    }).toEqual({
      status: 409,
      code: "PROPOSAL_EXPIRED",
      atOriginalTime: true,
      atNewTime: false,
      session: "RESCHEDULED",
      tentative: true,
      proposal: "PENDING_REVIEW",
    });
  });

  it("moves the trial when the row is granted still outside the lead and inside the deadline", async () => {
    const newStart = hoursAhead(30);
    const trial = await trialWithOpenProposal(newStart);

    // 24 hours and 2 seconds before the new start; the row is held 1 second.
    const res = await acceptBehindHeldProposal(
      trial.appointmentId,
      trial.proposalId,
      {
        early: new Date(newStart.getTime() - DAY_MS - 2_000),
        granted: new Date(newStart.getTime() - DAY_MS - 1_000),
      },
    );

    expect({
      ...res,
      ...(await outcome(trial.appointmentId, trial.proposalId, {
        originalStart: trial.originalStart,
        newStart,
      })),
    }).toEqual({
      status: 200,
      code: null,
      atOriginalTime: false,
      atNewTime: true,
      session: "SCHEDULED",
      tentative: false,
      proposal: "ACCEPTED",
    });
  });
});
