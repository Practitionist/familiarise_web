export const MOBILE_API_BASE = "/api/mobile/v1";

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
