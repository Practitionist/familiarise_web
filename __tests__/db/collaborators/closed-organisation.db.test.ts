/**
 * The team of a deactivated organisation's plans, on real Postgres: each door
 * to DEACTIVATED ends every invitation and team place as the platform's
 * removal, access is owed back only for a place that was held, the split of a
 * sale made before stays, a suspended organisation keeps its team, a closed
 * organisation is never deleted outright, and the daily job ends what a door
 * left. Disposable database only.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
/** Rows whose ending throws, as one whose plan the database keeps refusing would. */
const refusing = vi.hoisted(() => new Set<string>());
vi.mock("../../../lib/cron/run-deadline", async () => {
  const real = await vi.importActual<
    typeof import("../../../lib/cron/run-deadline")
  >("../../../lib/cron/run-deadline");
  return { ...real, startDeadlineShare: vi.fn(real.startDeadlineShare) };
});
vi.mock("../../../lib/collaborators/ending", async () => {
  const real = await vi.importActual<
    typeof import("../../../lib/collaborators/ending")
  >("../../../lib/collaborators/ending");
  return {
    ...real,
    endCollaboration: async (
      ...[tx, args]: Parameters<typeof real.endCollaboration>
    ) => {
      if (args.to === "REMOVED" && refusing.has(args.collaboratorId)) {
        throw new Error("the ending was refused");
      }
      return real.endCollaboration(tx, args);
    },
    // What follows the commit is Stream's and the outboxes': pinned in the unit tier.
    afterCollaborationEnded: vi.fn(async () => undefined),
  };
});

import { POST as verify } from "../../../app/api/admin/organizations/[orgId]/verify/route";
import { DELETE } from "../../../app/api/organizations/[orgId]/route";
import { afterCollaborationEnded } from "../../../lib/collaborators/ending";
import { sweepCollaborations } from "../../../lib/collaborators/cleanup";
import { endClosedOrganisationTeams } from "../../../lib/collaborators/closed-organisation";
import { lockPlanRow, teamAsOf } from "../../../lib/collaborators/team";
import { startDeadlineShare } from "../../../lib/cron/run-deadline";

const JOB = "expire-stale-collaborator-invites";
const DAY_MS = 86_400_000;

beforeEach(async () => {
  refusing.clear();
  // Ends what an earlier suite left on a closed organisation, so a run's counts are this test's.
  await sweepCollaborations();
  vi.mocked(afterCollaborationEnded).mockReset();
});
afterEach(() => vi.restoreAllMocks());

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
    orgId: org.orgId,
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
  vi.mocked(afterCollaborationEnded).mockRejectedValueOnce(
    new Error("follow-up failed"),
  );
  expect(await sweepCollaborations()).toMatchObject({
    closedTeams: 2,
    failed: 1,
  });
  expect(await team.statuses()).toEqual(REMOVED);
  expect(await sweepCollaborations()).toMatchObject({ closedTeams: 0 });
});

/** An invitation unanswered for `days`, on the database's own clock. */
const lastTouched = (id: string, days: number) =>
  prisma.collaborator.update({
    where: { id },
    data: { updatedAt: new Date(Date.now() - days * DAY_MS) },
  });
const statusOf = async (id: string) =>
  (
    await prisma.collaborator.findUniqueOrThrow({
      where: { id },
      select: { status: true },
    })
  ).status;

it("an invitation on a closed organisation's plan is withdrawn, never lapsed or reminded", async () => {
  const closed = await seedOrgTeam();
  const open = await seedOrgTeam();
  const independent = await seedOrgTeam();
  await prisma.webinarPlan.update({
    where: { id: independent.planId },
    data: { organizationId: null },
  });
  for (const { invitation } of [closed, open, independent]) {
    await lastTouched(invitation.id, 20);
  }
  await closed.setStatus("DEACTIVATED");
  refusing.add(closed.invitation.id);

  await sweepCollaborations();
  expect(await statusOf(closed.invitation.id)).toBe("PENDING");
  expect(await statusOf(open.invitation.id)).toBe("EXPIRED");
  expect(await statusOf(independent.invitation.id)).toBe("EXPIRED");

  // Inside the reminder window it is still not reminded of an offer that is gone.
  await lastTouched(closed.invitation.id, 12);
  await sweepCollaborations();
  expect(await closed.toldOf(closed.invitation.userId)).toEqual([]);

  refusing.clear();
  await sweepCollaborations();
  expect(await statusOf(closed.invitation.id)).toBe("REMOVED");
  expect(await closed.toldOf(closed.invitation.userId)).toEqual([
    "collaborator-removed",
  ]);
});

it("the next run goes on after the rows this one tried, so a row that keeps failing blocks nobody", async () => {
  const team = await seedOrgTeam();
  await team.setStatus("DEACTIVATED");
  const [first, second] = [team.member.id, team.invitation.id].sort();
  refusing.add(first);
  // Each run has time for one team row; its first deadline is the team pass's.
  const oneRow = () => {
    let asked = 0;
    vi.mocked(startDeadlineShare).mockImplementationOnce(() => () => {
      asked += 1;
      return asked > 1;
    });
  };

  oneRow();
  expect(await sweepCollaborations()).toMatchObject({
    closedTeams: 0,
    failed: 1,
    hasMore: true,
  });
  oneRow();
  expect(await sweepCollaborations()).toMatchObject({ closedTeams: 1 });
  expect(await statusOf(second)).toBe("REMOVED");

  // Past the end it starts over, so the failed row is tried again.
  refusing.clear();
  expect(await sweepCollaborations()).toMatchObject({ closedTeams: 1 });
  expect(await statusOf(first)).toBe("REMOVED");
});

it("a slow half leaves time for the other, and one job record covers both", async () => {
  const team = await seedOrgTeam();
  const waiting = await seedOrgTeam();
  await lastTouched(waiting.invitation.id, 20);
  await team.setStatus("DEACTIVATED");
  const running: number[] = [];
  let late = 0;
  const now = Date.now;
  vi.spyOn(Date, "now").mockImplementation(() => now() + late);
  vi.mocked(afterCollaborationEnded).mockImplementation(async () => {
    running.push(
      await prisma.systemJobExecution.count({
        where: { jobName: JOB, status: "RUNNING" },
      }),
    );
    late += 5_000;
  });

  const run = await sweepCollaborations();

  expect(run).toMatchObject({ closedTeams: 1, expired: 1, hasMore: true });
  // The follow-up of the one team row, then the invitations'.
  expect(running).toEqual([1, 1]);
  expect(
    await prisma.systemJobExecution.count({
      where: { jobName: JOB, status: "RUNNING" },
    }),
  ).toBe(0);
});

it("ends a team only behind the plan's lock", async () => {
  const team = await seedOrgTeam();
  await team.setStatus("DEACTIVATED");
  let ending: Promise<unknown> = Promise.resolve();
  await prisma.$transaction(async (tx) => {
    await lockPlanRow(tx, { planType: "webinar", planId: team.planId });
    ending = endClosedOrganisationTeams({ organizationId: team.orgId });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const held = await tx.collaborator.count({
      where: { webinarPlanId: team.planId, status: "REMOVED" },
    });
    expect(held).toBe(0);
  });
  await ending;
  expect(await team.statuses()).toEqual(REMOVED);
});

it("a delete that a deactivation overtakes keeps the organisation, so its teams are still found", async () => {
  const team = await seedOrgTeam();
  // Nothing of value on it: an owner may delete it outright.
  await prisma.organization.update({
    where: { id: team.orgId },
    data: { billingAccountId: null },
  });
  let deleting: Promise<Response> | undefined;
  await prisma.$transaction(async (tx) => {
    await tx.organization.update({
      where: { id: team.orgId },
      data: { status: "DEACTIVATED" },
    });
    // The delete reads the organisation as active, then waits on this row.
    deleting = team.close();
    await new Promise((resolve) => setTimeout(resolve, 500));
  });

  expect((await deleting)?.status).toBe(403);
  expect(await sweepCollaborations()).toMatchObject({ closedTeams: 2 });
  expect(await team.statuses()).toEqual(REMOVED);
});
