/** "Send again" on an expired invitation, on real Postgres: only the new link joins, whenever the old one was read. */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { invitationAcceptBody } from "../../../schemas/organizations";

const mockCaller = vi.hoisted(() => ({
  id: "",
  email: "",
  name: "Invitee",
  role: "USER",
  emailVerified: true,
  onboardingCompleted: true,
}));
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: { ...mockCaller } } }),
}));
vi.mock("../../../lib/api/after-safe", () => ({
  scheduleAfter: async () => undefined,
}));

import prisma from "../../../lib/prisma";
import { issueOne } from "../../../lib/enterprise/invitation-sends";
import { POST as acceptInvitation } from "../../../app/api/organizations/invitations/accept/route";
import { seedUser, waitForLockWaiters } from "../seed";

const accept = async (token: string) => {
  const res = await acceptInvitation(
    new NextRequest("https://app.test/api/organizations/invitations/accept", {
      method: "POST",
      body: JSON.stringify(invitationAcceptBody(token, true)),
    }),
  );
  return res.status;
};

/** A signed-in invitee and an invitation to them that runs out `expiresInMs` from now. */
async function invited(expiresInMs: number) {
  const [owner, invitee] = [await seedUser(), await seedUser()];
  const { email } = await prisma.user.update({
    where: { id: invitee.userId },
    data: { onboardingCompleted: true, emailVerified: true },
    select: { email: true },
  });
  Object.assign(mockCaller, { id: invitee.userId, email });
  const org = await prisma.organization.create({
    data: {
      name: "Database tier org",
      slug: `db-tier-${randomUUID()}`,
      status: "ACTIVE",
      orgMemberships: { create: { userId: owner.userId, role: "OWNER" } },
    },
    select: { id: true, name: true, orgMemberships: { select: { id: true } } },
  });
  const old = await prisma.invitation.create({
    data: {
      organizationId: org.id,
      email,
      role: "MANAGER",
      inviterId: owner.userId,
      expiresAt: new Date(Date.now() + expiresInMs),
    },
    select: { id: true, token: true },
  });
  const sendAgain = async () => {
    const outcome = await issueOne({
      orgId: org.id,
      orgName: org.name,
      email,
      role: "MANAGER",
      persona: null,
      expiresAt: new Date(Date.now() + 86_400_000),
      inviter: {
        userId: owner.userId,
        name: "Owner",
        orgMembershipId: org.orgMemberships[0].id,
        role: "OWNER",
      },
      origin: "https://app.test",
      emailLimit: "refuse",
      reissueId: old.id,
    });
    expect(outcome.kind).toBe("issued");
    return prisma.invitation.findFirstOrThrow({
      where: { organizationId: org.id, status: "PENDING" },
      select: { token: true },
    });
  };
  const joined = () =>
    prisma.orgMembership.count({
      where: { organizationId: org.id, userId: invitee.userId },
    });
  return { inviteeId: invitee.userId, old, sendAgain, joined };
}

/** Accepts `token` while the invitee's own row is held, and runs `meanwhile` before letting it go on. */
async function acceptDuring(
  inviteeId: string,
  token: string,
  meanwhile: () => Promise<unknown>,
) {
  let answer: Promise<number> | undefined;
  await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${inviteeId}::uuid FOR UPDATE`;
      answer = accept(token);
      await waitForLockWaiters(1);
      await meanwhile();
    },
    { timeout: 20_000 },
  );
  return answer;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("an expired invitation sent again", () => {
  it("joins with the new link; the old one is refused right after it was replaced", async () => {
    const { old, sendAgain, joined } = await invited(-60_000);
    const replacement = await sendAgain();

    expect(replacement.token).not.toBe(old.token);
    expect(await accept(old.token)).toBe(410);
    expect(await joined()).toBe(0);
    expect(await accept(replacement.token)).toBe(201);
    expect(await joined()).toBe(1);
  });

  it("replaces an invitation whose time runs out while the re-send waits for its row", async () => {
    const { old, sendAgain, joined } = await invited(1_500);
    let resent: ReturnType<typeof sendAgain> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Invitation" WHERE "id" = ${old.id}::uuid FOR UPDATE`;
        resent = sendAgain();
        await waitForLockWaiters(1);
        await pause(1_600);
      },
      { timeout: 20_000 },
    );

    expect((await resent)?.token).not.toBe(old.token);
    expect(await accept(old.token)).toBe(410);
    expect(await joined()).toBe(0);
  }, 30_000);

  it.each([
    ["ran out", false],
    ["ran out and was replaced", true],
  ])(
    "refuses a request that read the old link just before it %s",
    async (_, replaced) => {
      const { inviteeId, old, sendAgain, joined } = await invited(2_000);

      const status = await acceptDuring(inviteeId, old.token, async () => {
        await pause(2_100);
        if (replaced) await sendAgain();
      });

      expect(status).toBe(409);
      expect(await joined()).toBe(0);
    },
    30_000,
  );
});
