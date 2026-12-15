import "server-only";
import { z } from "zod";

const SITEVERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
/** Siteverify answers in well under a second; past this the form decides without it. */
export const TURNSTILE_VERIFY_TIMEOUT_MS = 3000;

/** Cloudflare's published test keys (developers.cloudflare.com/turnstile/troubleshooting/testing/). */
const TURNSTILE_DUMMY_SITE_KEYS: ReadonlySet<string> = new Set([
  "1x00000000000000000000AA",
  "2x00000000000000000000AB",
  "1x00000000000000000000BB",
  "2x00000000000000000000BB",
  "3x00000000000000000000FF",
]);
const TURNSTILE_DUMMY_SECRET_KEYS: ReadonlySet<string> = new Set([
  "1x0000000000000000000000000000000AA",
  "2x0000000000000000000000000000000AA",
  "3x0000000000000000000000000000000AA",
]);
/** The test secret whose siteverify always answers `success: false`. */
export const TURNSTILE_ALWAYS_FAIL_SECRET =
  "2x0000000000000000000000000000000AA";

export function isTurnstileDummyKey(key: string | undefined): boolean {
  const trimmed = key?.trim() ?? "";
  return (
    TURNSTILE_DUMMY_SITE_KEYS.has(trimmed) ||
    TURNSTILE_DUMMY_SECRET_KEYS.has(trimmed)
  );
}

/**
 * The secret to verify with, or null when either key is unset (the browser
 * needs the site key to mint a token). A test key on production verifies with
 * the always-fail secret, so the check refuses instead of passing every bot.
 */
export function turnstileVerifySecret(keys: {
  secretKey: string | undefined;
  siteKey: string | undefined;
  sentryEnvironment?: string;
}): string | null {
  const secretKey = keys.secretKey?.trim();
  const siteKey = keys.siteKey?.trim();
  if (!secretKey || !siteKey) return null;
  const testKeys =
    isTurnstileDummyKey(secretKey) || isTurnstileDummyKey(siteKey);
  return keys.sentryEnvironment === "production" && testKeys
    ? TURNSTILE_ALWAYS_FAIL_SECRET
    : secretKey;
}

/**
 * The hostname a production token must have been minted on. Production is
 * read from the build-inlined Sentry environment, because Netlify's CONTEXT
 * is build-time only. Matching is exact, so per-PR preview hostnames get none.
 */
export function turnstileHostnames(env: {
  sentryEnvironment: string | undefined;
  authUrl: string | undefined;
}): string[] | undefined {
  if (env.sentryEnvironment !== "production" || !env.authUrl) return undefined;
  try {
    return [new URL(env.authUrl).hostname];
  } catch {
    return undefined;
  }
}

const siteverifySchema = z.object({
  success: z.boolean(),
  hostname: z.string().optional(),
  "error-codes": z.array(z.string()).optional(),
});

export type TurnstileVerdict =
  | { outcome: "PASS" }
  | { outcome: "MISSING" }
  | { outcome: "REJECTED"; errorCodes: string[] }
  | { outcome: "UNAVAILABLE"; error: unknown };

/**
 * Checks a widget token with Cloudflare siteverify. UNAVAILABLE means
 * Cloudflare could not answer (network, timeout, non-2xx, malformed body,
 * `internal-error`); the caller decides whether that blocks.
 */
export async function verifyTurnstileToken(
  token: string | null | undefined,
  opts: {
    secretKey: string;
    allowedHostnames?: string[];
    remoteIp?: string;
  },
): Promise<TurnstileVerdict> {
  if (!token) return { outcome: "MISSING" };
  let body: z.infer<typeof siteverifySchema>;
  try {
    const response = await fetch(SITEVERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        secret: opts.secretKey,
        response: token,
        ...(opts.remoteIp && opts.remoteIp !== "unknown_ip"
          ? { remoteip: opts.remoteIp }
          : {}),
      }),
      signal: AbortSignal.timeout(TURNSTILE_VERIFY_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Turnstile siteverify: ${response.status}`);
    }
    body = siteverifySchema.parse(await response.json());
  } catch (error) {
    return { outcome: "UNAVAILABLE", error };
  }
  const errorCodes = body["error-codes"] ?? [];
  if (!body.success) {
    if (
      errorCodes.length > 0 &&
      errorCodes.every((c) => c === "internal-error")
    ) {
      return {
        outcome: "UNAVAILABLE",
        error: new Error("Turnstile siteverify: internal-error"),
      };
    }
    return { outcome: "REJECTED", errorCodes };
  }
  if (
    opts.allowedHostnames?.length &&
    !opts.allowedHostnames.includes(body.hostname ?? "")
  ) {
    return { outcome: "REJECTED", errorCodes: ["hostname-mismatch"] };
  }
  return { outcome: "PASS" };
}
