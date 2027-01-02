/**
 * A trial reschedule through its real doors: each side moves a trial once, at
 * least 24 hours out, to one named window. The learner's time inside open
 * hours confirms at once and moves the session in place; the expert's
 * waits for the learner's Accept; a decline restores the original time and
 * costs no move; the second move by the same side is refused with the cap
 * codes.
 */
import { describe, expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { trialProposalAtoms } from "../../../lib/trials/proposal-atoms";
import { HOUR_MS, seedLearner, seedOneToOne } from "./harness";
import {
  hoursAhead,
  postToAppointment as post,
  seedScheduledFreeTrial,
} from "./harness-host";
import { asReleasedFirst } from "./harness-moves";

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
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/service", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);

import { POST as reschedule } from "../../../app/api/appointments/[appointmentId]/reschedule/route";
import { POST as respond } from "../../../app/api/appointments/[appointmentId]/reschedule/respond/route";

const proposal = (startsAt: Date) => ({
  proposedSlots: trialProposalAtoms(
    startsAt,
    new Date(startsAt.getTime() + 30 * 60_000),
  ),
});

async function scheduledTrial() {
  const { host, buyer, trial, startsAt } = await seedScheduledFreeTrial(
    "Trial reschedule plan",
  );
  const asLearner = () => {
    sessionUser.current = {
      id: buyer.userId,
      role: "LEARNER",
      learnerProfileId: buyer.learnerProfileId,
      expertProfileId: null,
      name: "Learner",
    };
  };
  const asExpert = () => {
    sessionUser.current = {
      id: host.userId,
      role: "EXPERT",
      learnerProfileId: null,
      expertProfileId: host.expertProfileId,
      name: "Expert",
    };
  };
  return { host, trial, startsAt, asLearner, asExpert };
}

const sessionOf = (appointmentId: string) =>
  prisma.appointmentOccurrence.findFirstOrThrow({
    where: { appointmentId, deletedAt: null },
    select: { startsAt: true, completionStatus: true, isTentative: true },
  });

describe("trial reschedule on the database", () => {
  it("the learner's time in open hours confirms at once; a second learner move is refused", async () => {
    const { trial, asLearner } = await scheduledTrial();
    asLearner();
    const newStart = hoursAhead(24 * 6);
    const res = await post(
      reschedule,
      "/reschedule",
      trial.appointmentId,
      proposal(newStart),
    );
    expect(res.status).toBe(200);
    expect((await res.json()).outcome).toBe("AUTO_CONFIRMED");
    expect(await sessionOf(trial.appointmentId)).toEqual({
      startsAt: newStart,
      completionStatus: "SCHEDULED",
      isTentative: false,
    });
    const after = await prisma.trial.findUniqueOrThrow({
      where: { id: trial.id },
      select: { status: true },
    });
    expect(after.status).toBe("SCHEDULED");

    const again = await post(
      reschedule,
      "/reschedule",
      trial.appointmentId,
      proposal(hoursAhead(24 * 7)),
    );
    expect(again.status).toBe(422);
    expect((await again.json()).code).toBe("MAX_RESCHEDULES_EXCEEDED");
  });

  it("the expert's time waits for the learner's Accept; a second expert move is refused", async () => {
    const { trial, startsAt, asLearner, asExpert } = await scheduledTrial();
    asExpert();
    const newStart = hoursAhead(24 * 6 + 2);
    const proposed = await post(
      reschedule,
      "/reschedule",
      trial.appointmentId,
      proposal(newStart),
    );
    expect(proposed.status).toBe(200);
    expect((await proposed.json()).outcome).toBe("AWAITING_ANSWER");
    // On at its own time until the learner answers.
    expect(await sessionOf(trial.appointmentId)).toEqual({
      startsAt,
      completionStatus: "SCHEDULED",
      isTentative: false,
    });

    asLearner();
    const accepted = await post(
      respond,
      "/reschedule/respond",
      trial.appointmentId,
      {
        action: "accept",
      },
    );
    expect(accepted.status).toBe(200);
    expect(await sessionOf(trial.appointmentId)).toEqual({
      startsAt: newStart,
      completionStatus: "SCHEDULED",
      isTentative: false,
    });

    asExpert();
    const again = await post(
      reschedule,
      "/reschedule",
      trial.appointmentId,
      proposal(hoursAhead(24 * 8)),
    );
    expect(again.status).toBe(409);
    expect((await again.json()).code).toBe("EXPERT_RESCHEDULE_CAP");
  });

  it("a declined move keeps the original time and costs the expert nothing", async () => {
    const { trial, startsAt, asLearner, asExpert } = await scheduledTrial();
    asExpert();
    await post(
      reschedule,
      "/reschedule",
      trial.appointmentId,
      proposal(hoursAhead(24 * 6)),
    );
    asLearner();
    const declined = await post(
      respond,
      "/reschedule/respond",
      trial.appointmentId,
      {
        action: "decline",
      },
    );
    expect(declined.status).toBe(200);
    expect((await declined.json()).outcome).toBe("DECLINED");
    expect(await sessionOf(trial.appointmentId)).toEqual({
      startsAt,
      completionStatus: "SCHEDULED",
      isTentative: false,
    });

    asExpert();
    const again = await post(
      reschedule,
      "/reschedule",
      trial.appointmentId,
      proposal(hoursAhead(24 * 6 + 1)),
    );
    expect(again.status).toBe(200);
  });

  it("a trial an older build released, its time taken since, is said to end when the move is declined", async () => {
    const { host, trial, startsAt, asLearner, asExpert } =
      await scheduledTrial();
    asExpert();
    await post(
      reschedule,
      "/reschedule",
      trial.appointmentId,
      proposal(hoursAhead(24 * 6)),
    );
    await asReleasedFirst(trial.appointmentId, { wholeBooking: false });
    await seedOneToOne(
      "consultation",
      host,
      await seedLearner(),
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      {
        status: "APPROVED",
        isTentative: false,
        payment: { status: "SUCCEEDED", expiresAt: null },
      },
    );

    asLearner();
    const declined = await post(
      respond,
      "/reschedule/respond",
      trial.appointmentId,
      { action: "decline" },
    );

    expect(await declined.json()).toMatchObject({
      outcome: "RELEASED",
      message:
        "Proposal declined. That original time has since been booked. No new time was agreed, so it ends in 7 days and anything paid is refunded in full.",
    });
  });

  it("a session under 24 hours away does not move", async () => {
    const { trial, asLearner } = await scheduledTrial();
    const startsAt = hoursAhead(10);
    await prisma.appointmentOccurrence.updateMany({
      where: { appointmentId: trial.appointmentId },
      data: { startsAt, endsAt: new Date(startsAt.getTime() + 30 * 60_000) },
    });
    asLearner();
    const res = await post(
      reschedule,
      "/reschedule",
      trial.appointmentId,
      proposal(hoursAhead(24 * 6)),
    );
    expect(res.status).toBe(409);
  });
});
