/**
 * The team of a deactivated organisation's plans, against the real relation
 * filter and the transition trigger: every invitation and team place ends as
 * the platform's removal, access is owed back only for a place that was held,
 * and a suspended organisation keeps its team. Disposable CI database only.
 */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { OrgStatus } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { seedHost } from "../booking/harness";
import { seedWebinar } from "../booking/harness-seats";

vi.mock("../../../lib/collaborators/notifications", () => ({
  stageCollaboratorNotifications: vi.fn(async function () {
    return {};
  }),
}));
vi.mock("../../../lib/collaborators/ending", async () => ({
  endCollaboration: (
    await vi.importActual<typeof import("../../../lib/collaborators/ending")>(
      "../../../lib/collaborators/ending",
    )
  ).endCollaboration,
  // What follows the commit is Stream's and the outboxes': pinned in the unit tier.
  afterCollaborationEnded: vi.fn(async () => undefined),
}));
vi.mock("../../../lib/stream-client", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/stream/event-channel-service", () => ({}));
vi.mock("../../../lib/stream/dm-eligibility", () => ({}));
vi.mock("../../../lib/stream/collaborator-access", () => ({}));
vi.mock("../../../lib/stream/conduct-call-block", () => ({}));

import { endClosedOrganisationTeams } from "../../../lib/collaborators/closed-organisation";

/** An organisation's webinar plan with one accepted collaborator and one invitation. */
async function seedOrgTeam(status: OrgStatus) {
  const org = await prisma.organization.create({
    data: { name: "Acme", slug: `db-tier-${randomUUID()}`, status },
  });
  const { planId } = await seedWebinar();
  await prisma.webinarPlan.update({
    where: { id: planId },
    data: { organizationId: org.id },
  });
  const invite = async () =>
    prisma.collaborator.create({
      data: {
        expertProfileId: (await seedHost()).expertProfileId,
        collaboratorType: "WEBINAR",
        webinarPlanId: planId,
        role: "GUEST_SPEAKER",
        tier: "CREW",
        revenueShareBps: 2000,
      },
    });
  const member = await invite();
  await prisma.collaborator.update({
    where: { id: member.id },
    data: { status: "ACCEPTED" },
  });
  const invitation = await invite();
  const team = () =>
    prisma.collaborator.findMany({
      where: { id: { in: [member.id, invitation.id] } },
      orderBy: { createdAt: "asc" },
      select: { status: true, endedByUserId: true, endedAt: true },
    });
  const owed = () =>
    prisma.streamRevocationOutbox.count({
      where: { kind: "COLLAB_REVOKE", planId },
    });
  return { orgId: org.id, team, owed };
}

const close = (organizationId: string) =>
  endClosedOrganisationTeams({
    organizationId,
    outOfTime: () => false,
    failures: { add: vi.fn() },
  });

it("ends both rows once, as the platform, and owes back the access of the one who had it", async () => {
  const { orgId, team, owed } = await seedOrgTeam("DEACTIVATED");
  await expect(close(orgId)).resolves.toEqual({
    ended: 2,
    failed: 0,
    hasMore: false,
  });
  const removed = {
    status: "REMOVED",
    endedByUserId: null,
    endedAt: expect.any(Date),
  };
  expect(await team()).toEqual([removed, removed]);
  expect(await owed()).toBe(1);
  await expect(close(orgId)).resolves.toMatchObject({ ended: 0 });
});

it("leaves the team of a suspended organisation as it was", async () => {
  const { orgId, team, owed } = await seedOrgTeam("SUSPENDED");
  await expect(close(orgId)).resolves.toMatchObject({ ended: 0 });
  expect((await team()).map((row) => row.status)).toEqual([
    "ACCEPTED",
    "PENDING",
  ]);
  expect(await owed()).toBe(0);
});
