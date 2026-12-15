/**
 * Which payout account the "this wasn't me" freeze link names. No `?org=` is
 * the viewer's personal account; a present but empty or malformed one is a
 * damaged link and freezes nothing, never the personal account by default.
 */

export type FreezeTarget =
  { kind: "personal" } | { kind: "org"; orgId: string } | { kind: "invalid" };

const ORG_ID = /^[A-Za-z0-9_-]+$/;

/** `raw` is `URLSearchParams.get("org")`: null when the parameter is absent. */
export function parseFreezeTarget(raw: string | null): FreezeTarget {
  if (raw === null) return { kind: "personal" };
  return ORG_ID.test(raw) ? { kind: "org", orgId: raw } : { kind: "invalid" };
}

export const PERSONAL_FREEZE_URL = "/api/consultant/payout-accounts/freeze";

export function orgFreezeUrl(orgId: string): string {
  return `/api/organizations/${orgId}/payout-account/freeze`;
}
