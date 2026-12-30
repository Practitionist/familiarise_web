/**
 * An organisation's OIDC provider on this machine, and a browser that signs in
 * through it to the app's own Better Auth instance. A suite that uses it stubs
 * `assertPublicUrl`, because the provider listens on loopback.
 */
import { randomUUID } from "node:crypto";
import type { OrgStatus } from "@prisma/client";
import { exportJWK, generateKeyPair } from "jose";
import { OAuth2Server } from "oauth2-mock-server";
import prisma from "../../lib/prisma";
import {
  buildStoredOidcConfig,
  discoverOidcConfigForTenant,
} from "../../lib/sso/oidc-discovery";
import { encryptSecretPayload } from "../../lib/sso/secret-crypto";

export const APP = "http://localhost:3000";
const SESSION_COOKIE = "__Secure-better-auth.session_token";
const CLIENT_ID = "familiarise-db-tier";

type Claims = Record<string, unknown>;
type Cookies = Map<string, string>;

export function cookies(res: Response): Cookies {
  return new Map(
    res.headers.getSetCookie().map((raw) => {
      const [pair] = raw.split(";");
      const eq = pair.indexOf("=");
      return [pair.slice(0, eq), pair.slice(eq + 1)] as const;
    }),
  );
}

export const cookieHeader = (jar: Cookies) =>
  [...jar].map((pair) => pair.join("=")).join("; ");

export const signedIn = (res: Response) =>
  Boolean(cookies(res).get(SESSION_COOKIE));

/** Starts the provider and loads the app's auth instance, which trusts it. */
export async function startSso() {
  const idp = new OAuth2Server();
  // Added rather than generated: a generated key fails the mock's plain-object check across the test VM's realm.
  const { privateKey } = await generateKeyPair("RS256", { extractable: true });
  await idp.issuer.keys.add({
    ...(await exportJWK(privateKey)),
    alg: "RS256",
    kid: "db-tier",
  });
  await idp.start(0, "127.0.0.1");
  // One exact address: "localhost" can be two, and a busy process then gives up on the one that listens.
  const issuer = `http://127.0.0.1:${idp.address().port}`;
  idp.issuer.url = issuer;

  /** What the provider answers next, over its defaults; undefined leaves a claim out. */
  const says: { idToken: Claims; userinfo: Claims } = {
    idToken: {},
    userinfo: {},
  };
  idp.service.on("beforeTokenSigning", (token: { payload: Claims }) => {
    Object.assign(token.payload, { aud: CLIENT_ID }, says.idToken);
  });
  idp.service.on("beforeUserinfo", (res: { body: Claims }) => {
    res.body = says.userinfo;
  });

  // Read when lib/auth is first loaded, so it is imported after they are set.
  Object.assign(process.env, {
    BETTER_AUTH_URL: APP,
    BETTER_AUTH_TRUSTED_ORIGINS: issuer,
    AUTH_CONFIG_ENCRYPTION_KEY: "ab".repeat(32),
  });
  const { auth } = await import("../../lib/auth");

  const post = (path: string, body: unknown) =>
    auth.handler(
      new Request(`${APP}/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: APP },
        body: JSON.stringify(body),
      }),
    );

  /** The provider vouches for this person, in both places. */
  const identify = (email: string, sub: string = randomUUID()) => {
    const person = { sub, email, name: "Asha Rao", email_verified: true };
    says.idToken = { ...person };
    says.userinfo = { ...person };
    return person;
  };

  /** Leaves for the provider and comes back, one step short of the callback. */
  const reachCallback = async (providerId: string) => {
    const start = await post("/sign-in/sso", {
      providerId,
      callbackURL: "/dashboard",
      errorCallbackURL: "/auth/signin",
    });
    const { url } = (await start.json()) as { url: string };
    const authorize = await fetch(url, { redirect: "manual" });
    return {
      authorizeUrl: new URL(url),
      callbackUrl: new URL(authorize.headers.get("location") ?? ""),
      jar: cookies(start),
    };
  };

  const finish = (callbackUrl: URL, jar: Cookies) =>
    auth.handler(
      new Request(callbackUrl, { headers: { cookie: cookieHeader(jar) } }),
    );

  return {
    auth,
    says,
    post,
    identify,
    reachCallback,
    finish,
    signIn: async (providerId: string) => {
      const { callbackUrl, jar } = await reachCallback(providerId);
      return finish(callbackUrl, jar);
    },
    /** An organisation with a proved domain and an approved provider for it. */
    organisation: async (status: OrgStatus = "ACTIVE") => {
      const domain = `${randomUUID()}.example`;
      const providerId = `oidc-${randomUUID()}`;
      const { id: organizationId } = await prisma.organization.create({
        data: {
          name: "Database tier org",
          slug: `db-tier-${randomUUID()}`,
          status,
          canSponsor: true,
          domainClaims: { create: { domain, verifiedAt: new Date() } },
        },
      });
      const discoveryEndpoint = `${issuer}/.well-known/openid-configuration`;
      await prisma.ssoProvider.create({
        data: {
          providerId,
          issuer,
          domain,
          organizationId,
          domainVerified: true,
          oidcConfig: encryptSecretPayload(
            buildStoredOidcConfig({
              issuer,
              clientId: CLIENT_ID,
              clientSecret: "client-secret",
              discoveryEndpoint,
              discovered: await discoverOidcConfigForTenant(
                issuer,
                discoveryEndpoint,
              ),
            }),
          ),
        },
      });
      return { organizationId, domain, providerId };
    },
    stop: () => idp.stop(),
  };
}

export type Sso = Awaited<ReturnType<typeof startSso>>;
