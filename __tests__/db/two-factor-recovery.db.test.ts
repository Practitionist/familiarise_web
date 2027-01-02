/**
 * Second-factor recovery and resets on a real Better Auth instance and real Postgres.
 * Stubs: the link mail, rendering, ops chat, the Upstash limiter and the WebAuthn signature check.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { ReactElement } from "react";
const mockSendLink = vi.hoisted(() => vi.fn());
const mockAccountNotice = vi.hoisted(() => vi.fn());
const mockOpsChat = vi.hoisted(() => vi.fn());
const mockLimited = vi.hoisted(() => vi.fn());
const mockVerifyRegistration = vi.hoisted(() => vi.fn());
let mockOperator: { id: string; role: string } | null = vi.hoisted(() => null);
const scheduled: Array<() => unknown> = vi.hoisted(() => []);

vi.mock("@simplewebauthn/server", async () => ({
  ...(await vi.importActual<typeof import("@simplewebauthn/server")>(
    "@simplewebauthn/server",
  )),
  verifyRegistrationResponse: (...a: unknown[]) => mockVerifyRegistration(...a),
}));
// Node loads a package itself, where the mock above cannot reach; `?inline` makes Vite load this one.
vi.mock("@better-auth/passkey", () =>
  vi.importActual(
    "../../node_modules/@better-auth/passkey/dist/index.mjs?inline",
  ),
);
vi.mock("../../lib/auth/operators", () => ({
  sendOperatorSetupLink: vi.fn(async () => undefined),
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: mockOperator, session: { createdAt: new Date() } },
  }),
}));

vi.mock("../../lib/email", () => ({
  sendTwoFactorRecoveryEmail: (...a: unknown[]) => mockSendLink(...a),
}));
vi.mock("../../lib/auth/security-email", async () => ({
  ...(await vi.importActual<typeof import("../../lib/auth/security-email")>(
    "../../lib/auth/security-email",
  )),
  sendSecurityEventEmail: (...a: unknown[]) => mockAccountNotice(...a),
}));
vi.mock("../../lib/email/render", () => ({
  renderEmail: async (element: ReactElement) => {
    const { renderToStaticMarkup } =
      await vi.importActual<typeof import("react-dom/server")>(
        "react-dom/server",
      );
    return { html: renderToStaticMarkup(element), text: "" };
  },
}));
vi.mock("../../lib/observability/ops-chat", () => ({
  postOpsChat: (...a: unknown[]) => mockOpsChat(...a),
}));
vi.mock("../../lib/rate-limit", () => ({
  twoFactorRecoveryLimiter: "two-factor-recovery-limiter",
  applyRateLimit: (...a: unknown[]) => mockLimited(...a),
}));
vi.mock("../../lib/api/after-safe", () => ({
  scheduleAfter: (task: () => unknown) => {
    scheduled.push(task);
    return Promise.resolve();
  },
}));

import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { createAuthMiddleware } from "better-auth/api";
import { twoFactor } from "better-auth/plugins";
import { passkey } from "@better-auth/passkey";
import { NextRequest } from "next/server";
import type { PlatformRole } from "@prisma/client";
import prisma from "../../lib/prisma";
import { onPasswordChanged } from "../../lib/auth/account-lifecycle";
import { emailOtpVerificationIdentifiers } from "../../lib/auth/verification-rows";
import {
  assertOperatorMayRegisterPasskey,
  operatorPasskeyOptions,
  refusePasskeyOfEndedSession,
} from "../../lib/auth/passkey-policy";
import { sendingStopPolicy } from "../../lib/auth/sending-stop-policy";
import { twoFactorRecovery } from "../../lib/auth/two-factor-recovery";
import { CLIENT_IP_HEADER } from "../../lib/request-ip";
import { DELETE as resetByAdmin } from "../../app/api/admin/team/members/[userId]/two-factor/route";
import { assertDisposableDatabase } from "./guard";

const APP = "http://localhost:3000";
const PASSWORD = "correct-horse-battery-1";
const IP = "203.0.113.7";
const HOUR = 3_600_000;
const RUN = Date.now();

const auth = betterAuth({
  secret: "db-tier-secret-that-is-at-least-32-characters",
  baseURL: APP,
  database: prismaAdapter(prisma, { provider: "postgresql" }),
  emailAndPassword: { enabled: true },
  verification: { storeIdentifier: "hashed" },
  rateLimit: { enabled: false },
  advanced: {
    database: { generateId: "uuid" },
    ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
  },
  user: {
    additionalFields: {
      role: { type: "string", required: false, input: false },
    },
  },
  hooks: {
    before: createAuthMiddleware(assertOperatorMayRegisterPasskey),
    after: createAuthMiddleware(refusePasskeyOfEndedSession),
  },
  plugins: [
    sendingStopPolicy,
    twoFactor({ issuer: "Familiarise" }),
    twoFactorRecovery,
    passkey(operatorPasskeyOptions(APP)),
  ],
});

const emails: string[] = [];

const send = (method: string, path: string, body?: unknown, cookie = "") =>
  auth.handler(
    new Request(`${APP}/api/auth${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        origin: APP,
        [CLIENT_IP_HEADER]: IP,
        ...(cookie ? { cookie } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
const request = (cookie = "") =>
  send("POST", "/two-factor-recovery/request", {}, cookie);
const confirm = (token: string) =>
  send("POST", "/two-factor-recovery/confirm", { token });

async function runScheduled() {
  while (scheduled.length > 0) await scheduled.shift()?.();
}

async function account(
  tag: string,
  role: PlatformRole,
  passwordChangedAgoMs = 3 * 24 * HOUR,
): Promise<{ id: string; email: string }> {
  const email = `2fa-recovery-${tag}-${RUN}@example.test`.toLowerCase();
  emails.push(email);
  await auth.api.signUpEmail({
    body: { email, password: PASSWORD, name: tag },
  });
  const { id } = await prisma.user.update({
    where: { email },
    data: { role, twoFactorEnabled: true },
    select: { id: true },
  });
  await prisma.twoFactor.create({
    data: { userId: id, secret: "sealed-secret", backupCodes: "sealed-codes" },
  });
  await prisma.$executeRaw`UPDATE "Account" SET "updatedAt" = ${new Date(Date.now() - passwordChangedAgoMs)} WHERE "userId" = ${id}::uuid`;
  return { id, email };
}

const cookiesOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .filter((c) => !c.endsWith("="))
    .join("; ");

/** The password step: answers `twoFactorRedirect` and sets the signed challenge cookie. */
async function challenge(email: string): Promise<string> {
  const res = await send("POST", "/sign-in/email", {
    email,
    password: PASSWORD,
  });
  await expect(res.json()).resolves.toMatchObject({ twoFactorRedirect: true });
  return cookiesOf(res);
}

async function linkFor(email: string): Promise<string> {
  const res = await request(await challenge(email));
  expect(res.status).toBe(200);
  await runScheduled();
  const [args] = mockSendLink.mock.calls.at(-1) as [{ token: string }];
  return args.token;
}

/** Holds rows of the account until released, longer than a reset may wait when asked to. */
async function holding(table: "TwoFactor" | "Verification", userId: string) {
  let locked = () => {};
  let release = () => {};
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const holder = prisma.$transaction(
    async (tx) => {
      await (table === "TwoFactor"
        ? tx.$queryRaw`SELECT "id" FROM "TwoFactor" WHERE "userId" = ${userId}::uuid FOR UPDATE`
        : tx.$queryRaw`SELECT "id" FROM "Verification" WHERE "value" = ${userId} FOR UPDATE`);
      locked();
      await released;
    },
    { timeout: 20_000 },
  );
  await isLocked;
  return async () => {
    release();
    await holder;
  };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const opsRows = (targetId: string) =>
  prisma.opsActionLog.findMany({
    where: { targetId },
    select: { action: true, actorUserId: true, before: true, after: true },
    orderBy: { createdAt: "asc" },
  });

// Wrapped: Vitest reads a hook function's parameters as fixtures.
beforeAll(() => assertDisposableDatabase());
beforeEach(() => {
  vi.clearAllMocks();
  scheduled.length = 0;
  mockLimited.mockResolvedValue(null);
  mockSendLink.mockResolvedValue({ success: true });
});
afterEach(() => prisma.emailSendingStop.deleteMany());
afterAll(async () => {
  const users = await prisma.user.findMany({
    where: { email: { in: emails } },
    select: { id: true },
  });
  await prisma.verification.deleteMany({
    where: { value: { in: users.map((u) => u.id) } },
  });
  await prisma.user.deleteMany({ where: { email: { in: emails } } });
});

describe("asking for a recovery link at the sign-in prompt", () => {
  it("answers 401 INVALID_TWO_FACTOR_COOKIE without a live challenge", async () => {
    const admin = await account("no-challenge", "ADMIN");
    const cookie = await challenge(admin.email);
    await prisma.verification.updateMany({
      where: { value: admin.id },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });

    for (const res of [await request(), await request(cookie)]) {
      expect(res.status).toBe(401);
      await expect(res.json()).resolves.toMatchObject({
        code: "INVALID_TWO_FACTOR_COOKIE",
      });
    }
    expect(scheduled).toEqual([]);
  });

  it("sends an ADMIN one hashed, 15-minute link after the answer, audited and posted to ops chat", async () => {
    const admin = await account("admin-link", "ADMIN");
    const before = await prisma.verification.count({
      where: { value: admin.id },
    });
    const res = await request(await challenge(admin.email));

    expect(res.status).toBe(200);
    expect(mockSendLink).not.toHaveBeenCalled();
    await runScheduled();

    expect(mockLimited).toHaveBeenCalledWith(
      "two-factor-recovery-limiter",
      admin.id,
    );
    expect(mockSendLink).toHaveBeenCalledTimes(1);
    const [{ token, email, userId }] = mockSendLink.mock.calls[0];
    expect({ email, userId }).toEqual({ email: admin.email, userId: admin.id });
    const rows = await prisma.verification.findMany({
      where: { value: admin.id },
      select: { identifier: true, expiresAt: true },
    });
    expect(rows).toHaveLength(before + 2);
    expect(rows.some((r) => r.identifier.includes(token))).toBe(false);
    const latest = Math.max(...rows.map((r) => r.expiresAt.getTime()));
    expect(latest - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(latest - Date.now()).toBeLessThanOrEqual(15 * 60_000);
    expect(await opsRows(admin.id)).toEqual([
      expect.objectContaining({
        action: "team.member.recover-2fa.requested",
        actorUserId: admin.id,
        after: expect.objectContaining({ ip: IP }),
      }),
    ]);
    expect(mockOpsChat).toHaveBeenCalledWith(
      expect.stringContaining(admin.email),
    );
    expect(mockOpsChat).toHaveBeenCalledWith(expect.stringContaining(IP));
  });

  it.each<PlatformRole>(["STAFF", "ORG_OPERATOR"])(
    "answers a %s challenge exactly like an ADMIN's and sends nothing",
    async (role) => {
      const admin = await account(`uniform-admin-${role}`, "ADMIN");
      const other = await account(`uniform-${role}`, role);
      const adminRes = await request(await challenge(admin.email));
      const adminAnswer = [adminRes.status, await adminRes.json()];
      scheduled.length = 0;
      vi.clearAllMocks();
      const rowsBefore = await prisma.verification.count({
        where: { value: other.id },
      });

      const res = await request(await challenge(other.email));
      await runScheduled();

      expect([res.status, await res.json()]).toEqual(adminAnswer);
      expect(mockSendLink).not.toHaveBeenCalled();
      expect(mockAccountNotice).not.toHaveBeenCalled();
      expect(mockOpsChat).not.toHaveBeenCalled();
      expect(await opsRows(other.id)).toEqual([]);
      // Only the sign-in's own challenge row.
      expect(
        await prisma.verification.count({ where: { value: other.id } }),
      ).toBe(rowsBefore + 1);
    },
  );

  it("refuses for 48 hours after a password change: no link, the not-yet notice, an ops alert and an audit row", async () => {
    const admin = await account("recent-password", "ADMIN", 47 * HOUR);
    const { updatedAt } = await prisma.account.findFirstOrThrow({
      where: { userId: admin.id, providerId: "credential" },
      select: { updatedAt: true },
    });
    const res = await request(await challenge(admin.email));
    await runScheduled();

    expect(res.status).toBe(200);
    expect(mockSendLink).not.toHaveBeenCalled();
    expect(mockAccountNotice).toHaveBeenCalledWith(
      expect.objectContaining({ id: admin.id }),
      {
        kind: "two-factor-recovery-unavailable",
        availableAt: new Date(updatedAt.getTime() + 48 * HOUR),
      },
    );
    expect(mockOpsChat).toHaveBeenCalledWith(
      expect.stringContaining(admin.email),
    );
    expect(await opsRows(admin.id)).toEqual([
      expect.objectContaining({ action: "team.member.recover-2fa.refused" }),
    ]);
  });

  it("a password sign-in does not move the credential Account.updatedAt the 48-hour rule reads", async () => {
    const admin = await account("updated-at", "ADMIN");
    const read = () =>
      prisma.account.findFirstOrThrow({
        where: { userId: admin.id, providerId: "credential" },
        select: { updatedAt: true },
      });
    const before = await read();
    await challenge(admin.email);
    expect(await read()).toEqual(before);
  });

  it("a spent per-account budget answers the same and sends nothing", async () => {
    const admin = await account("limited", "ADMIN");
    mockLimited.mockResolvedValue(new Response(null, { status: 429 }));
    const res = await request(await challenge(admin.email));
    await runScheduled();

    expect(res.status).toBe(200);
    expect(mockSendLink).not.toHaveBeenCalled();
    expect(await opsRows(admin.id)).toEqual([]);
  });

  it("says email is stopped, before anything else, while sending is stopped", async () => {
    const admin = await account("stopped", "ADMIN");
    const cookie = await challenge(admin.email);
    const until = new Date(Date.now() + HOUR);
    await prisma.emailSendingStop.create({
      data: {
        provider: "resend",
        reason: "DAILY_QUOTA",
        refusal: "daily_quota_exceeded: reached",
        refusedAt: new Date(),
        until,
      },
    });

    const res = await request(cookie);

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({
      code: "EMAIL_SENDING_STOPPED",
      sendingStop: { reason: "DAILY_QUOTA", until: until.toISOString() },
    });
    expect(mockLimited).not.toHaveBeenCalled();
    expect(scheduled).toEqual([]);
  });
});

describe("using the link", () => {
  it("clears the second factor, passkeys, pending tokens and every session, keeps the password, and tells the account, ops chat and every other active ADMIN", async () => {
    const admin = await account("reset", "ADMIN");
    const peer = await account("reset-peer", "ADMIN");
    const banned = await account("reset-banned", "ADMIN");
    const staff = await account("reset-staff", "STAFF");
    await prisma.user.update({
      where: { id: banned.id },
      data: { banned: true },
    });
    await prisma.passkey.create({
      data: {
        userId: admin.id,
        publicKey: "pk",
        credentialID: `cred-${RUN}`,
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
      },
    });
    const { password } = await prisma.account.findFirstOrThrow({
      where: { userId: admin.id, providerId: "credential" },
      select: { password: true },
    });
    const token = await linkFor(admin.email);
    vi.clearAllMocks();

    const res = await confirm(token);

    expect(res.status).toBe(200);
    const after = await prisma.user.findUniqueOrThrow({
      where: { id: admin.id },
      select: {
        twoFactorEnabled: true,
        _count: { select: { sessions: true, passkeys: true } },
        accounts: { select: { password: true } },
      },
    });
    expect(after).toEqual({
      twoFactorEnabled: false,
      _count: { sessions: 0, passkeys: 0 },
      accounts: [{ password }],
    });
    expect(await prisma.twoFactor.count({ where: { userId: admin.id } })).toBe(
      0,
    );
    expect(
      await prisma.verification.count({ where: { value: admin.id } }),
    ).toBe(0);
    expect((await opsRows(admin.id)).map((r) => r.action)).toEqual([
      "team.member.recover-2fa.requested",
      "team.member.recover-2fa.completed",
    ]);
    expect((await opsRows(admin.id))[1]).toMatchObject({
      actorUserId: admin.id,
      before: { twoFactorEnabled: true },
      after: { twoFactorEnabled: false, passkeysRemoved: 1, ip: IP },
    });

    // The notices are saved with the reset itself; ops chat hears of it after the answer.
    const notices = await prisma.emailOutbox.findMany({
      where: { emailType: "SECURITY_EVENT", entityRef: `user:${admin.id}` },
      select: { recipient: true, subject: true, htmlBody: true },
    });
    const mailTo = (email: string) =>
      notices.filter((n) => n.recipient === email).map((n) => n.subject);
    expect(mailTo(admin.email)).toEqual([
      "Your Familiarise two-factor authentication was reset",
    ]);
    expect(mailTo(peer.email)).toEqual([
      "An administrator's two-factor sign-in was reset by email link",
    ]);
    for (const { email } of [banned, staff]) expect(mailTo(email)).toEqual([]);
    expect(notices.every((n) => n.htmlBody.includes(IP))).toBe(true);
    await runScheduled();
    expect(mockOpsChat).toHaveBeenCalledWith(
      expect.stringContaining(admin.email),
    );

    // The next password sign-in is an unenrolled session, which the operator gates fence to setup.
    const signIn = await send("POST", "/sign-in/email", {
      email: admin.email,
      password: PASSWORD,
    });
    const body = await signIn.json();
    expect(body).not.toHaveProperty("twoFactorRedirect");
    expect(body.user).toMatchObject({ id: admin.id, twoFactorEnabled: false });
  });

  it("works once: of two concurrent uses one resets and the other answers RECOVERY_LINK_INVALID", async () => {
    const admin = await account("once", "ADMIN");
    const token = await linkFor(admin.email);

    const answers = await Promise.all([confirm(token), confirm(token)]);
    await runScheduled();

    expect(answers.map((r) => r.status).sort()).toEqual([200, 400]);
    const refused = answers.find((r) => r.status === 400);
    await expect(refused?.json()).resolves.toMatchObject({
      code: "RECOVERY_LINK_INVALID",
    });
    const completed = (await opsRows(admin.id)).filter(
      (r) => r.action === "team.member.recover-2fa.completed",
    );
    expect(completed).toHaveLength(1);
    expect(
      await prisma.emailOutbox.count({
        where: { emailType: "SECURITY_EVENT", recipient: admin.email },
      }),
    ).toBe(1);
  });

  it("lets one of two links reset the factor and ends the other, though both were opened before either finished", async () => {
    const admin = await account("siblings", "ADMIN");
    const first = await linkFor(admin.email);
    const second = await linkFor(admin.email);
    const release = await holding("TwoFactor", admin.id);

    const answers = Promise.all([confirm(first), confirm(second)]);
    await pause(700);
    await release();

    expect((await answers).map((r) => r.status).sort()).toEqual([200, 400]);
    expect(
      (await opsRows(admin.id)).filter(
        (r) => r.action === "team.member.recover-2fa.completed",
      ),
    ).toHaveLength(1);
  });

  it("keeps the link when the reset could not finish, so pressing again works", async () => {
    const admin = await account("transient", "ADMIN");
    const token = await linkFor(admin.email);
    const release = await holding("TwoFactor", admin.id);

    const failed = await confirm(token);
    await release();

    expect(failed.status).toBe(500);
    expect((await confirm(token)).status).toBe(200);
  }, 30_000);

  it("waits for a password change in progress and then changes nothing", async () => {
    const admin = await account("changing", "ADMIN");
    const token = await linkFor(admin.email);
    let changed = () => {};
    let commit = () => {};
    const isChanged = new Promise<void>((resolve) => (changed = resolve));
    const mayCommit = new Promise<void>((resolve) => (commit = resolve));
    const change = prisma.$transaction(
      async (tx) => {
        await tx.account.updateMany({
          where: { userId: admin.id, providerId: "credential" },
          data: { password: "a-new-hash" },
        });
        changed();
        await mayCommit;
      },
      { timeout: 20_000 },
    );
    await isChanged;

    const answer = confirm(token);
    await pause(700);
    commit();
    await change;

    expect((await answer).status).toBe(400);
    expect(await prisma.twoFactor.count({ where: { userId: admin.id } })).toBe(
      1,
    );
  });

  it("ends the emailed codes keyed by the address too, and leaves other people's", async () => {
    const admin = await account("codes", "ADMIN");
    const other = await account("codes-other", "ADMIN");
    const token = await linkFor(admin.email);
    const codes = [admin, other].flatMap(({ email }) =>
      emailOtpVerificationIdentifiers(email),
    );
    await prisma.verification.createMany({
      data: codes.map((identifier) => ({
        identifier,
        value: "hashed-code:0",
        expiresAt: new Date(Date.now() + HOUR),
      })),
    });

    expect((await confirm(token)).status).toBe(200);

    const left = await prisma.verification.findMany({
      where: { identifier: { in: codes } },
      select: { identifier: true },
    });
    expect(left.map((r) => r.identifier).sort()).toEqual(
      emailOtpVerificationIdentifiers(other.email).sort(),
    );
    await prisma.verification.deleteMany({
      where: { identifier: { in: codes } },
    });
  });

  it("opening the link changes nothing: a GET is no endpoint, and the link still works after it", async () => {
    const admin = await account("get", "ADMIN");
    const token = await linkFor(admin.email);

    const opened = await send(
      "GET",
      `/two-factor-recovery/confirm?token=${encodeURIComponent(token)}`,
    );

    expect(opened.status).not.toBe(200);
    const user = {
      where: { id: admin.id },
      select: { twoFactorEnabled: true },
    };
    expect(await prisma.user.findUniqueOrThrow(user)).toEqual({
      twoFactorEnabled: true,
    });
    expect((await confirm(token)).status).toBe(200);
  });

  it.each([
    [
      "an expired link",
      (id: string) =>
        prisma.verification.updateMany({
          where: { value: id },
          data: { expiresAt: new Date(Date.now() - 1_000) },
        }),
    ],
    [
      "a link outlived by a password change",
      async (id: string) => {
        const user = await prisma.user.findUniqueOrThrow({
          where: { id },
          select: { id: true, email: true, name: true },
        });
        await onPasswordChanged(user, {
          viaReset: false,
          notify: false,
          welcomeIfVerified: false,
        });
      },
    ],
    [
      "a link whose row a password change did not delete",
      (id: string) =>
        prisma.account.updateMany({
          where: { userId: id, providerId: "credential" },
          data: { updatedAt: new Date() },
        }),
    ],
    [
      "a link for an account that is no longer an ADMIN",
      (id: string) =>
        prisma.user.update({ where: { id }, data: { role: "STAFF" } }),
    ],
  ])("%s changes nothing", async (_case, spoil) => {
    const admin = await account(`spoilt-${emails.length}`, "ADMIN");
    const token = await linkFor(admin.email);
    await spoil(admin.id);

    const res = await confirm(token);

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      code: "RECOVERY_LINK_INVALID",
    });
    expect(await prisma.twoFactor.count({ where: { userId: admin.id } })).toBe(
      1,
    );
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: admin.id } }))
        .twoFactorEnabled,
    ).toBe(true);
  });
});

/** Both resets of an administrator's second factor, each run on an account that already has a link. */
const RESETS: Array<
  [string, (userId: string, link: string) => Promise<number>]
> = [
  ["the emailed link", async (_userId, link) => (await confirm(link)).status],
  [
    "another administrator",
    async (userId) => {
      const res = await resetByAdmin(
        new NextRequest(`${APP}/api/admin/team/members/${userId}/two-factor`, {
          method: "DELETE",
          body: JSON.stringify({ reason: "Lost phone, checked on a call" }),
        }),
        { params: Promise.resolve({ userId }) },
      );
      return res.status;
    },
  ],
];

describe.each(RESETS)("a reset by %s", (_door, reset) => {
  let admin: { id: string; email: string };
  let link: string;

  beforeEach(async () => {
    const operator = await account(`operator-${emails.length}`, "ADMIN");
    mockOperator = { id: operator.id, role: "ADMIN" };
    admin = await account(`reset-race-${emails.length}`, "ADMIN");
    link = await linkFor(admin.email);
    mockSendLink.mockClear();
  });

  const pendingLinks = () =>
    prisma.verification.count({ where: { value: admin.id } });

  it("makes a link asked for before it impossible to issue, even once a new authenticator is enrolled", async () => {
    await request(await challenge(admin.email));
    const issue = scheduled.shift();

    expect(await reset(admin.id, link)).toBe(200);
    await prisma.user.update({
      where: { id: admin.id },
      data: { twoFactorEnabled: true },
    });
    await prisma.$executeRaw`UPDATE "Account" SET "updatedAt" = now() - interval '3 days' WHERE "userId" = ${admin.id}::uuid`;
    await issue?.();

    expect(mockSendLink).not.toHaveBeenCalled();
    expect(await pendingLinks()).toBe(0);
  });

  it("makes a link being issued meanwhile wait, and then sends none", async () => {
    await request(await challenge(admin.email));
    const issue = scheduled.shift();
    const release = await holding("TwoFactor", admin.id);

    const status = reset(admin.id, link);
    await pause(500);
    const issued = issue?.();
    await pause(500);
    await release();
    await issued;

    expect(await status).toBe(200);
    expect(mockSendLink).not.toHaveBeenCalled();
    expect(await pendingLinks()).toBe(0);
  });

  /** Registers a passkey; `during` runs while the browser's answer is being checked. */
  async function registerPasskey(during: () => Promise<unknown>) {
    const enrolled = (twoFactorEnabled: boolean) =>
      prisma.user.update({
        where: { id: admin.id },
        data: { twoFactorEnabled },
      });
    await enrolled(false);
    const signIn = await send("POST", "/sign-in/email", {
      email: admin.email,
      password: PASSWORD,
    });
    await enrolled(true);
    const session = cookiesOf(signIn);
    const options = await send(
      "GET",
      "/passkey/generate-register-options",
      undefined,
      session,
    );
    expect(options.status).toBe(200);
    mockVerifyRegistration.mockImplementationOnce(async () => {
      await during();
      return {
        verified: true,
        registrationInfo: {
          userVerified: true,
          aaguid: "",
          credentialDeviceType: "singleDevice",
          credentialBackedUp: false,
          credential: {
            id: `cred-${admin.id}`,
            publicKey: new Uint8Array([1]),
            counter: 0,
          },
        },
      };
    });
    return send(
      "POST",
      "/passkey/verify-registration",
      { response: { response: { clientDataJSON: "", transports: [] } } },
      `${session}; ${cookiesOf(options)}`,
    );
  }
  const passkeys = () => prisma.passkey.count({ where: { userId: admin.id } });

  it("leaves no passkey from a registration that began before it", async () => {
    const res = await registerPasskey(() => reset(admin.id, link));

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({
      code: "SESSION_EXPIRED",
    });
    expect(await passkeys()).toBe(0);
  });

  it("leaves no passkey from a registration that lands in the middle of it", async () => {
    const release = await holding("Verification", admin.id);
    let status: Promise<number> | undefined;

    const res = registerPasskey(async () => {
      status = reset(admin.id, link);
      await pause(500);
      setTimeout(() => void release(), 700);
    });

    expect((await res).status).toBe(401);
    expect(await status).toBe(200);
    expect(await passkeys()).toBe(0);
  });

  it("keeps a passkey registered while nothing is reset", async () => {
    expect((await registerPasskey(async () => undefined)).status).toBe(200);
    expect(await passkeys()).toBe(1);
  });
});
