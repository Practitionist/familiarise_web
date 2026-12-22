/**
 * @jest-environment node
 */

/**
 * Credential mail while sending is stopped, on a real BetterAuth instance
 * (memory adapter): sign-up, a new code, a reset link and an unverified
 * sign-in answer with one honest refusal, the same for every address, and
 * the auth screens turn it into the person's own words and local time.
 */

import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { emailOTP } from "better-auth/plugins";
import {
  returnSignInSlot,
  scheduleCredentialMail,
  sendingStopPolicy,
} from "../../lib/auth/sending-stop-policy";
import { humanizeAuthError } from "../../lib/labels/auth-errors";
import type { SendingStop } from "../../lib/email/sending-stop";

const mockStop: { current: SendingStop | null } = { current: null };
/** With no slot left the admission refuses though no stop is written. */
const mockRoom = { left: true, unreadable: false };
/** The admission statement: each call is the one database round trip a request awaits. */
const mockStopReads = jest.fn();
const mockReleased = jest.fn();
jest.mock("../../lib/email/sign-in-slot", () => {
  const { credentialMailBlocked } = jest.requireActual(
    "../../lib/email/sending-stop",
  );
  return {
    admitSignInMail: async (_db: unknown, token: string | null) => {
      mockStopReads(token);
      const stop = mockStop.current;
      if (stop && credentialMailBlocked(stop, new Date())) {
        return {
          admitted: false,
          notice: { reason: stop.reason, until: stop.until.toISOString() },
        };
      }
      if (mockRoom.unreadable) throw new Error("database unreachable");
      if (!mockRoom.left) {
        return {
          admitted: false,
          notice: {
            reason: "DAILY_QUOTA",
            until: new Date(Date.now() + 3_600_000).toISOString(),
          },
        };
      }
      return { admitted: true, slot: token ? { token } : null };
    },
    releaseSignInSlot: async (_db: unknown, slot: unknown) =>
      mockReleased(slot),
  };
});

/** `after()` as Next runs it: a task starts only once the response is ready, and a task may add more. */
const mockAfterTasks: (() => unknown)[] = [];
jest.mock("../../lib/api/after-safe", () => ({
  scheduleAfter: (task: () => unknown) => {
    mockAfterTasks.push(task);
    return Promise.resolve();
  },
}));

const APP = "http://localhost:3000";
const PASSWORD = "correct-horse-battery-1";
const db = {
  user: [] as Record<string, unknown>[],
  session: [] as Record<string, unknown>[],
  account: [] as Record<string, unknown>[],
  verification: [] as Record<string, unknown>[],
};
/** Each mail with the token of the sign-in slot its send held. */
const sent: { mail: string; slot: string | null; otp?: string }[] = [];
const mails = () => sent.map(({ mail }) => mail);

const auth = betterAuth({
  secret: "test-secret-that-is-at-least-32-characters",
  baseURL: APP,
  database: memoryAdapter(db),
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    // The callbacks are lib/auth.ts's, with the send itself recorded.
    onExistingUserSignUp: async () => {
      await returnSignInSlot();
    },
    sendResetPassword: ({ user }) =>
      scheduleCredentialMail(async (slot) => {
        sent.push({ mail: `reset:${user.email}`, slot: slot?.token ?? null });
      }, "test:reset"),
  },
  emailVerification: { sendOnSignUp: true, sendOnSignIn: true },
  advanced: {
    // As lib/auth.ts: background work is not awaited, so a code is issued while the after hooks run.
    backgroundTasks: {
      handler: (promise) => {
        mockAfterTasks.push(() => promise);
      },
    },
  },
  databaseHooks: {
    verification: {
      create: {
        // A database round trip: longer than the hooks take, so the code's callback starts after them.
        before: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        },
      },
    },
  },
  plugins: [
    sendingStopPolicy,
    emailOTP({
      overrideDefaultEmailVerification: true,
      sendVerificationOnSignUp: true,
      storeOTP: "hashed",
      sendVerificationOTP: ({ email, otp }) =>
        scheduleCredentialMail(async (slot) => {
          sent.push({ mail: `code:${email}`, slot: slot?.token ?? null, otp });
        }, "test:code"),
    }),
  ],
});

/** One request, answered, then its after-response work run to the end. */
const call = async (path: string, body: unknown) => {
  const res = await auth.handler(
    new Request(`${APP}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP },
      body: JSON.stringify(body),
    }),
  );
  while (mockAfterTasks.length > 0) await mockAfterTasks.shift()?.();
  return res;
};

const UNTIL = new Date(Date.now() + 6 * 3_600_000);
const stop = (reason: SendingStop["reason"], until = UNTIL): SendingStop => ({
  reason,
  until,
  refusal: "daily_quota_exceeded: reached",
  refusedAt: new Date(until.getTime() - 3_600_000),
});

beforeAll(async () => {
  // An existing, unverified account: its sign-in answers that a code was sent.
  await call("/sign-up/email", {
    email: "known@example.test",
    password: PASSWORD,
    name: "Known",
  });
});
beforeEach(() => {
  sent.length = 0;
});
afterEach(() => {
  mockStop.current = null;
  mockRoom.left = true;
  mockRoom.unreadable = false;
});

describe("with sending open", () => {
  // Timing parity by work, not wall time: the answer waits on the same one stop read whatever the address;
  // the send itself starts after the response (`config-pin.test`: auth mail goes to scheduleAfter).
  it("answers a reset request for a known and an unknown address alike, after the same one stop read", async () => {
    const answers = [];
    for (const email of ["known@example.test", "nobody@example.test"]) {
      mockStopReads.mockClear();
      const res = await call("/request-password-reset", { email });
      answers.push({
        status: res.status,
        body: await res.json(),
        reads: mockStopReads.mock.calls.length,
      });
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[0]).toMatchObject({ status: 200, reads: 1 });
  });

  // Every path, through the callback Better Auth really makes: sign-up and an unverified sign-in
  // hand it a clone of the request, and issue the code in the background, after the hooks ran.
  it.each<[string, string, Record<string, unknown>, string | null]>([
    [
      "a sign-up",
      "/sign-up/email",
      { email: "fresh@example.test", password: PASSWORD, name: "Fresh" },
      "code:fresh@example.test",
    ],
    [
      "a sign-up for an address that has an account",
      "/sign-up/email",
      { email: "known@example.test", password: PASSWORD, name: "Known" },
      null,
    ],
    [
      "a sign-up the endpoint refuses",
      "/sign-up/email",
      { email: "short@example.test", password: "short", name: "Short" },
      null,
    ],
    [
      "a new code",
      "/email-otp/send-verification-otp",
      { email: "known@example.test", type: "email-verification" },
      "code:known@example.test",
    ],
    [
      "a new code for an unknown address",
      "/email-otp/send-verification-otp",
      { email: "nobody@example.test", type: "email-verification" },
      null,
    ],
    [
      "a reset link",
      "/request-password-reset",
      { email: "known@example.test" },
      "reset:known@example.test",
    ],
    [
      "a reset link for an unknown address",
      "/request-password-reset",
      { email: "nobody@example.test" },
      null,
    ],
    [
      "an unverified sign-in",
      "/sign-in/email",
      { email: "known@example.test", password: PASSWORD },
      "code:known@example.test",
    ],
  ])(
    "takes one slot for %s, sends its mail on it, and gives it back once",
    async (_name, path, body, mail) => {
      mockStopReads.mockClear();
      mockReleased.mockClear();

      await call(path, body);

      expect(mockStopReads).toHaveBeenCalledTimes(1);
      const [token] = mockStopReads.mock.calls[0] as [string];
      expect(token).toEqual(expect.any(String));
      expect(sent.map(({ mail: to, slot }) => [to, slot])).toEqual(
        mail ? [[mail, token]] : [],
      );
      expect(mockReleased.mock.calls).toEqual([[{ token }]]);
    },
  );

  it("takes a slot for a server call that has no request, such as an operator's setup link", async () => {
    mockStopReads.mockClear();
    await auth.api.requestPasswordReset({
      body: { email: "known@example.test" },
    });
    while (mockAfterTasks.length > 0) await mockAfterTasks.shift()?.();

    const [token] = mockStopReads.mock.calls[0] as [string];
    expect(token).toEqual(expect.any(String));
    expect(sent).toEqual([{ mail: "reset:known@example.test", slot: token }]);
  });
});

describe("with no sign-in slot left and no stop", () => {
  it("never mails the code of an unverified sign-in it refused, and a later request issues one that works", async () => {
    mockRoom.left = false;
    const refused = await call("/sign-in/email", {
      email: "known@example.test",
      password: PASSWORD,
    });
    expect(refused.status).toBe(503);
    expect((await refused.json()).code).toBe("EMAIL_SENDING_STOPPED");
    expect(sent).toEqual([]);

    mockRoom.left = true;
    await call("/sign-in/email", {
      email: "known@example.test",
      password: PASSWORD,
    });
    const otp = sent[0]?.otp;
    const verified = await call("/email-otp/verify-email", {
      email: "known@example.test",
      otp,
    });
    expect(verified.status).toBe(200);
    // Later cases sign in to an unverified account.
    db.user[0].emailVerified = false;
  });

  it("mails nothing for an unverified sign-in whose admission failed", async () => {
    mockRoom.unreadable = true;
    const failed = await call("/sign-in/email", {
      email: "known@example.test",
      password: PASSWORD,
    });
    expect(failed.status).toBe(500);
    expect(sent).toEqual([]);
  });
});

describe("while sending is stopped", () => {
  it("refuses sign-up, a new code, a reset link and an unverified sign-in the same way for every address", async () => {
    mockStop.current = stop("DAILY_QUOTA");
    const requests: Array<[string, Record<string, unknown>]> = [
      [
        "/sign-up/email",
        { email: "new@example.test", password: PASSWORD, name: "New" },
      ],
      ["/request-password-reset", { email: "known@example.test" }],
      ["/request-password-reset", { email: "nobody@example.test" }],
      [
        "/email-otp/send-verification-otp",
        { email: "known@example.test", type: "email-verification" },
      ],
      [
        "/email-otp/send-verification-otp",
        { email: "nobody@example.test", type: "email-verification" },
      ],
      ["/sign-in/email", { email: "known@example.test", password: PASSWORD }],
    ];

    const answers = [];
    for (const [path, body] of requests) {
      const res = await call(path, body);
      answers.push({ status: res.status, body: await res.json() });
    }

    const refusal = {
      status: 503,
      body: expect.objectContaining({
        code: "EMAIL_SENDING_STOPPED",
        sendingStop: { reason: "DAILY_QUOTA", until: UNTIL.toISOString() },
      }),
    };
    expect(answers).toEqual(requests.map(() => refusal));
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(db.user.map((u) => u.email)).not.toContain("new@example.test");
    expect(sent).toEqual([]);
  });

  it("shows the person the daily stop's time in their own locale, and 'later' for a monthly stop", async () => {
    mockStop.current = stop("DAILY_QUOTA");
    const res = await call("/request-password-reset", {
      email: "nobody@example.test",
    });
    const error = { ...(await res.json()), status: res.status };

    const local = new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(UNTIL);
    expect(humanizeAuthError("forgot", error).description).toBe(
      `We can't send email right now. Please try again after ${local}.`,
    );
    expect(
      humanizeAuthError("verify", {
        ...error,
        sendingStop: { reason: "MONTHLY_QUOTA", until: UNTIL.toISOString() },
      }).description,
    ).toBe("We can't send email right now. Please try again later.");
  });

  it("refuses a rate-limit pause the code could not wait out, and lets a 2 s one through", async () => {
    const reset = () =>
      call("/request-password-reset", { email: "known@example.test" });
    mockStop.current = stop("RATE_LIMIT", new Date(Date.now() + 30_000));
    const refused = await reset();
    mockStop.current = stop("RATE_LIMIT", new Date(Date.now() + 2_000));
    const admitted = await reset();

    expect([refused.status, admitted.status]).toEqual([503, 200]);
    expect(mails()).toEqual(["reset:known@example.test"]);
  });
});
