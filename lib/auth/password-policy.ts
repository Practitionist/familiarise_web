import { createHash } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { z } from "zod";
import { captureThrottled } from "@/lib/observability/throttled-capture";
import { PASSWORD_MAX_BYTES, passwordTooLong } from "@/lib/auth/password-rules";

/**
 * Where a user picks a password. Admin create-user is left out on purpose:
 * staff are created with a random 32-byte password nobody sees, so checking
 * it would only make onboarding depend on the range API.
 */
export const CHECKED_PATHS = [
  "/sign-up/email",
  "/change-password",
  "/reset-password",
  "/email-otp/reset-password",
];
const TIMEOUT_MS = 2000;

const ERROR_CODES = {
  PASSWORD_COMPROMISED: {
    code: "PASSWORD_COMPROMISED",
    // The UI never shows this (lib/labels renders PASSWORD_COMPROMISED); it
    // is for API clients.
    message:
      "This password has appeared in a data breach. Choose a different password.",
  },
} as const;

/** Breach count for `password`; only a 5-hex SHA-1 prefix leaves the server. */
async function breachCount(password: string): Promise<number> {
  const sha1 = createHash("sha1").update(password).digest("hex").toUpperCase();
  const response = await fetch(
    `https://api.pwnedpasswords.com/range/${sha1.slice(0, 5)}`,
    {
      headers: { "Add-Padding": "true" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  if (!response.ok) throw new Error(`HIBP range API: ${response.status}`);
  const suffix = sha1.slice(5);
  for (const line of (await response.text()).split("\n")) {
    const [hash, count] = line.trim().split(":");
    if (hash === suffix) return Number(count) || 0;
  }
  return 0;
}

const passwordFieldsSchema = z
  .object({ newPassword: z.unknown(), password: z.unknown() })
  .partial();

/** The chosen password in a sign-up, reset or change-password body. */
export function chosenPassword(body: unknown): string | null {
  const parsed = passwordFieldsSchema.safeParse(body);
  if (!parsed.success) return null;
  const password = parsed.data.newPassword ?? parsed.data.password;
  return typeof password === "string" && password.length > 0 ? password : null;
}

/** bcrypt ignores bytes past the 72nd, so a longer password is refused outright. */
export function rejectOverlongPassword(password: string): void {
  if (passwordTooLong(password)) {
    throw new APIError("BAD_REQUEST", {
      code: "PASSWORD_TOO_LONG",
      message: `Password must be at most ${PASSWORD_MAX_BYTES} bytes.`,
    });
  }
}

/** Throws PASSWORD_COMPROMISED for a breached password; fails open on outage. */
export async function rejectBreachedPassword(password: string): Promise<void> {
  let count = 0;
  try {
    count = await breachCount(password);
  } catch (error) {
    captureThrottled("auth:hibp", error, {
      subsystem: "auth",
      op: "hibp-range",
      level: "warning",
    });
  }
  if (count > 0) {
    throw new APIError("BAD_REQUEST", { ...ERROR_CODES.PASSWORD_COMPROMISED });
  }
}

/**
 * Rejects passwords found in the Have I Been Pwned corpus on the paths above.
 * Replaces BetterAuth's `haveIBeenPwned` plugin, which fails closed: an HIBP
 * outage would block every sign-up and reset. This one fails open, because
 * the check is a hygiene layer, not authentication, and reports the outage to
 * Sentry (throttled, since one outage hits every request).
 *
 * Runs as a `before` hook, ahead of the endpoint: /reset-password consumes its
 * token before hashing, so a check inside `password.hash` would burn the link.
 * The 72-byte bcrypt cap is enforced here too, for the same reason.
 */
export const breachedPasswordCheck = {
  id: "breached-password-check",
  hooks: {
    before: [
      {
        matcher: (ctx) => CHECKED_PATHS.includes(ctx.path ?? ""),
        handler: createAuthMiddleware(async (ctx) => {
          const password = chosenPassword(ctx.body);
          if (!password) return;
          rejectOverlongPassword(password);
          await rejectBreachedPassword(password);
        }),
      },
    ],
  },
  $ERROR_CODES: ERROR_CODES,
} satisfies BetterAuthPlugin;
