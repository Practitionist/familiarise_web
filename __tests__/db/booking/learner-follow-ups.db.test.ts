/**
 * What a learner is told after a booking and near a mentorship's end, on real Postgres: one review email a day after
 * the last session they attended, and one notice a week before the plan ends. Each goes once, at a waking hour, by the
 * learner's switches, and a run that comes too late sends nothing.
 */
import "./harness-notice-commits";
import { formatInTimeZone } from "date-fns-tz";
import { describe, expect, it, vi } from "vitest";
import * as deadline from "../../../lib/cron/run-deadline";
import { sendLearnerFollowUps } from "../../../lib/booking/learner-follow-ups";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost, seedLearner, seedOneToOne } from "./harness";
import { seedLivePlan } from "./harness-plan-sessions";
import { settledRoomWithStay } from "./harness-verdicts";
import { seedBookedTrial, seedOrgWithExpert } from "../enterprise/harness-org";

const DAY_MS = 24 * HOUR_MS;
/** Ten in the morning in India, on the day the suite runs. */
const now = new Date(
  `${formatInTimeZone(new Date(), "Asia/Kolkata", "yyyy-MM-dd")}T10:00:00+05:30`,
);
const from = (ms: number) => new Date(now.getTime() + ms);
const run = (at = now) => sendLearnerFollowUps({ now: at });

const emailsTo = (userId: string, emailType: string) =>
  prisma.emailOutbox.findMany({
    where: { deliveryUserId: userId, emailType },
    select: { deliveryCategory: true, subject: true, htmlBody: true },
  });
const asks = (userId: string) => emailsTo(userId, "REVIEW_REQUEST");

/** A consultation that ended `hoursAgo` and completed, its learner in the room unless said otherwise. */
async function heldConsultation(
  hoursAgo = 30,
  opts: { present?: boolean; settled?: boolean } = {},
) {
  const host = await seedHost();
  const learner = await seedLearner();
  const startsAt = from(-(hoursAgo + 1) * HOUR_MS);
  const booking = await seedOneToOne(
    "consultation",
    host,
    learner,
    { startsAt, endsAt: from(-hoursAgo * HOUR_MS) },
    {
      status: "COMPLETED",
      isTentative: false,
      completionStatus: "COMPLETED",
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  if (opts.settled !== false) {
    await settledRoomWithStay(
      booking.occurrenceId,
      opts.present === false ? [host.userId] : [host.userId, learner.userId],
      from(-(hoursAgo - 7) * HOUR_MS),
    );
  }
  return { ...booking, host, learner };
}

describe("the review email", () => {
  it("goes once, a day after the last session, and links the review form", async () => {
    const held = await heldConsultation();
    await run();
    await run(from(HOUR_MS));
    await run(from(DAY_MS));
    expect(await asks(held.learner.userId)).toMatchObject([
      {
        deliveryCategory: "FEEDBACK",
        htmlBody: expect.stringContaining(
          `/appointments/${held.appointmentId}#review`,
        ),
      },
    ]);
    expect(await asks(held.host.userId)).toEqual([]);
  });

  it("waits for a day to pass, and is never sent when a week has", async () => {
    const fresh = await heldConsultation(20);
    const old = await heldConsultation(8 * 24);
    await run();
    expect(await asks(fresh.learner.userId)).toEqual([]);
    await run(from(5 * HOUR_MS));
    expect(await asks(fresh.learner.userId)).toHaveLength(1);
    expect(await asks(old.learner.userId)).toEqual([]);
  });

  it("is not sent to a learner who already reviewed this expert", async () => {
    const held = await heldConsultation();
    await prisma.expertReview.create({
      data: {
        rating: 5,
        expertProfileId: held.host.expertProfileId,
        learnerProfileId: held.learner.learnerProfileId,
        track: "ONE_TO_ONE",
      },
    });
    await run();
    expect(await asks(held.learner.userId)).toEqual([]);
  });

  it("is not sent after a no-show, for a cancelled booking, or for one the bank was asked about", async () => {
    const absent = await heldConsultation(30, { present: false });
    const cancelled = await heldConsultation();
    await prisma.consultation.update({
      where: { id: cancelled.consultationId! },
      data: { status: "CANCELLED" },
    });
    const disputed = await heldConsultation();
    await prisma.dispute.create({
      data: {
        paymentId: disputed.payment!.id,
        disputeId: `disp_${disputed.payment!.id}`,
        amountPaise: BigInt(1_000),
        reason: "goods_not_received",
        status: "WON",
        paymentGateway: "RAZORPAY",
      },
    });
    await run();
    for (const { learner } of [absent, cancelled, disputed]) {
      expect(await asks(learner.userId)).toEqual([]);
    }
  });

  it("waits until attendance is known, and for the morning", async () => {
    const unknown = await heldConsultation(30, { settled: false });
    await run();
    expect(await asks(unknown.learner.userId)).toEqual([]);
    await settledRoomWithStay(
      unknown.occurrenceId,
      unknown.learner.userId,
      now,
    );
    await run(from(13 * HOUR_MS));
    expect(await asks(unknown.learner.userId)).toEqual([]);
    await run(from(DAY_MS));
    expect(await asks(unknown.learner.userId)).toHaveLength(1);
  });

  it("follows the learner's own switch for feedback", async () => {
    const held = await heldConsultation();
    await prisma.notificationPreference.create({
      data: { userId: held.learner.userId, feedbackAlerts: false },
    });
    await run();
    expect(await asks(held.learner.userId)).toEqual([]);
  });
});

it("still asks after a trial that became a mentorship before the first run", async () => {
  const { orgId, host } = await seedOrgWithExpert();
  const trial = await seedBookedTrial(host, orgId, from(-31 * HOUR_MS));
  await prisma.appointmentOccurrence.update({
    where: { id: trial.occurrenceId },
    data: { isTentative: false, completionStatus: "COMPLETED" },
  });
  await prisma.trial.update({
    where: { id: trial.trialId },
    data: { status: "CONVERTED" },
  });
  const { userId } = trial.learner;
  await settledRoomWithStay(
    trial.occurrenceId,
    [host.userId, userId],
    from(-23 * HOUR_MS),
  );
  await run();
  expect(await asks(userId)).toHaveLength(1);
});

it("a run with no time left reads no page and says there is more", async () => {
  const held = await heldConsultation();
  const over = Object.assign(() => true, { until: 0 });
  const spent = vi.spyOn(deadline, "startDeadlineShare").mockReturnValue(over);
  const seats = vi.spyOn(prisma.appointmentParticipant, "findMany");
  // Nobody is awake, so no notice is due and only a page read could stop it.
  expect(await run(from(13 * HOUR_MS))).toMatchObject({
    hasMore: true,
    reviewsAsked: 0,
  });
  expect(seats).not.toHaveBeenCalled();
  spent.mockRestore();
  seats.mockRestore();
  await run();
  expect(await asks(held.learner.userId)).toHaveLength(1);
});

describe("the notice that a mentorship ends", () => {
  /** A plan of ₹6,000 that ends in `days`, with one session still without a time. */
  async function endingPlan(days: number) {
    const plan = await seedLivePlan([from(2 * DAY_MS)]);
    const { mentorshipPlanId } = await prisma.mentorship.update({
      where: { id: plan.mentorshipId },
      data: { planEndsAt: from(days * DAY_MS), sessionsTotal: 2 },
      select: { mentorshipPlanId: true },
    });
    return { ...plan, planId: mentorshipPlanId };
  }
  const bells = (userId: string) =>
    prisma.notificationOutbox.findMany({
      where: {
        workflowId: "mentorship-ending",
        recipients: { has: userId },
      },
      select: { payload: true },
    });
  const mails = (userId: string) => emailsTo(userId, "MENTORSHIP_ENDING");

  it("goes once, in the app and by email, a week before, and offers the renewal", async () => {
    const plan = await endingPlan(6.5);
    await run();
    await run(from(HOUR_MS));
    // A later end never tells twice.
    await prisma.mentorship.update({
      where: { id: plan.mentorshipId },
      data: { planEndsAt: from(12 * DAY_MS) },
    });
    await run(from(6 * DAY_MS));

    const [bell, ...moreBells] = await bells(plan.learner.userId);
    expect(moreBells).toEqual([]);
    expect(bell.payload).toMatchObject({
      unplacedSessions: 1,
      renewable: true,
      dashboardUrl: expect.stringContaining(
        `/checkout/plans/mentorship/${plan.planId}?renewsMentorshipId=${plan.mentorshipId}`,
      ),
    });
    const [mail, ...moreMails] = await mails(plan.learner.userId);
    expect(moreMails).toEqual([]);
    expect(mail.deliveryCategory).toBe("MENTORSHIPS");
    expect(mail.htmlBody).toContain("1 session still has no time");
    expect(mail.htmlBody).toContain("Renew your mentorship");
  });

  it("names no renewal when the plan is no longer sold", async () => {
    const plan = await endingPlan(6.5);
    await prisma.mentorshipPlan.update({
      where: { id: plan.planId },
      data: { archivedAt: now },
    });
    await run();
    const [mail] = await mails(plan.learner.userId);
    expect(mail.htmlBody).not.toContain("enew");
    expect((await bells(plan.learner.userId))[0].payload).toMatchObject({
      renewable: false,
      dashboardUrl: expect.stringContaining(
        `/appointments/${plan.appointmentId}`,
      ),
    });
  });

  it("is not sent too early, too late, after a renewal, or for a plan the bank is deciding on", async () => {
    const early = await endingPlan(9);
    const late = await endingPlan(1.5);
    const renewed = await endingPlan(6.5);
    const next = await endingPlan(40);
    await prisma.mentorship.update({
      where: { id: next.mentorshipId },
      data: { renewedFromMentorshipId: renewed.mentorshipId },
    });
    const frozen = await endingPlan(6.5);
    await prisma.dispute.create({
      data: {
        paymentId: (
          await prisma.payment.findFirstOrThrow({
            where: { appointmentId: frozen.appointmentId },
          })
        ).id,
        disputeId: `disp_${frozen.appointmentId}`,
        amountPaise: BigInt(600_000),
        reason: "goods_not_received",
        status: "NEEDS_RESPONSE",
        paymentGateway: "RAZORPAY",
      },
    });
    await run();
    for (const { learner } of [early, late, renewed, frozen]) {
      expect(await bells(learner.userId)).toEqual([]);
      expect(await mails(learner.userId)).toEqual([]);
    }
  });

  it("waits for the learner's quiet hours to end", async () => {
    const plan = await endingPlan(6.5);
    await prisma.notificationPreference.create({
      data: {
        userId: plan.learner.userId,
        quietHoursEnabled: true,
        quietHoursStart: "08:00",
        quietHoursEnd: "12:00",
        quietHoursTimezone: "Asia/Kolkata",
      },
    });
    await run();
    expect(await mails(plan.learner.userId)).toEqual([]);
    await run(from(3 * HOUR_MS));
    expect(await mails(plan.learner.userId)).toHaveLength(1);
    expect(await bells(plan.learner.userId)).toHaveLength(1);
  });
});
