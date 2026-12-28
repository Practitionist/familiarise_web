---
title: Authentication architecture
type: explanation
audience: engineers changing auth code
status: live
last-reviewed: 2026-12-24
---

# Authentication architecture

This page answers one question: how a session is created, read, capped, ended and stored. The flows a person walks through are in [sign-in flows](./sign-in-flows.md), and what the browser does with a session is in [redirects and navigation](./redirects-and-navigation.md).

Auth is built on [BetterAuth](https://better-auth.com), configured in [`lib/auth.ts`](../../lib/auth.ts). `better-auth`, `@better-auth/core`, `@better-auth/sso` and `@better-auth/passkey` are pinned to one exact version and upgraded together, so the lockfile keeps one copy of the packages they share.

Words used in this folder:

- An **operator** is a `STAFF` or `ADMIN` account. Every other account is a **customer account** (learner, expert or organisation).
- A **capped** session ends at a fixed time after the last sign-in, however it is used.
- **Step-up** means proving who you are again before a sensitive change. A session is **fresh** for 15 minutes after that proof.

## 1. Request path

`middleware.ts` runs at the edge. It stamps the client's IP address on the request, applies the maintenance gate, applies rate limits to routes BetterAuth does not serve ([rate limiting](./rate-limiting-and-abuse.md)) and routes on whether a session cookie is **present**. It cannot validate a session, because `getSession` needs Node-only modules, so a present cookie means "probably signed in" and nothing more. Validation happens in the Node runtime, in BetterAuth and in the [guards](../authorization/README.md).

Under `/api/mobile/v1` it also drops the caller's cookie and puts the app's bearer token in its place, so every reader below works unchanged ([the app's API](../api/mobile-v1.md)). A bearer token on any other path is ignored.

`/api/auth/*` is public at the edge and served by `app/api/auth/[...all]/route.ts`. That route wraps BetterAuth twice: it copies `X-Retry-After` to `Retry-After` on a 429, and it corrects the answer of `GET /get-session` when the lookup failed (section 3.3). A page guard that finds a cookie but no live session redirects through `/api/auth/clear-stale-session`, because only a route handler can delete a cookie.

## 2. Server composition

Every `/api/auth/*` request passes the same stations. Look for where a request can be refused before the endpoint runs.

```mermaid
flowchart TD
  accTitle: Order of checks inside one auth request
  accDescr: A disabled path answers 404. Otherwise the rate limiter, the Turnstile plugin, the origin check, the app before hook and the plugin before hooks run, then the endpoint with its database hooks, then the after hooks and the route wrapper.
  REQ["/api/auth/* request"] --> DP{"Path in disabledPaths?"}
  DP -- yes --> X404["404"]
  DP -- no --> RL["Rate limiter<br/>per IP and path, in Upstash"]
  RL --> CAP["Turnstile<br/>mail-sending paths"]
  CAP --> OC["Origin check"]
  OC --> HB["hooks.before<br/>in lib/auth.ts"]
  HB --> PB["Plugin before hooks,<br/>in plugin order"]
  PB --> EP["Endpoint,<br/>database hooks fire inside"]
  EP --> HA["hooks.after<br/>in lib/auth.ts"]
  HA --> PA["Plugin after hooks,<br/>in plugin order"]
  PA --> RT["Route wrapper<br/>Retry-After, get-session 503"]
```

### Plugins, in order

The order in `lib/auth.ts` matters where a plugin depends on what an earlier one did.

| Plugin                        | What it adds                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `turnstileCaptcha`            | Turnstile on the three mail-sending endpoints, only when both keys are set           |
| `signInThrottle`              | A growing wait after repeated wrong passwords                                        |
| `breachedPasswordCheck`       | Refuses a breached or over-72-byte password                                          |
| `corePolicy`                  | Name rules, one code type over HTTP, one sign-up answer                              |
| `sendingStopPolicy`           | Refuses a promise of mail while sending is stopped                                   |
| `accountLifecycle`            | Token cleanup and notice after a password change                                     |
| `emailOTP`                    | The 6-digit verification code                                                        |
| `twoFactor`                   | TOTP and backup codes, for operators                                                 |
| `twoFactorRecovery`           | The emailed link that removes an ADMIN's lost second factor                          |
| `supersededSessionRevocation` | Revokes an overwritten session; after `twoFactor`, which holds back a pending login  |
| `passkey`                     | Operator passkeys with user verification                                             |
| `admin`                       | `role` and ban columns, ban check, server-side `createUser`; its HTTP surface is off |
| `sso`                         | OIDC sign-in per organisation domain ([single sign-on](./sso.md))                    |
| `customSession`               | Shapes every session read (section 3)                                                |
| `nextCookies`                 | Must be last; silent for the app's doors, which send no cookie                       |

### Hooks

| Hook                                            | What it enforces or does                                                                                                                                                                            |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hooks.before`                                  | The 2FA, passkey, step-up and identity refusals of [sign-in flows](./sign-in-flows.md); 404 for SAML paths; 400 for `organizationSlug` on `/sign-in/sso`, as the organisation plugin is not mounted |
| `user.create.before`, `.after`                  | Refuses an unproven social or off-domain SSO address; preference rows; consent and welcome if already proven                                                                                        |
| `user.update.after`                             | TOTP enrolment ends every session of that user and mails the operator                                                                                                                               |
| `session.create.before`                         | The one gate every new session passes: operator sign-in paths and none from the app, SSO enforcement, lifetime cap                                                                                  |
| `session.create.after`, `.delete.after`         | Access-log start and end; refuses an account erased meanwhile                                                                                                                                       |
| `session.update.before`                         | Idle and cap check when a read refreshes the session                                                                                                                                                |
| `account.create.before`, `.update.before`       | No social or SSO link for an operator; SSO domain and provider claim checks                                                                                                                         |
| `account.create.after`                          | "Account linked" notice, except for a new user's first account                                                                                                                                      |
| `hooks.after`                                   | Security notices, passkey cleanup, strips the session token from response bodies                                                                                                                    |
| `emailVerification.<br/>afterEmailVerification` | Consent and welcome for a customer account that just proved its address                                                                                                                             |

### Settings stated in `lib/auth.ts`

Each is written out so that a changed upstream default cannot move it.

| Setting       | Value                                                                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Passwords     | bcrypt cost 12, 8 characters to 72 bytes; a proven email before any credential session                                                    |
| Tokens        | Reset identifiers and codes stored as SHA-256; OAuth tokens encrypted                                                                     |
| Auth mail     | Sent after the response, so timing does not reveal an account; a code or link gets one retry ([email](../email/README.md))                |
| Social        | Google and LinkedIn only, each when its id and secret are set; linking by email only for a mailbox Google runs, **no `trustedProviders`** |
| Cookies       | `__Secure-`, `httpOnly`, `SameSite=Lax` (`Strict` would drop the OAuth and SSO callbacks)                                                 |
| Client IP     | Only the header middleware stamps; IPv6 keyed on the /64, which one host usually owns                                                     |
| Session       | 30 days, refreshed at most daily, `cookieCache` off                                                                                       |
| User fields   | `role`, `onboardingCompleted`, `phone`, `timezone`, `address` cannot be set through sign-up or `/update-user`                             |
| Disabled HTTP | Session list and revoke, OAuth token reads, session updates, `get-totp-uri`, OTP second factor, `/admin/*`, link verification, SSO CRUD   |

There is no organisation plugin: [every gate reads OrgMembership](../enterprise/00-foundations/04-roles-and-permissions.md#why-every-gate-reads-orgmembership).

`disabledPaths` blocks HTTP only. Server code still calls `auth.api.*`, which is how staff onboarding creates a user and step-up verifies a password and a code.

## 3. Session model

A session is a `Session` row plus an httpOnly cookie that carries its signed token. The cookie cache is off, so **every read loads the row and the user**. A revoke, ban or role change therefore applies on the next request. The cache would only save one indexed lookup, because `customSession` queries on every read anyway.

`customSession` returns the user with `role`, `onboardingCompleted`, the profile ids, the personas, a `banned` flag (honouring `banExpires`), `twoFactorEnabled` and the active memberships of active organisations, read in one joined statement. It returns the session **without** `token` or `impersonatedBy`. Impersonation is off: support reads a customer's data through the back office and does not become the customer.

A session carries no "passed 2FA" claim. Every gate reads the user's `twoFactorEnabled` flag. That is why enrolling ends every session: one opened with the password alone must not inherit the second factor.

There is no limit on sessions per user. Signing in over a live cookie, by any method, revokes the overwritten row (`lib/auth/supersede-session.ts`), so it does not linger as a ghost device.

### 3.1 Lifetimes

`lib/auth/session-lifetime.ts` holds the policy and `session.create.before` and `session.update.before` apply it.

| Who                                    | Lifetime                                         |
| -------------------------------------- | ------------------------------------------------ |
| Customer account                       | 30 days, sliding                                 |
| Enrolled operator                      | 12 hours, absolute, from the last sign-in        |
| Any operator, idle                     | Ends after 2 hours without a read                |
| Operator not yet enrolled              | 1 hour, absolute: long enough to enrol           |
| SSO sign-in on a domain that forces it | 24 hours, absolute, so deprovisioning lands fast |

```mermaid
flowchart TD
  accTitle: How a session lifetime is capped
  accDescr: At creation an operator or an enforced SSO sign-in gets an absolute cap measured from authentication. At refresh an idle operator or a session past its cap is ended, and other capped sessions are clamped.
  N["New session"] --> K{"Which class?"}
  K -- "operator" --> OC["Cap 12 h, or 1 h<br/>before enrolment"]
  K -- "SSO on an enforced domain" --> SC["Cap 24 h"]
  K -- "anyone else" --> SL["30-day sliding"]
  OC --> W["createdAt = time of authentication,<br/>expiresAt no later than createdAt + cap"]
  SC --> W
  W --> RD["A read refreshes the row"]
  RD --> ID{"Operator idle 2 h,<br/>or past the cap?"}
  ID -- yes --> END["Revoke the row, drop the cookie"]
  ID -- no --> CL["Keep, clamp expiresAt to the cap"]
```

Three details make the caps hold:

- **The clock does not restart.** `/change-password`, `/two-factor/verify-totp` and `/two-factor/verify-backup-code` replace the caller's session, and the new row copies the old `createdAt`.
- **Every read of a capped session writes it.** Its expiry always sits inside BetterAuth's refresh window, so `updatedAt` is the last activity, which the idle rule reads.
- **The SSO class is read from the row.** A customer-account row that lives 24 hours or less stays capped on refresh, so the check needs no query.

**Example.** `qa-admin-1@qa.familiarise.invalid` signs in with password and code on Monday 11 January 2027 at 09:00 IST, so the session ends at 21:00. They change their password at 14:00: the new row still says 09:00 and still ends at 21:00. If instead they read nothing between 10:00 and 12:30, the 12:30 request ends the session. A learner, Priya Anderson, signing in at 09:00 keeps her session until 10 February at 09:00, and later if she keeps using the site.

### Why customers stay signed in and operators do not

**Enforced by** `sessionMaxAgeMs` and `refreshSessionLifetime`. Short sessions would make every customer sign in again and again to guard against a rare theft. Absolute caps apply only where a stolen session reaches far (operators) or where an identity provider decides who has access (enforced SSO). The write on every capped read is the price of the idle timer, because BetterAuth cannot skip a refresh that is due. A per-user session limit and `multiSession` were not adopted: a limit adds no security, and the rate limiter deals with guessing.

### 3.2 Session read path

A failed lookup and "signed out" are different answers, and the app keeps them apart.

```mermaid
flowchart TD
  accTitle: Session read path with three outcomes
  accDescr: A read returns found, none or failed. A 401 from the refresh hook is none. A null answer is none only if the signed cookie points at no live row, and any other failure is failed, which answers 503.
  C["Page or route handler"] --> L["getSession or lookupSession"]
  L --> BA["auth.api.getSession,<br/>memoised per render"]
  BA --> R{"What came back?"}
  R -- "a session" --> FOUND["found"]
  R -- "401 from the refresh hook" --> NONE["none: 401 or sign-in"]
  R -- "another error" --> FAIL["failed: 503,<br/>Retry-After 2"]
  R -- "null" --> ROW{"Signed cookie points<br/>at a live row?"}
  ROW -- no --> NONE
  ROW -- "yes, or the row read failed" --> FAIL
```

A null answer is settled with one indexed read (`classifyMissingSession`). The cookie's signature is checked against the first `BETTER_AUTH_SECRETS` entry when rotation is configured, else `BETTER_AUTH_SECRET`.

| Reader                                                             | Answers                                                                                                                                                |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `getSession({ allowUnenrolledOperator? })` in `lib/auth-server.ts` | The session or `null`, and **throws** `SessionLookupFailedError`. Without the option, an operator without 2FA reads as `null`, so inline checks refuse |
| `lookupSession()` in `lib/auth-session-lookup.ts`                  | `found`, `none` or `failed`, always including an unenrolled operator, so the guards can answer with the setup redirect or a 428                        |

The error is a `Refusal` with code `SESSION_LOOKUP_FAILED`, marked expected so it never pages. `apiError()` maps it to 503 with `Retry-After`. A dashboard error boundary retries once by itself before showing the error.

### 3.3 `/get-session` on a failed lookup

The browser asks this endpoint directly, so the route applies the same rule. A 500, or `200 null` while the signed cookie's row is live or unreadable, becomes 503 with `Retry-After: 2`. The BetterAuth client keeps its last session on any non-401, so open tabs do not render signed out during a database blip. When the session really ended (a 401 from the refresh hook, or a missing row), the route expires the cookie. On the 401 path it must, because `customSession` drops BetterAuth's own cookie deletion there.

### 3.4 Access log (CERT-In)

`SessionAccessLog` keeps one row per session until 180 days after it ended: `sessionId` (unique, no foreign key, so the row outlives the `Session`), `userId`, the full `ipAddress`, `userAgent`, `startedAt`, `endedAt` and `endReason`. All writes live in `lib/auth/session-access-log.ts`.

| `endReason`      | Written when                                                     |
| ---------------- | ---------------------------------------------------------------- |
| `SIGN_OUT`       | `/sign-out`                                                      |
| `REVOKED`        | The app or another BetterAuth endpoint deleted the session       |
| `EXPIRED`        | The cap or idle rule, the cleanup job, or a row already expired  |
| `EXPIRED_COOKIE` | A browser presented an expired session and BetterAuth deleted it |
| `UNKNOWN`        | A delete with no endpoint context                                |

- **Start.** `session.create.after` inserts the row on every sign-in path, with the full client IP. `Session.ipAddress` holds only the /64 for IPv6, because BetterAuth masks it for rate limiting.
- **End.** BetterAuth's own deletes are stamped by `session.delete.after`. The app's deletes read the rows first and are stamped with `stampSessionEnds` **after** their transaction commits, so a log failure can never roll back a ban or an erasure. The first stamp wins, and a stamp for a session with no start row creates a full row.
- **Failure.** A failed write is logged, reported to Sentry once per process and never fails the sign-in or sign-out. A database without the table skips the writes, and the cleanup then keeps expired sessions.
- **Erasure.** The user link is set to null and the IP, user agent and times stay until the 180 days pass. The self-serve privacy export lists the user's rows.

The insert also reads the account under a share lock. If it was erased while the sign-in ran, `refuseErasedSession` ends the new session, deletes a provider link the sign-in wrote and answers `404 USER_NOT_FOUND` with no cookie. The check comes after the session insert on purpose: the insert waits for an erasure under way, so a session committed first is deleted by the erasure and a later one is seen here. An ordinary sign-in sends no extra statement. Retention reasons are in the [retention decision](../decisions/2026-11-01-data-retention-windows.md#7-the-session-access-log-amended-2026-11-02).

### 3.5 Device list and revocation

Settings shows where a user is signed in, which is the first tool against account takeover: end the unknown device, then change the password. A password change from Settings signs out every other device and keeps this one.

| Route                                   | Does                                                                                                                        |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/user/sessions`                | Unexpired sessions, newest first, 25 per page (`?cursor=`): a label such as "Chrome on macOS", IP, created, last active     |
| `DELETE /api/user/sessions/[sessionId]` | Ends one. Ownership is in the `WHERE`, so a foreign id answers 200 `{ revoked: 0 }`, not 404. Ending your own signs you out |
| `POST /api/user/sessions/revoke-others` | Ends all but the caller's                                                                                                   |

All three need a session and are limited to 60 requests per 15 minutes per user, with 120 per 15 minutes per IP at the edge. They read through `SESSION_PUBLIC_SELECT` (`lib/auth/session-select.ts`): no token, and the raw user agent never leaves the server. "Last active" is `updatedAt`, about a day for a customer account and every read for a capped one, so the screen never says "active now".

Every app delete of a session goes through `lib/auth/session-revoke.ts`. The one other delete is the cleanup of expired rows.

| Function                    | Used by                                                                                                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `revokeAllUserSessions`     | Ban or suspension, an operator's role change, erasure and self-deletion, TOTP enrolment, operator 2FA reset and recovery, staff "end all", removal or suspension of a member on the organisation's own domain |
| `revokeUserSessionsExcept`  | Sign out other devices                                                                                                                                                                                        |
| `revokeSessionById`         | Device list, staff revoke of one, the lifetime rules, the erased-account refusal                                                                                                                              |
| `revokeEmailDomainSessions` | SSO enforcement sweeps (`lib/sso/session-sweeps.ts`)                                                                                                                                                          |
| `revokeSessionByToken`      | A new sign-in over a live cookie                                                                                                                                                                              |

Other membership changes end no session. A role change or removal shows on the next request, because memberships are re-read every time. Ending a session would interrupt a person mid-call to reach the same result.

### Why the app serves its own device list

**Enforced by** `disabledPaths` and `SESSION_PUBLIC_SELECT`, pinned by `__tests__/security/session-payload-allowlist.test.ts`.

A session token is a key to the whole account. BetterAuth's `listSessions()` returns every device's raw token and its revoke call accepts only a token, so calling them from the browser would put tokens in the page; raising `freshAge` would not change that. The admin plugin's revoke was not usable either: it checks the calling admin's session and cannot join a transaction, and a system revoke has neither.

### Why staff can see sessions and only an admin can end them

**Enforced by** the back-office surfaces `users.read` and `users.moderate`.

Seeing and destroying are different powers, so one combined grant was rejected. `GET /api/admin/users/[userId]/sessions` (`users.read`) shows the newest 25 for takeover tickets and records a `SystemEvent` for each read. `POST …/sessions/revoke` (`users.moderate`, ADMIN only) needs a reason and writes an operations log row. Staff act through the moderation ban instead, and hold no `session:*` permission in the admin plugin. Both routes are limited to 120 requests per 15 minutes per operator. Organisations see nothing: no organisation page lists or counts a member's sessions.

### 3.6 Session states

```mermaid
stateDiagram-v2
  accTitle: Life of one session
  accDescr: A sign-in makes a session active. Reads refresh it. It ends by sign-out, revocation or a lifetime rule, or it expires and is removed by the cleanup job or when its cookie is presented.
  [*] --> Active: sign-in
  Active --> Active: read refreshes, within any cap
  Active --> Ended: sign-out, revoke or new sign-in over it
  Active --> Ended: read finds it idle or past its cap
  Active --> Expired: expiresAt passes
  Expired --> Ended: cookie presented or cleanup job
  Ended --> [*]
```

### 3.7 Housekeeping

Expiry is checked at read time, so cleanup is only hygiene. `cleanupAuthTokens` is the `auth-tokens` job in `lib/cron/cleanup-registry.ts`, run by the ticker daily at 03:00 UTC under a cron lock.

| What                          | How much in one run                                                      |
| ----------------------------- | ------------------------------------------------------------------------ |
| Expired verification rows     | One page of 100 (500 at most with `?limit=`)                             |
| Expired sessions              | Pages until one comes back short or the time budget is spent             |
| Access-log rows past 180 days | The same                                                                 |
| Expired idempotency rows      | One page                                                                 |
| Lapsed invitations            | One page, each moved from `PENDING` by compare-and-set with an audit row |

A session page is deleted and stamped `EXPIRED` in one transaction. The delete repeats the expiry test, so a session refreshed after the read survives, and a failed stamp keeps the page for the next run. A row whose end was never stamped is pruned 210 days after it started. The run has a 16-second start budget and reports `hasMore`; success does not prove the backlog is empty ([housekeeping bounds](../jobs/housekeeping-bounds.md)).

## 4. Data model

The tables authentication owns or reads. `SessionAccessLog` has no foreign key to `Session` on purpose.

```mermaid
erDiagram
  accTitle: Authentication tables
  accDescr: A user has sessions, accounts, at most one two-factor row and passkeys. Organisations own SSO providers, domain claims and SSO settings. The access log and verification rows stand alone.
  User ||--o{ Session : has
  User ||--o{ Account : "signs in with"
  User ||--o| TwoFactor : "operators enrol"
  User ||--o{ Passkey : "operators add"
  Organization ||--o{ SsoProvider : owns
  Organization ||--o{ OrgDomainClaim : proves
  Organization ||--o| OrganizationSSOSettings : sets
  Session {
    string token UK
    datetime createdAt "authentication time if capped"
    datetime updatedAt "last activity"
    datetime expiresAt
    datetime reauthenticatedAt "step-up"
    string impersonatedBy "kept, unused"
  }
  Account {
    string providerId "credential, google, github or SSO"
    string accountId
    string password "bcrypt, credential only"
  }
  Verification {
    string identifier "SHA-256"
    datetime expiresAt
  }
  TwoFactor {
    string secret "encrypted"
    string backupCodes "encrypted"
    int failedVerificationCount
    datetime lockedUntil
  }
  SsoProvider {
    string providerId UK
    boolean domainVerified "staff approval"
    datetime provenAt "first OWNER sign-in"
    string oidcConfig "encrypted"
  }
  SessionAccessLog {
    string sessionId UK
    datetime endedAt
    string endReason
  }
```

## 5. Why the auth tables change only by addition

**Enforced by** the CI step "Auth schema guard" (`scripts/ci/check-auth-schema.ts`), review of each migration, and `0_baseline_01_data_api_lockdown`.

From launch, the auth tables take only new nullable or defaulted columns, new tables and new indexes. A rename, drop, type change or a new `NOT NULL` column without a default needs a decision on this page and a migration plan, for two reasons. Tightening a column rewrites the table under live traffic. And BetterAuth checks the generated Prisma client on its first auth request, failing every `/api/auth/*` call if something it writes is missing. The guard runs BetterAuth's own schema comparison in CI, plus a type check, so an upgrade that needs a column fails there and not in production.

The shape that was fixed, and why some of it looks odd:

- `User.email` has no `lower(email)` index, because BetterAuth lowercases every email before it writes or looks one up.
- `TwoFactor.userId` is unique, one row per user.
- `SsoProvider` cascades with its organisation, and deleting the person who created it only clears `userId`. `samlConfig` stays nullable for later.
- `OrganizationSSOSettings` holds no domain list. Verified `OrgDomainClaim` rows are the only domain truth.
- The Supabase Data API roles hold no grant on `public`, and row-level security is on with no policy. The app connects only as the owner through Prisma, and the anon key is public.

| Considered                                | Why not                                                      |
| ----------------------------------------- | ------------------------------------------------------------ |
| Add loosely now, tighten later            | Each deferred item becomes a table rewrite on live data      |
| Row-level security policies, no revoke    | Nothing reads these tables through the Data API              |
| Diff against the output of BetterAuth CLI | Needs the CLI and a formatter-stable schema file for no gain |

Additions made under the rule include `Session.reauthenticatedAt` and the `Passkey` table (both also declared to BetterAuth, so the guard checks them) and `SsoProvider.provenAt` and `provenByUserId`.

## Where in code

- `lib/auth.ts`, `app/api/auth/[...all]/route.ts`, `app/api/auth/clear-stale-session/route.ts`, `middleware.ts`, `lib/request-ip.ts`.
- `lib/auth/session-lifetime.ts`, `supersede-session.ts`, `session-cookie.ts`, `session-lookup-error.ts`, `session-profiles.ts`, `strip-session-token.ts`.
- `lib/auth-server.ts`, `lib/auth-session-lookup.ts`.
- `lib/auth/session-revoke.ts`, `session-select.ts`, `session-access-log.ts`, `refuse-erased-session.ts`, `cleanup-auth-tokens.ts`.
- `app/api/user/sessions/`, `app/api/admin/users/[userId]/sessions/`.
- Tests: `__tests__/security/session-payload-allowlist.test.ts`, `__tests__/security/session-token-exposure.test.ts`, `__tests__/auth/session-admin-door.test.ts`.

## Deprecated & Superseded Approaches

- **Cookie cache** and its force-fresh reads (`getCachedSession()`, `getSession(true)`, `disableCookieCache`): off for good, delete any copy.
- **Session-generation counter** (`User.sessionGeneration`): gone, every read re-loads memberships.
- **Verification links** (`/verify-email?token=`, `/send-verification-email`): replaced by the 6-digit code, because a mail scanner or another device could open a link.
- **Consumer TOTP**: any credential user could enable it with no UI or recovery; now operators only.
- **Operator cap measured from the row's own `createdAt`**: a password change restarted the 12-hour clock.
- **Expired `Session` rows kept 180 days as the trail**: missed every other way a session ends; `SessionAccessLog` replaced it.
- **A planned `jitEnabled` column**: never added, because an approved provider covering the domain decides just-in-time joining.
- **`jobs/` and `scripts/` twins of the cleanup job**, and `isImpersonated`, `lastSeenAt` or `deviceLabel` columns for the device list.
