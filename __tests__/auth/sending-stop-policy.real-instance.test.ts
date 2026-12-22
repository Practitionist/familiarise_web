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
  codeRefusedLater,
  sendingStopPolicy,
} from "../../lib/auth/sending-stop-policy";
import { humanizeAuthError } from "../../lib/labels/auth-errors";
import type { SendingStop } from "../../lib/email/sending-stop";

const mockStop: { current: SendingStop | null } = { current: null };
const mockStopReads = jest.fn();
jest.mock("../../lib/email/sending-stop", () => ({
  ...jest.requireActual("../../lib/email/sending-stop"),
  readSendingStop: async () => {
    mockStopReads();
    return mockStop.current;
  },
}));

/** `after()` as Next runs it: a task starts only once the response is ready, and may add more. */
const mockAfterTasks: (() => unknown)[] = [];
const runAfterResponse = async () => {
  while (mockAfterTasks.length > 0) await mockAfterTasks.shift()?.();
};

const APP = "http://localhost:3000";
const PASSWORD = "correct-horse-battery-1";
const db = {
  user: [] as Record<string, unknown>[],
  session: [] as Record<string, unknown>[],
  account: [] as Record<string, unknown>[],
  verification: [] as Record<string, unknown>[],
};
const mailed: string[] = [];
const codes: string[] = [];

const auth = betterAuth({
  secret: "test-secret-that-is-at-least-32-characters",
  baseURL: APP,
  database: memoryAdapter(db),
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    sendResetPassword: async ({ user }) => {
      mailed.push(`reset:${user.email}`);
    },
  },
  emailVerification: { sendOnSignUp: true, sendOnSignIn: true },
  // As lib/auth.ts: background work is not awaited, so the hooks can finish before a code is issued.
  advanced: {
    backgroundTasks: {
      handler: (promise) => {
        mockAfterTasks.push(() => promise);
      },
    },
  },
  plugins: [
    sendingStopPolicy,
    emailOTP({
      overrideDefaultEmailVerification: true,
      sendVerificationOnSignUp: true,
      storeOTP: "hashed",
      // The callback in lib/auth.ts, with the send itself recorded.
      sendVerificationOTP: async ({ email, otp }) => {
        const refused = await codeRefusedLater();
        mockAfterTasks.push(() => {
          if (refused()) return;
          mailed.push(`code:${email}`);
          codes.push(otp);
        });
      },
    }),
  ],
});

const answer = (path: string, body: unknown) =>
  auth.handler(
    new Request(`${APP}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP },
      body: JSON.stringify(body),
    }),
  );

/** One request, answered, then its after-response work run to the end. */
const call = async (path: string, body: unknown) => {
  const res = await answer(path, body);
  await runAfterResponse();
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
  mailed.length = 0;
});
afterEach(() => {
  mockStop.current = null;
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
});

describe("while sending is stopped", () => {
  it("never mails the code of an unverified sign-in it refused, though the stop ended before the send; the next one works", async () => {
    const signIn = { email: "known@example.test", password: PASSWORD };
    mockStop.current = stop("RATE_LIMIT", new Date(Date.now() + 4_000));
    const refused = await answer("/sign-in/email", signIn);
    mockStop.current = null;
    await runAfterResponse();
    expect(refused.status).toBe(503);
    expect(mailed).toEqual([]);

    codes.length = 0;
    await call("/sign-in/email", signIn);
    expect(mailed).toEqual(["code:known@example.test"]);
    const verified = await call("/email-otp/verify-email", {
      email: "known@example.test",
      otp: codes[0],
    });
    expect(verified.status).toBe(200);
    // Later cases sign in to an unverified account.
    db.user[0].emailVerified = false;
  });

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
    expect(mailed).toEqual([]);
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
    expect(mailed).toEqual(["reset:known@example.test"]);
  });
});
