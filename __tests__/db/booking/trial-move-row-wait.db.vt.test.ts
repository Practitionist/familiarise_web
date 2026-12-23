/**
 * Accepting a trial move through its real door while another transaction
 * holds the proposal's row: the accept is decided on the clock once the row is
 * granted. Inside the 24-hour lead by then, or past the proposal's deadline, it
 * is refused and the trial keeps its time; a wait that crosses neither moves it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import prisma from "../../../lib/prisma";
import { trialProposalAtoms } from "../../../lib/trials/proposal-atoms";
import { HOUR_MS } from "./harness";
import {
  hoursAhead,
  postToAppointment as post,
  seedScheduledFreeTrial,
} from "./harness-host";

const sessionUser = vi.hoisted(() => ({
  current: null as null | Record<string, unknown>,
}));
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: sessionUser.current } }),
  isPrivileged: () => false,
}));
vi.mock("../../../lib/rate-limit", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/rate-limit")>(
    "../../../lib/rate-limit",
  )),
  applyRateLimit: async () => null,
}));
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/service", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);

import { POST as reschedule } from "../../../app/api/appointments/[appointmentId]/reschedule/route";
import { POST as respond } from "../../../app/api/appointments/[appointmentId]/reschedule/respond/route";

/** Only the application's clock is moved; timers and the database's clock stay real. */
const ONLY_DATE: Parameters<typeof jest.useFakeTimers>[0] = {
  toNotFake: [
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
  vi.useRealTimers();
});

/**
 * A scheduled trial five days out whose expert has proposed `newStart`: the
 * session is released and the proposal waits for the learner's answer.
 */
async function trialWithOpenProposal(newStart: Date) {
  const { host, buyer, trial, startsAt } =
    await seedScheduledFreeTrial("Trial move plan");
  sessionUser.current = {
    id: host.userId,
    role: "CONSULTANT",
    learnerProfileId: null,
    expertProfileId: host.expertProfileId,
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
    role: "LEARNER",
    learnerProfileId: buyer.learnerProfileId,
    expertProfileId: null,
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
  vi.useFakeTimers({ ...ONLY_DATE, now: clocks.early });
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
    vi.setSystemTime(clocks.granted);
    await holder.query("COMMIT");
    const res = await sent;
    return {
      status: res.status,
      code: ((await res.json()) as { code?: string }).code ?? null,
    };
  } finally {
    vi.useRealTimers();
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
