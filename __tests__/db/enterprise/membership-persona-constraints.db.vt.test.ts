/**
 * The persona rules the database owns: a MEMBER row or MEMBER invitation names
 * a persona, a persona matches its one profile link, and a profile a
 * membership holds cannot be deleted from under it (Restrict), while deleting
 * the account still cascades through both.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import type { Tx } from "../../../lib/prisma";
import { inRolledBackTransaction } from "../rollback-harness";

async function world(tx: Tx) {
  const user = await tx.user.create({
    data: {
      name: "Database tier member",
      email: `${randomUUID()}@db-tier.example.invalid`,
    },
    select: { id: true },
  });
  const org = await tx.organization.create({
    data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
    select: { id: true },
  });
  const learner = await tx.learnerProfile.create({
    data: { userId: user.id },
    select: { id: true },
  });
  return { userId: user.id, organizationId: org.id, learnerId: learner.id };
}

const invite = (organizationId: string, inviterId: string) => ({
  organizationId,
  inviterId,
  email: `${randomUUID()}@db-tier.example.invalid`,
  expiresAt: new Date(Date.now() + 86_400_000),
});

describe("the persona constraints", () => {
  it("refuses a MEMBER invitation without a persona, and takes one with it", async () => {
    await expect(
      inRolledBackTransaction(async (tx) => {
        const w = await world(tx);
        await tx.invitation.create({
          data: { ...invite(w.organizationId, w.userId), role: "MEMBER" },
        });
      }),
    ).rejects.toThrow(/invitation_member_has_persona/);

    await expect(
      inRolledBackTransaction(async (tx) => {
        const w = await world(tx);
        await tx.invitation.create({
          data: {
            ...invite(w.organizationId, w.userId),
            role: "MEMBER",
            persona: "LEARNER",
          },
        });
        await tx.invitation.create({
          data: { ...invite(w.organizationId, w.userId), role: "MANAGER" },
        });
        return "ok";
      }),
    ).resolves.toBe("ok");
  });

  it("refuses a MEMBER row without a persona", async () => {
    await expect(
      inRolledBackTransaction(async (tx) => {
        const w = await world(tx);
        await tx.orgMembership.create({
          data: {
            userId: w.userId,
            organizationId: w.organizationId,
            role: "MEMBER",
          },
        });
      }),
    ).rejects.toThrow(/org_membership_member_has_persona/);
  });

  it("refuses a persona whose profile link is the other side's", async () => {
    await expect(
      inRolledBackTransaction(async (tx) => {
        const w = await world(tx);
        await tx.orgMembership.create({
          data: {
            userId: w.userId,
            organizationId: w.organizationId,
            role: "OWNER",
            persona: "EXPERT",
            learnerProfileId: w.learnerId,
          },
        });
      }),
    ).rejects.toThrow(/org_membership_persona_matches_profile/);
  });

  it("refuses a profile link on a row with no persona", async () => {
    await expect(
      inRolledBackTransaction(async (tx) => {
        const w = await world(tx);
        await tx.orgMembership.create({
          data: {
            userId: w.userId,
            organizationId: w.organizationId,
            role: "OWNER",
            learnerProfileId: w.learnerId,
          },
        });
      }),
    ).rejects.toThrow(/org_membership_persona_matches_profile/);
  });

  it("refuses to delete a learner profile a membership holds as its persona", async () => {
    await expect(
      inRolledBackTransaction(async (tx) => {
        const w = await world(tx);
        await tx.orgMembership.create({
          data: {
            userId: w.userId,
            organizationId: w.organizationId,
            role: "MEMBER",
            persona: "LEARNER",
            learnerProfileId: w.learnerId,
          },
        });
        await tx.learnerProfile.delete({ where: { id: w.learnerId } });
      }),
    ).rejects.toMatchObject({ code: "P2003" });
  });

  it("still deletes the account that holds the membership and the profile", async () => {
    await expect(
      inRolledBackTransaction(async (tx) => {
        const w = await world(tx);
        await tx.orgMembership.create({
          data: {
            userId: w.userId,
            organizationId: w.organizationId,
            role: "MEMBER",
            persona: "LEARNER",
            learnerProfileId: w.learnerId,
          },
        });
        await tx.user.delete({ where: { id: w.userId } });
        return tx.learnerProfile.count({ where: { id: w.learnerId } });
      }),
    ).resolves.toBe(0);
  });

  // A cascaded delete queues its RESTRICT checks to the end of the outer
  // statement, so the account delete holds whichever user link fires first.
  it.each(["OrgMembership_userId_fkey", "LearnerProfile_userId_fkey"])(
    "deletes the account when %s is recreated to fire last",
    async (constraint) => {
      await expect(
        inRolledBackTransaction(async (tx) => {
          const w = await world(tx);
          await tx.orgMembership.create({
            data: {
              userId: w.userId,
              organizationId: w.organizationId,
              role: "MEMBER",
              persona: "LEARNER",
              learnerProfileId: w.learnerId,
            },
          });
          const [fk] = await tx.$queryRaw<{ tbl: string; def: string }[]>`
            SELECT conrelid::regclass::text AS tbl, pg_get_constraintdef(oid) AS def
            FROM pg_constraint WHERE conname = ${constraint}`;
          await tx.$executeRawUnsafe(
            `ALTER TABLE ${fk.tbl} DROP CONSTRAINT "${constraint}"`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE ${fk.tbl} ADD CONSTRAINT "${constraint}" ${fk.def}`,
          );
          await tx.user.delete({ where: { id: w.userId } });
          return tx.orgMembership.count({ where: { userId: w.userId } });
        }),
      ).resolves.toBe(0);
    },
  );
});
