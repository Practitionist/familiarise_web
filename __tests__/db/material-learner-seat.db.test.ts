/**
 * The learner seat rule on real Postgres: a webinar plan's material opens for
 * a paid learner, the current owner and an accepted co-host, and not for a
 * previous owner's host row or a former co-host's collaborator row; erasure's
 * "a learner can still read" predicate agrees on each of those rows.
 */
import { describe, expect, it } from "vitest";
import prisma from "../../lib/prisma";
import {
  NO_LEARNER_ENTITLED,
  materialReaderWhere,
} from "../../lib/plans/material-access";
import { seedHost } from "./booking/harness";
import { seedHeldSeat, seedWebinar } from "./booking/harness-seats";

async function reads(userId: string, materialId: string): Promise<boolean> {
  const found = await prisma.planMaterial.count({
    where: { AND: [{ id: materialId }, materialReaderWhere(userId)] },
  });
  return found === 1;
}

async function learnerEntitled(planId: string): Promise<boolean> {
  const free = await prisma.webinarPlan.count({
    where: { id: planId, ...NO_LEARNER_ENTITLED.webinar },
  });
  return free === 0;
}

describe("the learner seat rule", () => {
  it("admits a paid learner, the owner and an accepted co-host, and no stale host or collaborator row", async () => {
    const webinar = await seedWebinar({ capacity: 10 });
    const previousOwner = webinar.host;
    const owner = await seedHost();
    // The plan moved to a new owner; the previous owner's host row stays.
    await prisma.webinarPlan.update({
      where: { id: webinar.planId },
      data: { expertProfileId: owner.expertProfileId },
    });
    const formerCohost = await seedHost();
    await prisma.appointmentParticipant.create({
      data: {
        appointmentId: webinar.appointmentId,
        userId: formerCohost.userId,
        role: "COLLABORATOR",
        status: "ATTENDED",
      },
    });
    const cohost = await seedHost();
    const invite = await prisma.collaborator.create({
      data: {
        expertProfileId: cohost.expertProfileId,
        collaboratorType: "WEBINAR",
        webinarPlanId: webinar.planId,
        role: "CO_HOST",
        tier: "PRESENTER",
        revenueShareBps: 1000,
      },
    });
    await prisma.collaborator.update({
      where: { id: invite.id },
      data: { status: "ACCEPTED" },
    });
    const material = await prisma.planMaterial.create({
      data: {
        fileName: "handout.pdf",
        originalName: "Handout.pdf",
        fileSize: 1024,
        mimeType: "application/pdf",
        storagePath: `plans/webinar-plans/${webinar.planId}/handout.pdf`,
        webinarPlanId: webinar.planId,
      },
    });

    // No learner yet: only stale host and collaborator rows on the run.
    expect(await reads(previousOwner.userId, material.id)).toBe(false);
    expect(await reads(formerCohost.userId, material.id)).toBe(false);
    expect(await learnerEntitled(webinar.planId)).toBe(false);
    expect(await reads(owner.userId, material.id)).toBe(true);
    expect(await reads(cohost.userId, material.id)).toBe(true);

    const { buyer } = await seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
    });
    expect(await reads(buyer.userId, material.id)).toBe(true);
    expect(await learnerEntitled(webinar.planId)).toBe(true);
  });
});
