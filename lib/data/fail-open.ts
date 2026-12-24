/**
 * Transient database failures on public reads: what counts as one, how it is reported, and the
 * build-time retry. A cacheable page never degrades: an empty row in a 200 is stored and replayed to
 * every visitor for the whole window, so its reads throw and the last good copy keeps serving. Only a
 * Route Handler that answers `no-store` may return an empty result.
 */
import * as Sentry from "@sentry/nextjs";
import { PHASE_PRODUCTION_BUILD } from "next/constants";

// A transient pooler failure during `next build` would bake an empty-but-valid
// page into static HTML and serve it to everyone for a whole revalidate window.
// Failing the build instead is loud, retryable, and costs nothing but a re-run.
// The build also gets a longer retry ladder than the request path. (#932)
//
// Next sets NEXT_PHASE to this constant for the duration of a production build
// (next/dist/build/index.js), and never at request time on the deployed server.
function isProductionBuild(): boolean {
  return process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD;
}

// #932 was a COLD cross-region pooler connect, so the first attempt is far more
// likely to fail than the second. The build can afford a long ladder because the
// wall-clock is paid once per deploy rather than once per visitor.
const BUILD_RETRY_DELAYS_MS = [500, 2000];

/**
 * Wraps a read so it is retried during `next build` only. Returns the reader
 * untouched at request time.
 *
 * A request-time retry was written and REVERTED inside #1123. It looked free:
 * the connect that "times out" is usually a casualty of a ~25s event-loop stall
 * on a new instance (#1120), and the attempt straight after it connected in 327ms
 * and 340ms. But the benefit only ever showed up in two diagnostic samples and
 * could not be separated from the rethrow in the page-level A/B, while the cost is
 * structural: retrying per read doubles the query count on the pages that issue
 * four of them, and `PG_POOL_MAX=1` serialises those. Against a genuinely
 * saturated pooler that pushes a render toward Netlify's function ceiling, where
 * the response is a bare platform 500 with NO error boundary and no `Cache-Status`
 * — strictly worse than the fast 500 the rethrow already gives. Do not reinstate
 * it without a per-render budget and fault-injected evidence. Tracked on #1124.
 */
export async function withBuildTimeRetry<T>(
  read: () => Promise<T>,
): Promise<T> {
  if (!isProductionBuild()) return read();

  let lastError: unknown;
  for (let attempt = 0; attempt <= BUILD_RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await read();
    } catch (err) {
      lastError = err;
      // Only the transient class is worth retrying; a mapper bug fails identically
      // every time and should surface immediately.
      if (
        !isTransientDbError(err) ||
        attempt === BUILD_RETRY_DELAYS_MS.length
      ) {
        throw err;
      }
      // Visible in the CI build log, so a build that burned time retrying does
      // not look identical to one that did not. Build-only by construction — the
      // early return above means this loop never runs at request time — which is
      // why it was the one console.warn that worked even while `removeConsole`
      // was deleting the rest of them (#1122).
      console.warn(
        `[fail-open] transient DB error during build, retrying in ${BUILD_RETRY_DELAYS_MS[attempt]}ms:`,
        err instanceof Error ? err.message : String(err),
      );
      await new Promise((r) => setTimeout(r, BUILD_RETRY_DELAYS_MS[attempt]));
    }
  }
  throw lastError;
}

// Exported so non-explore read paths (e.g. the public announcements banner) can
// share the same transient-class detection and degrade rather than 500 (#929).
export function isTransientDbError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === "P2024" || // pool timeout
    code === "P1008" || // operations timed out
    /timeout|timed out|connection terminated|ETIMEDOUT/i.test(msg)
  );
}

// Report a degraded read without re-raising it: a server-log line plus a Sentry
// breadcrumb — NOT a captured event. The log line only started reaching the
// deployed function log with #1122; before that this was breadcrumb-only in
// production, which is worth knowing when reading back an old incident. The
// transient pooler-timeout class is a
// known, tracked condition (cross-region latency, #932), so firing a Sentry
// warning *issue* per degradation only floods the dashboard (and multiplies as
// more read paths adopt fail-open). The breadcrumb keeps the context attached to
// any *real* error captured later in the same request. (#929, #931, #934.)
export function reportTransient(
  context: string,
  err: unknown,
  tags?: Record<string, string>,
): void {
  const message = err instanceof Error ? err.message : String(err);
  console.warn(
    `[fail-open] ${context} (transient DB timeout) — degrading:`,
    message,
  );
  Sentry.addBreadcrumb({
    category: "fail-open",
    level: "warning",
    message: `${context} (transient DB timeout)`,
    data: { context, message, ...tags },
  });
}
