import { createHash } from "node:crypto";
import type { NextRequest } from "next/server";
import { normalizeIP } from "@better-auth/core/utils/ip";
import {
  networkPrefix,
  type AccountThrottleRedis,
} from "@/lib/auth/account-throttle";
import {
  CONSUME_SCRIPT,
  STORE_TIMEOUT_MS,
  withTimeout,
} from "@/lib/auth/rate-limit";
import { MobileRefusal } from "@/lib/mobile/v1/refusal";
import { captureThrottled } from "@/lib/observability/throttled-capture";
import {
  applyRateLimit,
  getClientIp,
  mobileCodeLimiter,
  mobileMailIpLimiter,
  mobileSignInIpLimiter,
} from "@/lib/rate-limit";

type Limiter = Parameters<typeof applyRateLimit>[0];

type LimitCode = "RATE_LIMITED" | "TOO_MANY_CODES";

export function tooMany(
  code: LimitCode,
  retryAfter: number | string | null,
): MobileRefusal {
  return new MobileRefusal({
    code,
    httpStatus: 429,
    userMessage:
      code === "TOO_MANY_CODES"
        ? "Too many codes were sent to this email. Wait an hour and try again."
        : "Too many attempts. Wait a while and try again.",
    retryAfter: retryAfter === null ? null : String(retryAfter),
  });
}

/** Throws the 429 of a spent budget. `key` must hold no address in plain text. */
export async function spend(
  limiter: Limiter,
  key: string,
  code: LimitCode = "RATE_LIMITED",
): Promise<void> {
  const limited = await applyRateLimit(limiter, key);
  if (limited) throw tooMany(code, limited.headers.get("Retry-After"));
}

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

/** One host usually owns an IPv6 /64, so that is what a budget is kept on. */
const callerIp = (req: NextRequest) =>
  normalizeIP(getClientIp(req), { ipv6Subnet: 64 });

/** A backstop only: one address can be a whole mobile carrier. */
export const spendSignInIp = (req: NextRequest, door: string) =>
  spend(mobileSignInIpLimiter, `${door}:${callerIp(req)}`);

export const spendMailIp = (req: NextRequest, door: string) =>
  spend(mobileMailIpLimiter, `${door}:${callerIp(req)}`);

/** Counted for every address alike, so the refusal names no account. */
export const spendCode = (purpose: "verify" | "reset", email: string) =>
  spend(mobileCodeLimiter, `${purpose}:${digest(email)}`, "TOO_MANY_CODES");

const TRIES = 10;
const TRY_WINDOW_MS = 15 * 60 * 1000;

const triesKey = (req: NextRequest, email: string) =>
  `rl:mobile-password:${digest(`${email}|${networkPrefix(req.headers)}`)}`;

async function withRedis<T>(
  run: (redis: AccountThrottleRedis) => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    const { default: redis } = await import("@/lib/redis");
    return await withTimeout(run(redis), STORE_TIMEOUT_MS);
  } catch (error) {
    captureThrottled("mobile:password-tries", error, {
      subsystem: "mobile-api",
      op: "password-tries",
      level: "warning",
    });
    return fallback;
  }
}

/**
 * A try at the password or a code of one address, from one network: a stranger
 * elsewhere cannot use up the owner's tries. The site-wide wait of
 * `signInThrottle` applies on top. Fails open, like every limiter here.
 */
export async function spendPasswordTry(
  req: NextRequest,
  email: string,
): Promise<void> {
  const key = triesKey(req, email);
  const waitMs = await withRedis(async (redis) => {
    const count = Number(
      await redis.eval(CONSUME_SCRIPT, [key], [String(TRY_WINDOW_MS)]),
    );
    return count > TRIES ? Math.max(1000, await redis.pttl(key)) : 0;
  }, 0);
  if (waitMs > 0) throw tooMany("RATE_LIMITED", Math.ceil(waitMs / 1000));
}

const WRONG_CODES = 20;
const WRONG_CODE_WINDOW_MS = 24 * 60 * 60 * 1000;

const wrongCodeKeys = (email: string) => {
  const key = `rl:mobile-wrong-code:${digest(email)}`;
  return { count: key, lock: `${key}:lock` };
};

/**
 * Wrong codes for one address from every network. A code is only judged after
 * the sign-up password, so nobody else can use these up. Call it after the
 * password matched and before the code is judged: the answer names an account.
 */
export async function assertCodeTriesLeft(email: string): Promise<void> {
  const waitMs = await withRedis(
    (redis) => redis.pttl(wrongCodeKeys(email).lock),
    0,
  );
  if (waitMs > 0) throw tooMany("RATE_LIMITED", Math.ceil(waitMs / 1000));
}

export async function recordWrongCode(email: string): Promise<void> {
  const { count, lock } = wrongCodeKeys(email);
  await withRedis(async (redis) => {
    const wrong = Number(
      await redis.eval(CONSUME_SCRIPT, [count], [String(WRONG_CODE_WINDOW_MS)]),
    );
    if (wrong >= WRONG_CODES) {
      await redis.set(lock, "1", { px: WRONG_CODE_WINDOW_MS });
    }
  }, undefined);
}

/** The right password, or a completed reset: only wrong tries count. */
export async function clearPasswordTries(
  req: NextRequest,
  email: string,
): Promise<void> {
  await withRedis((redis) => redis.del(triesKey(req, email)), 0);
}
