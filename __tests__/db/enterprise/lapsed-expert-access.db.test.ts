/**
 * The plan filters that follow an expert's standing in the organisation, on
 * real Postgres: the plan's expert and a guest co-host reach a webinar plan's
 * materials while they stand, lose them with the standing, and keep a personal
 * plan's whatever happens there.
 */
import { expect, it } from "vitest";
import type { MemberStatus } from "@prisma/client";

import { managedAsNamedExpertWhere } from "../../../lib/enterprise/membership-guards";
import { hostMaterialWhere } from "../../../lib/plans/material-access";
import prisma from "../../../lib/prisma";
import { seedHost } from "../booking/harness";
import { seedWebinar } from "../booking/harness-seats";
import { seedOrgWithExpert } from "./harness-org";

it("opens an organisation plan's materials and event only while the expert stands there", async () => {
  const webinar = await seedWebinar({ capacity: 10 });
  const org = await seedOrgWithExpert(webinar.host);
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
  const cohostMembership = await prisma.orgMembership.create({
    data: {
      userId: cohost.userId,
      organizationId: org.orgId,
      role: "MEMBER",
      persona: "EXPERT",
      expertProfileId: cohost.expertProfileId,
    },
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
  const reads = (userId: string) =>
    prisma.planMaterial.count({
      where: { AND: [{ id: material.id }, hostMaterialWhere(userId)] },
    });
  const access = async () => ({
    owner: await reads(webinar.host.userId),
    cohost: await reads(cohost.userId),
    event: await prisma.webinar.count({
      where: {
        id: webinar.webinarId,
        webinarPlan: managedAsNamedExpertWhere(webinar.host.expertProfileId),
      },
    }),
  });
  const standing = (status: MemberStatus) =>
    prisma.orgMembership.updateMany({
      where: { id: { in: [org.memberId, cohostMembership.id] } },
      data: { status },
    });

  await standing("SUSPENDED");
  expect(await access()).toEqual({ owner: 1, cohost: 1, event: 1 });

  await prisma.webinarPlan.update({
    where: { id: webinar.planId },
    data: { organizationId: org.orgId },
  });
  expect(await access()).toEqual({ owner: 0, cohost: 0, event: 0 });

  await standing("ACTIVE");
  expect(await access()).toEqual({ owner: 1, cohost: 1, event: 1 });

  // Removed, a co-host is a guest again; the plan's own expert is not.
  await standing("REMOVED");
  expect(await access()).toEqual({ owner: 0, cohost: 1, event: 0 });
});
