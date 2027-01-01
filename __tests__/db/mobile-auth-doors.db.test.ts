/**
 * The app's sign-in doors from the edge to the answer: a request passes the real
 * middleware, then the real route handler, on the site's real Better Auth
 * configuration and a real Postgres.
 */

import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomUUID,
} from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => {
  process.env.BETTER_AUTH_SECRET = "test-secret-that-is-at-least-32-characters";
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.GOOGLE_CLIENT_ID = "web-client-id";
  process.env.GOOGLE_CLIENT_SECRET = "web-client-secret";
  return {
    headers: new Headers(),
    cookieSet: vi.fn(),
    tasks: [] as (() => unknown)[],
    mail: [] as { kind: string; email: string; otp?: string }[],
    sso: vi.fn(),
    sendingStop: vi.fn(),
  };
});

// The site's cost of 12 is what a real sign-in takes, a hundred times over here.
vi.mock("bcrypt", async () => {
  const { default: bcrypt } = await vi.importActual<{
    default: typeof import("bcrypt");
  }>("bcrypt");
  return {
    default: {
      hash: (password: string) => bcrypt.hash(password, 4),
      compare: bcrypt.compare,
    },
  };
});
vi.mock("next/headers.js", () => ({
  headers: async () => world.headers,
  cookies: async () => ({
    get: (name: string) => {
      const pair = (world.headers.get("cookie") ?? "")
        .split("; ")
        .find((c) => c.startsWith(`${name}=`));
      return pair ? { name, value: pair.slice(name.length + 1) } : undefined;
    },
    set: world.cookieSet,
  }),
}));
vi.mock("../../lib/api/after-safe", () => ({
  scheduleAfter: (task: () => unknown) => {
    world.tasks.push(task);
    return Promise.resolve();
  },
}));
vi.mock("../../lib/email", () => {
  const sender =
    (kind: string) => async (m: { email: string; otp?: string }) => {
      world.mail.push({ kind, email: m.email, otp: m.otp });
    };
  return {
    sendVerificationEmail: sender("verify"),
    sendPasswordResetCodeEmail: sender("reset-code"),
    sendPasswordResetEmail: sender("reset-link"),
    sendExistingAccountEmail: sender("existing"),
    sendWelcomeEmail: sender("welcome"),
    sendPasswordChangedEmail: sender("changed"),
    sendAccountLinkedEmail: sender("linked"),
    attemptStagedEmail: async () => undefined,
    stageEmailChangeCodeEmail: async (m: { email: string; code: string }) => {
      world.mail.push({ kind: "change-code", email: m.email, otp: m.code });
      return null;
    },
    stageEmailChangeUndoEmail: async (m: { email: string; token: string }) => {
      world.mail.push({ kind: "change-undo", email: m.email, otp: m.token });
      return null;
    },
  };
});
vi.mock("../../lib/novu/service", () => ({
  notifyAccountSecurityNotice: async () => [],
}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: async () => undefined,
}));
vi.mock("../../lib/sso/enforce-session", () => ({
  assertSsoSessionAllowed: (...a: unknown[]) => world.sso(...a),
  assertSignUpAllowed: async () => undefined,
}));
vi.mock("../../lib/auth/sending-stop-policy", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/auth/sending-stop-policy")
  >("../../lib/auth/sending-stop-policy")),
  sendingStopPolicy: { id: "sending-stop-policy" },
  sendingStoppedError: () => world.sendingStop(),
  codeRefusedLater: async () => () => false,
}));
vi.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: vi.fn(),
}));
vi.mock("../../lib/maintenance-edge", async () => ({
  ...(await vi.importActual<typeof import("../../lib/maintenance-edge")>(
    "../../lib/maintenance-edge",
  )),
  getMaintenanceState: async () => ({
    phase: "OFF",
    reason: null,
    estimatedEnd: null,
    bypassSecret: null,
  }),
}));

import type { Prisma } from "@prisma/client";
import { NextRequest } from "next/server";
import { APIError } from "better-auth/api";
import redisEdge from "../../__mocks__/redis-edge";
import { middleware } from "../../middleware";
import { auth } from "../../lib/auth";
import { resetMockRedis } from "../../lib/redis-mock";
import { ErrorResponse } from "../../schemas/mobile/v1/common";
import {
  CurrentSessionResponse,
  SessionsResponse,
  SignedInResponse,
} from "../../schemas/mobile/v1/auth";
import { newId } from "../../lib/ids/new-id";
import {
  confirmEmailChange,
  requestEmailChange,
  requestEmailChangeUndo,
  undoEmailChange,
} from "../../lib/auth/email-change";
import { cleanupAuthTokens } from "../../lib/auth/cleanup-auth-tokens";
import { holdOpen } from "./erasure-harness";
import { waitForLockWaiters } from "./seed";
import { revokeAllUserSessions } from "../../lib/auth/session-revoke";
import { STEP_UP_WINDOW_MS } from "../../lib/auth/step-up";
import prisma from "../../lib/prisma";
import { forwardedRequest } from "../mobile/harness";
import * as signUp from "../../app/api/mobile/v1/auth/sign-up/route";
import * as verifyEmail from "../../app/api/mobile/v1/auth/verify-email/route";
import * as resendCode from "../../app/api/mobile/v1/auth/resend-code/route";
import * as signIn from "../../app/api/mobile/v1/auth/sign-in/route";
import * as google from "../../app/api/mobile/v1/auth/google/route";
import * as forgotPassword from "../../app/api/mobile/v1/auth/forgot-password/route";
import * as resetPassword from "../../app/api/mobile/v1/auth/reset-password/route";
import * as changePassword from "../../app/api/mobile/v1/auth/change-password/route";
import * as currentSession from "../../app/api/mobile/v1/auth/session/route";
import * as signOut from "../../app/api/mobile/v1/auth/sign-out/route";
import * as sessions from "../../app/api/mobile/v1/auth/sessions/route";
import * as oneSession from "../../app/api/mobile/v1/auth/sessions/[sessionId]/route";
import * as revokeOthers from "../../app/api/mobile/v1/auth/sessions/revoke-others/route";

const V1 = "http://localhost:3000/api/mobile/v1";
const PASSWORD = "correct-horse-battery-1";
const BREACHED = "breached-password-1";
const PHONE = "Familiarise/1.0.0 (Android 14; Google Pixel 8)";
const COOKIE = "__Secure-better-auth.session_token";

type Options = { token?: string; cookie?: string; ip?: string };
let ip = "";
let ipCount = 0;
// Rows outlive a test here, so every test has people of its own.
let lena = "";
let staff = "";
let stranger = "";
let gmail = "";

type Handler = (req: NextRequest, context: unknown) => Promise<Response>;
async function call(
  handler: Handler,
  method: string,
  path: string,
  body?: unknown,
  options: Options = {},
): Promise<Response> {
  const text = body === undefined ? undefined : JSON.stringify(body);
  const original = new NextRequest(`${V1}${path}`, {
    method,
    body: text,
    headers: {
      "x-forwarded-for": options.ip ?? ip,
      "user-agent": PHONE,
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}),
    },
  });
  const edge = await middleware(original);
  if (edge.headers.get("x-middleware-next") !== "1") return edge;
  const request = forwardedRequest(edge, original, text);
  world.headers = request.headers;
  const answer = await handler(request, {});
  // No door hands out a cookie, neither itself nor through nextCookies().
  expect(answer.headers.getSetCookie()).toEqual([]);
  expect(world.cookieSet).not.toHaveBeenCalled();
  expect(answer.headers.get("cache-control")).toBe("private, no-store");
  return answer;
}

const post = (handler: Handler, path: string, body?: unknown, o?: Options) =>
  call(handler, "POST", path, body, o);

async function refusal(answer: Response) {
  const { error } = ErrorResponse.parse(await answer.json());
  return { status: answer.status, code: error.code, fields: error.fields };
}

async function runTasks() {
  while (world.tasks.length) await world.tasks.shift()?.();
}
const lastCode = (kind: string, email: string) =>
  world.mail.findLast((m) => m.kind === kind && m.email === email)?.otp ?? "";
const userRow = (email: string) =>
  prisma.user.findUniqueOrThrow({ where: { email } });
const setUser = (email: string, data: Prisma.UserUpdateInput) =>
  prisma.user.update({ where: { email }, data });
const ownedBy = (email: string) => ({ where: { user: { email } } });

const register = (email: string, password = PASSWORD) =>
  post(signUp.POST, "/auth/sign-up", { name: "Lena Rao", email, password });
const verify = (email: string, code: string, password = PASSWORD) =>
  post(verifyEmail.POST, "/auth/verify-email", { email, code, password });
const logIn = (email: string, password = PASSWORD, o?: Options) =>
  post(signIn.POST, "/auth/sign-in", { email, password }, o);
const whoAmI = (token?: string, o: Options = {}) =>
  call(currentSession.GET, "GET", "/auth/session", undefined, { ...o, token });

/** A verified customer account and the token of its first session. */
async function customer(email: string) {
  await register(email);
  await runTasks();
  const answer = await verify(email, lastCode("verify", email));
  expect(answer.status).toBe(200);
  return SignedInResponse.parse(await answer.json()).session.token;
}

const googleKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
function googleToken(claims: Record<string, unknown>, nonce = "raw-nonce") {
  const now = Math.floor(Date.now() / 1000);
  const signed = `${b64({ alg: "RS256", kid: "k1", typ: "JWT" })}.${b64({
    iss: "https://accounts.google.com",
    aud: "web-client-id",
    iat: now,
    exp: now + 3600,
    name: "Lena Rao",
    email_verified: true,
    nonce: createHash("sha256").update(nonce).digest("hex"),
    ...claims,
  })}`;
  const signature = createSign("RSA-SHA256")
    .update(signed)
    .sign(googleKey.privateKey, "base64url");
  return `${signed}.${signature}`;
}
const withGoogle = (idToken: string, nonce = "raw-nonce") =>
  post(google.POST, "/auth/google", { idToken, nonce });

beforeEach(() => {
  world.tasks.length = 0;
  world.mail.length = 0;
  world.sso.mockResolvedValue(null);
  world.sendingStop.mockResolvedValue(null);
  resetMockRedis();
  redisEdge.clear();
  ip = `203.0.113.${++ipCount}`;
  const own = newId();
  lena = `lena-${own}@example.com`;
  staff = `staff-${own}@example.com`;
  stranger = `nobody-${own}@example.com`;
  gmail = `lena.${own}@gmail.com`;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("googleapis.com")) {
      const jwk = googleKey.publicKey.export({ format: "jwk" });
      return Response.json({
        keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }],
      });
    }
    const sha1 = createHash("sha1")
      .update(BREACHED)
      .digest("hex")
      .toUpperCase();
    return new Response(
      url.endsWith(sha1.slice(0, 5)) ? `${sha1.slice(5)}:42\n` : "",
    );
  });
});

describe("sign-up and the code", () => {
  it("answers 202 without a body for a new and for a known address", async () => {
    await customer(lena);
    for (const email of [lena, stranger]) {
      const answer = await register(email, "another-good-password-1");
      expect(answer.status).toBe(202);
      expect(await answer.text()).toBe("");
    }
    await runTasks();
    expect(world.mail.filter((m) => m.kind === "existing")).toHaveLength(1);
    expect(lastCode("verify", stranger)).toMatch(/^\d{6}$/);
  });

  it("opens a session for the right code and password, and hands over a token that works", async () => {
    const token = await customer(lena);
    const me = await whoAmI(token);
    expect(me.status).toBe(200);
    const text = await me.text();
    expect(text).not.toContain(token.split(".")[0]);
    expect(CurrentSessionResponse.parse(JSON.parse(text)).user).toMatchObject({
      email: lena,
      onboardingCompleted: false,
      learnerProfileId: null,
    });
  });

  it("verifies nobody whose password differs, and spends no code on it", async () => {
    await register(lena);
    await runTasks();
    const code = lastCode("verify", lena);
    expect(
      await refusal(await verify(lena, code, "not-the-one-1")),
    ).toMatchObject({ status: 403, code: "INVALID_CREDENTIALS" });
    expect((await userRow(lena)).emailVerified).toBe(false);
    expect((await verify(lena, code)).status).toBe(200);
  });

  it("tells a wrong code from one that no longer works", async () => {
    await register(lena);
    await runTasks();
    const wrong = lastCode("verify", lena) === "000000" ? "111111" : "000000";
    const codes = [];
    for (let i = 0; i < 6; i++) {
      codes.push((await refusal(await verify(lena, wrong))).code);
    }
    expect(codes).toEqual([...Array(5).fill("INVALID_CODE"), "CODE_EXPIRED"]);
  });

  it("stops wrong codes for one address after 20, whatever network they come from", async () => {
    await register(lena);
    await runTasks();
    const statuses = [];
    for (let i = 0; i < 21; i++) {
      // A right password mails a fresh code, so the five tries of one code never stop this.
      if (i % 4 === 0) await logIn(lena, PASSWORD, { ip: `198.18.${i}.1` });
      await runTasks();
      const wrong = lastCode("verify", lena) === "000000" ? "111111" : "000000";
      const answer = await post(
        verifyEmail.POST,
        "/auth/verify-email",
        { email: lena, code: wrong, password: PASSWORD },
        { ip: `198.19.${i}.1` },
      );
      statuses.push(answer.status);
    }
    expect(statuses).toEqual([...Array(20).fill(422), 429]);

    // Only somebody with the password learns of the limit; to others the address looks unknown.
    const guess = (email: string, password: string) =>
      post(
        verifyEmail.POST,
        "/auth/verify-email",
        { email, code: "123456", password },
        { ip: "198.20.0.1" },
      );
    for (const email of [lena, stranger]) {
      const answer = await guess(email, "not-the-one-1");
      expect(answer.headers.get("Retry-After")).toBeNull();
      expect(await refusal(answer)).toMatchObject({
        status: 403,
        code: "INVALID_CREDENTIALS",
      });
    }
    // The refusal comes before the code is judged, so the right one is not spent either.
    const code = lastCode("verify", lena);
    for (let i = 0; i < 2; i++) {
      const answer = await post(
        verifyEmail.POST,
        "/auth/verify-email",
        { email: lena, code, password: PASSWORD },
        { ip: "198.20.0.2" },
      );
      expect((await refusal(answer)).code).toBe("RATE_LIMITED");
    }
    expect((await userRow(lena)).emailVerified).toBe(false);
  });

  it.each([
    ["name", { name: "Visit evil.example" }],
    ["email", { email: "nope" }],
    ["password", { password: "short" }],
    ["password", { password: "é".repeat(37) }],
  ])("marks a bad %s", async (field, change) => {
    const answer = await post(signUp.POST, "/auth/sign-up", {
      name: "Lena Rao",
      email: lena,
      password: PASSWORD,
      ...change,
    });
    const refused = await refusal(answer);
    expect(refused).toMatchObject({ status: 422, code: "VALIDATION_FAILED" });
    expect(Object.keys(refused.fields ?? {})).toEqual([field]);
  });

  it("refuses a leaked password", async () => {
    expect(await refusal(await register(lena, BREACHED))).toMatchObject({
      status: 422,
      code: "PASSWORD_COMPROMISED",
    });
  });

  it("mails no code that was asked for before all sessions ended", async () => {
    await register(lena, "another-good-password-1");
    await runTasks();
    world.mail.length = 0;
    const resend = () =>
      post(resendCode.POST, "/auth/resend-code", { email: lena });
    const { id } = await userRow(lena);
    const revocation = await holdOpen((tx) => revokeAllUserSessions(tx, id));
    let sent: Promise<void> | undefined;
    try {
      expect((await resend()).status).toBe(202);
      sent = runTasks();
      await waitForLockWaiters(1);
    } finally {
      await revocation.release();
    }
    await sent;
    expect(world.mail).toEqual([]);
    expect((await resend()).status).toBe(202);
    await runTasks();
    expect(lastCode("verify", lena)).toMatch(/^\d{6}$/);
  });

  it("sends at most 5 codes an hour to one address, from any network", async () => {
    const resend = (from: string) =>
      post(resendCode.POST, "/auth/resend-code", { email: lena }, { ip: from });
    for (let i = 0; i < 5; i++) {
      expect((await resend(`198.51.100.${i}`)).status).toBe(202);
    }
    const refused = await resend("198.51.100.9");
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await refusal(refused)).toMatchObject({
      status: 429,
      code: "TOO_MANY_CODES",
    });
  });

  it("says when mail can't be sent", async () => {
    world.sendingStop.mockResolvedValue(new APIError("SERVICE_UNAVAILABLE"));
    const answers = [
      await post(resendCode.POST, "/auth/resend-code", { email: "a@b.co" }),
      await post(forgotPassword.POST, "/auth/forgot-password", {
        email: "a@b.co",
      }),
    ];
    for (const answer of answers) {
      expect(await refusal(answer)).toMatchObject({
        status: 503,
        code: "EMAIL_UNAVAILABLE",
      });
    }
    expect(world.tasks).toHaveLength(0);
  });
});

describe("sign-in", () => {
  it("answers a wrong password and an unknown address alike", async () => {
    await customer(lena);
    const expected = { status: 401, code: "INVALID_CREDENTIALS" };
    expect(await refusal(await logIn(lena, "wrong-one-1"))).toMatchObject(
      expected,
    );
    expect(await refusal(await logIn(stranger))).toMatchObject(expected);
  });

  it("mails a new code to an unverified account, only for the right password", async () => {
    await register(lena);
    await runTasks();
    world.mail.length = 0;
    await logIn(lena, "wrong-one-1");
    await runTasks();
    expect(world.mail).toHaveLength(0);
    expect(await refusal(await logIn(lena))).toMatchObject({
      status: 403,
      code: "EMAIL_NOT_VERIFIED",
    });
    await runTasks();
    expect(world.mail.map((m) => m.kind)).toEqual(["verify"]);
  });

  it("leaves the tries for the code to somebody who keeps signing in unverified", async () => {
    await register(lena);
    for (let i = 0; i < 11; i++) {
      expect((await refusal(await logIn(lena))).code).toBe(
        "EMAIL_NOT_VERIFIED",
      );
      // Each sign-in replaces the code after its answer, so the next one waits for that.
      await runTasks();
    }
    expect((await verify(lena, lastCode("verify", lena))).status).toBe(200);
  });

  it("stops guessing from one network after 10 wrong passwords, not the owner elsewhere", async () => {
    await customer(lena);
    for (let i = 0; i < 10; i++) await logIn(lena, "wrong-one-1");
    const refused = await logIn(lena);
    expect(refused.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(await refusal(refused)).toMatchObject({
      status: 429,
      code: "RATE_LIMITED",
    });
  });

  it("answers a password longer than any stored one as a wrong one", async () => {
    await customer(lena);
    const long = "a".repeat(80);
    for (const email of [lena, stranger]) {
      expect(await refusal(await logIn(email, long))).toMatchObject({
        status: 401,
        code: "INVALID_CREDENTIALS",
      });
    }
  });

  it("does not count right passwords", async () => {
    await customer(lena);
    for (let i = 0; i < 12; i++) {
      expect((await logIn(lena)).status).toBe(200);
    }
  });

  it("opens no session for staff, whose password was right", async () => {
    await customer(staff);
    await setUser(staff, { role: "STAFF" });
    await prisma.session.deleteMany(ownedBy(staff));
    for (const twoFactorEnabled of [false, true]) {
      await setUser(staff, { twoFactorEnabled });
      expect(await refusal(await logIn(staff))).toMatchObject({
        status: 403,
        code: "OPERATOR_ACCOUNT_WEB_ONLY",
      });
    }
    expect(await prisma.session.count(ownedBy(staff))).toBe(0);
  });

  it("refuses a suspended person and one whose organisation enforces its own sign-in", async () => {
    await customer(lena);
    await setUser(lena, { banned: true });
    expect(await refusal(await logIn(lena))).toMatchObject({
      status: 403,
      code: "ACCOUNT_SUSPENDED",
    });
    await setUser(lena, { banned: false });
    world.sso.mockImplementation(async () => {
      throw new APIError("FORBIDDEN", { code: "SSO_REQUIRED" });
    });
    expect(await refusal(await logIn(lena))).toMatchObject({
      status: 403,
      code: "SSO_REQUIRED",
    });
  });
});

describe("the token", () => {
  it("is the only thing that signs a request in: a browser's cookie does not", async () => {
    const token = await customer(lena);
    const cookie = `${COOKIE}=${token}`;
    expect(await refusal(await whoAmI(undefined, { cookie }))).toMatchObject({
      status: 401,
      code: "UNAUTHENTICATED",
    });
    expect((await whoAmI(token, { cookie: `${COOKIE}=other` })).status).toBe(
      200,
    );
  });

  it("is refused when its signature is not ours", async () => {
    const token = await customer(lena);
    const raw = token.split(".")[0];
    for (const forged of [raw, `${raw}.AAAA`, "nonsense"]) {
      expect((await refusal(await whoAmI(forged))).status).toBe(401);
    }
  });

  it("answers 503, never 401, when the session can't be read", async () => {
    const token = await customer(lena);
    const ctx = await auth.$context;
    vi.spyOn(ctx.internalAdapter, "findSession").mockRejectedValue(
      new Error("database is down"),
    );
    const answer = await whoAmI(token);
    expect(answer.headers.get("Retry-After")).toBe("2");
    expect(await refusal(answer)).toMatchObject({
      status: 503,
      code: "SESSION_LOOKUP_FAILED",
    });
    vi.mocked(ctx.internalAdapter.findSession).mockRestore();
  });

  it("stops working for a banned person and for one who became staff", async () => {
    const token = await customer(lena);
    await setUser(lena, { banned: true });
    expect((await refusal(await whoAmI(token))).code).toBe("ACCOUNT_SUSPENDED");
    await setUser(lena, {
      banned: false,
      role: "ADMIN",
    });
    expect((await refusal(await whoAmI(token))).code).toBe(
      "OPERATOR_ACCOUNT_WEB_ONLY",
    );
  });

  it("ends at sign-out, which can be repeated", async () => {
    const token = await customer(lena);
    for (let i = 0; i < 2; i++) {
      const answer = await post(signOut.POST, "/auth/sign-out", undefined, {
        token,
      });
      expect(answer.status).toBe(204);
    }
    expect((await whoAmI(token)).status).toBe(401);
    expect(await prisma.session.count(ownedBy(lena))).toBe(0);
  });
});

describe("the reset by code", () => {
  const forgot = (email: string) =>
    post(forgotPassword.POST, "/auth/forgot-password", { email });
  const reset = (
    email: string,
    code: string,
    newPassword = "a-new-password-1",
  ) =>
    post(resetPassword.POST, "/auth/reset-password", {
      email,
      code,
      newPassword,
    });

  it("sets the password, ends every session and lets the person sign in", async () => {
    const token = await customer(lena);
    expect((await forgot(lena)).status).toBe(202);
    await runTasks();
    const code = lastCode("reset-code", lena);
    expect(await refusal(await reset(lena, code, BREACHED))).toMatchObject({
      code: "PASSWORD_COMPROMISED",
    });
    expect((await reset(lena, code)).status).toBe(204);
    expect((await whoAmI(token)).status).toBe(401);
    expect((await logIn(lena)).status).toBe(401);
    expect((await logIn(lena, "a-new-password-1")).status).toBe(200);
  });

  it("answers the same for an unknown address, for staff and for a customer", async () => {
    await customer(lena);
    await customer(staff);
    await setUser(staff, { role: "STAFF" });
    world.mail.length = 0;
    const addresses = [lena, staff, stranger];
    const seen = [];
    for (const email of addresses) {
      const answers = [(await forgot(email)).status];
      expect(world.mail).toHaveLength(0);
      await runTasks();
      const sent = lastCode("reset-code", email);
      world.mail.length = 0;
      expect(sent !== "").toBe(email === lena);
      const wrong = sent === "000000" ? "111111" : "000000";
      const codes = [];
      for (let i = 0; i < 6; i++) {
        codes.push((await refusal(await reset(email, wrong))).code);
      }
      seen.push([...answers, ...codes]);
    }
    expect(seen[0]).toEqual([
      202,
      ...Array(5).fill("INVALID_CODE"),
      "CODE_EXPIRED",
    ]);
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
  });

  it("never resets a staff password, even with the stored code", async () => {
    await customer(staff);
    await setUser(staff, { role: "ADMIN" });
    const code = await auth.api.createVerificationOTP({
      body: { email: staff, type: "forget-password" },
    });
    expect((await refusal(await reset(staff, code))).code).toBe("INVALID_CODE");
  });

  it("stays off the web: its paths answer 404 over HTTP", async () => {
    for (const path of ["request-password-reset", "reset-password"]) {
      const answer = await auth.handler(
        new Request(`http://localhost:3000/api/auth/email-otp/${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://localhost:3000",
          },
          body: JSON.stringify({
            email: "a@b.co",
            otp: "123456",
            password: PASSWORD,
          }),
        }),
      );
      expect(answer.status).toBe(404);
    }
  });
});

describe("changing the password", () => {
  const change = (token: string, currentPassword = PASSWORD) =>
    post(
      changePassword.POST,
      "/auth/change-password",
      { currentPassword, newPassword: "a-new-password-1" },
      { token },
    );
  const ageSessions = () =>
    prisma.session.updateMany({
      ...ownedBy(lena),
      data: { createdAt: new Date(Date.now() - 2 * STEP_UP_WINDOW_MS) },
    });

  it("works on an old session, gives a new token and ends every other session", async () => {
    const token = await customer(lena);
    const other = SignedInResponse.parse(await (await logIn(lena)).json())
      .session.token;
    await ageSessions();
    const answer = await change(token);
    expect(answer.status).toBe(200);
    const next = SignedInResponse.parse(await answer.json()).session.token;
    expect(next).not.toBe(token);
    expect((await whoAmI(next)).status).toBe(200);
    expect((await whoAmI(token)).status).toBe(401);
    expect((await whoAmI(other)).status).toBe(401);
  });

  it("answers a wrong password with 422, keeps the session and proves nothing", async () => {
    const token = await customer(lena);
    await ageSessions();
    expect((await refusal(await change(token, "a".repeat(80)))).status).toBe(
      422,
    );
    expect(await refusal(await change(token, "wrong-one-1"))).toMatchObject({
      status: 422,
      code: "INVALID_CREDENTIALS",
    });
    expect((await whoAmI(token)).status).toBe(200);
    const [session] = await prisma.session.findMany(ownedBy(lena));
    expect(session.reauthenticatedAt).toBeNull();
  });

  it("leaves the 15-minute check on every other sensitive action", async () => {
    const token = await customer(lena);
    await ageSessions();
    await expect(
      auth.api.changePassword({
        body: { currentPassword: PASSWORD, newPassword: "a-new-password-1" },
        headers: new Headers({ cookie: `${COOKIE}=${token}` }),
      }),
    ).rejects.toMatchObject({ body: { code: "REAUTH_REQUIRED" } });
  });

  it("sends somebody without a password to the reset", async () => {
    const token = await customer(lena);
    await prisma.account.deleteMany(ownedBy(lena));
    expect(await refusal(await change(token))).toMatchObject({
      status: 409,
      code: "NO_PASSWORD",
    });
  });
});

describe("Google", () => {
  const claims = () => ({ sub: gmail, email: gmail });

  it("creates no account", async () => {
    expect(
      await refusal(await withGoogle(googleToken(claims()))),
    ).toMatchObject({
      status: 404,
      code: "NO_ACCOUNT_FOR_GOOGLE",
    });
    expect(await prisma.user.count({ where: { email: gmail } })).toBe(0);
  });

  it("records the sign-in, by a code, a password or Google", async () => {
    const recorded = async () => {
      const { lastSignInAt } = await prisma.user.findUniqueOrThrow({
        where: { email: gmail },
      });
      await prisma.user.update({
        where: { email: gmail },
        data: { lastSignInAt: null },
      });
      return lastSignInAt;
    };
    await customer(gmail);
    expect(await recorded()).toBeInstanceOf(Date);
    expect((await logIn(gmail)).status).toBe(200);
    expect(await recorded()).toBeInstanceOf(Date);
    expect((await withGoogle(googleToken(claims()))).status).toBe(200);
    expect(await recorded()).toBeInstanceOf(Date);
  });

  it("signs in an account of a mailbox Google runs, then takes each token once", async () => {
    await customer(gmail);
    const token = googleToken(claims());
    const answer = await withGoogle(token);
    expect(answer.status).toBe(200);
    SignedInResponse.parse(await answer.json());
    expect(await refusal(await withGoogle(token))).toMatchObject({
      status: 401,
      code: "INVALID_ID_TOKEN",
    });
    // The app keeps one nonce for a whole run, so a new token with it is fine.
    expect(
      (await withGoogle(googleToken({ ...claims(), jti: "2" }))).status,
    ).toBe(200);
  });

  it("is refused when all sessions end while it runs, with Google or a password, and works right after", async () => {
    await customer(gmail);
    const { id } = await prisma.user.findUniqueOrThrow({
      where: { email: gmail },
    });
    const endAll = async () => {
      await revokeAllUserSessions(prisma, id);
      return null;
    };
    for (const signInNow of [
      () => withGoogle(googleToken({ ...claims(), jti: randomUUID() })),
      () => logIn(gmail),
    ]) {
      world.sso.mockImplementationOnce(endAll);
      expect(await refusal(await signInNow())).toMatchObject({
        status: 401,
        code: "UNAUTHENTICATED",
      });
      expect(await prisma.session.count({ where: { userId: id } })).toBe(0);
      expect((await signInNow()).status).toBe(200);
    }
  });

  it("leaves no link when the sign-in fails unexpectedly after all sessions ended", async () => {
    await customer(gmail);
    const { id } = await prisma.user.findUniqueOrThrow({
      where: { email: gmail },
    });
    const links = () =>
      prisma.account.count({ where: { userId: id, providerId: "google" } });
    let written = 0;
    // Asked first before the link is written, then before the session is.
    world.sso.mockResolvedValueOnce(null).mockImplementationOnce(async () => {
      written = await links();
      await revokeAllUserSessions(prisma, id);
      throw new Error("the sign-in rules could not be read");
    });
    const answer = await withGoogle(googleToken(claims()));
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(written).toBe(1);
    expect(await links()).toBe(0);
  });

  it("keeps no ID token, at the link or a later sign-in", async () => {
    await customer(gmail);
    const google = { user: { email: gmail }, providerId: "google" };
    for (const jti of ["1", "2"]) {
      const answer = await withGoogle(googleToken({ ...claims(), jti }));
      expect(answer.status).toBe(200);
      expect(
        await prisma.account.findMany({
          where: google,
          select: { idToken: true },
        }),
      ).toEqual([{ idToken: null }]);
      await prisma.account.updateMany({
        where: google,
        data: { idToken: "left-behind" },
      });
    }
    // One an older release left behind goes in the daily clean-up.
    await cleanupAuthTokens();
    expect(
      await prisma.account.count({
        where: { ...google, idToken: { not: null } },
      }),
    ).toBe(0);
  });

  it("refuses a nonce that is not the token's, and a token signed by somebody else", async () => {
    await customer(gmail);
    const token = googleToken(claims());
    const [header, payload] = token.split(".");
    for (const answer of [
      await withGoogle(token, "another-nonce"),
      await withGoogle(`${header}.${payload}.AAAA`),
    ]) {
      expect(await refusal(answer)).toMatchObject({
        status: 401,
        code: "INVALID_ID_TOKEN",
      });
    }
  });

  it("takes no token on the web's own route, where nobody asks for its nonce", async () => {
    const answer = await auth.handler(
      new Request("http://localhost:3000/api/auth/sign-in/social", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({
          provider: "google",
          idToken: { token: googleToken(claims()) },
        }),
      }),
    );
    expect(answer.status).toBe(404);
    expect(await prisma.user.count({ where: { email: gmail } })).toBe(0);
  });

  it("answers one thing for an address Google does not run, whatever account has it", async () => {
    await customer(lena);
    await register(staff);
    for (const email of [lena, staff, stranger]) {
      expect(
        await refusal(await withGoogle(googleToken({ sub: email, email }))),
      ).toMatchObject({ status: 403, code: "PROVIDER_EMAIL_NOT_TRUSTED" });
    }
    expect(
      await prisma.account.count({
        where: {
          user: { email: { in: [lena, staff] } },
          providerId: { not: "credential" },
        },
      }),
    ).toBe(0);
  });

  it("does not link an account that never verified, nor take an unverified Google address", async () => {
    await register(gmail);
    expect(
      await refusal(await withGoogle(googleToken(claims()))),
    ).toMatchObject({
      status: 403,
      code: "ACCOUNT_NOT_LINKED",
    });
    expect(
      (
        await refusal(
          await withGoogle(
            googleToken({
              sub: "g-2",
              email: "x@gmail.com",
              email_verified: false,
            }),
          ),
        )
      ).code,
    ).toBe("PROVIDER_EMAIL_NOT_TRUSTED");
  });

  it("neither links nor signs in staff", async () => {
    await customer(gmail);
    await setUser(gmail, { role: "STAFF" });
    await prisma.session.deleteMany(ownedBy(gmail));
    expect((await refusal(await withGoogle(googleToken(claims())))).code).toBe(
      "OPERATOR_ACCOUNT_WEB_ONLY",
    );
    expect(await prisma.session.count(ownedBy(gmail))).toBe(0);
    expect(await prisma.account.count(ownedBy(gmail))).toBe(1);
  });
});

describe("a changed email", () => {
  async function change(from: string, to: string) {
    const { id } = await userRow(from);
    expect(await requestEmailChange(id, to)).toBeNull();
    await runTasks();
    expect(
      await confirmEmailChange(id, lastCode("change-code", to)),
    ).toBeNull();
  }

  it("ends the app's session; only the new address signs in", async () => {
    const token = await customer(lena);
    const next = `next-${lena}`;
    await change(lena, next);

    expect((await whoAmI(token)).status).toBe(401);
    expect((await logIn(lena)).status).toBe(401);
    expect((await logIn(next)).status).toBe(200);
  });

  it("keeps Google the way in for an account that has only Google", async () => {
    await customer(gmail);
    const { id } = await userRow(gmail);
    await prisma.account.deleteMany(ownedBy(gmail));
    await prisma.account.create({
      data: { userId: id, providerId: "google", accountId: gmail },
    });
    const next = `next-${lena}`;
    await change(gmail, next);

    const answer = await withGoogle(googleToken({ sub: gmail, email: gmail }));
    expect(answer.status).toBe(200);
    const { token } = SignedInResponse.parse(await answer.json()).session;
    const me = CurrentSessionResponse.parse(await (await whoAmI(token)).json());
    expect(me.user).toMatchObject({ id, email: next });
  });

  it("undone, takes the password away until the old address sets a new one", async () => {
    await customer(lena);
    const next = `next-${lena}`;
    await change(lena, next);
    const { session } = SignedInResponse.parse(
      await (await logIn(next)).json(),
    );

    requestEmailChangeUndo(lena);
    await runTasks();
    expect(await undoEmailChange(lastCode("change-undo", lena))).toBeNull();

    expect((await whoAmI(session.token)).status).toBe(401);
    for (const email of [lena, next]) {
      expect((await logIn(email)).status).toBe(401);
    }
    await post(forgotPassword.POST, "/auth/forgot-password", { email: lena });
    await runTasks();
    const reset = await post(resetPassword.POST, "/auth/reset-password", {
      email: lena,
      code: lastCode("reset-code", lena),
      newPassword: "a-new-password-1",
    });
    expect(reset.ok).toBe(true);
    expect((await logIn(lena, "a-new-password-1")).status).toBe(200);
  });
});

describe("signed-in devices", () => {
  it("lists them in pages, named after the app and the phone", async () => {
    const token = await customer(lena);
    const list = (query = "") =>
      call(sessions.GET, "GET", `/auth/sessions${query}`, undefined, { token });
    const answer = await list("?limit=50");
    expect(answer.status).toBe(200);
    const page = SessionsResponse.parse(await answer.json());
    expect(page.items).toMatchObject([
      { isCurrent: true, label: "Familiarise app on Google Pixel 8" },
    ]);
    expect(page.nextCursor).toBeNull();
    expect((await refusal(await list("?limit=51"))).fields).toHaveProperty(
      "limit",
    );
    expect(await refusal(await list("?cursor=7"))).toMatchObject({
      status: 400,
      code: "INVALID_ID",
    });
  });

  it("ends one, or every other, and answers the same for a stranger's", async () => {
    const mine = await customer(lena);
    const theirs = await customer(stranger);
    const phone = SignedInResponse.parse(await (await logIn(lena)).json())
      .session.token;
    const end = (sessionId: string) =>
      call(
        (req) =>
          oneSession.DELETE(req, { params: Promise.resolve({ sessionId }) }),
        "DELETE",
        `/auth/sessions/${sessionId}`,
        undefined,
        { token: mine },
      );
    const { id: theirSession } = await prisma.session.findFirstOrThrow(
      ownedBy(stranger),
    );
    expect((await end(theirSession)).status).toBe(204);
    expect((await end(newId())).status).toBe(204);
    expect((await whoAmI(theirs)).status).toBe(200);
    expect((await refusal(await end("not-an-id"))).code).toBe("INVALID_ID");

    const others = await post(
      revokeOthers.POST,
      "/auth/sessions/revoke-others",
      undefined,
      { token: mine },
    );
    expect(others.status).toBe(204);
    expect((await whoAmI(phone)).status).toBe(401);
    expect((await whoAmI(mine)).status).toBe(200);
  });
});
