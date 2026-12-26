---
title: Google sign-in configuration
type: how-to
audience: engineers who set up or debug Google sign-in
status: live
last-reviewed: 2026-12-26
---

# Google sign-in configuration

This page answers one question: how is Google sign-in configured, and what breaks it? The sign-in flows themselves, including account linking, are on [sign-in flows](../authentication/sign-in-flows.md).

## 1. The client

The Google Cloud project is `familiarise`. OAuth clients are under **Google Auth Platform → Clients** ([direct link](https://console.cloud.google.com/auth/clients?project=familiarise)). The web app uses one client, `familiarise-web-client`, of type **Web application**. Any other client in the project belongs to another platform, so leave it alone.

The project needs the People API (`people.googleapis.com`) for the user's profile:

```bash
gcloud services list --enabled --filter="name:people.googleapis.com" --project=familiarise
gcloud services enable people.googleapis.com --project=familiarise   # only if it is missing
```

No `gcloud` command or public API reads a web client's origins or redirect URIs, so check them in the console. `gcloud alpha iap oauth-clients` is for Identity-Aware Proxy, a different product, and does not list these clients.

## 2. Registered addresses

Google accepts only addresses registered on the client, with no wildcard. The redirect path is Better Auth's `/api/auth/callback/{provider}`.

| Authorized JavaScript origin     | Authorized redirect URI                                   |
| -------------------------------- | --------------------------------------------------------- |
| `http://localhost:3000`          | `http://localhost:3000/api/auth/callback/google`          |
| `https://familiarisenow.com`     | `https://familiarisenow.com/api/auth/callback/google`     |
| `https://dev.familiarisenow.com` | `https://dev.familiarisenow.com/api/auth/callback/google` |

Origins are where the app's pages run, never an API or a Supabase address. An entry for `familiarise.netlify.app` is dead, because that host redirects to `familiarisenow.com`.

**A deploy preview registers nothing.** Each preview has its own address, so it [signs in through the dev site](../authentication/sign-in-flows.md#google-sign-in-on-a-deploy-preview). The dev site must run a build with the proxy, and previews and `dev` must share one `BETTER_AUTH_SECRET`.

To add a new fixed environment:

1. Edit `familiarise-web-client`, add the origin and the redirect URI, and save. Google can take up to 5 minutes to apply it.
2. Set no URL variable on Netlify for a new branch. Off production, `next.config.mjs` gives the build the deploy's own address, and a `branch-deploy` value would be shared by every branch deploy, `dev` included.

No new client id or secret is needed.

## 3. What the app reads

| Variable                                   | What it decides                                                                     |
| ------------------------------------------ | ----------------------------------------------------------------------------------- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Both must be set, or Google is not offered at all (`lib/auth/social-providers.ts`)  |
| `BETTER_AUTH_URL`                          | The redirect URI sent to Google. A wrong value here is the usual cause of a refusal |
| `BETTER_AUTH_TRUSTED_ORIGINS`              | The origins Better Auth accepts requests from                                       |

The Google credentials are [shared across contexts on purpose](./vendor-environment-separation.md). A variable change applies from the next deploy, and every `netlify env:set` names its context: without `--context` it writes every context, production included.

```bash
netlify env:get GOOGLE_CLIENT_ID --context production
netlify env:set GOOGLE_CLIENT_ID "$GOOGLE_CLIENT_ID" --context production deploy-preview branch-deploy
netlify env:set GOOGLE_CLIENT_SECRET "$GOOGLE_CLIENT_SECRET" --context production deploy-preview branch-deploy
```

The number before the first `-` of a client id is its project number. **Check that it matches the number of `familiarise`** (`gcloud projects describe familiarise`). Credentials from another project break only Google sign-in: email and password keep working, so nobody who tests with a password notices.

## 4. What breaks it

| Error                   | Causes                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `redirect_uri_mismatch` | `BETTER_AUTH_URL` is wrong (for example `localhost` in production), the path is wrong, or the domain or scheme differs   |
| `invalid_client`        | A wrong id or secret, a deleted or rotated secret, a client that is not a Web application, or an id from another project |
| `origin_mismatch`       | The origin is not registered, or has the wrong scheme. Localhost is `http://`, never `https://`                          |

To see what was sent, open the browser's network tab on the request to Google and read its `redirect_uri` parameter.

**It works locally and fails in production.** Check `BETTER_AUTH_URL` first:

```bash
netlify env:get BETTER_AUTH_URL --context production
netlify env:set BETTER_AUTH_URL "https://familiarisenow.com" --context production
```

Then deploy, and **sign in with Google** on the deploy. A successful password sign-in does not show that Google works.

## Where in code

- `app/api/auth/[...all]/route.ts`: serves the callback.
- `lib/auth/social-providers.ts`: `socialProviderConfig`, and `lib/auth-providers.ts` for the list.
- `lib/auth/preview-social-sign-in.ts`: `previewSocialSignIn`, the proxy for previews.
- `lib/auth/trusted-origins.ts` and `next.config.mjs`: the origins and the address per deploy.

## Deprecated & Superseded Approaches

- **Credentials from another Google project.** They sat in Netlify and local files unnoticed until the client id's prefix was compared with the project number.
- **Callback paths without `/api`, a `familiarise.com` domain, and a Supabase `/auth/v1/callback` URI.** All are wrong for Better Auth and can be deleted on sight.
- **APIs & Services → Credentials** in the console. The clients are now under Google Auth Platform.
- **`netlify env:set` with no context.**
