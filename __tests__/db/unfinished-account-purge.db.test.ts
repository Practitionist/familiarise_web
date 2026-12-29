/**
 * @vitest-environment node
 *
 * The purge of verified accounts that never finished onboarding, on Postgres:
 * which rows spare one, and what outlives the row that goes.
 */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";

vi.mock("../../lib/novu/subscriber", () => ({
  removeSubscriber: vi.fn(async () => undefined),
  deleteSubscriber: vi.fn(async () => true),
}));
// The job's mutual exclusion is a lease the database tier need not hold.
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../lib/cron/with-cron-lock")>(
    "../../lib/cron/with-cron-lock",
  )),
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));

import { purgeUnverifiedUsers } from "../../lib/auth/purge-unverified-users";
import { ensureConsentPurposes } from "../../lib/compliance/dpdp";
import { SIGNUP_PURPOSES } from "../../lib/compliance/purpose-codes";
import prisma from "../../lib/prisma";

const DAY = 86_400_000;

async function account(over: {
  ageDays: number;
  onboardingCompleted?: boolean;
}) {
  const id = randomUUID();
  const email = `${id}@db-tier.example.invalid`;
  await prisma.user.create({
    data: {
      id,
      email,
      name: "Unfinished",
      emailVerified: true,
      onboardingCompleted: over.onboardingCompleted ?? false,
      createdAt: new Date(Date.now() - over.ageDays * DAY),
      accounts: {
        create: { id: randomUUID(), accountId: id, providerId: "google" },
      },
    },
  });
  return { id, email };
}

const exists = async (id: string) =>
  (await prisma.user.count({ where: { id } })) === 1;

it("deletes at 30 days, whatever the sign-in method, and never before or once onboarded", async () => {
  const old = await account({ ageDays: 31 });
  const young = await account({ ageDays: 29 });
  const onboarded = await account({ ageDays: 31, onboardingCompleted: true });

  await purgeUnverifiedUsers();

  expect(await exists(old.id)).toBe(false);
  expect(await prisma.account.count({ where: { userId: old.id } })).toBe(0);
  expect(await exists(young.id)).toBe(true);
  expect(await exists(onboarded.id)).toBe(true);
});

async function invite(email: string) {
  const inviter = await account({ ageDays: 1, onboardingCompleted: true });
  const organization = await prisma.organization.create({
    data: { name: "Purge", slug: `purge-${randomUUID()}` },
  });
  return prisma.invitation.create({
    data: {
      email,
      inviterId: inviter.id,
      organizationId: organization.id,
      role: "MEMBER",
      persona: "LEARNER",
      status: "PENDING",
      expiresAt: new Date(Date.now() + DAY),
    },
  });
}

it("reaches past invited accounts, however old, when the page is one account long", async () => {
  // Older than any other row the shared database holds.
  const invited = await account({ ageDays: 20_000 });
  await invite(invited.email.toUpperCase());
  const next = await account({ ageDays: 19_999 });

  await purgeUnverifiedUsers({ limit: 1 });

  expect(await exists(invited.id)).toBe(true);
  expect(await exists(next.id)).toBe(false);
});

it("spares an account whose address has a pending invitation", async () => {
  const invited = await account({ ageDays: 31 });
  const invitation = await invite(invited.email);

  await purgeUnverifiedUsers();
  expect(await exists(invited.id)).toBe(true);

  await prisma.invitation.update({
    where: { id: invitation.id },
    data: { status: "CANCELED" },
  });
  await purgeUnverifiedUsers();
  expect(await exists(invited.id)).toBe(false);
});

it("keeps consent as withdrawn proof and the access log, both without the person", async () => {
  const { id } = await account({ ageDays: 31 });
  await prisma.$transaction((tx) =>
    ensureConsentPurposes(tx, id, SIGNUP_PURPOSES),
  );
  const consents = await prisma.consentArtifact.findMany({
    where: { userId: id },
    select: { id: true },
  });
  const sessionId = randomUUID();
  await prisma.session.create({
    data: {
      id: sessionId,
      userId: id,
      token: randomUUID(),
      expiresAt: new Date(Date.now() + DAY),
    },
  });
  await prisma.sessionAccessLog.create({
    data: { sessionId, userId: id, startedAt: new Date() },
  });

  await purgeUnverifiedUsers();

  expect(await exists(id)).toBe(false);
  expect(await prisma.session.count({ where: { id: sessionId } })).toBe(0);
  const kept = await prisma.consentArtifact.findMany({
    where: { id: { in: consents.map((row) => row.id) } },
  });
  expect(kept).toHaveLength(SIGNUP_PURPOSES.length);
  for (const row of kept) {
    expect(row.userId).toBeNull();
    expect(row.subjectPseudonymousId).toEqual(expect.any(String));
    expect(row.withdrawnAt).toBeInstanceOf(Date);
  }
  expect(
    await prisma.sessionAccessLog.findUniqueOrThrow({ where: { sessionId } }),
  ).toMatchObject({ userId: null, endReason: "REVOKED" });
});

it("leaves an account whose referral code somebody used, and still clears the rest", async () => {
  const owner = await account({ ageDays: 40 });
  const friend = await account({ ageDays: 1, onboardingCompleted: true });
  const code = await prisma.referralCode.create({
    data: { userId: owner.id, code: `P${randomUUID().slice(0, 7)}` },
  });
  await prisma.referral.create({
    data: { referralCodeId: code.id, referredUserId: friend.id },
  });
  const other = await account({ ageDays: 31 });

  const run = await purgeUnverifiedUsers();

  expect(run).toMatchObject({ success: true, failed: 0 });
  expect(await exists(owner.id)).toBe(true);
  expect(await exists(other.id)).toBe(false);
});

it("deletes an account whose deletion request was taken back", async () => {
  const { id } = await account({ ageDays: 31 });
  await prisma.erasureRequest.create({
    data: { userId: id, status: "WITHDRAWN" },
  });
  await purgeUnverifiedUsers();
  expect(await exists(id)).toBe(false);
});

it("redacts queued mail and keeps a newsletter confirmed apart from the account", async () => {
  const { id, email } = await account({ ageDays: 31 });
  await prisma.$transaction((tx) =>
    ensureConsentPurposes(tx, id, SIGNUP_PURPOSES),
  );
  const member = await prisma.newsletterMailingListMember.create({
    data: { email, status: "SUBSCRIBED" },
  });
  const mail = await prisma.emailOutbox.create({
    data: {
      recipient: email,
      subject: "Welcome",
      htmlBody: `<p>${email}</p>`,
      emailType: "WELCOME",
      status: "PENDING",
    },
  });

  await purgeUnverifiedUsers();

  expect(await exists(id)).toBe(false);
  const kept = await prisma.emailOutbox.findUniqueOrThrow({
    where: { id: mail.id },
  });
  expect(kept.status).toBe("DEAD_LETTER");
  expect(JSON.stringify(kept)).not.toContain(email);
  expect(
    await prisma.newsletterMailingListMember.findUniqueOrThrow({
      where: { id: member.id },
    }),
  ).toMatchObject({ status: "SUBSCRIBED" });
});
