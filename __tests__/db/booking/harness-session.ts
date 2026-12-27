/**
 * The signed-in user a database-tier route test acts as, plus the `vi.mock`
 * factories that read it. Dependency-free, so a factory can require it.
 */
import { vi } from "vitest";
export const sessionUser = {
  current: null as null | Record<string, unknown>,
  /** Whether `isPrivileged` answers true for the signed-in user; off unless a suite acts as staff. */
  privileged: false,
};

/** `lib/auth-helpers` answering every route as `sessionUser`. */
export async function authAsSessionUser(): Promise<object> {
  return {
    ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
      "../../../lib/auth-helpers",
    )),
    requireApiAuth: async () => ({ session: { user: sessionUser.current } }),
    isPrivileged: () => sessionUser.privileged,
  };
}

/** `lib/rate-limit` that never limits. */
export async function rateLimitOff(): Promise<object> {
  return {
    ...(await vi.importActual<typeof import("../../../lib/rate-limit")>(
      "../../../lib/rate-limit",
    )),
    applyRateLimit: async () => null,
  };
}
