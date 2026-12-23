/**
 * Every sign-out path in the app imports `signOut` from `@/lib/auth-client`
 * (`grep -rn "signOut" app components lib providers` — nothing calls
 * `authClient.signOut` directly). That makes the wrapper the one place the
 * cached display identity has to be cleared, so this test pins it: without it,
 * a shared or public device keeps the previous user's name and avatar in
 * localStorage until someone else's session happens to resolve.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("better-auth/react", () => ({
  createAuthClient: () => ({
    signIn: {},
    signUp: {},
    // Declared inside the factory: `jest.mock` is hoisted above the imports,
    // so a module-scope const would still be in its TDZ here.
    signOut: vi.fn(() => Promise.resolve({ data: null })),
    useSession: vi.fn(),
    getSession: vi.fn(),
    emailOtp: {},
  }),
}));
// `jest.mock` REPLACES a module wholesale, so this factory has to enumerate
// every export `lib/auth-client.ts` imports — not just the ones this test
// exercises. Adding `twoFactorClient` broke this suite with
// "(0, _plugins.twoFactorClient) is not a function", which is the price of the
// pattern; the alternative is `jest.requireActual` spread, which would drag the
// real plugin initialisers into a suite that only asserts a sign-out wrapper.
vi.mock("better-auth/client/plugins", () => ({
  customSessionClient: () => ({}),
  twoFactorClient: () => ({}),
  emailOTPClient: () => ({}),
}));
vi.mock("@better-auth/sso/client", () => ({ ssoClient: () => ({}) }));
vi.mock("@better-auth/passkey/client", () => ({
  passkeyClient: () => ({}),
}));

import { authClient, signOut } from "@/lib/auth-client";
import {
  readAuthedFlag,
  readAuthedIdentity,
  writeAuthedFlag,
} from "@/lib/auth-remembered";

const mockSignOut = authClient.signOut as unknown as Mock;

describe("signOut", () => {
  beforeEach(() => {
    localStorage.clear();
    mockSignOut.mockImplementation(() => Promise.resolve({ data: null }));
  });

  it("forgets the remembered identity and still delegates", () => {
    writeAuthedFlag(true, {
      name: "Zara Brown",
      image: "https://cdn.test/z.png",
    });

    const options = { fetchOptions: { onSuccess: vi.fn() } };
    void signOut(options);

    expect(readAuthedIdentity()).toBeNull();
    expect(readAuthedFlag()).toBe(false);
    expect(mockSignOut).toHaveBeenCalledWith(options);
  });

  it("clears before the request, so a failed sign-out still forgets", () => {
    writeAuthedFlag(true, { name: "Zara Brown", image: null });
    mockSignOut.mockImplementationOnce(() =>
      Promise.reject(new Error("network")),
    );

    void signOut().catch(() => {});

    expect(readAuthedIdentity()).toBeNull();
  });
});
