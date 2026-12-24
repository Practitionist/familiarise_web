/**
 * A free trial whose expert never came, confirmed by an operator on real Postgres: the pair's one-trial index lets the
 * learner ask the same expert again, one strike is on record, and confirming twice changes nothing.
 */
import { expect, it, vi } from "vitest";
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
// React Email's renderer needs ESM dynamic import, which jest lacks.
vi.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));

import prisma from "../../../lib/prisma";
import { confirmSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { HOUR_MS, seedConsultee, seedHost } from "./harness";

async function missedTrial() {
  const host = await seedHost();
  const learner = await seedConsultee();
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Missed trial plan",
      pricePaise: BigInt(100_000),
      expertProfileId: host.expertProfileId,
    },
  });
  const request = (status: "SCHEDULED" | "COMPLETED", appointmentId?: string) =>
    prisma.trial.create({
      data: {
        learnerProfileId: learner.learnerProfileId,
        expertProfileId: host.expertProfileId,
        mentorshipPlanId: plan.id,
        status,
        appointmentId,
      },
    });
  const startsAt = new Date(Date.now() - 60 * HOUR_MS);
  const appointment = await prisma.appointment.create({
    data: {
      appointmentType: "TRIAL",
      occurrences: {
        create: {
          ordinal: 1,
          startsAt,
          endsAt: new Date(startsAt.getTime() + HOUR_MS / 2),
          isTentative: false,
          expertProfileId: host.expertProfileId,
          completionStatus: "VOIDED",
          voidedAt: new Date(startsAt.getTime() + HOUR_MS),
          outcome: "HOST_ABSENT",
          outcomeAt: new Date(startsAt.getTime() + HOUR_MS),
        },
      },
    },
    include: { occurrences: true },
  });
  const trial = await request("COMPLETED", appointment.id);
  const confirm = () =>
    prisma.$transaction((tx) =>
      confirmSessionOutcome(tx, {
        occurrenceId: appointment.occurrences[0].id,
        outcome: "HOST_ABSENT",
      }),
    );
  return { host, trial, request, confirm };
}

it("frees the pair and strikes the expert once", async () => {
  const { host, trial, request, confirm } = await missedTrial();
  await expect(request("SCHEDULED")).rejects.toMatchObject({ code: "P2002" });

  await confirm();
  await expect(confirm()).rejects.toMatchObject({ code: "SESSION_MOVED" });

  await expect(
    prisma.trial.findUniqueOrThrow({ where: { id: trial.id } }),
  ).resolves.toMatchObject({ status: "CANCELLED" });
  await expect(request("SCHEDULED")).resolves.toMatchObject({
    status: "SCHEDULED",
  });
  expect(
    await prisma.systemEvent.count({
      where: { correlationId: `expert-reliability:${host.expertProfileId}` },
    }),
  ).toBe(1);
});
