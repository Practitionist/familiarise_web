/**
 * Signing in through the app's own Better Auth instance on real Postgres while
 * the account is being erased: with a password, and through an organisation's
 * identity provider. The new session's insert waits for the erasure; the
 * account is then gone, so no session of theirs survives it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "../fixtures/erasure-vendors-succeed";
import { randomUUID } from "node:crypto";
import bcrypt from "bcrypt";

vi.mock("../../lib/api/after-safe", () => ({
  scheduleAfter: async () => undefined,
}));
vi.mock("../../lib/enterprise/outbound-webhooks/ssrf-guard", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/enterprise/outbound-webhooks/ssrf-guard")
  >("../../lib/enterprise/outbound-webhooks/ssrf-guard")),
  assertPublicUrl: async () => undefined,
}));

import prisma from "../../lib/prisma";
import { openDuringErasure } from "./erasure-harness";
import { seedUser } from "./seed";
import { signedIn, startSso, type Sso } from "./sso-harness";

const PASSWORD = "correct-horse-battery-1";

let sso: Sso;
beforeAll(async () => {
  sso = await startSso();
});
afterAll(() => sso.stop());

/** An account with a password, not signed in anywhere. */
async function passwordAccount() {
  const { userId } = await seedUser();
  const { email } = await prisma.user.update({
    where: { id: userId },
    data: { emailVerified: true, onboardingCompleted: true },
    select: { email: true },
  });
  await prisma.account.create({
    data: {
      userId,
      accountId: userId,
      providerId: "credential",
      password: await bcrypt.hash(PASSWORD, 4),
    },
  });
  return {
    signIn: () => sso.post("/sign-in/email", { email, password: PASSWORD }),
    userId: async () => userId,
  };
}

/** A person who signs in through their organisation's provider, which is approved for their domain. */
async function ssoAccount() {
  const { domain, providerId } = await sso.organisation();
  const { email } = sso.identify(`asha@${domain}`);
  return {
    email,
    signIn: () => sso.signIn(providerId),
    userId: async () =>
      (await prisma.user.findUniqueOrThrow({ where: { email } })).id,
  };
}

it("a first provider sign-in to an existing account leaves no provider link when it overlaps the erasure", async () => {
  const { signIn, email } = await ssoAccount();
  const { userId } = await seedUser();
  await prisma.user.update({
    where: { id: userId },
    data: { email, emailVerified: true },
  });
  await prisma.session.create({
    data: {
      token: randomUUID(),
      userId,
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });

  const res = await openDuringErasure(userId, signIn);

  expect(res.status).toBe(404);
  expect(signedIn(res)).toBe(false);
  expect(await prisma.account.count({ where: { userId } })).toBe(0);
  expect(await prisma.session.count({ where: { userId } })).toBe(0);
});

describe.each([
  ["a password", passwordAccount],
  ["the organisation's identity provider", ssoAccount],
])("signing in with %s", (_name, seed) => {
  it("gives a live account a session and its access-log row", async () => {
    const account = await seed();

    const res = await account.signIn();

    expect(signedIn(res)).toBe(true);
    const userId = await account.userId();
    expect(await prisma.session.count({ where: { userId } })).toBe(1);
    expect(
      await prisma.sessionAccessLog.count({
        where: { userId, endedAt: null },
      }),
    ).toBe(1);
  });

  it("leaves no session when it overlaps the account's erasure", async () => {
    const account = await seed();
    await account.signIn();
    const userId = await account.userId();
    const loggedBefore = await prisma.sessionAccessLog.count();

    const res = await openDuringErasure(userId, account.signIn);

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toMatchObject({ code: "USER_NOT_FOUND" });
    expect(signedIn(res)).toBe(false);
    expect(await prisma.session.count({ where: { userId } })).toBe(0);
    // The attempt stays in the access log for the retention period, ended and without the person's id.
    expect(await prisma.sessionAccessLog.count({ where: { userId } })).toBe(0);
    expect(await prisma.sessionAccessLog.count()).toBe(loggedBefore + 1);
    expect(
      await prisma.sessionAccessLog.findFirstOrThrow({
        orderBy: { startedAt: "desc" },
        select: { endReason: true },
      }),
    ).toEqual({ endReason: "REVOKED" });
  });
});
