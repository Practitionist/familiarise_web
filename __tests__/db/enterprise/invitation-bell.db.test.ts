/**
 * Issuing an organisation invitation against real Postgres: the bell rings
 * the invitee's own account when one exists and nobody otherwise, and the
 * invitation and its email commit either way.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import type { Tx } from "../../../lib/prisma";
import { issueInvitation } from "../../../lib/enterprise/invitations";
import { inRolledBackTransaction } from "../rollback-harness";

const address = () => `${randomUUID()}@invitee.example.invalid`;

async function world(tx: Tx) {
  const owner = await tx.user.create({
    data: { name: "Owner", email: address() },
    select: { id: true },
  });
  const org = await tx.organization.create({
    data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
    select: { id: true, name: true },
  });
  const member = await tx.orgMembership.create({
    data: { userId: owner.id, organizationId: org.id, role: "OWNER" },
    select: { id: true },
  });
  return (email: string) =>
    issueInvitation(tx, {
      orgId: org.id,
      orgName: org.name,
      email,
      role: "MANAGER",
      persona: null,
      expiresAt: new Date(Date.now() + 14 * 86_400_000),
      inviter: {
        userId: owner.id,
        name: "Owner",
        orgMembershipId: member.id,
        role: "OWNER",
      },
      origin: "https://app.test",
      emailLimit: "record",
    });
}

async function bellRecipients(tx: Tx, ids: string[]) {
  const rows = await tx.notificationOutbox.findMany({
    where: { workflowId: "org-invite-sent", recipients: { hasSome: ids } },
    select: { recipients: true },
  });
  return rows.map((r) => r.recipients);
}

describe("an organisation invitation's bell", () => {
  it("rings the invitee's account when one exists", async () => {
    await inRolledBackTransaction(async (tx) => {
      const issue = await world(tx);
      const invitee = await tx.user.create({
        data: { name: "Invitee", email: address() },
        select: { id: true, email: true },
      });

      const result = await issue(invitee.email);

      // The row is the bell; without a Novu key here the inline result is not returned as staged.
      expect(await bellRecipients(tx, [invitee.id])).toEqual([[invitee.id]]);
      expect(result.stagedEmail?.staged).toBeTruthy();
    });
  });

  it("rings nobody for an invitee without an account, and still issues and stages the email", async () => {
    await inRolledBackTransaction(async (tx) => {
      const issue = await world(tx);
      const email = address();

      const before = await tx.notificationOutbox.count({
        where: { workflowId: "org-invite-sent" },
      });
      const result = await issue(email);

      expect(
        await tx.notificationOutbox.count({
          where: { workflowId: "org-invite-sent" },
        }),
      ).toBe(before);
      expect(result.invitation.status).toBe("PENDING");
      expect(
        await tx.emailOutbox.count({
          where: { entityRef: `orgInvite:${result.invitation.id}` },
        }),
      ).toBe(1);
    });
  });
});
