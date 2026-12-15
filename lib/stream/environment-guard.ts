/**
 * The production Stream app serves production traffic only; previews, the `dev`
 * branch deploy and laptops use the development app. Pure and import-safe: the
 * check runs when a client is first used, never at module load or build time.
 */

/** The production app's public key, as shipped in `NEXT_PUBLIC_STREAM_API_KEY` on the production context. */
export const PRODUCTION_STREAM_API_KEY = "k4n5crxtstrx";

export interface StreamClientOptions {
  /** Owner CLIs run with `--target=production` set this; nothing else may. */
  allowProductionKeyOutsideProduction?: boolean;
}

export class StreamEnvironmentError extends Error {
  constructor() {
    super(
      "The production Stream API key is configured outside a production deployment; use the development app's keys here.",
    );
    this.name = "StreamEnvironmentError";
  }
}

/**
 * Production needs the `NEXT_PUBLIC_SENTRY_ENVIRONMENT` marker that already
 * gates jobs, and no host context naming a non-production deploy. Every read is
 * a literal `process.env.X`: Netlify's `CONTEXT` exists only at build, so
 * `next.config.mjs` inlines it, and an aliased read would miss the inlining.
 */
export function isProductionDeployment(): boolean {
  const netlifyContext = process.env.CONTEXT;
  if (netlifyContext && netlifyContext !== "production") return false;
  if (process.env.VERCEL === "1" && process.env.VERCEL_ENV !== "production") {
    return false;
  }
  return process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT === "production";
}

export function assertStreamKeyAllowedHere(
  apiKey: string | undefined,
  options?: StreamClientOptions,
): void {
  if (apiKey !== PRODUCTION_STREAM_API_KEY) return;
  if (options?.allowProductionKeyOutsideProduction) return;
  if (isProductionDeployment()) return;
  throw new StreamEnvironmentError();
}
