/**
 * @vitest-environment node
 */

/**
 * Google sign-in on a deploy preview, on two real BetterAuth instances: the
 * preview starts it, the dev site takes Google's answer, and only the preview
 * gets the user and the session.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import {
  DEV_ORIGIN,
  previewSocialSignIn,
} from "../../lib/auth/preview-social-sign-in";

const PREVIEW = "https://deploy-preview-7--familiarise.netlify.app";
const PROFILE = {
  sub: "google-1",
  email: "asha@example.test",
  email_verified: true,
  name: "Asha",
  given_name: "Asha",
  family_name: "Rao",
  picture: "",
  aud: "id",
  azp: "id",
  iss: "https://accounts.google.com",
  iat: 0,
  exp: 0,
};

type Rows = Record<string, Record<string, unknown>[]>;
const emptyDb = (): Rows => ({
  user: [],
  session: [],
  account: [],
  verification: [],
});

function site(origin: string, db: Rows, secret = "s".repeat(40)) {
  return betterAuth({
    secret,
    baseURL: origin,
    trustedOrigins: [origin],
    database: memoryAdapter(db),
    logger: { disabled: true },
    rateLimit: { enabled: false },
    socialProviders: {
      google: {
        clientId: "id",
        clientSecret: "secret",
        getUserInfo: async () => ({
          user: {
            id: PROFILE.sub,
            email: PROFILE.email,
            name: PROFILE.name,
            emailVerified: true,
          },
          data: PROFILE,
        }),
      },
    },
    plugins: previewSocialSignIn({
      sentryEnvironment: "preview",
      authUrl: origin,
    }),
  });
}

type Site = ReturnType<typeof site>;
const start = async (auth: Site, origin: string) => {
  const res = await auth.handler(
    new Request(`${origin}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ provider: "google", callbackURL: "/dashboard" }),
    }),
  );
  const body: { url: string } = await res.json();
  return new URL(body.url);
};
const visit = (auth: Site, url: string) => auth.handler(new Request(url));
const answer = (google: URL) => {
  const back = new URL(google.searchParams.get("redirect_uri") ?? "");
  back.searchParams.set("code", "code");
  back.searchParams.set("state", google.searchParams.get("state") ?? "");
  return back.toString();
};

/** Google's token endpoint; anything else would leave the test. */
const googleToken = vi.fn();
beforeEach(() => {
  googleToken.mockReset();
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    expect(String(input)).toBe("https://oauth2.googleapis.com/token");
    googleToken(String(init?.body));
    return Response.json({ access_token: "token", token_type: "Bearer" });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("Google sign-in on a deploy preview", () => {
  it("returns to the dev address Google knows, then signs in on the preview only", async () => {
    const devDb = emptyDb();
    const previewDb = emptyDb();
    const dev = site(DEV_ORIGIN, devDb);
    const preview = site(PREVIEW, previewDb);

    const google = await start(preview, PREVIEW);
    expect(google.searchParams.get("redirect_uri")).toBe(
      `${DEV_ORIGIN}/api/auth/callback/google`,
    );

    const handedBack = await visit(dev, answer(google));
    const next = new URL(handedBack.headers.get("location") ?? "");
    expect(next.origin).toBe(PREVIEW);
    expect(next.toString()).not.toContain(PROFILE.email);
    expect(googleToken).toHaveBeenCalledTimes(1);
    expect(
      new URLSearchParams(googleToken.mock.calls[0][0]).get("redirect_uri"),
    ).toBe(`${DEV_ORIGIN}/api/auth/callback/google`);
    expect(handedBack.headers.get("set-cookie") ?? "").not.toContain(
      "session_token",
    );

    const done = await visit(preview, next.toString());
    expect(done.headers.get("location")).toBe("/dashboard");
    expect(done.headers.get("set-cookie")).toContain("session_token");
    expect(previewDb.user).toMatchObject([{ email: PROFILE.email }]);
    expect(previewDb.session).toHaveLength(1);
    expect(devDb.user).toHaveLength(0);
    expect(devDb.session).toHaveLength(0);

    // The hand-back works once.
    const again = await visit(preview, next.toString());
    expect(again.headers.get("set-cookie") ?? "").not.toContain(
      "session_token",
    );
    expect(previewDb.session).toHaveLength(1);
  });

  it("leaves the dev site's own sign-in as it was", async () => {
    const dev = site(DEV_ORIGIN, emptyDb());
    const google = await start(dev, DEV_ORIGIN);
    expect(google.searchParams.get("redirect_uri")).toBe(
      `${DEV_ORIGIN}/api/auth/callback/google`,
    );
    expect(google.searchParams.get("state")).toHaveLength(32);
  });

  it("signs nobody in when the two sites do not share a secret", async () => {
    const previewDb = emptyDb();
    const dev = site(DEV_ORIGIN, emptyDb(), "other".repeat(10));
    const preview = site(PREVIEW, previewDb);
    const google = await start(preview, PREVIEW);
    const res = await visit(dev, answer(google));
    expect(res.headers.get("location") ?? "").not.toContain("profile=");
    expect(previewDb.session).toHaveLength(0);
  });
});

describe("where it is on", () => {
  it.each([
    ["production", "https://familiarisenow.com"],
    ["production", PREVIEW],
    [undefined, PREVIEW],
    ["preview", undefined],
    ["preview", "https://familiarisenow.com"],
    ["preview", "https://familiarise.netlify.app"],
    ["preview", "https://x--familiarise.netlify.app.example.com"],
    ["development", "http://localhost:3000"],
  ])("is off for %s at %s", (sentryEnvironment, authUrl) => {
    expect(previewSocialSignIn({ sentryEnvironment, authUrl })).toEqual([]);
  });
});
