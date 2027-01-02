/**
 * @vitest-environment node
 */

/**
 * Pins the security-critical parts of the exported BetterAuth config, so a
 * refactor or an upstream default cannot loosen them unnoticed.
 */

import { runWithRequestState } from "@better-auth/core/context";
import { describe, expect, it, vi } from "vitest";
const mockFindUser = vi.hoisted(() => vi.fn());
const mockDeletePasskey = vi.hoisted(() => vi.fn());
const mockSendReset = vi.hoisted(() => vi.fn());
const mockSendCode = vi.hoisted(() => vi.fn());
const mockSendExisting = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { findUnique: (...a: unknown[]) => mockFindUser(...a) },
    passkey: { deleteMany: (...a: unknown[]) => mockDeletePasskey(...a) },
    $queryRaw: async () => [],
  },
}));
vi.mock("../../lib/email", () => ({
  sendPasswordResetEmail: (...a: unknown[]) => mockSendReset(...a),
  sendVerificationEmail: (...a: unknown[]) => mockSendCode(...a),
  sendExistingAccountEmail: (...a: unknown[]) => mockSendExisting(...a),
}));
vi.mock("../../lib/novu/subscriber", () => ({ deleteSubscriber: vi.fn() }));
vi.mock("../../lib/api/after-safe", () => ({
  scheduleAfter: vi.fn(() => Promise.resolve()),
}));
vi.mock("@sentry/nextjs", async () => {
  const actual =
    await vi.importActual<typeof import("@sentry/nextjs")>("@sentry/nextjs");
  return {
    ...actual,
    captureMessage: vi.fn(),
    captureException: vi.fn(),
    logger: { ...actual.logger, warn: vi.fn() },
  };
});

import * as Sentry from "@sentry/nextjs";
import type { BetterAuthOptions } from "better-auth";
import { auth } from "../../lib/auth";
import { scheduleAfter } from "../../lib/api/after-safe";
import {
  CAPTCHA_PROTECTED_PATHS,
  turnstileCaptcha,
} from "../../lib/auth/captcha";
import {
  TURNSTILE_ALWAYS_FAIL_SECRET,
  turnstileHostnames,
} from "../../lib/turnstile";

const options: BetterAuthOptions = auth.options;

function plugin(id: string) {
  return options.plugins?.find((p) => p.id === id);
}

describe("lib/auth.ts config pin", () => {
  it("removes a passkey whose session has ended by the time it is saved", async () => {
    const after = options.hooks?.after;
    if (!after) throw new Error("lib/auth.ts has no after hook");
    const saved = { id: "pk1", userId: "u1" };
    await expect(
      // As the library runs it: inside the state of one request.
      runWithRequestState(new WeakMap(), async () =>
        after({
          path: "/passkey/verify-registration",
          context: { returned: saved, session: null },
        } as unknown as Parameters<typeof after>[0]),
      ),
    ).rejects.toMatchObject({ body: { code: "SESSION_EXPIRED" } });
    expect(mockDeletePasskey).toHaveBeenCalledWith({ where: saved });
  });

  it("requires a verified email before any credential session", () => {
    expect(options.emailAndPassword?.requireEmailVerification).toBe(true);
    expect(options.emailVerification?.sendOnSignUp).toBe(true);
    expect(options.emailVerification?.sendOnSignIn).toBe(true);
  });

  it("verifies with the email OTP plugin, not a link", () => {
    expect(options.emailVerification?.sendVerificationEmail).toBeUndefined();
    const otp = plugin("email-otp") as
      { options?: Record<string, unknown> } | undefined;
    expect(otp?.options).toMatchObject({
      overrideDefaultEmailVerification: true,
      otpLength: 6,
      storeOTP: "hashed",
    });
    expect(Number(otp?.options?.allowedAttempts)).toBeLessThanOrEqual(5);
    expect(Number(otp?.options?.expiresIn)).toBeLessThanOrEqual(15 * 60);
  });

  it("caps passwords at bcrypt's 72 bytes and ends every session on reset", () => {
    expect(options.emailAndPassword?.maxPasswordLength).toBe(72);
    expect(options.emailAndPassword?.revokeSessionsOnPasswordReset).toBe(true);
    expect(options.emailAndPassword?.onPasswordReset).toBeInstanceOf(Function);
    expect(options.emailAndPassword?.onExistingUserSignUp).toBeInstanceOf(
      Function,
    );
  });

  it("never links on a provider's email claim alone", () => {
    expect(options.account?.accountLinking?.trustedProviders).toBeUndefined();
    expect(options.account?.encryptOAuthTokens).toBe(true);
  });

  it("leaves every id to the uuid(7) schema default and formats reserved ids as uuids", () => {
    expect(options.advanced?.database?.generateId).toBe("uuid");
  });

  it("reads every session from the database", () => {
    expect(options.session?.cookieCache?.enabled).toBe(false);
  });

  it("stores verification identifiers hashed and sends mail in the background", () => {
    expect(options.verification?.storeIdentifier).toBe("hashed");
    expect(options.advanced?.backgroundTasks?.handler).toBeInstanceOf(Function);
    expect(options.advanced?.useSecureCookies).toBe(true);
  });

  it("hands auth mail to scheduleAfter, so the response never waits for it", async () => {
    const neverSettles = new Promise<void>(() => {});
    const ctx = await auth.$context;

    await ctx.runInBackgroundOrAwait(neverSettles);

    expect(scheduleAfter).toHaveBeenCalledWith(
      expect.any(Function),
      "auth:background",
    );
  });

  it("starts no reset, code or existing-account work until the response is sent", async () => {
    const after = vi.mocked(scheduleAfter, { deep: true });
    after.mockClear();
    mockFindUser.mockResolvedValue({ emailVerified: false });
    const otp = plugin("email-otp") as unknown as {
      options: { sendVerificationOTP: (data: object) => Promise<void> };
    };

    // As the library runs them: inside the state of one request.
    await runWithRequestState(new WeakMap(), async () => {
      await options.emailAndPassword?.sendResetPassword?.({
        user: { id: "u-1", email: "a@example.com", name: "A" } as never,
        url: `https://app.test/api/auth/reset-password/reset-token?callbackURL=${encodeURIComponent("/auth/reset-password?callbackUrl=%2Fcheckout%2Fp-1")}`,
        token: "reset-token",
      });
      await options.emailAndPassword?.onExistingUserSignUp?.({
        user: { id: "u-2", email: "c@example.com" } as never,
      });
      await otp.options.sendVerificationOTP({
        email: "b@example.com",
        otp: "123456",
        type: "email-verification",
      });
    });

    expect(mockSendReset).not.toHaveBeenCalled();
    expect(mockFindUser).not.toHaveBeenCalled();
    expect(mockSendCode).not.toHaveBeenCalled();
    expect(mockSendExisting).not.toHaveBeenCalled();
    for (const [task] of after.mock.calls) await task();
    expect(mockSendReset).toHaveBeenCalledWith(
      expect.objectContaining({
        token: "reset-token",
        userId: "u-1",
        callbackUrl: "/checkout/p-1",
      }),
    );
    expect(mockSendCode).toHaveBeenCalledWith(
      expect.objectContaining({ email: "b@example.com", otp: "123456" }),
    );
    expect(mockSendExisting).toHaveBeenCalledWith({
      email: "c@example.com",
      userId: "u-2",
    });
  });

  it.each([
    "/list-sessions",
    "/revoke-session",
    "/revoke-sessions",
    "/revoke-other-sessions",
    "/two-factor/get-totp-uri",
    "/verify-email",
    "/send-verification-email",
    "/sign-in/email-otp",
    "/email-otp/check-verification-otp",
    "/email-otp/request-password-reset",
    "/forget-password/email-otp",
    "/email-otp/reset-password",
    "/email-otp/request-email-change",
    "/email-otp/change-email",
  ])("keeps %s unmounted", (path) => {
    expect(options.disabledPaths).toContain(path);
  });

  it("registers the policy plugins", () => {
    for (const id of [
      "breached-password-check",
      "core-auth-policy",
      "account-lifecycle",
      "account-sign-in-throttle",
      "sending-stop-policy",
      "two-factor-recovery",
    ]) {
      expect(plugin(id)).toBeDefined();
    }
  });

  it("checks what a request wrote after every other plugin, before the cookies leave", () => {
    expect(options.plugins?.slice(-2).map(({ id }) => id)).toEqual([
      "sign-in-gate",
      "next-cookies",
    ]);
  });

  it("registers no social provider without credentials", () => {
    for (const config of Object.values(options.socialProviders ?? {})) {
      if (typeof config === "function") throw new Error("lazy provider config");
      expect(config?.clientId).toBeTruthy();
    }
  });

  it("puts Turnstile on the mail-sending endpoints only, and only with both keys", () => {
    expect(CAPTCHA_PROTECTED_PATHS).toEqual([
      "/sign-up/email",
      "/request-password-reset",
      "/email-otp/send-verification-otp",
    ]);
    const [captcha] = turnstileCaptcha({
      secretKey: "1x0000000000000000000000000000000AA",
      siteKey: "1x00000000000000000000AA",
    });
    expect(captcha?.options).toMatchObject({
      provider: "cloudflare-turnstile",
      endpoints: CAPTCHA_PROTECTED_PATHS,
    });
    expect(
      turnstileCaptcha({
        secretKey: "1x0000000000000000000000000000000AA",
        siteKey: undefined,
      }),
    ).toEqual([]);
    expect(
      turnstileHostnames({
        sentryEnvironment: "production",
        authUrl: "https://familiarisenow.com",
      }),
    ).toEqual(["familiarisenow.com"]);
    expect(
      turnstileHostnames({
        sentryEnvironment: "preview",
        authUrl: "https://familiarisenow.com",
      }),
    ).toBeUndefined();
  });

  it("boots a production runtime without keys with a log line, never a Sentry issue", () => {
    const nodeEnv = process.env.NODE_ENV;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    Object.defineProperty(process.env, "NODE_ENV", {
      value: "production",
      configurable: true,
      writable: true,
      enumerable: true,
    });
    try {
      expect(
        turnstileCaptcha({ secretKey: undefined, siteKey: undefined }),
      ).toEqual([]);
    } finally {
      Object.defineProperty(process.env, "NODE_ENV", {
        value: nodeEnv,
        configurable: true,
        writable: true,
        enumerable: true,
      });
      error.mockRestore();
    }
    expect(Sentry.logger.warn).toHaveBeenCalledWith("AUTH_CAPTCHA_DISABLED", {
      missing: "TURNSTILE_SECRET_KEY,NEXT_PUBLIC_TURNSTILE_SITE_KEY",
    });
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("verifies with the always-fail secret when production holds a test key", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const verifiesWith = (
      secretKey: string,
      siteKey: string,
      sentryEnvironment: string,
      expected: string,
    ) =>
      expect(
        turnstileCaptcha({ secretKey, siteKey, sentryEnvironment })[0]?.options,
      ).toMatchObject({ secretKey: expected });
    const passSecret = "1x0000000000000000000000000000000AA";
    const passSite = "1x00000000000000000000AA";
    try {
      verifiesWith(
        "real-secret",
        passSite,
        "production",
        TURNSTILE_ALWAYS_FAIL_SECRET,
      );
      verifiesWith(
        passSecret,
        "real-site",
        "production",
        TURNSTILE_ALWAYS_FAIL_SECRET,
      );
      verifiesWith(passSecret, passSite, "preview", passSecret);
      verifiesWith("real-secret", "real-site", "production", "real-secret");
    } finally {
      error.mockRestore();
    }
    expect(Sentry.logger.warn).toHaveBeenCalledWith(
      "AUTH_CAPTCHA_TEST_KEYS_IN_PRODUCTION",
      { keys: "NEXT_PUBLIC_TURNSTILE_SITE_KEY" },
    );
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });
});
