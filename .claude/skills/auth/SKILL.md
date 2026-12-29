---
name: auth
description: Rules for changing sign-in, sign-up, verification, sessions, social providers, account linking, passkeys, staff two-factor, organisation SSO and the auth rate limits in lib/auth.ts, lib/auth/, lib/sso/, app/auth/ and app/api/auth/. Use when editing any of those, adding a provider or a Better Auth plugin, upgrading better-auth, triaging a sign-in bug, or testing SSO. Who may do what after sign-in belongs to docs/authorization and the enterprise skill; consent and erasure belong to the compliance skill.
---

# Auth

The design is in `docs/authentication/README.md`; read the page it names for your task. This file holds what goes wrong when it is changed.

## For this task, read this

| Task                                         | Read                                                         |
| -------------------------------------------- | ------------------------------------------------------------ |
| Hooks, plugins, session lifetimes, tables    | `docs/authentication/architecture.md`                        |
| A way in, a code, linking, passkeys, step-up | `docs/authentication/sign-in-flows.md`                       |
| Limits, Turnstile, the mail cap              | `docs/authentication/rate-limiting-and-abuse.md`             |
| Organisation SSO                             | `docs/authentication/sso.md`                                 |
| Staff accounts and lost second factors       | `docs/authentication/staff-onboarding.md`                    |
| What a customer is told                      | `docs/authentication/errors.md`, `lib/labels/auth-errors.ts` |

## Rules

1. **An emailed code or link proves the address, never the password.** Verifying asks for both (`lib/auth/verification-password.ts`).
2. **A verified email from a provider is not ownership of the mailbox.** Only a provider that runs the mailbox links by email (`providerOwnsMailbox`); everything else links from settings.
3. **Refuse before the row exists.** The adapter runs without transactions, so a refusal after `user.create` leaves an account behind. Social and sign-up refusals belong in `user.validateUserInfo` or a `before` hook.
4. **Judge the typed address before looking it up.** An answer that differs for a known address is an enumeration hole.
5. **A plugin adds endpoints.** Read its routes, then list what we do not use in `disabledPaths`. `auth.api.*` calls skip the per-IP limiter, the captcha and the origin check.
6. **A session token never reaches a JSON body or a readable header.**
7. **A failed session read is a 503, never a sign-out.**
8. **Staff use password plus authenticator, or a passkey.** No SMS, no email code, no social sign-in (owner decision).
9. **A throw inside a `before` hook skips every `after` hook.** Count a failure where you throw it.

## Upgrading Better Auth

Keep `better-auth` and every `@better-auth/*` package on one version. Read the advisories for all of them, then check: the SSO callback path, `email-otp/routes.mjs` (our hook needs the unparsed body), `oauth2/link-account.mjs` (`validateUserInfo` before each write) and the endpoint list against `disabledPaths`.

## Verify

```bash
npx vitest run __tests__/auth __tests__/sso
```

`email-otp-verification.real-instance.test.ts` and `oidc-round-trip.test.ts` run a real Better Auth instance; extend those instead of mocking the library. On a preview, Turnstile uses Cloudflare's always-pass test keys and Google returns through the dev site.
