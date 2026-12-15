import { onNetlify } from "../runtime-host";

export type PoolHost = "netlify" | "vercel" | "container" | "other";

type PoolRule = {
  /** The size when PG_POOL_MAX is unset; undefined means the host must set it. */
  fallback: number | undefined;
  min: number;
  max: number;
  idleTimeoutMillis: number;
};

// A Lambda-style instance serves one request, so a second connection only adds pooler
// clients; a multi-request host needs a few, and Vercel releases idle clients before suspend.
const RULES: Record<PoolHost, PoolRule> = {
  netlify: { fallback: 1, min: 1, max: 1, idleTimeoutMillis: 60_000 },
  vercel: { fallback: 5, min: 2, max: 10, idleTimeoutMillis: 5_000 },
  container: { fallback: 5, min: 2, max: 10, idleTimeoutMillis: 60_000 },
  other: { fallback: undefined, min: 1, max: 10, idleTimeoutMillis: 60_000 },
};
// Development, tests and another host's build keep pg's own default.
const PG_DEFAULT_MAX = 10;
const DEVELOPMENT: PoolRule = {
  fallback: PG_DEFAULT_MAX,
  min: 1,
  max: Number.MAX_SAFE_INTEGER,
  idleTimeoutMillis: 60_000,
};

function describeRange(rule: PoolRule): string {
  if (rule.max === Number.MAX_SAFE_INTEGER) return "a positive integer";
  if (rule.min === rule.max) return `exactly ${rule.min}`;
  return `an integer from ${rule.min} to ${rule.max}`;
}

/** The host this process runs on, from each platform's own marker. Every read stays literal. */
export function detectPoolHost(): PoolHost {
  if (onNetlify()) return "netlify";
  if (process.env.VERCEL === "1") return "vercel";
  if (
    process.env.K_SERVICE !== undefined ||
    process.env.FLY_APP_NAME !== undefined
  ) {
    return "container";
  }
  return "other";
}

/**
 * The pool size and idle timeout for this host. A PG_POOL_MAX outside the host's
 * range throws instead of being clamped, and an unrecognised production host with
 * no PG_POOL_MAX throws too.
 */
export function resolvePoolSize(
  host: PoolHost,
  raw: string | undefined,
  phase: { production: boolean; build: boolean },
): { max: number; idleTimeoutMillis: number } {
  const rule =
    host === "other" && !phase.production ? DEVELOPMENT : RULES[host];
  const range = describeRange(rule);
  const value = raw?.trim() ?? "";

  if (value === "") {
    const fallback =
      rule.fallback ?? (phase.build ? PG_DEFAULT_MAX : undefined);
    if (fallback === undefined) {
      throw new Error(
        `PG_POOL_MAX is required on a production host that is not Netlify, Vercel, Cloud Run or Fly. Set it to ${range}: 1 for a host that serves one request per instance, about 5 for one that serves many.`,
      );
    }
    return { max: fallback, idleTimeoutMillis: rule.idleTimeoutMillis };
  }

  const size = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!(size >= rule.min && size <= rule.max)) {
    throw new Error(
      `PG_POOL_MAX must be ${range} on this host (${host}); got "${value}". ${
        host === "netlify"
          ? "Delete the variable or set it to 1."
          : "Fix or delete the variable."
      }`,
    );
  }
  return { max: size, idleTimeoutMillis: rule.idleTimeoutMillis };
}
