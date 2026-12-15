import { captcha } from "better-auth/plugins";
import * as Sentry from "@sentry/nextjs";
import { isTurnstileDummyKey, turnstileVerifySecret } from "@/lib/turnstile";

/**
 * The endpoints that send mail to an address the caller types in. Sign-in is
 * left out on purpose: it sends nothing until the password has matched.
 */
export const CAPTCHA_PROTECTED_PATHS = [
  "/sign-up/email",
  "/request-password-reset",
  "/email-otp/send-verification-otp",
];

/**
 * Cloudflare Turnstile on the mail-sending endpoints, or nothing when either
 * key is unset (the browser needs the site key to mint the token the server
 * checks). Production without both keys boots with one loud log line.
 * Production with a test key keeps the plugin but verifies with the
 * always-fail secret, so those endpoints refuse instead of passing every bot.
 */
export function turnstileCaptcha(keys: {
  secretKey: string | undefined;
  siteKey: string | undefined;
  allowedHostnames?: string[];
  sentryEnvironment?: string;
}) {
  const secretKey = keys.secretKey?.trim();
  const siteKey = keys.siteKey?.trim();
  const verifySecret = turnstileVerifySecret(keys);
  if (verifySecret) {
    const testKeys = [
      ...(isTurnstileDummyKey(secretKey) ? ["TURNSTILE_SECRET_KEY"] : []),
      ...(isTurnstileDummyKey(siteKey)
        ? ["NEXT_PUBLIC_TURNSTILE_SITE_KEY"]
        : []),
    ];
    if (keys.sentryEnvironment === "production" && testKeys.length > 0) {
      reportTestKeysInProduction(testKeys);
    }
    return [
      captcha({
        provider: "cloudflare-turnstile",
        secretKey: verifySecret,
        endpoints: CAPTCHA_PROTECTED_PATHS,
        allowedHostnames: keys.allowedHostnames,
      }),
    ];
  }
  if (
    process.env.NODE_ENV === "production" &&
    process.env.NEXT_PHASE !== "phase-production-build"
  ) {
    const missing = [
      ...(secretKey ? [] : ["TURNSTILE_SECRET_KEY"]),
      ...(siteKey ? [] : ["NEXT_PUBLIC_TURNSTILE_SITE_KEY"]),
    ];
    console.error(
      `[auth] Turnstile is off: ${missing.join(" and ")} unset. Sign-up, password reset, code resend and the contact form run without a captcha.`,
    );
    // A log, not an issue event: it fires on every cold start, and Sentry Logs
    // do not draw on the error quota.
    Sentry.logger.warn("AUTH_CAPTCHA_DISABLED", { missing: missing.join(",") });
  }
  return [];
}

function reportTestKeysInProduction(testKeys: string[]): void {
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  console.error(
    `[auth] Turnstile refuses: a Cloudflare test key is in ${testKeys.join(" and ")} on production. Sign-up, password reset, code resend and the contact form fail until the real keys are set.`,
  );
  Sentry.logger.warn("AUTH_CAPTCHA_TEST_KEYS_IN_PRODUCTION", {
    keys: testKeys.join(","),
  });
}
