---
title: Authentication
type: explanation
audience: all engineers and on-call
status: live
last-reviewed: 2026-12-24
---

# Authentication

This folder answers "who is this user, and how do we know?". What a signed-in user may do is in [authorization](../authorization/README.md). The configuration is [`lib/auth.ts`](../../lib/auth.ts), built on BetterAuth.

## The design in one paragraph

A session is a Postgres row, read from the database on every request, so a revoke, ban or role change applies on the next request and a failed read is a 503, never a sign-out. A customer signs up with email and password and proves the address with a 6-digit code entered with the sign-up password, or uses Google or LinkedIn, and stays signed in for 30 days of sliding activity. An operator (`STAFF` or `ADMIN`) signs in with a password plus a mandatory authenticator code, or a passkey, and is signed out 12 hours later or after 2 idle hours. Gated changes need proof from the last 15 minutes. An organisation can add its own OIDC identity provider per verified domain. Abuse is slowed by BetterAuth's limiter in Upstash, Turnstile on the endpoints that send mail to a typed address, growing waits after wrong passwords and a daily cap on auth mail.

## System context

Look for what leaves our system. Only Postgres holds sessions and accounts.

```mermaid
flowchart LR
  accTitle: Authentication system context
  accDescr: A browser passes the edge middleware to BetterAuth or app routes guarded by the guards. BetterAuth uses Postgres and Upstash and talks to Google, LinkedIn, customer identity providers, Have I Been Pwned, Turnstile and Resend. Errors go to Sentry.
  B["Browser,<br/>one cookie, many tabs"] -->|"credentials, cookie"| E["Edge middleware"]
  E --> BA["BetterAuth<br/>/api/auth"]
  E --> G["App routes<br/>and guards"]
  G -->|"session read"| BA
  BA <-->|"users, sessions"| PG[("Postgres")]
  BA <-->|"limit counters"| R[("Upstash")]
  BA <-->|"profile"| SOC["Google, LinkedIn"]
  BA <-->|"ID token"| IDP["Customer identity<br/>provider"]
  BA -->|"hash prefix"| HIBP["Have I Been<br/>Pwned"]
  BA -->|"captcha token"| TS["Turnstile"]
  BA -->|"codes, links,<br/>notices"| M["Resend"]
  BA --> S["Sentry"]
```

## Rules that hold everywhere

1. **A session token never leaves the server in a JSON body**, except from the four doors of [the app's API](../api/mobile-v1.md) that open a session, because an app has no cookie jar. The session payload and sign-in responses strip it, BetterAuth's token-returning endpoints are off over HTTP, and the device list selects no token.
2. **Every operator power is behind 2FA.** Until enrolment the back office answers 428 or redirects to setup, and the session lasts at most an hour. The one exception is a designated QA operator off production.
3. **Only a confirmed 401 or 403 signs a user out.** A failed session lookup is a 503 with `Retry-After`.
4. **Operator actions go through audited app routes**, never the admin plugin's HTTP endpoints.
5. **Auth tables change only by addition.** CI's "Auth schema guard" fails when a column BetterAuth writes is missing.

There is no captcha on sign-in, no email or SMS second factor, no permanent password lockout, no break-glass account and no impersonation.

## Pages

| Page                                                         | Read it when                                                           |
| ------------------------------------------------------------ | ---------------------------------------------------------------------- |
| [Architecture](./architecture.md)                            | Before touching auth code: hooks, plugins, lifetimes, sessions, tables |
| [Sign-in flows](./sign-in-flows.md)                          | Changing a way in, a code, 2FA, passkeys, step-up or password reset    |
| [Ending the sign-ins under way](./ending-sign-ins.md)        | Changing what ends all sessions, or adding a way to sign in            |
| [Changing an email](./email-change.md)                       | Changing how an account moves to another address, or undoes it         |
| [Leaving a company address](./leaving-a-company-address.md)  | Somebody left a company and wants to keep their account                |
| [Redirects and navigation](./redirects-and-navigation.md)    | Changing redirects, sign-out or multi-tab behaviour                    |
| [Staff onboarding](./staff-onboarding.md)                    | Adding, suspending or recovering an operator                           |
| [Single sign-on](./sso.md)                                   | Organisation OIDC: approval, proof, enforcement, joining               |
| [Removing an old company sign-in](./sso-identity-removal.md) | A company re-created a person and their sign-in is refused             |
| [Rare account cases](./rare-account-cases.md)                | An owner or expert dies, somebody returns, a backup is restored        |
| [Rate limiting and abuse](./rate-limiting-and-abuse.md)      | Budgets, Turnstile, the sign-in wait, the mail cap                     |
| [Errors](./errors.md)                                        | Adding or changing what a customer is told                             |
| [Failure modes](./failure-modes.md)                          | On call: what breaks when a dependency fails                           |
| [The app's API](../api/mobile-v1.md)                         | How the phone app signs in: the token, its doors and their limits      |

Onboarding after sign-in is in [onboarding](../onboarding/README.md). Response headers are in [security headers](../enterprise/20-iam-and-security/04-security-headers.md).

## Where in code

- `lib/auth.ts`, `lib/auth/`, `lib/auth-server.ts`, `lib/auth-helpers.ts`, `lib/auth-guard.ts`.
- `app/auth/`, `app/api/auth/`, `middleware.ts`, `providers/AuthSyncProvider.tsx`.

## Deprecated & Superseded Approaches

- **Verification links, the cookie cache, consumer TOTP and the cleanup script twins** are gone; what to delete is at the bottom of [architecture](./architecture.md).
- **Onboarding wizard branches for operators, `POST /api/user/staff` and `PATCH /api/form/onboarding/[id]`**: operators are created only from the Team page.
