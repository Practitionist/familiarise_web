/**
 * The team of a deactivated organisation's plans, on real Postgres: each door
 * to DEACTIVATED ends every invitation and team place as the platform's
 * removal, access is owed back only for a place that was held, the split of a
 * sale made before stays, a suspended organisation keeps its team, and the
 * daily job ends what a door left. Disposable database only.
 */
import { expect, it, vi } from "vitest";
import type { OrgStatus } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { seedHost } from "../booking/harness";
import { seedWebinar } from "../booking/harness-seats";
import { jsonRequest, seedSponsorOrg } from "../enterprise/harness-sponsor";

const signedIn = vi.hoisted(() => ({ userId: "", memberId: "" }));
vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
  unstable_cache: (read: unknown) => read,
}));
vi.mock("../../../lib/auth-helpers", () => ({
  requireOrgAccess: async () => ({
    error: null,
    session: { user: { id: signedIn.userId, name: "Owner" } },
    member: { id: signedIn.memberId, role: "OWNER", userId: signedIn.userId },
  }),
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: signedIn.userId, role: "ADMIN" },
      session: { createdAt: new Date() },
    },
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

import { POST as verify } from "../../../app/api/admin/organizations/[orgId]/verify/route";
import { DELETE } from "../../../app/api/organizations/[orgId]/route";
import { afterCollaborationEnded } from "../../../lib/collaborators/ending";
import { sweepCollaborations } from "../../../lib/collaborators/cleanup";
import { teamAsOf } from "../../../lib/collaborators/team";

/** An organisation's webinar plan with one accepted collaborator and one invitation. */
async function seedOrgTeam() {
  const org = await seedSponsorOrg();
  const owner = await prisma.orgMembership.findFirstOrThrow({
    where: { organizationId: org.orgId, role: "OWNER" },
    select: { id: true, userId: true },
  });
  Object.assign(signedIn, { userId: owner.userId, memberId: owner.id });
  const { planId } = await seedWebinar();
  await prisma.webinarPlan.update({
    where: { id: planId },
    data: { organizationId: org.orgId },
  });
  const invite = async () => {
    const expert = await seedHost();
    const row = await prisma.collaborator.create({
      data: {
        expertProfileId: expert.expertProfileId,
        collaboratorType: "WEBINAR",
        webinarPlanId: planId,
        role: "GUEST_SPEAKER",
        tier: "CREW",
        revenueShareBps: 2000,
      },
    });
    return { id: row.id, userId: expert.userId };
  };
  const member = await invite();
  const { acceptedAt } = await prisma.collaborator.update({
    where: { id: member.id },
    data: { status: "ACCEPTED" },
  });
  const invitation = await invite();
  // A sale a few clear milliseconds after the accept and before the closing.
  const soldAt = new Date(acceptedAt!.getTime() + 5);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const params = { params: Promise.resolve({ orgId: org.orgId }) };
  return {
    planId,
    soldAt,
    member,
    invitation,
    admin: (action: string) =>
      verify(jsonRequest("POST", { action, reason: "Asked to" }), params),
    close: () => DELETE(jsonRequest("DELETE"), params),
    setStatus: (status: OrgStatus) =>
      prisma.organization.update({
        where: { id: org.orgId },
        data: { status },
      }),
    statuses: async () => {
      const rows = await prisma.collaborator.findMany({
        where: { id: { in: [member.id, invitation.id] } },
        orderBy: { createdAt: "asc" },
        select: { status: true, endedByUserId: true },
      });
      return rows.map((r) => [r.status, r.endedByUserId]);
    },
    toldOf: async (userId: string) => {
      const bells = await prisma.notificationOutbox.findMany({
        where: { recipients: { has: userId } },
        select: { workflowId: true },
      });
      return bells.map((b) => b.workflowId);
    },
  };
}
type OrgTeam = Awaited<ReturnType<typeof seedOrgTeam>>;

const REMOVED = [
  ["REMOVED", null],
  ["REMOVED", null],
];

it.each<[string, (team: OrgTeam) => Promise<Response>]>([
  ["the admin door", (team) => team.admin("DEACTIVATE")],
  ["an owner's delete", (team) => team.close()],
])(
  "%s ends the whole team, tells each person and keeps the split of an earlier sale",
  async (_door, close) => {
    const team = await seedOrgTeam();
    expect((await close(team)).status).toBe(200);

    await vi.waitFor(async () =>
      expect(await team.statuses()).toEqual(REMOVED),
    );
    const owed = await prisma.streamRevocationOutbox.findMany({
      where: { kind: "COLLAB_REVOKE", planId: team.planId },
      select: { userId: true },
    });
    expect(owed.map((row) => row.userId)).toEqual([team.member.userId]);
    for (const { userId } of [team.member, team.invitation]) {
      expect(await team.toldOf(userId)).toEqual(["collaborator-removed"]);
    }
    const ref = { planType: "webinar", planId: team.planId } as const;
    const paid = await teamAsOf(prisma, ref, team.soldAt);
    expect(paid.map((m) => m.collaboratorId)).toEqual([team.member.id]);
    expect(await teamAsOf(prisma, ref, new Date())).toEqual([]);
  },
);

it("suspending keeps the team, through the door and the daily job", async () => {
  const team = await seedOrgTeam();
  expect((await team.admin("SUSPEND")).status).toBe(200);
  await sweepCollaborations();
  expect(await team.statuses()).toEqual([
    ["ACCEPTED", null],
    ["PENDING", null],
  ]);
});

it("the daily job ends a team a door left, going on past a row whose follow-up failed", async () => {
  const team = await seedOrgTeam();
  await team.setStatus("DEACTIVATED");
  // The first call is the invitation half's, which ended nothing.
  vi.mocked(afterCollaborationEnded)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("follow-up failed"));
  expect(await sweepCollaborations()).toMatchObject({
    closedTeams: 2,
    failed: 1,
  });
  expect(await team.statuses()).toEqual(REMOVED);
  expect(await sweepCollaborations()).toMatchObject({ closedTeams: 0 });
});
