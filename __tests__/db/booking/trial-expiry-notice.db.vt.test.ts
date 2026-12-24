/**
 * The unpaid-trial sweep cancels a lapsed trial and stages the learner's notice
 * in one transaction, on real Postgres: the cancel never commits without its
 * bell and email rows, a failure after the commit cannot lose them, and a notice
 * that cannot be staged rolls the cancel back for the next run.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";
import { publishEveryHour, seedPaidTrialHold } from "./harness-host";

vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  cancelRazorpayOrder: vi.fn(async () => "no_live_payment"),
}));
vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).cronLockPassThroughMock(),
);
// The rows are staged for real; nothing is attempted over the wire.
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

/** Set by a case to fail one step: the email staging inside the cancel's transaction, or the tombstone after it. */
const mockFails = vi.hoisted(() => ({ staging: false, tombstone: false }));
vi.mock("../../../lib/email/senders/booking", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/email/senders/booking")
  >("../../../lib/email/senders/booking");
  return {
    ...actual,
    stageTrialLifecycleEmail: (
      ...args: Parameters<typeof actual.stageTrialLifecycleEmail>
    ) => {
      if (mockFails.staging) throw new Error("email staging failed");
      return actual.stageTrialLifecycleEmail(...args);
    },
  };
});
vi.mock("../../../lib/trials/cancellation", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/trials/cancellation")
  >("../../../lib/trials/cancellation");
  return {
    ...actual,
    softCancelTrialAppointment: async (appointmentId: string) => {
      if (mockFails.tombstone) throw new Error("tombstone failed");
      return actual.softCancelTrialAppointment(appointmentId);
    },
  };
});

import { expireUnpaidTrials } from "../../../scripts/trials/expire-unpaid-trials";

afterEach(() => {
  mockFails.staging = false;
  mockFails.tombstone = false;
});

/** A paid trial nobody paid for, its pay window and its order's deadline both passed. */
async function seedLapsedTrial() {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Trial expiry notice plan",
      pricePaise: BigInt(400_000),
      expertProfileId: host.expertProfileId,
      sessionsPerWeek: 1,
      durationInMonths: 1,
      sessionDurationInHours: 1,
      totalSessions: 4,
      trialEnabled: true,
      trialDurationMinutes: 30,
      trialPricePaise: BigInt(20_000),
    },
  });
  const lapsedAt = new Date(Date.now() - 60_000);
  const seeded = await seedPaidTrialHold(host, plan.id, lapsedAt);
  await prisma.trial.update({
    where: { id: seeded.trial.id },
    data: { paymentDueAt: lapsedAt },
  });
  return seeded;
}

/** The learner's staged cancel notice for one trial: its bell rows and its email rows. */
async function stagedNotice(trialId: string, learnerUserId: string) {
  const [bells, emails] = await Promise.all([
    prisma.notificationOutbox.count({
      where: {
        workflowId: "trial-session-cancelled",
        recipients: { has: learnerUserId },
      },
    }),
    prisma.emailOutbox.count({
      where: { emailType: "TRIAL_CANCELLED", entityRef: `trial:${trialId}` },
    }),
  ]);
  return { bells, emails };
}

const statusOf = async (trialId: string) =>
  (
    await prisma.trial.findUniqueOrThrow({
      where: { id: trialId },
      select: { status: true },
    })
  ).status;

describe("unpaid-trial expiry × the learner's notice", () => {
  it("commits the cancel and the learner's bell and email together", async () => {
    const { trial, buyer, payment } = await seedLapsedTrial();

    await expireUnpaidTrials();

    expect(await statusOf(trial.id)).toBe("CANCELLED");
    expect(await stagedNotice(trial.id, buyer.userId)).toEqual({
      bells: 1,
      emails: 1,
    });
    const order = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      select: { paymentStatus: true },
    });
    expect(order.paymentStatus).toBe("EXPIRED");
  });

  it("leaves the notice staged when the step after the commit fails", async () => {
    const { trial, buyer } = await seedLapsedTrial();
    mockFails.tombstone = true;

    await expireUnpaidTrials();

    expect(await statusOf(trial.id)).toBe("CANCELLED");
    expect(await stagedNotice(trial.id, buyer.userId)).toEqual({
      bells: 1,
      emails: 1,
    });
  });

  it("rolls the cancel, the order's expiry and the bell back when the email cannot be staged", async () => {
    const { trial, buyer, payment } = await seedLapsedTrial();
    mockFails.staging = true;

    const failed = await expireUnpaidTrials();

    expect(failed.success).toBe(false);
    expect(await statusOf(trial.id)).toBe("AWAITING_PAYMENT");
    expect(await stagedNotice(trial.id, buyer.userId)).toEqual({
      bells: 0,
      emails: 0,
    });
    const order = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      select: { paymentStatus: true },
    });
    expect(order.paymentStatus).toBe("PENDING");

    // The trial never left the cohort, so the next run cancels and announces it.
    mockFails.staging = false;
    await expireUnpaidTrials();

    expect(await statusOf(trial.id)).toBe("CANCELLED");
    expect(await stagedNotice(trial.id, buyer.userId)).toEqual({
      bells: 1,
      emails: 1,
    });
  });
});
