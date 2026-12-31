/**
 * Signing in through an organisation's identity provider: the app's own Better
 * Auth instance (lib/auth.ts, every hook and plugin), a provider that answers
 * over HTTP, and real Postgres. A refusal must send the person back to the
 * sign-in page with its code and leave no account, link or session behind.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

const request = vi.hoisted(() => ({ headers: new Headers() }));

vi.mock("next/headers", () => ({ headers: async () => request.headers }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
vi.mock("../../../lib/api/after-safe", () => ({
  scheduleAfter: async () => undefined,
}));
vi.mock("../../../lib/enterprise/outbound-webhooks/ssrf-guard", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/enterprise/outbound-webhooks/ssrf-guard")
  >("../../../lib/enterprise/outbound-webhooks/ssrf-guard")),
  assertPublicUrl: async () => undefined,
}));

import prisma from "../../../lib/prisma";
import { unlinkSsoIdentity } from "../../../lib/sso/unlink-identity";
import { seedUser } from "../seed";
import {
  cookieHeader,
  cookies,
  signedIn,
  startSso,
  type Sso,
} from "../sso-harness";

let sso: Sso;
beforeAll(async () => {
  sso = await startSso();
});
afterAll(() => sso.stop());

/** Where the browser is sent, with the error code it carries. */
function landing(res: Response) {
  const to = new URL(res.headers.get("location") ?? "", "http://localhost");
  return { path: to.pathname, error: to.searchParams.get("error") };
}

const REFUSED_AT_SIGN_IN = (error: string) => ({ path: "/auth/signin", error });

const person = (email: string) =>
  prisma.user.findUnique({
    where: { email },
    select: {
      id: true,
      emailVerified: true,
      onboardingCompleted: true,
      accounts: { select: { providerId: true, accountId: true } },
      sessions: { select: { id: true } },
      orgMemberships: {
        select: {
          organizationId: true,
          role: true,
          persona: true,
          status: true,
          learnerProfile: { select: { user: { select: { email: true } } } },
        },
      },
    },
  });

/** A verified, onboarded account at this address, with no link to a provider. */
async function accountAt(email: string, emailVerified = true) {
  const { userId } = await seedUser();
  await prisma.user.update({
    where: { id: userId },
    data: { email, emailVerified, onboardingCompleted: true },
  });
  await prisma.account.create({
    data: {
      userId,
      accountId: userId,
      providerId: "credential",
      password: "not-a-real-hash",
    },
  });
  return userId;
}

describe("a first sign-in", () => {
  it("creates the account, its one link, a session and a learner membership", async () => {
    const { organizationId, domain, providerId } = await sso.organisation();
    const { email, sub } = sso.identify(`asha@${domain}`);

    const { authorizeUrl, callbackUrl, jar } =
      await sso.reachCallback(providerId);
    const res = await sso.finish(callbackUrl, jar);

    expect(landing(res)).toEqual({ path: "/dashboard", error: null });
    expect(signedIn(res)).toBe(true);
    expect(Object.fromEntries(authorizeUrl.searchParams)).toMatchObject({
      redirect_uri: `http://localhost:3000/api/auth/sso/callback/${providerId}`,
      scope: "openid email profile",
      code_challenge_method: "S256",
    });
    expect(await person(email)).toEqual({
      id: expect.any(String),
      emailVerified: true,
      onboardingCompleted: false,
      accounts: [{ providerId, accountId: sub }],
      sessions: [{ id: expect.any(String) }],
      orgMemberships: [
        {
          organizationId,
          role: "MEMBER",
          persona: "LEARNER",
          status: "ACTIVE",
          learnerProfile: { user: { email } },
        },
      ],
    });
  });

  it("records when the person signed in, the first time and later", async () => {
    const { domain, providerId } = await sso.organisation();
    const { email } = sso.identify(`asha@${domain}`);
    for (const _time of ["first", "later"]) {
      await sso.signIn(providerId);
      const { lastSignInAt } = await prisma.user.findUniqueOrThrow({
        where: { email },
      });
      expect(lastSignInAt).toBeInstanceOf(Date);
      await prisma.user.update({
        where: { email },
        data: { lastSignInAt: null },
      });
    }
  });

  it("gives the role of a waiting invitation to that address, and accepts it", async () => {
    const { organizationId, domain, providerId } = await sso.organisation();
    const { email } = sso.identify(`asha@${domain}`);
    const { userId: inviterId } = await seedUser();
    const invitation = await prisma.invitation.create({
      data: {
        organizationId,
        email,
        role: "MANAGER",
        inviterId,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });

    await sso.signIn(providerId);

    const joined = await person(email);
    expect(joined?.orgMemberships).toMatchObject([
      { role: "MANAGER", persona: null, status: "ACTIVE" },
    ]);
    expect(
      await prisma.invitation.findUnique({ where: { id: invitation.id } }),
    ).toMatchObject({ status: "ACCEPTED", userId: joined?.id });
  });

  it("sends an account that has not finished onboarding to the gate, and back to where it was going", async () => {
    const { organizationId, domain, providerId } = await sso.organisation();
    sso.identify(`asha@${domain}`);
    const home = `/dashboard/organization/${organizationId}/home`;
    const res = await sso.signIn(providerId);
    request.headers = new Headers({
      cookie: cookieHeader(cookies(res)),
      "x-pathname": home,
    });
    const { requireOnboarded } = await import("../../../lib/auth-guard");

    await expect(requireOnboarded()).rejects.toThrow(
      `REDIRECT /onboarding/gate?${new URLSearchParams({ callbackUrl: home })}`,
    );
  });

  it("by an owner proves the provider", async () => {
    const { organizationId, domain, providerId } = await sso.organisation();
    const { email } = sso.identify(`omar@${domain}`);
    const userId = await accountAt(email);
    await prisma.orgMembership.create({
      data: { userId, organizationId, role: "OWNER" },
    });

    await sso.signIn(providerId);

    expect(
      await prisma.ssoProvider.findUnique({ where: { providerId } }),
    ).toMatchObject({ provenAt: expect.any(Date), provenByUserId: userId });
  });
});

describe("an ID token that is not for us", () => {
  it.each([
    ["another application's audience", { aud: "another-application" }],
    ["another issuer", { iss: "https://another-provider.example" }],
    ["an expiry in the past", { exp: 1 }],
  ])("is refused for %s", async (_name, claim) => {
    const { domain, providerId } = await sso.organisation();
    const { email } = sso.identify(`asha@${domain}`);
    Object.assign(sso.says.idToken, claim);

    const res = await sso.signIn(providerId);

    expect(landing(res)).toEqual(REFUSED_AT_SIGN_IN("invalid_provider"));
    expect(signedIn(res)).toBe(false);
    expect(await person(email)).toBeNull();
  });

  it("is refused when /userinfo describes another person", async () => {
    const { domain, providerId } = await sso.organisation();
    const { email } = sso.identify(`asha@${domain}`);
    sso.says.userinfo.sub = randomUUID();

    const res = await sso.signIn(providerId);

    expect(landing(res)).toEqual(REFUSED_AT_SIGN_IN("invalid_provider"));
    expect(await person(email)).toBeNull();
  });
});

describe("a callback that is not the answer to this browser's request", () => {
  async function arrived() {
    const { domain, providerId } = await sso.organisation();
    const { email } = sso.identify(`asha@${domain}`);
    return { email, providerId, ...(await sso.reachCallback(providerId)) };
  }

  it("is refused without a state", async () => {
    const { email, callbackUrl, jar } = await arrived();
    callbackUrl.searchParams.delete("state");

    const res = await sso.finish(callbackUrl, jar);

    expect(landing(res).error).toBe("state_not_found");
    expect(signedIn(res)).toBe(false);
    expect(await person(email)).toBeNull();
  });

  it("is refused with a state we never issued", async () => {
    const { email, callbackUrl, jar } = await arrived();
    callbackUrl.searchParams.set("state", randomUUID());

    const res = await sso.finish(callbackUrl, jar);

    expect(landing(res).error).toBe("state_mismatch");
    expect(await person(email)).toBeNull();
  });

  it.each([
    ["with no cookie", async () => new Map<string, string>()],
    [
      "with the cookie of another sign-in",
      async (providerId: string) => (await sso.reachCallback(providerId)).jar,
    ],
  ])("is refused %s", async (_name, otherJar) => {
    const { email, providerId, callbackUrl } = await arrived();

    const res = await sso.finish(callbackUrl, await otherJar(providerId));

    expect(landing(res).error).toBe("state_mismatch");
    expect(signedIn(res)).toBe(false);
    expect(await person(email)).toBeNull();
  });

  it("is refused the second time it is used", async () => {
    const { email, callbackUrl, jar } = await arrived();
    await sso.finish(callbackUrl, jar);

    const res = await sso.finish(callbackUrl, jar);

    expect(landing(res).error).toBe("state_mismatch");
    expect(signedIn(res)).toBe(false);
    expect((await person(email))?.sessions).toHaveLength(1);
  });

  it("is refused with a code issued for another sign-in", async () => {
    const { email, providerId, callbackUrl, jar } = await arrived();
    const other = await sso.reachCallback(providerId);
    callbackUrl.searchParams.set(
      "code",
      other.callbackUrl.searchParams.get("code") ?? "",
    );

    const res = await sso.finish(callbackUrl, jar);

    expect(landing(res)).toEqual(REFUSED_AT_SIGN_IN("invalid_provider"));
    expect(await person(email)).toBeNull();
  });
});

describe("the email the provider names", () => {
  it.each([
    ["says it is not verified", false, false],
    ["does not say", undefined, undefined],
  ])(
    "is refused when the provider %s",
    async (_name, inIdToken, inUserinfo) => {
      const { domain, providerId } = await sso.organisation();
      const { email } = sso.identify(`asha@${domain}`);
      sso.says.idToken.email_verified = inIdToken;
      sso.says.userinfo.email_verified = inUserinfo;

      const res = await sso.signIn(providerId);

      expect(landing(res)).toEqual(
        REFUSED_AT_SIGN_IN("SSO_EMAIL_NOT_VERIFIED"),
      );
      expect(signedIn(res)).toBe(false);
      expect(await person(email)).toBeNull();
    },
  );

  it("is accepted, first and later, when only /userinfo says it is verified", async () => {
    const { domain, providerId } = await sso.organisation();
    const { email } = sso.identify(`asha@${domain}`);
    delete sso.says.idToken.email_verified;

    await sso.signIn(providerId);
    const res = await sso.signIn(providerId);

    expect(signedIn(res)).toBe(true);
    expect((await person(email))?.sessions).toHaveLength(2);
  });

  it("is refused in another organisation's domain, and stays in the audit log of the provider's own", async () => {
    const theirs = await sso.organisation();
    const { organizationId, providerId } = await sso.organisation();
    const { email } = sso.identify(`victor@${theirs.domain}`);

    const res = await sso.signIn(providerId);

    expect(landing(res)).toEqual(
      REFUSED_AT_SIGN_IN("SSO_EMAIL_DOMAIN_MISMATCH"),
    );
    expect(signedIn(res)).toBe(false);
    expect(await person(email)).toBeNull();
    expect(
      await prisma.orgAuditLog.findFirst({ where: { organizationId } }),
    ).toMatchObject({
      action: "SSO_SIGN_IN_REFUSED",
      details: {
        email: `v***@${theirs.domain}`,
        code: "SSO_EMAIL_DOMAIN_MISMATCH",
      },
    });
  });

  it("does not open an account that exists in another organisation's domain", async () => {
    const theirs = await sso.organisation();
    const { providerId } = await sso.organisation();
    const { email } = sso.identify(`victor@${theirs.domain}`);
    const userId = await accountAt(email);

    const res = await sso.signIn(providerId);

    expect(landing(res)).toEqual(REFUSED_AT_SIGN_IN("account not linked"));
    expect(signedIn(res)).toBe(false);
    expect(await person(email)).toMatchObject({
      id: userId,
      accounts: [{ providerId: "credential" }],
      sessions: [],
      orgMemberships: [],
    });
  });
});

it.each(["SUSPENDED", "DEACTIVATED"] as const)(
  "a %s organisation's provider signs in nobody, new or returning",
  async (status) => {
    const { organizationId, domain, providerId } = await sso.organisation();
    const returning = sso.identify(`asha@${domain}`);
    await sso.signIn(providerId);
    await prisma.organization.update({
      where: { id: organizationId },
      data: { status },
    });

    const again = await sso.signIn(providerId);
    const { email: newcomer } = sso.identify(`nisha@${domain}`);
    const first = await sso.signIn(providerId);

    for (const res of [again, first]) {
      expect(landing(res)).toEqual(
        REFUSED_AT_SIGN_IN("SSO_ORGANIZATION_INACTIVE"),
      );
      expect(signedIn(res)).toBe(false);
    }
    expect((await person(returning.email))?.sessions).toHaveLength(1);
    expect(await person(newcomer)).toBeNull();
  },
);

it.each(["REMOVED", "SUSPENDED"] as const)(
  "a %s member still signs in to their account and stays out of the organisation",
  async (status) => {
    const { organizationId, domain, providerId } = await sso.organisation();
    const { email } = sso.identify(`asha@${domain}`);
    await sso.signIn(providerId);
    await prisma.orgMembership.updateMany({
      where: { organizationId, user: { email } },
      data: { status },
    });

    const res = await sso.signIn(providerId);

    expect(signedIn(res)).toBe(true);
    expect((await person(email))?.orgMemberships).toMatchObject([{ status }]);
  },
);

describe("an address that already has a password account", () => {
  it("is signed in to that account, which keeps its password", async () => {
    const { organizationId, domain, providerId } = await sso.organisation();
    const { email, sub } = sso.identify(`asha@${domain}`);
    const userId = await accountAt(email);

    const res = await sso.signIn(providerId);

    expect(signedIn(res)).toBe(true);
    const account = await person(email);
    expect(account).toMatchObject({
      id: userId,
      onboardingCompleted: true,
      orgMemberships: [{ organizationId, role: "MEMBER", status: "ACTIVE" }],
    });
    expect(account?.accounts).toHaveLength(2);
    expect(account?.accounts).toEqual(
      expect.arrayContaining([
        { providerId: "credential", accountId: userId },
        { providerId, accountId: sub },
      ]),
    );
  });

  it("is told once that it joined", async () => {
    const { domain, providerId } = await sso.organisation();
    const { email } = sso.identify(`asha@${domain}`);
    const userId = await accountAt(email);

    await sso.signIn(providerId);
    await sso.signIn(providerId);

    expect(
      await prisma.emailOutbox.count({
        where: { emailType: "ORG_WELCOME", recipient: email },
      }),
    ).toBe(1);
    const bells = await prisma.notificationOutbox.findMany({
      where: { recipients: { has: userId } },
      select: { payload: true },
    });
    expect(
      bells.filter((bell) =>
        JSON.stringify(bell.payload).includes("ORGANIZATION_JOINED"),
      ),
    ).toHaveLength(1);
  });

  it("is refused while that account's address was never confirmed", async () => {
    const { domain, providerId } = await sso.organisation();
    const { email } = sso.identify(`asha@${domain}`);
    const userId = await accountAt(email, false);

    const res = await sso.signIn(providerId);

    expect(landing(res)).toEqual(REFUSED_AT_SIGN_IN("account not linked"));
    expect(signedIn(res)).toBe(false);
    expect(await person(email)).toMatchObject({
      id: userId,
      emailVerified: false,
      accounts: [{ providerId: "credential" }],
      sessions: [],
    });
  });

  it("is refused a second identity from the same provider", async () => {
    const { domain, providerId } = await sso.organisation();
    const { email, sub } = sso.identify(`asha@${domain}`);
    await sso.signIn(providerId);
    sso.identify(email);

    const res = await sso.signIn(providerId);

    expect(landing(res)).toEqual(
      REFUSED_AT_SIGN_IN("SSO_ACCOUNT_ALREADY_LINKED"),
    );
    expect(await person(email)).toMatchObject({
      accounts: [{ providerId, accountId: sub }],
      sessions: [{ id: expect.any(String) }],
    });
  });
});

it("keeps no ID token, at the first sign-in or a later one", async () => {
  const { domain, providerId } = await sso.organisation();
  const { email } = sso.identify(`asha@${domain}`);
  for (let i = 0; i < 2; i++) {
    expect(signedIn(await sso.signIn(providerId))).toBe(true);
    expect(
      await prisma.account.findMany({
        where: { user: { email } },
        select: { idToken: true },
      }),
    ).toEqual([{ idToken: null }]);
    // What the code before this left behind goes at the next sign-in.
    await prisma.account.updateMany({
      where: { user: { email } },
      data: { idToken: "left-behind" },
    });
  }
});

describe("removing a stale identity", () => {
  /** A person whose first identity is linked, and a support case of a member with `role`. */
  async function stale(role: "OWNER" | "MAINTAINER", filedByStaff = false) {
    const { organizationId, domain, providerId } = await sso.organisation();
    const { email } = sso.identify(`asha@${domain}`);
    await sso.signIn(providerId);
    const { userId: askerId } = await seedUser();
    await prisma.orgMembership.create({
      data: { userId: askerId, organizationId, role, status: "ACTIVE" },
    });
    const caseReference = randomUUID().slice(0, 20);
    await prisma.supportCase.create({
      data: {
        referenceNumber: caseReference,
        title: "Sign-in refused",
        description: "We re-created Asha's account",
        category: "ACCOUNT",
        messages: {
          create: {
            seq: 1,
            sender: filedByStaff ? "AGENT" : "USER",
            body: "We re-created Asha's account",
            authorUserId: filedByStaff ? (await seedUser()).userId : askerId,
          },
        },
        requesterUserId: askerId,
        submitterUserId: askerId,
      },
    });
    const userId = (await person(email))!.id;
    const unlink = (over = {}) =>
      prisma.$transaction((tx) =>
        unlinkSsoIdentity(tx, { userId, providerId, caseReference, ...over }),
      );
    return {
      organizationId,
      email,
      providerId,
      userId,
      caseReference,
      unlink,
    };
  }

  it("lets the person's new identity link, and leaves a record with the organisation", async () => {
    const { organizationId, email, providerId, userId, unlink } =
      await stale("OWNER");
    await unlink();

    expect(await person(email)).toMatchObject({ accounts: [], sessions: [] });
    const [row] = await prisma.orgAuditLog.findMany({
      where: { organizationId, action: "SSO_IDENTITY_UNLINKED" },
    });
    expect(row.targetOrgMembershipId).not.toBeNull();
    expect(JSON.stringify(row)).not.toContain(email);
    expect(
      await prisma.emailOutbox.count({
        where: { entityRef: `user:${userId}`, emailType: "SECURITY_EVENT" },
      }),
    ).toBe(1);

    const { sub } = sso.identify(email);
    expect(signedIn(await sso.signIn(providerId))).toBe(true);
    expect(await person(email)).toMatchObject({
      id: userId,
      accounts: [{ providerId, accountId: sub }],
    });
  });

  it.each(["RESOLVED", "CLOSED"] as const)(
    "changes nothing on an owner's %s case",
    async (status) => {
      const { email, caseReference, unlink } = await stale("OWNER");
      await prisma.supportCase.update({
        where: { referenceNumber: caseReference },
        data: { status },
      });
      await expect(unlink()).rejects.toMatchObject({
        code: "OWNER_REQUEST_REQUIRED",
      });
      expect((await person(email))?.accounts).toHaveLength(1);
    },
  );

  it("changes nothing on a case staff filed in an owner's name", async () => {
    const { email, unlink } = await stale("OWNER", true);
    await expect(unlink()).rejects.toMatchObject({
      code: "OWNER_REQUEST_REQUIRED",
    });
    expect((await person(email))?.accounts).toHaveLength(1);
  });

  it("changes nothing without an owner's own case, or for staff", async () => {
    const asked = await stale("MAINTAINER");
    await expect(asked.unlink()).rejects.toMatchObject({
      code: "OWNER_REQUEST_REQUIRED",
    });
    const owned = await stale("OWNER");
    await expect(
      owned.unlink({ caseReference: "NO-SUCH-CASE" }),
    ).rejects.toMatchObject({ code: "OWNER_REQUEST_REQUIRED" });
    await prisma.user.update({
      where: { id: owned.userId },
      data: { role: "STAFF" },
    });
    await expect(owned.unlink()).rejects.toMatchObject({
      code: "STAFF_ACCOUNT",
    });
    for (const { email } of [asked, owned]) {
      expect((await person(email))?.accounts).toHaveLength(1);
      expect((await person(email))?.sessions).toHaveLength(1);
    }
  });
});

it("a provider we have not approved cannot start a sign-in", async () => {
  const { providerId } = await sso.organisation();
  await prisma.ssoProvider.update({
    where: { providerId },
    data: { domainVerified: false },
  });

  const res = await sso.post("/sign-in/sso", {
    providerId,
    callbackURL: "/dashboard",
  });

  expect(res.status).toBe(401);
});
