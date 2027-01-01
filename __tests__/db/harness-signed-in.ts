import type { PlatformRole } from "@prisma/client";

/**
 * Session edge for route suites that keep the real auth gates: only the session read and
 * the request headers are faked. Its only import is a type, so a `vi.mock` factory can import it.
 */
export const signedIn = {
  current: null as null | {
    id: string;
    role: PlatformRole;
    expertProfileId?: string;
    learnerProfileId?: string;
    /** When the session began, which decides whether step-up passes; now when unset. */
    signedInAt?: Date;
    timezone?: string;
  },
};

/** `lib/auth-server` answering `signedIn`: onboarded, two-factor enrolled and freshly signed in. */
export function authServerMock(): object {
  return {
    getSession: async () => {
      if (!signedIn.current) return null;
      const { signedInAt = new Date(), ...user } = signedIn.current;
      return {
        user: { ...user, onboardingCompleted: true, twoFactorEnabled: true },
        session: { createdAt: signedInAt },
      };
    },
  };
}

/** `next/headers` outside a request: no header is set. */
export function nextHeadersMock(): object {
  return { headers: async () => new Headers() };
}
