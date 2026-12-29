---
title: Auth failure modes
type: how-to
audience: on-call and engineers
status: live
last-reviewed: 2026-12-24
---

# Auth failure modes

This page answers one question: what breaks when something auth depends on fails, and what on-call does. Two rules decide most rows. **Fail open on availability:** a rate-limit store or the breached-password service being down must not stop people signing in. **Never turn "we do not know" into "signed out":** a failed session lookup is a 503 with `Retry-After`, and only a confirmed 401 or 403 ends a session on the client.

## 1. Dependencies

| Failure                                               | What the user sees                                                      | What the code does                                                                                                                                               | On-call                                                                                                                  |
| ----------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Upstash unreachable, slow (over 500 ms) or over quota | Nothing: limits and waits are not enforced                              | Every limiter, the wait and the mail cap fail open, with throttled Sentry events (`auth:rate-limit-store`, `rate-limit:applyRateLimit`, `auth:account-throttle`) | Restore Redis or raise the plan ([Upstash pricing](../upstash/00-pricing-overview.md))                                   |
| Postgres blip or pool exhausted (Netlify's pool is 1) | Tabs stay signed in; actions say we could not confirm the session (503) | `getSession()` throws `SessionLookupFailedError`, guards answer 503 `SESSION_LOOKUP_FAILED`, `/get-session` answers 503 so the client keeps its session          | Check Supabase health and pooler limits                                                                                  |
| Email sending stopped (provider quota or rate limit)  | Sign-up, resend, reset and recovery say we cannot send email right now  | `sendingStopPolicy` refuses with 503 `EMAIL_SENDING_STOPPED` before anything is created                                                                          | See [email](../email/README.md)                                                                                          |
| Resend down or misconfigured                          | A code, reset or setup email does not arrive                            | A code or reset link is retried once after the response, stored redacted and never replayed. **Add staff** reports `setupLinkSent: false`                        | Fix Resend. Users request a new code or link; use **Resend setup link**                                                  |
| Have I Been Pwned unreachable or over 2 s             | Nothing: the password is accepted                                       | Fails open, reports `auth:hibp`                                                                                                                                  | None unless it persists                                                                                                  |
| Cloudflare siteverify unreachable                     | Sign-up, reset and code resend fail; sign-in works                      | The captcha fails closed                                                                                                                                         | Wait for Cloudflare                                                                                                      |
| A cold-instance stall or a lost connection            | "We couldn't reach the sign-in service"                                 | Mapped to `UNREACHABLE` and marked expected, so it does not page (`lib/auth/expected-auth-failures.ts`)                                                          | None                                                                                                                     |
| Google or LinkedIn outage                             | Social sign-in fails                                                    | Nothing special. Users with a password use it; others use **Forgot password** to add one                                                                         | Wait                                                                                                                     |
| A customer's IdP is down                              | Their page does not load, or sign-in returns with an `?error=` code     | No fallback under enforcement, by design                                                                                                                         | Tell the customer. If it stays down, an `ADMIN` turns enforcement off ([SSO](./sso.md#3-enforcement-and-deprovisioning)) |
| Sentry unreachable or over quota                      | Nothing                                                                 | `captureThrottled` limits repeated events                                                                                                                        | Treat it as lost diagnosis, not an auth fault                                                                            |

## 2. Configuration

| Failure                                       | Effect                                                                                        | Fix                                                                                                                                                                               |
| --------------------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET` changed or missing       | Everyone is signed out and operators' authenticator codes stop                                | Never change it in place. Rotate with versioned `BETTER_AUTH_SECRETS` (new first, old kept), so encrypted data still decrypts                                                     |
| `AUTH_CONFIG_ENCRYPTION_KEY` missing or wrong | SSO users cannot sign in, owners see `SSO_PROVIDER_MISCONFIGURED`, and registering is refused | Restore the key. To rotate, follow [the runbook](../enterprise/50-operations/02-runbooks.md#sso-secret-key-rotation)                                                              |
| `BETTER_AUTH_TRUSTED_ORIGINS` wrong           | "This sign-in request was blocked" on a preview                                               | Use the main site, or add the preview origin                                                                                                                                      |
| A column BetterAuth writes is missing         | Every `/api/auth/*` call would fail                                                           | CI's auth schema guard (`scripts/ci/check-auth-schema.ts`) fails the build first. Add the column ([schema rule](./architecture.md#5-why-the-auth-tables-change-only-by-addition)) |
| A BetterAuth endpoint throws                  | A 500 on an auth page                                                                         | BetterAuth swallows it, so `reportAuthLogToSentry` forwards error logs. Read the event tagged `subsystem: auth`                                                                   |
| A page breaks a CSP directive                 | Nothing while report-only, and no report is sent                                              | An enforced build blocks it and reports to Sentry ([runbook](../enterprise/50-operations/02-runbooks.md#content-security-policy-csp))                                             |

| Variable                                                       | Needed for                                                                                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET` or `BETTER_AUTH_SECRETS`                  | Cookie signing (the first entry of the list when set); encryption of authenticator secrets, backup codes and OAuth tokens |
| `BETTER_AUTH_URL`, `NEXT_PUBLIC_APP_URL`                       | Base URL, redirects, the SSO callback URL                                                                                 |
| `BETTER_AUTH_TRUSTED_ORIGINS`                                  | Extra origins, comma-separated                                                                                            |
| `GOOGLE_CLIENT_ID`, `_SECRET`, `LINKEDIN_CLIENT_ID`, `_SECRET` | Social sign-in                                                                                                            |
| `AUTH_CONFIG_ENCRYPTION_KEY` (and `_PREVIOUS` when rotating)   | SSO provider settings, 64 hex characters                                                                                  |
| `UPSTASH_REDIS_REST_URL`, `_TOKEN`                             | Every limiter                                                                                                             |
| `TURNSTILE_SECRET_KEY`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY`       | The captcha                                                                                                               |
| `RESEND_API_KEY`                                               | Codes, reset links and setup emails                                                                                       |
| `NEXT_PUBLIC_SENTRY_DSN`                                       | Error reporting and the CSP report endpoint, read at build time                                                           |

All secrets are listed in [required secrets](../enterprise/50-operations/07-required-secrets.md).

## 3. Operators and sessions that look broken

| What is reported                                                                  | Cause                                                         | Action                                                                                                                    |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| An operator gets 428 or is sent to the setup page                                 | No authenticator yet                                          | Working as designed                                                                                                       |
| An operator cannot finish sign-in                                                 | Lost authenticator                                            | [Recovery](./staff-onboarding.md#6-recovery)                                                                              |
| An operator account is compromised or the person is leaving                       | n/a                                                           | Suspend: it deletes every session at once ([off-boarding](../enterprise/50-operations/02-runbooks.md#staff-off-boarding)) |
| Signed out after 2 idle hours, 12 hours, 1 hour unenrolled, or 24 hours under SSO | The session cap ([lifetimes](./architecture.md#31-lifetimes)) | None                                                                                                                      |
| A stale tab reloads as another account                                            | Another tab signed in as someone else                         | None ([how tabs stay honest](./redirects-and-navigation.md#4-how-tabs-stay-honest))                                       |
| "Confirm it's you" appears on a sensitive action                                  | The session is older than 15 minutes                          | None. A social-only account signs in again                                                                                |
| A route answers 503 or 500, or the error page, during a database blip             | A `getSession()` caller; the thrown error is a 503 refusal    | None                                                                                                                      |
| An SSO sign-in ends on an error code                                              | A claim check refused                                         | Usually the Entra `xms_edov` claim: see [failure answers](./sso.md#6-failure-answers)                                     |

## Where in code

- `lib/auth/rate-limit.ts`, `account-throttle.ts`, `session-lookup-error.ts`, `sending-stop-policy.ts`, `auth-logger.ts`, `expected-auth-failures.ts`, `trusted-origins.ts`.
- `app/api/auth/[...all]/route.ts`, `scripts/ci/check-auth-schema.ts`.

## Deprecated & Superseded Approaches

- **`getSession()` turning a failed lookup into `null`**, so raw callers answered 401 and pages redirected to sign-in during database blips. It now throws a 503 refusal.
- **`/get-session` answering `200 null` on a failed lookup**, which signed every tab out.
- **Relying on `customSession` to answer `200 null`** for every failure: a lookup error is now a 500 and an ended session a 401, which the route and `getSession()` map.
- **Hashing the cookie with `BETTER_AUTH_SECRET` alone**, so a blip under rotated secrets read as "no session".
