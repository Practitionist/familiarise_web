/**
 * Signing in through the app's own Better Auth instance on real Postgres while
 * all sessions of the person are ended: the sign-in has checked its credential
 * and is held just before it writes, so what it writes comes too late.
 */
import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import { symmetricEncrypt } from "better-auth/crypto";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

/** Run before the provider link or the session is written, or as the last thing of the hook after it. */
const meanwhile = vi.hoisted(() => ({
  session: null as (() => Promise<unknown>) | null,
  link: null as (() => Promise<unknown>) | null,
  afterLink: null as (() => Promise<unknown>) | null,
  afterSession: null as (() => Promise<unknown>) | null,
  cleanUp: null as (() => Promise<unknown>) | null,
}));
const outside = AsyncResource.bind((run: () => Promise<unknown>) => run());
async function once(step: keyof typeof meanwhile) {
  const run = meanwhile[step];
  meanwhile[step] = null;
  // In a request of its own: the library would otherwise count it as part of the sign-in's.
  if (run) await outside(run);
}
vi.mock("../../lib/sso/enforce-session", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/sso/enforce-session")
  >("../../lib/sso/enforce-session");
  return {
    ...actual,
    assertSsoSessionAllowed: async (
      ...args: Parameters<typeof actual.assertSsoSessionAllowed>
    ) => {
      await once("session");
      return actual.assertSsoSessionAllowed(...args);
    },
  };
});
vi.mock("../../lib/sso/account-domain", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/sso/account-domain")
  >("../../lib/sso/account-domain");
  return {
    ...actual,
    assertSsoAccountLink: async (
      ...args: Parameters<typeof actual.assertSsoAccountLink>
    ) => {
      await once("link");
      return actual.assertSsoAccountLink(...args);
    },
  };
});
vi.mock("../../lib/auth/session-revoke", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/auth/session-revoke")
  >("../../lib/auth/session-revoke");
  return {
    ...actual,
    revokeSessionById: async (
      ...args: Parameters<typeof actual.revokeSessionById>
    ) => {
      const result = await actual.revokeSessionById(...args);
      await once("cleanUp");
      return result;
    },
  };
});
vi.mock("../../lib/auth/account-lifecycle", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/auth/account-lifecycle")
  >("../../lib/auth/account-lifecycle");
  return {
    ...actual,
    notifyAccountLinked: async (
      ...args: Parameters<typeof actual.notifyAccountLinked>
    ) => {
      await actual.notifyAccountLinked(...args);
      await once("afterLink");
    },
  };
});
vi.mock("../../lib/auth/session-access-log", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/auth/session-access-log")
  >("../../lib/auth/session-access-log");
  return {
    ...actual,
    recordSignIn: async (id: string) => {
      await actual.recordSignIn(id);
      await once("afterSession");
    },
  };
});
vi.mock("../../lib/api/after-safe", () => ({
  scheduleAfter: async () => undefined,
}));
vi.mock("../../lib/enterprise/outbound-webhooks/ssrf-guard", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/enterprise/outbound-webhooks/ssrf-guard")
  >("../../lib/enterprise/outbound-webhooks/ssrf-guard")),
  assertPublicUrl: async () => undefined,
}));

import { POST } from "../../app/api/auth/[...all]/route";
import { signInThrottle } from "../../lib/auth/account-throttle";
import { createBackofficeUser } from "../../lib/auth/operators";
import { undoEmailChange } from "../../lib/auth/email-change";
import {
  revokeAllUserSessions,
  revokeEmailDomainSessions,
  revokeUserSessionsExcept,
} from "../../lib/auth/session-revoke";
import { storedVerificationIdentifier } from "../../lib/auth/verification-rows";
import prisma, { type Tx } from "../../lib/prisma";
import { totpCode } from "../../tests/e2e/support/totp";
import { holdOpen } from "./erasure-harness";
import { seedUser, waitForLockWaiters } from "./seed";
import {
  cookieHeader,
  cookies,
  signedIn,
  startSso,
  type Sso,
} from "./sso-harness";

const PASSWORD = "correct-horse-battery-1";
const NEXT_PASSWORD = "another-good-password-1";

let sso: Sso;
let userId: string;
let email: string;
beforeAll(async () => {
  sso = await startSso();
});
afterAll(() => sso.stop());
beforeEach(async () => {
  meanwhile.session = null;
  meanwhile.link = null;
  meanwhile.afterLink = null;
  meanwhile.afterSession = null;
  meanwhile.cleanUp = null;
  ({ userId } = await seedUser());
  ({ email } = await prisma.user.update({
    where: { id: userId },
    data: {
      email: `asha@${randomUUID()}.example`,
      emailVerified: true,
      onboardingCompleted: true,
    },
  }));
  await prisma.account.create({
    data: {
      userId,
      accountId: userId,
      providerId: "credential",
      password: await bcrypt.hash(PASSWORD, 4),
    },
  });
});

const logIn = (password = PASSWORD) =>
  sso.post("/sign-in/email", { email, password });
const sessions = (id = userId) =>
  prisma.session.count({ where: { userId: id } });
const endAll = () => revokeAllUserSessions(prisma, userId);

describe("with a password", () => {
  it.each<[string, () => Promise<unknown>]>([
    ["all sessions end", endAll],
    [
      "all sessions end in a longer transaction",
      () => prisma.$transaction((tx) => revokeAllUserSessions(tx, userId)),
    ],
    [
      "other devices are signed out",
      () => revokeUserSessionsExcept(prisma, userId, randomUUID()),
    ],
    [
      "the sign-ins of the email's domain end",
      () => revokeEmailDomainSessions(prisma, email.split("@")[1]),
    ],
  ])("leaves no session when %s meanwhile", async (_what, end) => {
    meanwhile.session = end;
    const res = await logIn();
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ code: "SIGN_IN_ENDED" });
    expect(signedIn(res)).toBe(false);
    expect(await sessions()).toBe(0);
  });

  it("waits for a revocation that has not committed, then leaves no session", async () => {
    const revocation = await holdOpen((tx) =>
      revokeAllUserSessions(tx, userId),
    );
    const answer = logIn();
    try {
      await waitForLockWaiters(1);
    } finally {
      await revocation.release();
    }
    expect((await answer).status).toBe(401);
    expect(await sessions()).toBe(0);
  });

  it("works at once when the revocation came first", async () => {
    await endAll();
    expect(signedIn(await logIn())).toBe(true);
    expect(await sessions()).toBe(1);
  });

  it("asks about no revocation older than an hour, whose number may be from another database", async () => {
    await prisma.user.update({
      where: { id: userId },
      data: {
        signInsValidFrom: new Date(Date.now() - 2 * 3_600_000),
        signInsEndedByTx: "9000000000000000000",
      },
    });
    expect(signedIn(await logIn())).toBe(true);
  });

  it("ignores a recent number this database has not reached, as after a restore", async () => {
    await prisma.user.update({
      where: { id: userId },
      data: {
        signInsValidFrom: new Date(),
        signInsEndedByTx: "9000000000000000000",
      },
    });
    expect(signedIn(await logIn())).toBe(true);
  });
});

describe("when the check itself fails", () => {
  it("refuses the sign-in and leaves no session, cookie or link", async () => {
    // Postgres can't read this as a transaction number, so the query fails.
    await prisma.user.update({
      where: { id: userId },
      data: { signInsValidFrom: new Date(), signInsEndedByTx: "unreadable" },
    });
    const res = await logIn();
    expect(res.status).toBe(401);
    expect(signedIn(res)).toBe(false);
    expect(await sessions()).toBe(0);

    const { domain, providerId } = await sso.organisation();
    await prisma.user.update({
      where: { id: userId },
      data: { email: sso.identify(`asha@${domain}`).email },
    });
    expect(signedIn(await sso.signIn(providerId))).toBe(false);
    expect(await sessions()).toBe(0);
    expect(await prisma.account.count({ where: { userId, providerId } })).toBe(
      0,
    );
  });
});

describe("with a two-factor code", () => {
  const TOTP_SECRET = "a-secret-of-thirty-two-characters";

  /** Gives the right password and answers with the waiting step. */
  async function passwordStep() {
    const { secret } = await sso.auth.$context;
    const encrypt = (data: string) => symmetricEncrypt({ key: secret, data });
    await prisma.user.update({
      where: { id: userId },
      data: { role: "STAFF", twoFactorEnabled: true },
    });
    await prisma.twoFactor.create({
      data: {
        userId,
        secret: await encrypt(TOTP_SECRET),
        backupCodes: await encrypt("[]"),
      },
    });
    const first = await logIn();
    await expect(first.json()).resolves.toMatchObject({
      twoFactorRedirect: true,
    });
    const jar = cookies(first);
    return () =>
      sso.auth.handler(
        new Request("http://localhost:3000/api/auth/two-factor/verify-totp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://localhost:3000",
            cookie: cookieHeader(jar),
          },
          body: JSON.stringify({ code: totpCode(TOTP_SECRET) }),
        }),
      );
  }

  it("signs in when nothing ended meanwhile", async () => {
    const giveCode = await passwordStep();
    expect(signedIn(await giveCode())).toBe(true);
    expect(await sessions()).toBe(1);
  });

  it("refuses the right code when all sessions ended while it was waited for", async () => {
    const giveCode = await passwordStep();
    await endAll();
    const res = await giveCode();
    expect(res.status).toBe(401);
    expect(signedIn(res)).toBe(false);
    expect(await sessions()).toBe(0);
  });

  it("leaves no waiting step when they end just before it is written", async () => {
    await prisma.user.update({
      where: { id: userId },
      data: { role: "STAFF", twoFactorEnabled: true },
    });
    await prisma.twoFactor.create({
      data: { userId, secret: "unused", backupCodes: "unused" },
    });
    meanwhile.afterSession = endAll;
    const res = await logIn();
    await expect(res.json()).resolves.toMatchObject({ code: "SIGN_IN_ENDED" });
    expect(await prisma.verification.count({ where: { value: userId } })).toBe(
      0,
    );
  });

  it("leaves no session when they end while the code is being checked", async () => {
    const giveCode = await passwordStep();
    meanwhile.session = endAll;
    const res = await giveCode();
    await expect(res.json()).resolves.toMatchObject({ code: "SIGN_IN_ENDED" });
    expect(signedIn(res)).toBe(false);
    expect(await sessions()).toBe(0);
  });
});

describe("with the organisation's provider", () => {
  async function member() {
    const { domain, providerId } = await sso.organisation();
    const person = sso.identify(`asha@${domain}`);
    await prisma.user.update({
      where: { id: userId },
      data: { email: person.email },
    });
    return providerId;
  }

  it("leaves no session, and sends the person back to sign in", async () => {
    const providerId = await member();
    meanwhile.session = endAll;
    const res = await sso.signIn(providerId);
    expect(res.headers.get("location")).toContain(
      "/auth/signin?error=SIGN_IN_ENDED",
    );
    expect(signedIn(res)).toBe(false);
    expect(await sessions()).toBe(0);
    expect(signedIn(await sso.signIn(providerId))).toBe(true);
  });

  it("leaves no link that was written before the sessions ended", async () => {
    const providerId = await member();
    const links = () => prisma.account.count({ where: { userId, providerId } });
    let written = 0;
    meanwhile.afterLink = async () => {
      written = await links();
      await endAll();
    };
    expect(signedIn(await sso.signIn(providerId))).toBe(false);
    expect(written).toBe(1);
    expect(await links()).toBe(0);
  });

  it("does not get in the way of an undone change of email when it cleans up", async () => {
    const providerId = await member();
    const expiresAt = new Date(Date.now() + 600_000);
    const change = await prisma.verification.create({
      data: {
        identifier: randomUUID(),
        value: `${userId}:${email}`,
        expiresAt,
      },
    });
    const token = randomUUID();
    await prisma.verification.create({
      data: {
        identifier: storedVerificationIdentifier(
          `email-change-undo-link-${token}`,
        ),
        value: `${userId}:${change.id}`,
        expiresAt,
      },
    });
    // The check fails, so the session and the link are both there to clean up.
    await prisma.user.update({
      where: { id: userId },
      data: { signInsValidFrom: new Date(), signInsEndedByTx: "unreadable" },
    });
    let undone: ReturnType<typeof undoEmailChange> | undefined;
    meanwhile.cleanUp = async () => {
      undone = undoEmailChange(token);
      await waitForLockWaiters(1);
    };
    expect(signedIn(await sso.signIn(providerId))).toBe(false);
    expect(await undone).toBeNull();
    expect(await sessions()).toBe(0);
    expect(await prisma.account.count({ where: { userId } })).toBe(0);
  });

  it("leaves no link to the provider either", async () => {
    const providerId = await member();
    meanwhile.link = endAll;
    const res = await sso.signIn(providerId);
    expect(signedIn(res)).toBe(false);
    expect(await sessions()).toBe(0);
    expect(await prisma.account.count({ where: { userId, providerId } })).toBe(
      0,
    );
  });
});

describe("with a new password", () => {
  const passwordWorks = async (password: string) =>
    signedIn(await logIn(password));
  const resetToken = async () => {
    const token = randomUUID();
    await prisma.verification.create({
      data: {
        identifier: storedVerificationIdentifier(`reset-password:${token}`),
        value: userId,
        expiresAt: new Date(Date.now() + 600_000),
      },
    });
    return token;
  };
  const resetLink = async () => {
    const token = await resetToken();
    return (newPassword: string) =>
      sso.post("/reset-password", { token, newPassword });
  };

  it("lets the person sign in right after a reset, which ends a sign-in under way", async () => {
    const reset = await resetLink();
    meanwhile.session = async () => {
      expect((await reset(NEXT_PASSWORD)).status).toBe(200);
    };
    expect((await logIn()).status).toBe(401);
    expect(await sessions()).toBe(0);
    expect(await passwordWorks(NEXT_PASSWORD)).toBe(true);
  });

  it("deletes waiting reset links and codes with the sessions", async () => {
    const reset = await resetLink();
    await prisma.verification.create({
      data: {
        identifier: storedVerificationIdentifier(
          `forget-password-otp-${email}`,
        ),
        value: "hash:0",
        expiresAt: new Date(Date.now() + 600_000),
      },
    });
    await endAll();
    expect((await reset(NEXT_PASSWORD)).status).toBe(400);
    expect(
      await prisma.verification.count({
        where: {
          identifier: storedVerificationIdentifier(
            `forget-password-otp-${email}`,
          ),
        },
      }),
    ).toBe(0);
  });

  it("deletes them for everybody on a domain whose sign-ins end", async () => {
    await resetLink();
    await prisma.verification.create({
      data: {
        identifier: storedVerificationIdentifier(
          `forget-password-otp-${email}`,
        ),
        value: "hash:0",
        expiresAt: new Date(Date.now() + 600_000),
      },
    });
    await revokeEmailDomainSessions(prisma, email.split("@")[1]);
    expect(
      await prisma.verification.count({
        where: {
          OR: [
            { value: userId },
            {
              identifier: storedVerificationIdentifier(
                `forget-password-otp-${email}`,
              ),
            },
          ],
        },
      }),
    ).toBe(0);
  });

  it("leaves no code that was asked for before the sessions ended", async () => {
    const identifier = storedVerificationIdentifier(
      `forget-password-otp-${email}`,
    );
    const codes = () => prisma.verification.count({ where: { identifier } });
    const ask = () =>
      sso.auth.api.createVerificationOTP({
        body: { email, type: "forget-password" },
      });
    const revocation = await holdOpen((tx) =>
      revokeAllUserSessions(tx, userId),
    );
    const asked = ask().then(
      () => "issued",
      () => "refused",
    );
    try {
      await waitForLockWaiters(1);
    } finally {
      await revocation.release();
    }
    expect(await asked).toBe("refused");
    expect(await codes()).toBe(0);
    await ask();
    expect(await codes()).toBe(1);
  });

  it("leaves no password of a new colleague waiting for the check", async () => {
    const colleague = await createBackofficeUser({
      email: `${randomUUID()}@staff.example`,
      name: "Ravi Menon",
      role: "STAFF",
    });
    const { password } = await prisma.account.findFirstOrThrow({
      where: { userId: colleague.userId, providerId: "credential" },
    });
    expect(password).toMatch(/^\$2/);
  });

  it("does not take a new password before its request has passed the check", async () => {
    const reset = await resetLink();
    let early: boolean | undefined;
    const clear = vi
      .spyOn(signInThrottle, "clear")
      .mockImplementationOnce(async () => {
        await outside(async () => {
          early = await passwordWorks(NEXT_PASSWORD);
        });
      });
    expect((await reset(NEXT_PASSWORD)).status).toBe(200);
    clear.mockRestore();
    expect(early).toBe(false);
    expect(await passwordWorks(NEXT_PASSWORD)).toBe(true);
  });

  it("leaves no working password when the request fails after writing it", async () => {
    const token = await resetToken();
    const clear = vi
      .spyOn(signInThrottle, "clear")
      .mockImplementationOnce(async () => {
        await outside(endAll);
        throw new Error("the store is away");
      });
    const res = await POST(
      new Request("http://localhost:3000/api/auth/reset-password", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ token, newPassword: NEXT_PASSWORD }),
      }),
    );
    clear.mockRestore();
    expect(res.status).toBe(500);
    expect(await passwordWorks(NEXT_PASSWORD)).toBe(false);
  });

  const changePassword = async (
    revokeOtherSessions = true,
    signedInJar?: ReturnType<typeof cookies>,
  ) => {
    const jar = signedInJar ?? cookies(await logIn());
    return sso.auth.handler(
      new Request("http://localhost:3000/api/auth/change-password", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
          cookie: cookieHeader(jar),
        },
        body: JSON.stringify({
          currentPassword: PASSWORD,
          newPassword: NEXT_PASSWORD,
          revokeOtherSessions,
        }),
      }),
    );
  };

  it("keeps the person signed in when they change it, and signs out the rest", async () => {
    await logIn();
    const res = await changePassword();
    expect(res.status).toBe(200);
    expect(signedIn(res)).toBe(true);
    expect(await sessions()).toBe(1);
  });

  it("keeps a newer password when an older change is refused", async () => {
    const newest = "the-newest-good-password-1";
    const hash = await bcrypt.hash(newest, 4);
    let locked!: () => void;
    const hasLock = new Promise<void>((resolve) => (locked = resolve));
    let go!: () => void;
    const mayGo = new Promise<void>((resolve) => (go = resolve));
    const jar = cookies(await logIn());
    const newer = prisma.$transaction(async (tx: Tx) => {
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
      locked();
      await mayGo;
      await tx.account.updateMany({
        where: { userId, providerId: "credential" },
        data: { password: hash },
      });
      await revokeAllUserSessions(tx, userId);
    });
    await hasLock;
    const older = changePassword(true, jar);
    // It has written its password and waits to end the sessions.
    try {
      await waitForLockWaiters(1);
    } finally {
      go();
      await newer;
    }
    expect(signedIn(await older)).toBe(false);
    expect(await passwordWorks(NEXT_PASSWORD)).toBe(false);
    expect(await passwordWorks(newest)).toBe(true);
  });

  it.each([
    ["signs out the rest", true],
    ["keeps the other sessions", false],
  ])(
    "refuses a change that %s and overlaps the end of all sessions, and leaves no working password",
    async (_what, revokeOthers) => {
      // The first comparison is the sign-in's, the second the change's.
      const original = bcrypt.compare;
      const compare = vi
        .spyOn(bcrypt, "compare")
        .mockImplementation(async (...args: unknown[]) => {
          const right = await (
            original as (...a: unknown[]) => Promise<boolean>
          )(...args);
          if (compare.mock.calls.length === 2) await endAll();
          return right;
        });
      try {
        const res = await changePassword(revokeOthers);
        expect(res.status).toBe(401);
        expect(signedIn(res)).toBe(false);
      } finally {
        compare.mockRestore();
      }
      expect(await sessions()).toBe(0);
      expect(await passwordWorks(NEXT_PASSWORD)).toBe(false);
    },
  );
});
