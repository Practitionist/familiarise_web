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
import { exportJWK, generateKeyPair } from "jose";
import { OAuth2Server } from "oauth2-mock-server";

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
import {
  buildStoredOidcConfig,
  discoverOidcConfigForTenant,
} from "../../lib/sso/oidc-discovery";
import { encryptSecretPayload } from "../../lib/sso/secret-crypto";
import { openDuringErasure } from "./erasure-harness";
import { seedUser } from "./seed";

const APP = "http://localhost:3000";
const CLIENT_ID = "familiarise-db-tier";
const SESSION_COOKIE = "__Secure-better-auth.session_token";
const PASSWORD = "correct-horse-battery-1";

type Handler = (request: Request) => Promise<Response>;
let handler: Handler;
let idp: OAuth2Server;
let issuer: string;
let idpUser = { sub: "", email: "", name: "Asha Rao" };

beforeAll(async () => {
  idp = new OAuth2Server();
  const { privateKey } = await generateKeyPair("RS256", { extractable: true });
  await idp.issuer.keys.add({
    ...(await exportJWK(privateKey)),
    alg: "RS256",
    kid: "db-tier",
  });
  await idp.start(0, "127.0.0.1");
  // One exact address: "localhost" can be two, and a busy process then gives up on the one that listens.
  issuer = `http://127.0.0.1:${idp.address().port}`;
  idp.issuer.url = issuer;
  idp.service.on(
    "beforeTokenSigning",
    (token: { payload: Record<string, unknown> }) => {
      Object.assign(token.payload, {
        ...idpUser,
        email_verified: true,
        aud: CLIENT_ID,
      });
    },
  );
  idp.service.on("beforeUserinfo", (res: { body: Record<string, unknown> }) => {
    res.body = { ...idpUser, email_verified: true };
  });

  // Read when lib/auth is first loaded, so it is imported after they are set.
  Object.assign(process.env, {
    BETTER_AUTH_URL: APP,
    BETTER_AUTH_TRUSTED_ORIGINS: issuer,
    AUTH_CONFIG_ENCRYPTION_KEY: "ab".repeat(32),
  });
  const { auth } = await import("../../lib/auth");
  handler = auth.handler;
});

afterAll(() => idp.stop());

const post = (path: string, body: unknown) =>
  handler(
    new Request(`${APP}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP },
      body: JSON.stringify(body),
    }),
  );

const cookies = (res: Response) =>
  new Map(
    res.headers.getSetCookie().map((raw) => {
      const [pair] = raw.split(";");
      const eq = pair.indexOf("=");
      return [pair.slice(0, eq), pair.slice(eq + 1)] as const;
    }),
  );

const signedIn = (res: Response) => Boolean(cookies(res).get(SESSION_COOKIE));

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
    signIn: () => post("/sign-in/email", { email, password: PASSWORD }),
    userId: async () => userId,
  };
}

/** A person who signs in through their organisation's provider, which is approved for their domain. */
async function ssoAccount() {
  const domain = `${randomUUID()}.example`;
  const providerId = `oidc-${randomUUID()}`;
  const org = await prisma.organization.create({
    data: {
      name: "Database tier org",
      slug: `db-tier-${randomUUID()}`,
      status: "ACTIVE",
    },
  });
  await prisma.orgDomainClaim.create({
    data: { domain, organizationId: org.id, verifiedAt: new Date() },
  });
  const discoveryEndpoint = `${issuer}/.well-known/openid-configuration`;
  await prisma.ssoProvider.create({
    data: {
      providerId,
      issuer,
      domain,
      organizationId: org.id,
      domainVerified: true,
      oidcConfig: encryptSecretPayload(
        buildStoredOidcConfig({
          issuer,
          clientId: CLIENT_ID,
          clientSecret: "client-secret",
          discoveryEndpoint,
          discovered: await discoverOidcConfigForTenant(
            issuer,
            discoveryEndpoint,
          ),
        }),
      ),
    },
  });
  const email = `asha@${domain}`;
  idpUser = { sub: randomUUID(), email, name: "Asha Rao" };
  return {
    signIn: async () => {
      const start = await post("/sign-in/sso", {
        providerId,
        callbackURL: "/dashboard",
        errorCallbackURL: "/auth/signin",
      });
      const { url } = (await start.json()) as { url: string };
      const authorize = await fetch(url, { redirect: "manual" });
      return handler(
        new Request(authorize.headers.get("location") ?? "", {
          headers: {
            cookie: [...cookies(start)].map((pair) => pair.join("=")).join(";"),
          },
        }),
      );
    },
    userId: async () =>
      (await prisma.user.findUniqueOrThrow({ where: { email } })).id,
  };
}

it("a first provider sign-in to an existing account leaves no provider link when it overlaps the erasure", async () => {
  const { signIn } = await ssoAccount();
  const { userId } = await seedUser();
  await prisma.user.update({
    where: { id: userId },
    data: { email: idpUser.email, emailVerified: true },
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
