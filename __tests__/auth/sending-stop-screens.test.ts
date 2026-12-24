// @vitest-environment node
/**
 * What the auth screens say while sending is stopped, from end to end: a real
 * BetterAuth instance answers, the app's own auth client parses the answer
 * (it turns ISO strings into dates), and the error catalogue words it.
 */
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { emailOTP } from "better-auth/plugins";
import { afterEach, beforeAll, expect, it, vi } from "vitest";

import { authClient } from "@/lib/auth-client";
import { sendingStopPolicy } from "@/lib/auth/sending-stop-policy";
import type { SendingStop } from "@/lib/email/sending-stop";
import { humanizeAuthError, type AuthFlow } from "@/lib/labels/auth-errors";

const stop = vi.hoisted((): { current: unknown } => ({ current: null }));
vi.mock("@/lib/email/sending-stop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email/sending-stop")>()),
  readSendingStop: async () => stop.current,
}));

const APP = "http://localhost:3000";
const KNOWN = {
  email: "known@example.test",
  password: "correct-horse-battery-1",
};

const auth = betterAuth({
  secret: "test-secret-that-is-at-least-32-characters",
  baseURL: APP,
  database: memoryAdapter({
    user: [],
    session: [],
    account: [],
    verification: [],
  }),
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    sendResetPassword: async () => {},
  },
  emailVerification: { sendOnSignUp: true, sendOnSignIn: true },
  plugins: [
    sendingStopPolicy,
    emailOTP({
      overrideDefaultEmailVerification: true,
      sendVerificationOTP: async () => {},
    }),
  ],
});

const fetchOptions = {
  baseURL: `${APP}/api/auth`,
  customFetchImpl: (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", APP);
    return auth.handler(new Request(url, { ...init, headers }));
  },
};

/** The request each screen makes. */
const SCREENS: [AuthFlow, () => Promise<{ error: unknown }>][] = [
  [
    "forgot",
    () =>
      authClient.requestPasswordReset({
        email: "nobody@example.test",
        fetchOptions,
      }),
  ],
  [
    "signup",
    () =>
      authClient.signUp.email({
        ...KNOWN,
        email: "new@example.test",
        name: "New",
        fetchOptions,
      }),
  ],
  ["signin", () => authClient.signIn.email({ ...KNOWN, fetchOptions })],
  [
    "verify",
    () =>
      authClient.emailOtp.sendVerificationOtp({
        email: KNOWN.email,
        type: "email-verification",
        fetchOptions,
      }),
  ],
];

const UNTIL = new Date(Date.now() + 6 * 3_600_000);

beforeAll(async () => {
  await authClient.signUp.email({ ...KNOWN, name: "Known", fetchOptions });
});
afterEach(() => {
  stop.current = null;
});

it.each(SCREENS)(
  "the %s screen names the daily stop's time in the reader's locale, and says later for the other stops",
  async (flow, request) => {
    const shownFor = async (reason: SendingStop["reason"]) => {
      stop.current = {
        reason,
        until: UNTIL,
        refusal: "daily_quota_exceeded: reached",
        refusedAt: new Date(),
      } satisfies SendingStop;
      const { title, description } = humanizeAuthError(
        flow,
        (await request()).error,
      );
      return `${title}. ${description}`;
    };
    const local = new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(UNTIL);
    const refused =
      "We can't send email right now. We can't send email right now. Please try again";

    expect({
      daily: await shownFor("DAILY_QUOTA"),
      monthly: await shownFor("MONTHLY_QUOTA"),
      rateLimit: await shownFor("RATE_LIMIT"),
    }).toEqual({
      daily: `${refused} after ${local}.`,
      monthly: `${refused} later.`,
      rateLimit: `${refused} later.`,
    });
  },
);
