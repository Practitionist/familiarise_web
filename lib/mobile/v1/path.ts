export const MOBILE_API_BASE = "/api/mobile/v1";

/**
 * Middleware sets this on a request it treated as the app's, and removes it from
 * every other. A host may tidy a path after middleware has read it, so a door
 * answers only a request that carries it.
 */
export const MOBILE_API_HEADER = "x-familiarise-mobile-api";

/** Whether the app's API answers this path. Case and extra slashes count: Next routes them elsewhere. */
export function isMobileApiPath(pathname: string): boolean {
  return (
    pathname === MOBILE_API_BASE || pathname.startsWith(`${MOBILE_API_BASE}/`)
  );
}

/** A door's path holds plain segments only: no dot, no escape, no empty segment. */
export function isPlainMobileApiPath(pathname: string): boolean {
  return (
    isMobileApiPath(pathname) &&
    /^(?:\/[A-Za-z0-9_-]+)+$/.test(pathname.slice(MOBILE_API_BASE.length))
  );
}
