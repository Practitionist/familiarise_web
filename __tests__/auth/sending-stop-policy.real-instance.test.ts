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
  claimSignInSlot,
  sendingStopPolicy,
} from "../../lib/auth/sending-stop-policy";
import { humanizeAuthError } from "../../lib/labels/auth-errors";
import type { SendingStop } from "../../lib/email/sending-stop";

const mockStop: { current: SendingStop | null } = { current: null };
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
      return { admitted: true, slot: token ? { token } : null };
    },
    releaseSignInSlot: async (_db: unknown, slot: unknown) =>
      mockReleased(slot),
  };
});

const APP = "http://localhost:3000";
const PASSWORD = "correct-horse-battery-1";
const db = {
  user: [] as Record<string, unknown>[],
  session: [] as Record<string, unknown>[],
  account: [] as Record<string, unknown>[],
  verification: [] as Record<string, unknown>[],
};
const mailed: string[] = [];

const auth = betterAuth({
  secret: "test-secret-that-is-at-least-32-characters",
  baseURL: APP,
  database: memoryAdapter(db),
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    // As lib/auth.ts does: the callback takes the request's slot for its send.
    sendResetPassword: async ({ user }, request) => {
      claimSignInSlot(request);
      mailed.push(`reset:${user.email}`);
    },
  },
  emailVerification: { sendOnSignUp: true, sendOnSignIn: true },
  plugins: [
    sendingStopPolicy,
    emailOTP({
      overrideDefaultEmailVerification: true,
      sendVerificationOnSignUp: true,
      sendVerificationOTP: async ({ email }) => {
        mailed.push(`code:${email}`);
      },
    }),
  ],
});

const call = (path: string, body: unknown) =>
  auth.handler(
    new Request(`${APP}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP },
      body: JSON.stringify(body),
    }),
  );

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

  it("takes a slot for every request, and gives back after the answer the one no send took", async () => {
    for (const email of ["known@example.test", "nobody@example.test"]) {
      mockStopReads.mockClear();
      mockReleased.mockClear();
      await call("/request-password-reset", { email });
      const [token] = mockStopReads.mock.calls[0] as [string];
      expect(token).toEqual(expect.any(String));
      // The known address's send keeps its slot; the unknown one's is returned.
      expect(mockReleased.mock.calls).toEqual(
        email.startsWith("known") ? [] : [[{ token }]],
      );
    }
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
    expect(mailed.filter((m) => !m.startsWith("code:known"))).toEqual([]);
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
