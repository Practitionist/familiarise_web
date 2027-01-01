/**
 * @vitest-environment node
 */

/**
 * One real OIDC round trip through @better-auth/sso, against a live mock IdP.
 *
 * Real: HTTP to oauth2-mock-server for discovery (through the app's own
 * registration-time `discoverOidcConfigForTenant`), the browser hop to
 * /authorize, the code-for-token exchange with PKCE, JWKS fetch and ID-token
 * signature/issuer/audience verification, userinfo, BetterAuth's state
 * cookie, user/account/session creation, the session cookie, and the
 * production sso() options from lib/sso/plugin-options.ts, including the
 * `provisionUser` JIT hook running the real `provisionSsoMembership`.
 *
 * Not real, and why:
 * - BetterAuth's memory adapter replaces prismaAdapter (no database in the unit tier),
 *   so Prisma-level behaviour (unique constraints, the SsoProvider secret
 *   encryption extension) and lib/auth.ts's other plugins and databaseHooks
 *   (SSO enforcement veto, welcome email, customSession) are not exercised.
 *   Only the SSO account hooks (domain check, IdP claim checks and the
 *   unfinished-user cleanup) are wired in, the way lib/auth.ts calls them.
 * - The JIT module's own Prisma calls hit a small in-memory fake, and
 *   `applyMembershipPersonaEffects` is stubbed; the gate logic itself has unit
 *   coverage in jit-membership.test.ts.
 * - The mock IdP listens on localhost, so the SSRF guard on registration is
 *   stubbed and the IdP origin is added to `trustedOrigins` (the plugin only
 *   dials private hosts that are allowlisted).
 */

import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { generateKeyPair, exportJWK } from "jose";
import { OAuth2Server } from "oauth2-mock-server";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { sso } from "@better-auth/sso";

type MembershipRow = {
  userId: string;
  organizationId: string;
  role: string;
  status: string;
};
const memberships: MembershipRow[] = vi.hoisted(() => []);
/** False once the account was erased while its callback was under way. */
let accountLive = vi.hoisted(() => true);
const fakePrisma = vi.hoisted(() => ({
  $queryRaw: async () => (accountLive ? [{ id: "user" }] : []),
  orgMembership: {
    findUnique: async ({
      where,
    }: {
      where: {
        userId_organizationId: { userId: string; organizationId: string };
      };
    }) => {
      const key = where.userId_organizationId;
      return (
        memberships.find(
          (m) =>
            m.userId === key.userId && m.organizationId === key.organizationId,
        ) ?? null
      );
    },
    count: async () => memberships.length,
    findFirst: async () => null,
    create: async ({ data }: { data: MembershipRow }) => {
      memberships.push(data);
      return data;
    },
  },
  organization: {
    findUnique: async () => ({ status: "ACTIVE", ssoSettings: null }),
  },
  orgDomainClaim: {
    findFirst: async ({ where }: { where: { domain: string } }) =>
      where.domain === "acme.test" ? { id: "claim_1" } : null,
  },
  invitation: { findFirst: async () => null },
  orgAuditLog: { create: async () => ({}), findFirst: async () => null },
  user: {
    // discardUnfinishedSsoUser: only a row with no account and no session.
    deleteMany: async ({ where }: { where: { id: string } }) => {
      const unfinished = (u: Record<string, unknown>) =>
        u.id === where.id &&
        !db.account.some((a) => a.userId === where.id) &&
        !db.session.some((x) => x.userId === where.id);
      const before = db.user.length;
      db.user = db.user.filter((u) => !unfinished(u));
      return { count: before - db.user.length };
    },
  },
  ssoProvider: {
    findUnique: async ({ where }: { where: { providerId: string } }) =>
      db.ssoProvider.find((p) => p.providerId === where.providerId) ?? null,
    updateMany: async () => ({ count: 0 }),
  },
  $transaction: async (fn: (tx: unknown) => unknown) => fn(fakePrisma),
}));
vi.mock("@/lib/enterprise/joined-notice", () => ({
  stageJoinedNoticesTx: vi.fn(async () => ({ bells: [], email: null })),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return fakePrisma;
  },
}));
vi.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: vi.fn(async () => true),
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemEvent: vi.fn(async () => {}),
}));
vi.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: vi.fn(async () => undefined),
}));
vi.mock("../../lib/api/organizations/membership-transitions", () => ({
  applyMembershipPersonaEffects: async () => ({
    persona: "LEARNER",
    learnerProfileId: "learner_1",
    expertProfileId: null,
    payoutRecipient: "SELF",
  }),
}));
vi.mock("../../lib/enterprise/outbound-webhooks/ssrf-guard", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/enterprise/outbound-webhooks/ssrf-guard")
  >("../../lib/enterprise/outbound-webhooks/ssrf-guard")),
  assertPublicUrl: async () => {},
}));

import { identityPolicy } from "@/lib/auth/identity-policy";
import { ssoPluginOptions } from "@/lib/sso/plugin-options";
import {
  assertSsoAccountClaims,
  assertSsoAccountUpdate,
  discardUnfinishedSsoUser,
} from "@/lib/sso/account-claims";
import {
  assertSsoEmailOnDomain,
  isSsoProviderId,
} from "@/lib/sso/account-domain";
import {
  buildStoredOidcConfig,
  discoverOidcConfigForTenant,
} from "@/lib/sso/oidc-discovery";

const APP = "http://localhost:3000";
const CLIENT_ID = "familiarise-test";
const ORG_ID = "org_acme";
const PROVIDER_ID = "oidc-acme";
const IDP_USER = { sub: "idp-user-1", email: "asha@acme.test", name: "Asha" };
let idpUser = IDP_USER;
let emailVerified: boolean | undefined = true;
/** What /userinfo says; undefined leaves the claim out, as `emailVerified` does for the ID token. */
let userinfoVerified: boolean | undefined = true;
let omitIdToken = false;

type Db = Record<string, Record<string, unknown>[]>;
type CookieJar = Map<string, string>;

function storeCookies(res: Response, jar: CookieJar) {
  for (const raw of res.headers.getSetCookie()) {
    const [pair] = raw.split(";");
    const eq = pair.indexOf("=");
    jar.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
}
const cookieHeader = (jar: CookieJar) =>
  [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

let idp: OAuth2Server;
let issuer: string;
let db: Db;
let auth: ReturnType<typeof buildAuth>;

function buildAuth() {
  return betterAuth({
    secret: "test-secret-that-is-at-least-32-characters",
    baseURL: APP,
    trustedOrigins: [issuer],
    database: memoryAdapter(db),
    plugins: [sso(ssoPluginOptions)],
    user: { validateUserInfo: identityPolicy },
    databaseHooks: {
      user: {
        create: {
          before: async (user, ctx) => {
            if (ctx?.path?.startsWith("/sso/")) {
              await assertSsoEmailOnDomain(ctx.params?.providerId, user.email);
            }
          },
        },
      },
      account: {
        create: {
          before: async (account, ctx) => {
            if (!isSsoProviderId(account.providerId)) return;
            // Through the adapter: the user row may only exist inside the
            // callback's transaction so far.
            const user = await ctx?.context.internalAdapter.findUserById(
              account.userId,
            );
            try {
              await assertSsoEmailOnDomain(account.providerId, user?.email);
              await assertSsoAccountClaims(account);
            } catch (refusal) {
              await discardUnfinishedSsoUser(account.userId);
              throw refusal;
            }
          },
        },
        update: { before: assertSsoAccountUpdate },
      },
    },
  });
}

async function signInThroughIdp(providerId = PROVIDER_ID) {
  const jar: CookieJar = new Map();
  const start = await auth.handler(
    new Request(`${APP}/api/auth/sign-in/sso`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP },
      body: JSON.stringify({
        providerId,
        callbackURL: "/dashboard",
        errorCallbackURL: "/auth/signin",
      }),
    }),
  );
  storeCookies(start, jar);
  return { start, jar };
}

async function completeRoundTrip() {
  const { start, jar } = await signInThroughIdp();
  expect(start.status).toBe(200);
  const { url } = (await start.json()) as { url: string };

  // The browser hop: the mock IdP "logs the user in" and redirects back.
  const authorize = await fetch(url, { redirect: "manual" });
  expect(authorize.status).toBe(302);
  const callback = authorize.headers.get("location")!;
  expect(
    callback.startsWith(`${APP}/api/auth/sso/callback/${PROVIDER_ID}`),
  ).toBe(true);

  const done = await auth.handler(
    new Request(callback, { headers: { cookie: cookieHeader(jar) } }),
  );
  storeCookies(done, jar);
  return { authorizeUrl: new URL(url), done, jar };
}

beforeAll(async () => {
  idp = new OAuth2Server();
  // Added rather than `keys.generate()`d: the generated JWK fails the mock's
  // plain-object check across the test VM's realm boundary.
  const { privateKey } = await generateKeyPair("RS256", { extractable: true });
  await idp.issuer.keys.add({
    ...(await exportJWK(privateKey)),
    alg: "RS256",
    kid: "test-key",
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
        email_verified: emailVerified,
        aud: CLIENT_ID,
      });
    },
  );
  idp.service.on(
    "beforeUserinfo",
    (res: { body: Record<string, unknown>; statusCode: number }) => {
      res.body = { ...idpUser, email_verified: userinfoVerified };
    },
  );
  idp.service.on(
    "beforeResponse",
    (res: { body: Record<string, unknown>; statusCode: number }) => {
      if (omitIdToken) delete res.body.id_token;
    },
  );
});

afterAll(async () => {
  await idp.stop();
});

beforeEach(async () => {
  idpUser = IDP_USER;
  emailVerified = true;
  userinfoVerified = true;
  omitIdToken = false;
  accountLive = true;
  memberships.length = 0;
  db = {
    user: [],
    session: [],
    account: [],
    verification: [],
    ssoProvider: [],
  };

  // Registered the way POST /api/organizations/[orgId]/sso/providers stores
  // it, then approved (domainVerified) the way the staff door does.
  const discoveryEndpoint = `${issuer}/.well-known/openid-configuration`;
  const discovered = await discoverOidcConfigForTenant(
    issuer,
    discoveryEndpoint,
  );
  db.ssoProvider.push({
    id: "row_1",
    providerId: PROVIDER_ID,
    issuer,
    domain: "acme.test",
    organizationId: ORG_ID,
    userId: null,
    domainVerified: true,
    oidcConfig: JSON.stringify(
      buildStoredOidcConfig({
        issuer,
        clientId: CLIENT_ID,
        clientSecret: "client-secret",
        discoveryEndpoint,
        discovered,
      }),
    ),
  });
  auth = buildAuth();
});

it("signs a user in through the IdP, creates the session and JIT-joins the org", async () => {
  const { authorizeUrl, done, jar } = await completeRoundTrip();

  expect(authorizeUrl.origin).toBe(issuer);
  expect(authorizeUrl.searchParams.get("client_id")).toBe(CLIENT_ID);
  expect(authorizeUrl.searchParams.get("code_challenge_method")).toBe("S256");

  expect(done.status).toBe(302);
  expect(done.headers.get("location")).toBe("/dashboard");
  expect(jar.get("better-auth.session_token")).toBeTruthy();

  const [user] = db.user;
  expect(user).toMatchObject({ email: IDP_USER.email, name: IDP_USER.name });
  expect(db.account).toEqual([
    expect.objectContaining({
      providerId: PROVIDER_ID,
      accountId: IDP_USER.sub,
      userId: user.id,
    }),
  ]);
  expect(db.session).toHaveLength(1);

  // The cookie is a working session, not just a row.
  const session = await auth.handler(
    new Request(`${APP}/api/auth/get-session`, {
      headers: { cookie: cookieHeader(jar) },
    }),
  );
  expect(await session.json()).toMatchObject({
    user: { id: user.id, email: IDP_USER.email },
  });

  expect(memberships).toEqual([
    {
      userId: user.id,
      organizationId: ORG_ID,
      role: "MEMBER",
      status: "ACTIVE",
      persona: "LEARNER",
      learnerProfileId: "learner_1",
      expertProfileId: null,
      payoutRecipient: "SELF",
    },
  ]);
});

it("re-login reuses the user and account and does not duplicate the membership", async () => {
  await completeRoundTrip();
  const { done } = await completeRoundTrip();

  expect(done.status).toBe(302);
  expect(db.user).toHaveLength(1);
  expect(db.account).toHaveLength(1);
  expect(db.session).toHaveLength(2);
  expect(memberships).toHaveLength(1);
});

it("fails the callback, with no cookie and no membership, for an account erased while it ran", async () => {
  accountLive = false;

  const { done, jar } = await completeRoundTrip();

  expect(done.status).toBe(404);
  await expect(done.json()).resolves.toMatchObject({ code: "USER_NOT_FOUND" });
  expect(jar.get("better-auth.session_token")).toBeUndefined();
  expect(memberships).toHaveLength(0);
});

it("refuses to start sign-in through a provider staff have not approved", async () => {
  db.ssoProvider[0].domainVerified = false;

  const { start } = await signInThroughIdp();

  expect(start.status).toBe(401);
  expect(db.session).toHaveLength(0);
  expect(memberships).toHaveLength(0);
});

it("refuses an IdP that asserts an email outside the provider's domain", async () => {
  idpUser = { ...IDP_USER, email: "victim@gmail.test" };

  const { done, jar } = await completeRoundTrip();

  expect(done.status).toBe(302);
  expect(done.headers.get("location")).toContain(
    "error=SSO_EMAIL_DOMAIN_MISMATCH",
  );
  expect(jar.get("better-auth.session_token")).toBeUndefined();
  expect(db.user).toHaveLength(0);
  expect(db.account).toHaveLength(0);
  expect(memberships).toHaveLength(0);
});

it("never links an out-of-domain IdP account to an existing user", async () => {
  db.user.push({
    id: "victim",
    email: "victim@gmail.test",
    emailVerified: true,
    name: "Victim",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  idpUser = { ...IDP_USER, email: "victim@gmail.test" };

  const { done } = await completeRoundTrip();

  expect(done.status).toBe(302);
  expect(done.headers.get("location")).toContain("error=");
  expect(db.account).toHaveLength(0);
  expect(db.session).toHaveLength(0);
});

it("refuses an identity the IdP does not mark email_verified, redirecting to sign-in with no link, session or cookie", async () => {
  emailVerified = false;

  const { done, jar } = await completeRoundTrip();

  expect(done.status).toBe(302);
  expect(done.headers.get("location")).toMatch(
    /^\/auth\/signin\?error=SSO_EMAIL_NOT_VERIFIED/,
  );
  expect(jar.get("better-auth.session_token")).toBeUndefined();
  expect(db.user).toHaveLength(0);
  expect(db.account).toHaveLength(0);
  expect(db.session).toHaveLength(0);
  expect(memberships).toHaveLength(0);
});

it("accepts, first and later, an IdP that says the email is verified only on /userinfo", async () => {
  emailVerified = undefined;

  await completeRoundTrip();
  const { done } = await completeRoundTrip();

  expect(done.headers.get("location")).toBe("/dashboard");
  expect(db.session).toHaveLength(2);
});

it.each([
  ["neither place says so", undefined, undefined],
  ["only /userinfo says it is not", undefined, false],
  ["/userinfo contradicts the ID token", true, false],
])(
  "refuses an email as not verified when %s",
  async (_name, inIdToken, inUserinfo) => {
    emailVerified = inIdToken;
    userinfoVerified = inUserinfo;

    const { done } = await completeRoundTrip();

    expect(done.headers.get("location")).toMatch(
      /^\/auth\/signin\?error=SSO_EMAIL_NOT_VERIFIED/,
    );
    expect(db.user).toHaveLength(0);
    expect(db.session).toHaveLength(0);
  },
);

it("a refused re-login keeps the user's earlier session and ends only the new one", async () => {
  await completeRoundTrip();
  expect(db.session).toHaveLength(1);
  const [earlier] = db.session;
  emailVerified = false;

  const { done, jar } = await completeRoundTrip();

  expect(done.status).toBe(302);
  expect(done.headers.get("location")).toMatch(
    /^\/auth\/signin\?error=SSO_EMAIL_NOT_VERIFIED/,
  );
  expect(jar.get("better-auth.session_token")).toBeUndefined();
  expect(db.session).toEqual([earlier]);
  // The existing link survives, so a different subject still cannot link in.
  expect(db.account).toHaveLength(1);
  expect(db.user).toHaveLength(1);
});

it("refuses a returning login whose IdP omits the id_token", async () => {
  await completeRoundTrip();
  const [earlier] = db.session;
  omitIdToken = true;

  const { done, jar } = await completeRoundTrip();

  expect(done.status).toBe(302);
  expect(done.headers.get("location")).toMatch(
    /^\/auth\/signin\?error=SSO_ID_TOKEN_MISSING/,
  );
  expect(jar.get("better-auth.session_token")).toBeUndefined();
  expect(db.session).toEqual([earlier]);
  expect(db.account).toHaveLength(1);
});

it.each(["SUSPENDED", "DEACTIVATED"])(
  "mints no session for a returning login once the organisation is %s",
  async (status) => {
    await completeRoundTrip();
    const [earlier] = db.session;
    db.ssoProvider[0].organization = { status };

    const { done, jar } = await completeRoundTrip();

    expect(done.status).toBe(302);
    expect(done.headers.get("location")).toMatch(
      /^\/auth\/signin\?error=SSO_ORGANIZATION_INACTIVE/,
    );
    expect(jar.get("better-auth.session_token")).toBeUndefined();
    expect(db.session).toEqual([earlier]);
  },
);
