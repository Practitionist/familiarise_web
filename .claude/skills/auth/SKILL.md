---
name: auth
description: Rules for changing sign-in, sign-up, verification, sessions, social providers, account linking, passkeys, staff two-factor, organisation SSO and the auth rate limits in lib/auth.ts, lib/auth/, lib/sso/, app/auth/ and app/api/auth/. Use when editing any of those, adding a provider or a Better Auth plugin, upgrading better-auth, triaging a sign-in bug, or testing SSO. Who may do what after sign-in belongs to docs/authorization and the enterprise skill; consent and erasure belong to the compliance skill.
---

# Auth

The design is in `docs/authentication/README.md`; read the page it names for your task. This file holds what goes wrong when it is changed.

## For this task, read this

| Task                                         | Read                                                              |
| -------------------------------------------- | ----------------------------------------------------------------- |
| Hooks, plugins, session lifetimes, tables    | `docs/authentication/architecture.md`                             |
| A way in, a code, linking, passkeys, step-up | `docs/authentication/sign-in-flows.md`                            |
| Limits, Turnstile, the mail cap              | `docs/authentication/rate-limiting-and-abuse.md`                  |
| Organisation SSO                             | `docs/authentication/sso.md`                                      |
| Connecting or testing Okta or Entra          | `docs/enterprise/20-iam-and-security/06-connect-okta-or-entra.md` |
| Staff accounts and lost second factors       | `docs/authentication/staff-onboarding.md`                         |
| What a customer is told                      | `docs/authentication/errors.md`, `lib/labels/auth-errors.ts`      |
| The app's sign-in, `/api/mobile/v1`          | `docs/api/mobile-v1.md`                                           |

## Rules

1. **An emailed code or link proves the address, never the password.** Verifying asks for both (`lib/auth/verification-password.ts`).
2. **A verified email from a provider is not ownership of the mailbox.** Only a provider that runs the mailbox links by email (`providerOwnsMailbox`); everything else links from settings.
3. **Refuse before the row exists.** The adapter runs without transactions, so a refusal after `user.create` leaves an account behind. Social and sign-up refusals belong in `user.validateUserInfo` or a `before` hook.
4. **Judge the typed address before looking it up.** An answer that differs for a known address is an enumeration hole.
5. **A plugin adds endpoints.** Read its routes, then list what we do not use in `disabledPaths`. `auth.api.*` calls skip the per-IP limiter, the captcha and the origin check.
6. **A session token never reaches a JSON body or a readable header.** The one exception is `signedInAnswer` in `lib/mobile/v1/auth-answer.ts`.
7. **A failed session read is a 503, never a sign-out.**
8. **Staff use password plus authenticator, or a passkey.** No SMS, no email code, no social sign-in (owner decision).
9. **An email changes only through `lib/auth/email-change.ts`**, which proves the new address, tells the old one and ends every session (`docs/authentication/email-change.md`).
10. **A throw inside a `before` hook skips every `after` hook.** Count a failure where you throw it.

## The app's doors

1. **Every handler under `app/api/mobile/v1` is a `mobileDoor`**, and a signed-in one starts with `requireMobileUser`. The wrapper keeps `Set-Cookie` out of the answer and tells the hooks that the caller is the app (`isMobileRequest`).
2. **Read the token from `Set-Cookie`** (`signedInAnswer`); `stripSessionToken` removes it from bodies. Call `auth.api.*` through `callAuth` with `asResponse: true`, because a hook may refuse with a `Response`.
3. **A door has its own limits per IP and per address** (`lib/mobile/v1/limits.ts`), and hashes the address. Rule 5 is why.
4. **An answer for an unknown address takes the same steps** as for a known one, or its work runs after the response.
5. **The shapes are frozen.** Add a field, never change one; schema, example and `docs/api/mobile-v1.md` move together, and the app's repository gets the same example.
6. **The bearer translation stays on plain paths under `/api/mobile/v1`.** A door answers only a request that middleware marked (`MOBILE_API_HEADER`), because the host may tidy the path later. Widening the translation makes a stolen cookie value usable as a header elsewhere.

7. **Onboarding has one set of rules.** Its doors call `lib/onboarding/` and `utils/onboarding-server.ts`, as the web wizard does; a rule added to a door alone is a bug.

## Upgrading Better Auth

Keep `better-auth` and every `@better-auth/*` package on one version. Read the advisories for all of them, then check: the SSO callback path, `email-otp/routes.mjs` (our hook needs the unparsed body), `oauth2/link-account.mjs` (`validateUserInfo` before each write) `nextCookies` in `integrations/next-js.mjs` (wrapped by `lib/auth/browser-cookies.ts`) and the endpoint list against `disabledPaths`.

## Verify

```bash
npx vitest run __tests__/auth __tests__/sso __tests__/mobile
```

`email-otp-verification.real-instance.test.ts` and `oidc-round-trip.test.ts` run a real Better Auth instance, and `__tests__/db/mobile-auth-doors.db.test.ts` runs the site's own configuration behind the middleware, and `__tests__/db/enterprise/sso-sign-in.db.test.ts` through an organisation's provider (`__tests__/db/sso-harness.ts`); extend those instead of mocking the library. On a preview, Turnstile uses Cloudflare's always-pass test keys and Google returns through the dev site.

A new page under `app/auth/` needs its own `title` (`__tests__/seo/page-metadata.test.ts`); the layout keeps it out of search. The browser journeys run axe on these pages.
