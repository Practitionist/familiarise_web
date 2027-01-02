/**
 * Enterprise feature flag helpers.
 *
 * Host and hybrid organization capabilities (`canHost`, the EXPERT membership persona,
 * 3-way revenue splits, rate cards, and organization payouts) are gated by
 * `ENABLE_HOST_ORGS="true"`, read exactly as `lib/feature-flags.ts` reads it: a host made where no sale is split
 * would never be paid.
 */

export function isHostOrgsEnabled(): boolean {
  return process.env.ENABLE_HOST_ORGS === "true";
}

export const ENABLE_HOST_ORGS = isHostOrgsEnabled();
