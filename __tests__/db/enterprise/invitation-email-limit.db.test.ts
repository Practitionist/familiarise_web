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
import { issueOne } from "../../../lib/enterprise/invitation-sends";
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

describe("sending again an invitation whose time has run out", () => {
  const lapsed = (tx: Tx, id: string, status: "PENDING" | "EXPIRED") =>
    tx.invitation.update({
      where: { id },
      data: { expiresAt: new Date(Date.now() - 60_000), status },
    });
  const rowsOf = (tx: Tx, organizationId: string) =>
    tx.invitation.findMany({
      where: { organizationId },
      select: { id: true, token: true, status: true },
      orderBy: { createdAt: "asc" },
    });

  it.each([
    ["Send again, still marked pending", "PENDING", true],
    ["Send again, already marked expired", "EXPIRED", true],
    ["Add people for the same address", "PENDING", false],
  ] as const)(
    "issues a new link and leaves the old one dead: %s",
    async (_, status, reissue) => {
      await inRolledBackTransaction(async (tx) => {
        const w = await world(tx);
        const { invitation: old } = await issueInvitation(
          tx,
          w.base(address()),
        );
        await lapsed(tx, old.id, status);

        const again = await issueInvitation(tx, {
          ...w.base(old.email),
          ...(reissue ? { reissueId: old.id } : {}),
        });

        expect(again.newLink).toBe(true);
        expect(again.invitation.token).not.toBe(old.token);
        expect(again.invitation.expiresAt.getTime()).toBeGreaterThan(
          Date.now() + INVITE_TTL_MS - 60_000,
        );
        expect(await rowsOf(tx, w.orgId)).toEqual([
          { id: old.id, token: old.token, status: "EXPIRED" },
          {
            id: again.invitation.id,
            token: again.invitation.token,
            status: "PENDING",
          },
        ]);
        const resent = await tx.orgAuditLog.findFirstOrThrow({
          where: { organizationId: w.orgId, action: "INVITE_RESENT" },
        });
        expect(resent.description).toContain("new link");
        expect(resent.details).toMatchObject({
          newLink: true,
          replacesInvitationId: old.id,
        });
      });
    },
  );

  it("keeps the link of one that has not expired, and its audit row says so", async () => {
    await inRolledBackTransaction(async (tx) => {
      const w = await world(tx);
      const { invitation } = await issueInvitation(tx, w.base(address()));
      const again = await issueInvitation(tx, {
        ...w.base(invitation.email),
        reissueId: invitation.id,
      });
      expect(again.newLink).toBe(false);
      expect(again.invitation.token).toBe(invitation.token);
      const resent = await tx.orgAuditLog.findFirstOrThrow({
        where: { organizationId: w.orgId, action: "INVITE_RESENT" },
      });
      expect(resent.details).toMatchObject({ newLink: false });
    });
  });

  it("refuses an expired one once a newer invitation to the person is pending", async () => {
    await inRolledBackTransaction(async (tx) => {
      const w = await world(tx);
      const { invitation: old } = await issueInvitation(tx, w.base(address()));
      await lapsed(tx, old.id, "EXPIRED");
      await issueInvitation(tx, w.base(old.email));

      await expect(
        issueInvitation(tx, { ...w.base(old.email), reissueId: old.id }),
      ).rejects.toMatchObject({ code: "INVITATION_NOT_PENDING" });
      expect(await rowsOf(tx, w.orgId)).toHaveLength(2);
    });
  });
});

describe("what counts against the day", () => {
  it("counts every email Resend may have taken, whatever its row says now, and none it refused", async () => {
    await inRolledBackTransaction(async (tx) => {
      const w = await world(tx);
      const row = async (data: {
        status: "PENDING" | "DEAD_LETTER" | "SENT";
        lastError?: string;
        firstAttemptAt?: Date;
      }) => {
        const { invitation } = await issueInvitation(tx, w.base(address()));
        await tx.emailOutbox.updateMany({
          where: { entityRef: `orgInvite:${invitation.id}` },
          data,
        });
      };
      const called = new Date();
      await row({ status: "SENT", firstAttemptAt: called });
      await row({ status: "PENDING" });
      // A call started and nothing says it was refused.
      for (const lastError of [
        "review:delivery_unconfirmed: timed out",
        "review:provider_acceptance_unknown",
        "review:idempotency_mismatch: another request holds the key",
        "not replayed: ORG_INVITATION carried a single-use credential",
      ]) {
        await row({ status: "DEAD_LETTER", lastError, firstAttemptAt: called });
      }
      await row({
        status: "PENDING",
        lastError: "internal_server_error: try later",
        firstAttemptAt: called,
      });
      const possible = 7;
      // Refused, or never tried: the anchor is clear.
      for (const lastError of [
        "validation_error: bad address",
        "stopped:daily_quota: not sent",
        "suppressed:HARD_BOUNCE",
        "capped:org_daily_invitations: not sent",
      ]) {
        await row({ status: "DEAD_LETTER", lastError });
      }

      expect((await orgInvitationEmailUse(tx, w.orgId, new Date())).used).toBe(
        possible,
      );
    });
  });
});

describe("the rolling day of a send", () => {
  it("runs from the moment the send started, not from its staging", async () => {
    await inRolledBackTransaction(async (tx) => {
      const w = await world(tx);
      const DAY = 24 * 60 * 60 * 1000;
      const now = new Date();
      const sent = async (stagedAgo: number, startedAgo: number) => {
        const { invitation } = await issueInvitation(tx, w.base(address()));
        const firstAttemptAt = new Date(now.getTime() - startedAgo);
        await tx.emailOutbox.updateMany({
          where: { entityRef: `orgInvite:${invitation.id}` },
          data: {
            status: "SENT",
            createdAt: new Date(now.getTime() - stagedAgo),
            firstAttemptAt,
          },
        });
        return firstAttemptAt;
      };
      const started = await sent(DAY + 1_000, DAY - 1_000);
      await sent(DAY + 3_000, DAY + 1_000);

      expect(await orgInvitationEmailUse(tx, w.orgId, now)).toEqual({
        used: 1,
        freesAt: new Date(started.getTime() + DAY),
      });
    });
  });
});

describe("one email for one intent, under concurrency", () => {
  const orgs: string[] = [];
  afterAll(async () => {
    const ids = await prisma.invitation.findMany({
      where: { organizationId: { in: orgs } },
      select: { id: true },
    });
    await prisma.emailOutbox.deleteMany({
      where: { entityRef: { in: ids.map((i) => `orgInvite:${i.id}`) } },
    });
  });
  const emailsOf = (invitationId: string) =>
    prisma.emailOutbox.count({
      where: { entityRef: `orgInvite:${invitationId}` },
    });

  it("two overlapping Send all unsent requests stage one email", async () => {
    const w = await world(prisma);
    orgs.push(w.orgId);
    const { invitation } = await prisma.$transaction((tx) =>
      issueInvitation(tx, w.base(address())),
    );
    await prisma.emailOutbox.updateMany({
      where: { entityRef: `orgInvite:${invitation.id}` },
      data: { status: "DEAD_LETTER", lastError: "stopped:daily_quota: held" },
    });
    const again = () =>
      issueOne({
        ...w.base(invitation.email),
        emailLimit: "refuse",
        reissueId: invitation.id,
        onlyIfUnsent: true,
      });

    const outcomes = await Promise.all([again(), again()]);

    expect(outcomes.map((o) => o.kind).sort()).toEqual(["already", "issued"]);
    expect(await emailsOf(invitation.id)).toBe(2);
  });

  it("an import entry posted again, at once or later, stages one email and answers with its state", async () => {
    const w = await world(prisma);
    orgs.push(w.orgId);
    const entry = { ...w.base(address()), importId: randomUUID() };

    const first = await Promise.all([issueOne(entry), issueOne(entry)]);
    const later = await issueOne(entry);

    expect(first.map((o) => o.kind).sort()).toEqual(["already", "issued"]);
    expect(later).toMatchObject({ kind: "already", delivery: "sending" });
    const { id } = await prisma.invitation.findFirstOrThrow({
      where: { organizationId: w.orgId },
    });
    expect(await emailsOf(id)).toBe(1);
    // Another import is another intent.
    await issueOne({ ...entry, importId: randomUUID() });
    expect(await emailsOf(id)).toBe(2);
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
