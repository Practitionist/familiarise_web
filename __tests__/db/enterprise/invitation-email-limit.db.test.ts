/**
 * An organisation invitation's email against real Postgres: stored without
 * its link, at most 30 a rolling day per organisation (counted from the
 * outbox, never across organisations, and race-free under Serializable),
 * and sent again with the same link.
 */
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";

import prisma, { type Tx } from "../../../lib/prisma";
import { withSerializableRetry } from "../../../lib/db/serializable-retry";
import {
  INVITE_TTL_MS,
  issueInvitation,
  type IssueInvitationInput,
} from "../../../lib/enterprise/invitations";
import {
  ORG_INVITATION_DAILY_EMAILS,
  orgInvitationEmailUse,
  readInvitationEmailDelivery,
} from "../../../lib/enterprise/invitation-email";
import { inRolledBackTransaction } from "../rollback-harness";

const OLD_MODE = process.env.EMAIL_DELIVERY_MODE;
beforeAll(() => {
  process.env.EMAIL_DELIVERY_MODE = "live";
});
afterAll(() => {
  if (OLD_MODE === undefined) delete process.env.EMAIL_DELIVERY_MODE;
  else process.env.EMAIL_DELIVERY_MODE = OLD_MODE;
});

async function world(db: Tx | typeof prisma) {
  const user = await db.user.create({
    data: {
      name: "Database tier owner",
      email: `${randomUUID()}@db-tier.example.invalid`,
    },
    select: { id: true },
  });
  const org = await db.organization.create({
    data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
    select: { id: true, name: true },
  });
  // A verified domain lifts the unverified organisation's five-seat cap.
  await db.orgDomainClaim.create({
    data: {
      organizationId: org.id,
      domain: `${randomUUID()}.example.invalid`,
      verifiedAt: new Date(),
    },
  });
  const member = await db.orgMembership.create({
    data: { userId: user.id, organizationId: org.id, role: "OWNER" },
    select: { id: true },
  });
  const base = (email: string): IssueInvitationInput => ({
    orgId: org.id,
    orgName: org.name,
    email,
    role: "MANAGER",
    persona: null,
    expiresAt: new Date(Date.now() + INVITE_TTL_MS),
    inviter: {
      userId: user.id,
      name: "Owner",
      orgMembershipId: member.id,
      role: "OWNER",
    },
    origin: "https://app.test",
    emailLimit: "record",
  });
  return { orgId: org.id, userId: user.id, base };
}

const address = () => `${randomUUID()}@invitee.example.invalid`;

describe("organisation invitation emails", () => {
  it("records the 31st email of a rolling day as not sent, and sends it again once the window allows", async () => {
    await inRolledBackTransaction(async (tx) => {
      const w = await world(tx);
      const refs: string[] = [];
      for (let i = 0; i < ORG_INVITATION_DAILY_EMAILS; i++) {
        const issued = await issueInvitation(tx, w.base(address()));
        expect(issued.emailLimit).toBeNull();
        refs.push(`orgInvite:${issued.invitation.id}`);
      }
      await tx.emailOutbox.updateMany({
        where: { entityRef: { in: refs } },
        data: { status: "SENT", sentAt: new Date() },
      });

      const late = await issueInvitation(tx, w.base(address()));
      expect(late.emailLimit).not.toBeNull();
      expect(late.stagedEmail).toBeNull();
      const capped = await tx.emailOutbox.findFirstOrThrow({
        where: { entityRef: `orgInvite:${late.invitation.id}` },
      });
      expect(capped).toMatchObject({
        status: "DEAD_LETTER",
        emailType: "ORG_INVITATION",
        lastError: expect.stringMatching(/^capped:/),
      });
      expect(capped.htmlBody).not.toContain(late.invitation.token);
      expect(
        (await readInvitationEmailDelivery(tx, [late.invitation.id])).get(
          late.invitation.id,
        ),
      ).toBe("daily_limit");

      // A day later the earlier sends leave the window.
      await tx.$executeRaw`UPDATE "EmailOutbox" SET "createdAt" = now() - interval '25 hours'
        WHERE "entityRef" = ANY(${refs})`;
      const again = await issueInvitation(tx, {
        ...w.base(late.invitation.email),
        emailLimit: "refuse",
      });
      expect(again.invitation.token).toBe(late.invitation.token);
      expect(again.stagedEmail?.staged).toBeTruthy();
      expect(
        (await readInvitationEmailDelivery(tx, [late.invitation.id])).get(
          late.invitation.id,
        ),
      ).toBe("sending");
    });
  });

  it("refuses a re-send at the limit before writing anything", async () => {
    await inRolledBackTransaction(async (tx) => {
      const w = await world(tx);
      const first = await issueInvitation(tx, w.base(address()));
      for (let i = 1; i < ORG_INVITATION_DAILY_EMAILS; i++) {
        await issueInvitation(tx, w.base(address()));
      }
      const before = await tx.invitation.findUniqueOrThrow({
        where: { id: first.invitation.id },
      });

      await expect(
        issueInvitation(tx, {
          ...w.base(first.invitation.email),
          emailLimit: "refuse",
        }),
      ).rejects.toMatchObject({ code: "INVITE_EMAIL_DAILY_LIMIT" });
      expect(
        await tx.invitation.findUniqueOrThrow({
          where: { id: first.invitation.id },
        }),
      ).toEqual(before);
    });
  });

  it("counts only the organisation's own invitation emails", async () => {
    await inRolledBackTransaction(async (tx) => {
      const other = await world(tx);
      for (let i = 0; i < ORG_INVITATION_DAILY_EMAILS; i++) {
        await issueInvitation(tx, other.base(address()));
      }
      const own = await world(tx);

      const issued = await issueInvitation(tx, own.base(address()));

      expect(issued.emailLimit).toBeNull();
      const use = await orgInvitationEmailUse(tx, own.orgId, new Date());
      expect(use.used).toBe(1);
      expect(
        (await orgInvitationEmailUse(tx, other.orgId, new Date())).used,
      ).toBe(ORG_INVITATION_DAILY_EMAILS);
    });
  });

  it("sends again with the same link: one pending invitation, a second redacted row", async () => {
    await inRolledBackTransaction(async (tx) => {
      const w = await world(tx);
      const email = address();
      const first = await issueInvitation(tx, w.base(email));
      const again = await issueInvitation(tx, {
        ...w.base(email),
        expiresAt: new Date(Date.now() + 2 * INVITE_TTL_MS),
      });

      expect(again.wasExisting).toBe(true);
      expect(again.invitation.token).toBe(first.invitation.token);
      expect(
        await tx.invitation.count({
          where: { organizationId: w.orgId, email, status: "PENDING" },
        }),
      ).toBe(1);
      const rows = await tx.emailOutbox.findMany({
        where: { entityRef: `orgInvite:${first.invitation.id}` },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      });
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r.htmlBody).not.toContain(first.invitation.token);
        expect(r.textBody).toBeNull();
      }
      const audits = await tx.orgAuditLog.findMany({
        where: { organizationId: w.orgId },
        select: { action: true },
        orderBy: { createdAt: "asc" },
      });
      expect(audits.map((a) => a.action)).toEqual([
        "INVITE_SENT",
        "INVITE_RESENT",
      ]);
    });
  });
});

describe("sending again an invitation that was revoked", () => {
  it("writes nothing: the person gets no new link", async () => {
    await inRolledBackTransaction(async (tx) => {
      const w = await world(tx);
      const { invitation } = await issueInvitation(tx, w.base(address()));
      await tx.invitation.update({
        where: { id: invitation.id },
        data: { status: "CANCELED" },
      });

      await expect(
        issueInvitation(tx, {
          ...w.base(invitation.email),
          emailLimit: "refuse",
          reissueId: invitation.id,
        }),
      ).rejects.toMatchObject({ code: "INVITATION_NOT_PENDING" });
      expect(
        await tx.invitation.count({ where: { organizationId: w.orgId } }),
      ).toBe(1);
    });
  });
});

describe("the invitation's bell", () => {
  it("rings the invitee's own account when one exists, and nobody otherwise", async () => {
    await inRolledBackTransaction(async (tx) => {
      const w = await world(tx);
      const invitee = await tx.user.create({
        data: { name: "Invitee", email: address() },
        select: { id: true, email: true },
      });

      const known = await issueInvitation(tx, w.base(invitee.email));
      const unknown = await issueInvitation(tx, w.base(address()));

      expect(known.stagedBells.map((b) => b.recipients)).toEqual([
        [invitee.id],
      ]);
      expect(unknown.stagedBells).toEqual([]);
    });
  });
});

describe("the limit under concurrency", () => {
  // Committed rows on the disposable database; its queued emails go, so no relay test meets them.
  const made: { orgId?: string } = {};
  afterAll(async () => {
    if (!made.orgId) return;
    const ids = await prisma.invitation.findMany({
      where: { organizationId: made.orgId },
      select: { id: true },
    });
    await prisma.emailOutbox.deleteMany({
      where: { entityRef: { in: ids.map((i) => `orgInvite:${i.id}`) } },
    });
  });

  it("two invitations racing for the last email of the day: one is sent, the other recorded not sent", async () => {
    const w = await world(prisma);
    made.orgId = w.orgId;
    for (let i = 1; i < ORG_INVITATION_DAILY_EMAILS; i++) {
      await prisma.$transaction((tx) => issueInvitation(tx, w.base(address())));
    }

    const race = () =>
      withSerializableRetry(() =>
        prisma.$transaction((tx) => issueInvitation(tx, w.base(address())), {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        }),
      );
    const results = await Promise.all([race(), race()]);

    expect(results.filter((r) => r.emailLimit === null)).toHaveLength(1);
    expect(results.filter((r) => r.emailLimit !== null)).toHaveLength(1);
    expect(
      (await orgInvitationEmailUse(prisma, w.orgId, new Date())).used,
    ).toBe(ORG_INVITATION_DAILY_EMAILS);
  });
});
