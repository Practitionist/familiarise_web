/** Reviewed bookings and their funding, written inside a rolled-back transaction for the review suites. */
import { randomUUID } from "node:crypto";

import type { Tx } from "../../../lib/prisma";
import { relaxedInsert } from "../relaxed-insert-harness";

export async function expert(tx: Tx): Promise<string> {
  const userId = randomUUID();
  const id = randomUUID();
  await relaxedInsert(tx, "User", { id: userId });
  await relaxedInsert(tx, "ExpertProfile", { id, userId });
  return id;
}

export async function learner(tx: Tx): Promise<{ userId: string; id: string }> {
  const userId = randomUUID();
  const id = randomUUID();
  await relaxedInsert(tx, "User", { id: userId, name: "Reviewer" });
  await relaxedInsert(tx, "LearnerProfile", { id, userId });
  return { userId, id };
}

export type Funding = {
  amountPaise?: number;
  listPaise?: number;
  intent?: string;
  legs?: { source: string; amountPaise: number }[];
  refundsPaise?: number[];
  /** What the credit usage still holds; defaults to every credit still used. */
  creditsStillUsedPaise?: number;
  lostDisputePaise?: number;
};

/** A SUCCEEDED refund on a payment, stamped `at` as the refund writers leave it. */
export async function settleRefund(
  tx: Tx,
  paymentId: string,
  amountPaise: number,
  at?: Date,
): Promise<void> {
  await relaxedInsert(tx, "Refund", {
    paymentId,
    amountPaise,
    status: "SUCCEEDED",
    refundId: `rfnd_${randomUUID()}`,
    ...(at ? { createdAt: at, updatedAt: at } : {}),
  });
}

/** A settled payment of `appointmentId` with its legs, credit usage, dispute and refunds; returns its id. */
export async function pay(
  tx: Tx,
  userId: string,
  appointmentId: string,
  f: Funding,
): Promise<string> {
  const id = randomUUID();
  const amount = f.amountPaise ?? 0;
  await relaxedInsert(tx, "Payment", {
    id,
    userId,
    appointmentId,
    amountPaise: amount,
    originalAmountPaise: f.listPaise ?? amount,
    paymentStatus: "SUCCEEDED",
    paymentIntent: f.intent ?? `order_${id}`,
  });
  for (const leg of f.legs ?? []) {
    await relaxedInsert(tx, "PaymentLeg", { paymentId: id, ...leg });
    // Credits still used: the usage row a credit return decrements or deletes.
    if (leg.source === "REFERRAL_CREDIT") {
      await relaxedInsert(tx, "ReferralCreditUsage", {
        creditId: randomUUID(),
        paymentId: id,
        amountPaise: f.creditsStillUsedPaise ?? leg.amountPaise,
        originalAmountPaise: leg.amountPaise,
      });
    }
  }
  if (f.lostDisputePaise !== undefined) {
    await relaxedInsert(tx, "Dispute", {
      paymentId: id,
      amountPaise: amount,
      deductedAmountPaise: f.lostDisputePaise,
      status: "LOST",
      disputeId: `disp_${randomUUID()}`,
    });
  }
  for (const refunded of f.refundsPaise ?? []) {
    await settleRefund(tx, id, refunded);
  }
  return id;
}

/** A held 1:1 consultation for a new learner, its funding, and their review of `expertId`. */
export async function oneToOne(
  tx: Tx,
  expertId: string,
  rating: number,
  funding: Funding | null,
): Promise<{ reviewId: string; paymentId: string | null }> {
  const who = await learner(tx);
  const appointmentId = randomUUID();
  await relaxedInsert(tx, "Appointment", { id: appointmentId });
  const paymentId = funding
    ? await pay(tx, who.userId, appointmentId, funding)
    : null;
  const reviewId = randomUUID();
  await relaxedInsert(tx, "ExpertReview", {
    id: reviewId,
    rating,
    expertProfileId: expertId,
    learnerProfileId: who.id,
    appointmentId,
    track: "ONE_TO_ONE",
  });
  return { reviewId, paymentId };
}

/** `presenterId` as an ACCEPTED presenting co-host of a webinar plan. */
export async function acceptedCoHost(
  tx: Tx,
  presenterId: string,
  webinarPlanId: string,
): Promise<void> {
  await relaxedInsert(tx, "Collaborator", {
    expertProfileId: presenterId,
    webinarPlanId,
    collaboratorType: "WEBINAR",
    role: "CO_HOST",
    tier: "PRESENTER",
    status: "ACCEPTED",
    revenueShareBps: 0,
  });
}

/** A webinar hosted by `hostId` with `presenterId` as an ACCEPTED co-host. */
export async function webinarWithCoHost(
  tx: Tx,
  hostId: string,
  presenterId: string,
) {
  const planId = randomUUID();
  const webinarId = randomUUID();
  const appointmentId = randomUUID();
  await relaxedInsert(tx, "WebinarPlan", {
    id: planId,
    expertProfileId: hostId,
  });
  await relaxedInsert(tx, "Webinar", { id: webinarId, webinarPlanId: planId });
  await acceptedCoHost(tx, presenterId, planId);
  await relaxedInsert(tx, "Appointment", { id: appointmentId, webinarId });
  return { planId, appointmentId, unit: `webinar:${webinarId}` };
}

export async function groupReview(
  tx: Tx,
  expertId: string,
  event: { appointmentId: string; unit: string },
  learnerProfileId: string,
  rating = 5,
): Promise<string> {
  const id = randomUUID();
  await relaxedInsert(tx, "ExpertReview", {
    id,
    rating,
    expertProfileId: expertId,
    learnerProfileId,
    appointmentId: event.appointmentId,
    track: "GROUP",
    ratingUnitId: event.unit,
  });
  return id;
}

/** A webinar or class plan hosted by `hostId` with `runs` runs, each with its booking. */
export async function planRuns(
  tx: Tx,
  hostId: string,
  kind: "webinar" | "class",
  runs: number,
) {
  const planId = randomUUID();
  const planTable = kind === "webinar" ? "WebinarPlan" : "ClassPlan";
  await relaxedInsert(tx, planTable, { id: planId, expertProfileId: hostId });
  const events: { planId: string; appointmentId: string; unit: string }[] = [];
  for (let i = 0; i < runs; i++) {
    const runId = randomUUID();
    const appointmentId = randomUUID();
    await relaxedInsert(
      tx,
      kind === "webinar" ? "Webinar" : "Class",
      kind === "webinar"
        ? { id: runId, webinarPlanId: planId }
        : { id: runId, classPlanId: planId },
    );
    await relaxedInsert(tx, "Appointment", {
      id: appointmentId,
      [kind === "webinar" ? "webinarId" : "classId"]: runId,
    });
    events.push({ planId, appointmentId, unit: `${kind}:${runId}` });
  }
  return events;
}

/** A learner's paid seat on `event` and their review of `expertId` at `rating`. */
export async function paidGroupReview(
  tx: Tx,
  expertId: string,
  event: { appointmentId: string; unit: string },
  who: { userId: string; id: string },
  rating: number,
): Promise<string> {
  await pay(tx, who.userId, event.appointmentId, { amountPaise: 100_000 });
  return groupReview(tx, expertId, event, who.id, rating);
}
