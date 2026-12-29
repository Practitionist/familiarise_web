/**
 * @vitest-environment node
 */

/** Who a social provider may sign up or link, before any row is written. */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { APIError } from "better-auth/api";

const mockSso = vi.hoisted(() => vi.fn());
const mockState = vi.hoisted(() => vi.fn());
vi.mock("../../lib/sso/enforce-session", () => ({
  assertSsoSessionAllowed: (...a: unknown[]) => mockSso(...a),
}));
vi.mock("better-auth/api", async () => ({
  ...(await vi.importActual<typeof import("better-auth/api")>(
    "better-auth/api",
  )),
  getOAuthState: () => mockState(),
}));

import { socialIdentityPolicy } from "@/lib/auth/identity-policy";
import { providerOwnsMailbox } from "@/lib/auth/provider-mailbox";

type Input = Parameters<typeof socialIdentityPolicy>[0];
type Ctx = Parameters<typeof socialIdentityPolicy>[1];

const judge = (
  action: Input["source"]["action"],
  opts: {
    provider?: string;
    email?: string;
    hd?: string;
    verified?: boolean;
    path?: string;
  } = {},
) => {
  const email = opts.email ?? "asha@gmail.com";
  return socialIdentityPolicy(
    {
      user: { email, emailVerified: opts.verified ?? true },
      source: {
        action,
        method: "oauth",
        oauth: {
          providerId: opts.provider ?? "google",
          profile: { email, ...(opts.hd ? { hd: opts.hd } : {}) },
        },
      },
    },
    { path: opts.path ?? "/callback/:id" } as Ctx,
  );
};

beforeEach(() => {
  mockSso.mockReset().mockResolvedValue(null);
  mockState.mockReset().mockResolvedValue(null);
});

describe("providerOwnsMailbox", () => {
  it.each([
    ["google", { email: "asha@gmail.com" }, true],
    ["google", { email: "Asha@GMAIL.com" }, true],
    ["google", { email: "asha@googlemail.com" }, true],
    ["google", { email: "asha@acme.test", hd: "acme.test" }, true],
    ["google", { email: "asha@acme.test" }, false],
    ["google", { email: "asha@notgmail.com" }, false],
    ["google", undefined, false],
    ["linkedin", { email: "asha@gmail.com" }, false],
  ])("%s %j → %s", (provider, profile, expected) => {
    expect(providerOwnsMailbox(provider, profile)).toBe(expected);
  });
});

describe("socialIdentityPolicy", () => {
  it.each(["/callback/:id", "/sign-in/social"])(
    "refuses an unverified provider email on %s",
    async (path) => {
      await expect(
        judge("create-user", { verified: false, path }),
      ).resolves.toMatchObject({ error: "EMAIL_NOT_VERIFIED" });
    },
  );

  it("links by email only when the provider runs the mailbox", async () => {
    await expect(judge("link-account")).resolves.toBeUndefined();
    await expect(
      judge("link-account", { email: "asha@acme.test" }),
    ).resolves.toMatchObject({ error: "LINK_FROM_SETTINGS" });
    await expect(
      judge("link-account", { provider: "linkedin" }),
    ).resolves.toMatchObject({ error: "LINK_FROM_SETTINGS" });
  });

  it("lets a signed-in person connect any verified provider from settings", async () => {
    mockState.mockResolvedValue({ link: { userId: "u1" } });
    await expect(
      judge("link-account", { provider: "linkedin" }),
    ).resolves.toBeUndefined();
    mockState.mockResolvedValue(null);
    await expect(
      judge("link-account", { provider: "linkedin", path: "/link-social" }),
    ).resolves.toBeUndefined();
  });

  it("creates a new account for any verified address", async () => {
    await expect(
      judge("create-user", { email: "asha@acme.test" }),
    ).resolves.toBeUndefined();
  });

  it("refuses a new account on an SSO-enforced domain", async () => {
    mockSso.mockRejectedValue(
      new APIError("FORBIDDEN", { code: "SSO_REQUIRED", message: "Use SSO" }),
    );
    await expect(judge("create-user")).resolves.toMatchObject({
      error: "SSO_REQUIRED",
    });
  });

  it("does not judge a returning sign-in again", async () => {
    await expect(
      judge("sign-in", { verified: false }),
    ).resolves.toBeUndefined();
  });
});
