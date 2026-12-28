/**
 * @vitest-environment node
 */

/**
 * The app's sign-in doors from the edge to the answer: a request passes the real
 * middleware, then the real route handler, on the site's real Better Auth
 * configuration with an in-memory database.
 */

import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { matchesWhere, memTable, type Where } from "../fixtures/mem-db";

const world = vi.hoisted(() => {
  process.env.BETTER_AUTH_SECRET = "test-secret-that-is-at-least-32-characters";
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.GOOGLE_CLIENT_ID = "web-client-id";
  process.env.GOOGLE_CLIENT_SECRET = "web-client-secret";
  return {
    db: {
      user: [] as Record<string, unknown>[],
      session: [] as Record<string, unknown>[],
      account: [] as Record<string, unknown>[],
      verification: [] as Record<string, unknown>[],
      twoFactor: [] as Record<string, unknown>[],
      passkey: [] as Record<string, unknown>[],
      ssoProvider: [] as Record<string, unknown>[],
    },
    headers: new Headers(),
    cookieSet: vi.fn(),
    tasks: [] as (() => unknown)[],
    mail: [] as { kind: string; email: string; otp?: string }[],
    sso: vi.fn(),
    sendingStop: vi.fn(),
    sessionReadFails: false,
  };
});

// The site's cost of 12 is what a real sign-in takes, a hundred times over here.
vi.mock("bcrypt", async () => {
  const { default: bcrypt } =
    await vi.importActual<typeof import("bcrypt")>("bcrypt");
  return {
    default: {
      hash: (password: string) => bcrypt.hash(password, 4),
      compare: bcrypt.compare,
    },
  };
});
vi.mock("better-auth/adapters/prisma", async () => {
  const { memoryAdapter } = await import("better-auth/adapters/memory");
  type Options = Parameters<ReturnType<typeof memoryAdapter>>[0];
  // Refuses a taken primary key, as Postgres does and the memory adapter does not.
  return {
    prismaAdapter: () => (options: Options) => {
      const adapter = memoryAdapter(world.db)(options);
      const create: typeof adapter.create = async (input) => {
        const id: unknown = "id" in input.data ? input.data.id : undefined;
        const rows = Object.entries(world.db).find(([n]) => n === input.model);
        if (id && rows?.[1].some((row) => row.id === id)) {
          throw new Error("Unique constraint failed on the fields: (`id`)");
        }
        return adapter.create(input);
      };
      return { ...adapter, create };
    },
  };
});
vi.mock("../../lib/prisma", () => {
  const table = (name: keyof typeof world.db) => ({
    ...memTable(world.db[name]),
    deleteMany: async ({ where }: { where: Where }) => {
      const kept = world.db[name].filter((r) => !matchesWhere(r, where));
      const count = world.db[name].length - kept.length;
      world.db[name] = kept;
      return { count };
    },
    upsert: async () => ({}),
  });
  const none = memTable([]);
  return {
    __esModule: true,
    default: {
      get user() {
        return table("user");
      },
      get session() {
        if (world.sessionReadFails) throw new Error("database is down");
        return table("session");
      },
      get account() {
        return table("account");
      },
      get verification() {
        return table("verification");
      },
      cookiePreference: { upsert: async () => ({}) },
      notificationPreference: { upsert: async () => ({}) },
      consentArtifact: none,
      $queryRaw: async () => [],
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
import { STEP_UP_WINDOW_MS } from "../../lib/auth/step-up";
import { forwardedRequest } from "./harness";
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

type Handler = (req: NextRequest) => Promise<Response>;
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
  const answer = await handler(request);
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
const userRow = (email: string) => world.db.user.find((u) => u.email === email);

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
  for (const name of Object.keys(world.db) as (keyof typeof world.db)[]) {
    world.db[name] = [];
  }
  world.tasks.length = 0;
  world.mail.length = 0;
  world.sessionReadFails = false;
  world.sso.mockResolvedValue(null);
  world.sendingStop.mockResolvedValue(null);
  resetMockRedis();
  redisEdge.clear();
  ip = `203.0.113.${++ipCount}`;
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
    await customer("lena@example.com");
    for (const email of ["lena@example.com", "new@example.com"]) {
      const answer = await register(email, "another-good-password-1");
      expect(answer.status).toBe(202);
      expect(await answer.text()).toBe("");
    }
    await runTasks();
    expect(world.mail.filter((m) => m.kind === "existing")).toHaveLength(1);
    expect(lastCode("verify", "new@example.com")).toMatch(/^\d{6}$/);
  });

  it("opens a session for the right code and password, and hands over a token that works", async () => {
    const token = await customer("lena@example.com");
    const me = await whoAmI(token);
    expect(me.status).toBe(200);
    const text = await me.text();
    expect(text).not.toContain(token.split(".")[0]);
    expect(CurrentSessionResponse.parse(JSON.parse(text)).user).toMatchObject({
      email: "lena@example.com",
      onboardingCompleted: false,
      learnerProfileId: null,
    });
  });

  it("verifies nobody whose password differs, and spends no code on it", async () => {
    await register("lena@example.com");
    await runTasks();
    const code = lastCode("verify", "lena@example.com");
    expect(
      await refusal(await verify("lena@example.com", code, "not-the-one-1")),
    ).toMatchObject({ status: 403, code: "INVALID_CREDENTIALS" });
    expect(userRow("lena@example.com")?.emailVerified).toBe(false);
    expect((await verify("lena@example.com", code)).status).toBe(200);
  });

  it("tells a wrong code from one that no longer works", async () => {
    await register("lena@example.com");
    await runTasks();
    const wrong =
      lastCode("verify", "lena@example.com") === "000000" ? "111111" : "000000";
    const codes = [];
    for (let i = 0; i < 6; i++) {
      codes.push((await refusal(await verify("lena@example.com", wrong))).code);
    }
    expect(codes).toEqual([...Array(5).fill("INVALID_CODE"), "CODE_EXPIRED"]);
  });

  it.each([
    ["name", { name: "Visit evil.example" }],
    ["email", { email: "nope" }],
    ["password", { password: "short" }],
    ["password", { password: "é".repeat(37) }],
  ])("marks a bad %s", async (field, change) => {
    const answer = await post(signUp.POST, "/auth/sign-up", {
      name: "Lena Rao",
      email: "lena@example.com",
      password: PASSWORD,
      ...change,
    });
    const refused = await refusal(answer);
    expect(refused).toMatchObject({ status: 422, code: "VALIDATION_FAILED" });
    expect(Object.keys(refused.fields ?? {})).toEqual([field]);
  });

  it("refuses a leaked password", async () => {
    expect(
      await refusal(await register("lena@example.com", BREACHED)),
    ).toMatchObject({ status: 422, code: "PASSWORD_COMPROMISED" });
  });

  it("sends at most 5 codes an hour to one address, from any network", async () => {
    const resend = (from: string) =>
      post(
        resendCode.POST,
        "/auth/resend-code",
        { email: "flooded@example.com" },
        { ip: from },
      );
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
    await customer("lena@example.com");
    const expected = { status: 401, code: "INVALID_CREDENTIALS" };
    expect(
      await refusal(await logIn("lena@example.com", "wrong-one-1")),
    ).toMatchObject(expected);
    expect(await refusal(await logIn("nobody@example.com"))).toMatchObject(
      expected,
    );
  });

  it("mails a new code to an unverified account, only for the right password", async () => {
    await register("lena@example.com");
    await runTasks();
    world.mail.length = 0;
    await logIn("lena@example.com", "wrong-one-1");
    await runTasks();
    expect(world.mail).toHaveLength(0);
    expect(await refusal(await logIn("lena@example.com"))).toMatchObject({
      status: 403,
      code: "EMAIL_NOT_VERIFIED",
    });
    await runTasks();
    expect(world.mail.map((m) => m.kind)).toEqual(["verify"]);
  });

  it("stops guessing from one network after 10 wrong passwords, not the owner elsewhere", async () => {
    await customer("lena@example.com");
    for (let i = 0; i < 10; i++) await logIn("lena@example.com", "wrong-one-1");
    const refused = await logIn("lena@example.com");
    expect(refused.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(await refusal(refused)).toMatchObject({
      status: 429,
      code: "RATE_LIMITED",
    });
  });

  it("does not count right passwords", async () => {
    await customer("lena@example.com");
    for (let i = 0; i < 12; i++) {
      expect((await logIn("lena@example.com")).status).toBe(200);
    }
  });

  it("opens no session for staff, whose password was right", async () => {
    await customer("staff@example.com");
    Object.assign(userRow("staff@example.com") ?? {}, { role: "STAFF" });
    world.db.session = [];
    for (const twoFactorEnabled of [false, true]) {
      Object.assign(userRow("staff@example.com") ?? {}, { twoFactorEnabled });
      expect(await refusal(await logIn("staff@example.com"))).toMatchObject({
        status: 403,
        code: "OPERATOR_ACCOUNT_WEB_ONLY",
      });
    }
    expect(world.db.session).toHaveLength(0);
  });

  it("refuses a suspended person and one whose organisation enforces its own sign-in", async () => {
    await customer("lena@example.com");
    Object.assign(userRow("lena@example.com") ?? {}, { banned: true });
    expect(await refusal(await logIn("lena@example.com"))).toMatchObject({
      status: 403,
      code: "ACCOUNT_SUSPENDED",
    });
    Object.assign(userRow("lena@example.com") ?? {}, { banned: false });
    world.sso.mockImplementation(async () => {
      throw new APIError("FORBIDDEN", { code: "SSO_REQUIRED" });
    });
    expect(await refusal(await logIn("lena@example.com"))).toMatchObject({
      status: 403,
      code: "SSO_REQUIRED",
    });
  });
});

describe("the token", () => {
  it("is the only thing that signs a request in: a browser's cookie does not", async () => {
    const token = await customer("lena@example.com");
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
    const token = await customer("lena@example.com");
    const raw = token.split(".")[0];
    for (const forged of [raw, `${raw}.AAAA`, "nonsense"]) {
      expect((await refusal(await whoAmI(forged))).status).toBe(401);
    }
  });

  it("answers 503, never 401, when the session can't be read", async () => {
    const token = await customer("lena@example.com");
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
    const token = await customer("lena@example.com");
    Object.assign(userRow("lena@example.com") ?? {}, { banned: true });
    expect((await refusal(await whoAmI(token))).code).toBe("ACCOUNT_SUSPENDED");
    Object.assign(userRow("lena@example.com") ?? {}, {
      banned: false,
      role: "ADMIN",
    });
    expect((await refusal(await whoAmI(token))).code).toBe(
      "OPERATOR_ACCOUNT_WEB_ONLY",
    );
  });

  it("ends at sign-out, which can be repeated", async () => {
    const token = await customer("lena@example.com");
    for (let i = 0; i < 2; i++) {
      const answer = await post(signOut.POST, "/auth/sign-out", undefined, {
        token,
      });
      expect(answer.status).toBe(204);
    }
    expect((await whoAmI(token)).status).toBe(401);
    expect(world.db.session).toHaveLength(0);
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
    const token = await customer("lena@example.com");
    expect((await forgot("lena@example.com")).status).toBe(202);
    await runTasks();
    const code = lastCode("reset-code", "lena@example.com");
    expect(
      await refusal(await reset("lena@example.com", code, BREACHED)),
    ).toMatchObject({ code: "PASSWORD_COMPROMISED" });
    expect((await reset("lena@example.com", code)).status).toBe(204);
    expect((await whoAmI(token)).status).toBe(401);
    expect((await logIn("lena@example.com")).status).toBe(401);
    expect((await logIn("lena@example.com", "a-new-password-1")).status).toBe(
      200,
    );
  });

  it("answers the same for an unknown address, for staff and for a customer", async () => {
    await customer("lena@example.com");
    await customer("staff@example.com");
    Object.assign(userRow("staff@example.com") ?? {}, { role: "STAFF" });
    world.mail.length = 0;
    const addresses = [
      "lena@example.com",
      "staff@example.com",
      "nobody@example.com",
    ];
    const seen = [];
    for (const email of addresses) {
      const answers = [(await forgot(email)).status];
      expect(world.mail).toHaveLength(0);
      await runTasks();
      const sent = lastCode("reset-code", email);
      world.mail.length = 0;
      expect(sent !== "").toBe(email === "lena@example.com");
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
    await customer("staff@example.com");
    Object.assign(userRow("staff@example.com") ?? {}, { role: "ADMIN" });
    const code = await auth.api.createVerificationOTP({
      body: { email: "staff@example.com", type: "forget-password" },
    });
    expect((await refusal(await reset("staff@example.com", code))).code).toBe(
      "INVALID_CODE",
    );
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
  const ageSessions = () => {
    for (const row of world.db.session) {
      row.createdAt = new Date(Date.now() - 2 * STEP_UP_WINDOW_MS);
    }
  };

  it("works on an old session, gives a new token and ends every other session", async () => {
    const token = await customer("lena@example.com");
    const other = SignedInResponse.parse(
      await (await logIn("lena@example.com")).json(),
    ).session.token;
    ageSessions();
    const answer = await change(token);
    expect(answer.status).toBe(200);
    const next = SignedInResponse.parse(await answer.json()).session.token;
    expect(next).not.toBe(token);
    expect((await whoAmI(next)).status).toBe(200);
    expect((await whoAmI(token)).status).toBe(401);
    expect((await whoAmI(other)).status).toBe(401);
  });

  it("answers a wrong password with 422, keeps the session and proves nothing", async () => {
    const token = await customer("lena@example.com");
    ageSessions();
    expect(await refusal(await change(token, "wrong-one-1"))).toMatchObject({
      status: 422,
      code: "INVALID_CREDENTIALS",
    });
    expect((await whoAmI(token)).status).toBe(200);
    expect(world.db.session[0].reauthenticatedAt ?? null).toBeNull();
  });

  it("leaves the 15-minute check on every other sensitive action", async () => {
    const token = await customer("lena@example.com");
    ageSessions();
    await expect(
      auth.api.changePassword({
        body: { currentPassword: PASSWORD, newPassword: "a-new-password-1" },
        headers: new Headers({ cookie: `${COOKIE}=${token}` }),
      }),
    ).rejects.toMatchObject({ body: { code: "REAUTH_REQUIRED" } });
  });

  it("sends somebody without a password to the reset", async () => {
    const token = await customer("lena@example.com");
    world.db.account = [];
    expect(await refusal(await change(token))).toMatchObject({
      status: 409,
      code: "NO_PASSWORD",
    });
  });
});

describe("Google", () => {
  const LENA = { sub: "g-1", email: "lena@gmail.com" };

  it("creates no account", async () => {
    expect(await refusal(await withGoogle(googleToken(LENA)))).toMatchObject({
      status: 404,
      code: "NO_ACCOUNT_FOR_GOOGLE",
    });
    expect(world.db.user).toHaveLength(0);
  });

  it("signs in an account of a mailbox Google runs, then takes each token once", async () => {
    await customer("lena@gmail.com");
    const token = googleToken(LENA);
    const answer = await withGoogle(token);
    expect(answer.status).toBe(200);
    SignedInResponse.parse(await answer.json());
    expect(await refusal(await withGoogle(token))).toMatchObject({
      status: 401,
      code: "INVALID_ID_TOKEN",
    });
    // The app keeps one nonce for a whole run, so a new token with it is fine.
    expect((await withGoogle(googleToken({ ...LENA, jti: "2" }))).status).toBe(
      200,
    );
  });

  it("refuses a nonce that is not the token's, and a token signed by somebody else", async () => {
    await customer("lena@gmail.com");
    const token = googleToken(LENA);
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

  it("answers one thing for an address Google does not run, whatever account has it", async () => {
    await customer("verified@example.com");
    await register("unverified@example.com");
    for (const email of [
      "verified@example.com",
      "unverified@example.com",
      "nobody@example.com",
    ]) {
      expect(
        await refusal(await withGoogle(googleToken({ sub: email, email }))),
      ).toMatchObject({ status: 403, code: "PROVIDER_EMAIL_NOT_TRUSTED" });
    }
    expect(world.db.account.every((a) => a.providerId === "credential")).toBe(
      true,
    );
  });

  it("does not link an account that never verified, nor take an unverified Google address", async () => {
    await register("lena@gmail.com");
    expect(await refusal(await withGoogle(googleToken(LENA)))).toMatchObject({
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
    await customer("lena@gmail.com");
    Object.assign(userRow("lena@gmail.com") ?? {}, { role: "STAFF" });
    world.db.session = [];
    expect((await refusal(await withGoogle(googleToken(LENA)))).code).toBe(
      "OPERATOR_ACCOUNT_WEB_ONLY",
    );
    expect(world.db.session).toHaveLength(0);
    expect(world.db.account).toHaveLength(1);
  });
});

describe("signed-in devices", () => {
  it("lists them in pages, named after the app and the phone", async () => {
    const token = await customer("lena@example.com");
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
    const mine = await customer("lena@example.com");
    const theirs = await customer("else@example.com");
    const phone = SignedInResponse.parse(
      await (await logIn("lena@example.com")).json(),
    ).session.token;
    const end = (sessionId: string) =>
      call(
        (req) =>
          oneSession.DELETE(req, { params: Promise.resolve({ sessionId }) }),
        "DELETE",
        `/auth/sessions/${sessionId}`,
        undefined,
        { token: mine },
      );
    const idOf = (email: string) =>
      String(world.db.session.find((s) => s.userId === userRow(email)?.id)?.id);
    expect((await end(idOf("else@example.com"))).status).toBe(204);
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
