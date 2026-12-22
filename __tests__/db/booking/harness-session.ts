/**
 * The signed-in user a database-tier route test acts as, plus the `jest.mock`
 * factories that read it. Dependency-free, so a factory can require it.
 */
export const sessionUser = {
  current: null as null | Record<string, unknown>,
  /** Whether `isPrivileged` answers true for the signed-in user; off unless a suite acts as staff. */
  privileged: false,
};

/** `lib/auth-helpers` answering every route as `sessionUser`. */
export function authAsSessionUser(): object {
  return {
    ...jest.requireActual("../../../lib/auth-helpers"),
    requireApiAuth: async () => ({ session: { user: sessionUser.current } }),
    isPrivileged: () => sessionUser.privileged,
  };
}

/** `lib/rate-limit` that never limits. */
export function rateLimitOff(): object {
  return {
    ...jest.requireActual("../../../lib/rate-limit"),
    applyRateLimit: async () => null,
  };
}
