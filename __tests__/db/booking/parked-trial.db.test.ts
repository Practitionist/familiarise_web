/**
 * A trial left without a time after a failed restore, on real Postgres: the
 * trial sweep leaves it alone inside 7 days, then ends it with whatever was
 * paid sent back, tells both people once, and frees the pair for another trial. The expert
 * gets one strike when the move was theirs, and none when it was the learner's.
 */
import { expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "./harness";
import { publishEveryHour, seedPaidTrialHold } from "./harness-host";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";

vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).cronLockPassThroughMock(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).noFlushMock(),
);
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).renderedEmailMock(),
);

import { expertReliabilityCorrelationId } from "../../../lib/booking/expert-reliability";
import { blockingTrialWhere } from "../../../lib/trials/eligibility";
import { expireUnpaidTrials } from "../../../scripts/trials/expire-unpaid-trials";

refundOnRowsEachTest();

/** A confirmed trial whose one session was released `parkedHoursAgo` ago and never placed again. */
async function seedParkedTrial(
  parkedHoursAgo: number,
  paid: boolean,
  movedBy: "LEARNER" | "EXPERT" = "LEARNER",
) {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Parked trial plan",
      pricePaise: BigInt(400_000),
      expertProfileId: host.expertProfileId,
      sessionsPerWeek: 1,
    },
  });
  const { trial, payment, buyer, startsAt } = await seedPaidTrialHold(
    host,
    plan.id,
    new Date(Date.now() + HOUR_MS),
  );
  const appointmentId = trial.appointmentId!;
  await prisma.payment.update({
    where: { id: payment.id },
    data: { paymentStatus: paid ? "SUCCEEDED" : "EXPIRED" },
  });
  await prisma.trial.update({
    where: { id: trial.id },
    data: {
      status: "SCHEDULED",
      paymentId: paid ? payment.id : null,
      paymentDueAt: null,
    },
  });
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId },
    data: { completionStatus: "RESCHEDULED", isTentative: true },
  });
  const resolvedAt = new Date(Date.now() - parkedHoursAgo * HOUR_MS);
  await prisma.rescheduleRequest.create({
    data: {
      appointmentId,
      initiatorRole: movedBy,
      initiatedById: movedBy === "EXPERT" ? host.userId : buyer.userId,
      status: "DECLINED",
      releasedOccurrenceIds: [],
      releasedSessions: [{ ordinal: 1, startsAt: startsAt.toISOString() }],
      expiresAt: resolvedAt,
      resolvedAt,
    },
  });
  const now = () =>
    prisma.trial.findUniqueOrThrow({
      where: { id: trial.id },
      select: { status: true, appointment: { select: { deletedAt: true } } },
    });
  const told = async () =>
    (
      await prisma.notificationOutbox.findMany({
        where: { entityRef: `appointment:${appointmentId}` },
        select: { id: true },
      })
    ).length;
  return { host, buyer, trial, payment, now, told };
}

it("keeps a trial without a time for 7 days", async () => {
  const seeded = await seedParkedTrial(6 * 24, true);
  await expireUnpaidTrials();
  expect((await seeded.now()).status).toBe("SCHEDULED");
  expect(await refundedPaise(seeded.payment.id)).toBe(0);
});

it.each([
  ["a paid one, refunded in full", true, 20_000],
  ["a free one", false, 0],
])(
  "ends %s, tells both people once, and the pair may book again",
  async (_label, paid, refunded) => {
    const seeded = await seedParkedTrial(7 * 24 + 1, paid);
    await expireUnpaidTrials();
    await expireUnpaidTrials();

    expect(await seeded.now()).toMatchObject({
      status: "CANCELLED",
      appointment: { deletedAt: expect.any(Date) },
    });
    expect(await refundedPaise(seeded.payment.id)).toBe(refunded);
    expect(await seeded.told()).toBe(2);
    await expect(
      prisma.trial.count({
        where: blockingTrialWhere({
          learnerProfileId: seeded.buyer.learnerProfileId,
          expertProfileId: seeded.host.expertProfileId,
        }),
      }),
    ).resolves.toBe(0);
  },
);

it.each([
  ["EXPERT", 1],
  ["LEARNER", 0],
] as const)(
  "a move the %s started leaves the expert %i strike(s), however often the sweep runs",
  async (movedBy, strikes) => {
    const seeded = await seedParkedTrial(7 * 24 + 1, true, movedBy);
    await expireUnpaidTrials();
    await expireUnpaidTrials();
    await expect(
      prisma.systemEvent.count({
        where: {
          correlationId: expertReliabilityCorrelationId(
            seeded.host.expertProfileId,
          ),
        },
      }),
    ).resolves.toBe(strikes);
  },
);
