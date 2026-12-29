/**
 * @vitest-environment node
 */

/** `fetchWithIdentity` takes a refused buyer to onboarding, and back to the page they were on. */
import { afterEach, expect, it, vi } from "vitest";

import { fetchWithIdentity } from "@/lib/auth/identity-header";

const answer = (code: string) => {
  const res = { status: 403, json: async () => ({ code }) };
  return { ...res, clone: () => res };
};

const assign = vi.fn();

afterEach(() => {
  vi.unstubAllGlobals();
  assign.mockClear();
});

it.each([
  [
    "ONBOARDING_REQUIRED",
    [["/form/onboarding?callbackUrl=%2Fexplore%2Fproducts%2Fnotes%3Fref%3Da"]],
  ],
  ["ORG_MEMBERSHIP_REQUIRED", []],
])("on 403 %s navigates to %j", async (code, navigations) => {
  vi.stubGlobal("fetch", async () => answer(code));
  vi.stubGlobal("window", {
    location: { pathname: "/explore/products/notes", search: "?ref=a", assign },
  });

  expect((await fetchWithIdentity("/api/x", { method: "POST" })).status).toBe(
    403,
  );

  expect(assign.mock.calls).toEqual(navigations);
});
