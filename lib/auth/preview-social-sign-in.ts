import { oAuthProxy } from "better-auth/plugins";

/** The non-production site whose callback address the social providers accept. */
export const DEV_ORIGIN = "https://dev.familiarisenow.com";

const PREVIEW_HOST = /^[a-z0-9-]+--familiarise\.netlify\.app$/;

/**
 * Social sign-in on a deploy preview, or nothing anywhere else. A provider
 * accepts only registered callback addresses and every preview has its own, so
 * a preview sends the visitor through the dev site, which passes the profile
 * back encrypted with their shared BETTER_AUTH_SECRET and stores no user or
 * session of its own. Must stay off in production: it would let a preview
 * finish a sign-in there. Docs: docs/authentication/sign-in-flows.md.
 */
export function previewSocialSignIn(deploy: {
  sentryEnvironment: string | undefined;
  authUrl: string | undefined;
}) {
  if (deploy.sentryEnvironment !== "preview" || !deploy.authUrl) return [];
  const { origin, hostname } = new URL(deploy.authUrl);
  if (origin !== DEV_ORIGIN && !PREVIEW_HOST.test(hostname)) return [];
  return [oAuthProxy({ productionURL: DEV_ORIGIN, currentURL: origin })];
}
