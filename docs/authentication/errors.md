---
title: Auth errors
type: reference
audience: engineers changing auth pages or adding an auth refusal
status: live
last-reviewed: 2026-12-24
---

# Auth errors: what a customer is told

This page answers one question: what a customer reads when auth refuses, and how to add a code. One file owns every sentence: [`lib/labels/auth-errors.ts`](../../lib/labels/auth-errors.ts).

## 1. The rules

1. **Sign-in failures are generic.** A wrong email and a wrong password both answer `INVALID_EMAIL_OR_PASSWORD`, and forgot-password and sign-up answer the same for known and unknown addresses.
2. **The server's message is never shown.** `humanizeAuthError` maps a code or a status to our copy. It reads the message only to pick a field out of a `VALIDATION_ERROR`.
3. **The client hands over dates, not strings.** BetterAuth's client turns ISO strings into `Date`, so a schema reading one from an error accepts a `Date`. Test through `authClient`, as `__tests__/auth/sending-stop-screens.test.ts` does.

## 2. Resolution order

`flow` is `signin`, `signup`, `forgot`, `reset` or `verify`.

```mermaid
flowchart TB
  accTitle: How a failure becomes a sentence
  accDescr: A sending stop has its own message. Otherwise a known code supplies the copy, a flow override is merged over it, a 429 adds the wait, and an unknown code falls back on the status and then on the flow.
  E["Error from the auth call"] --> S{"Sending stopped?"}
  S -->|"yes"| ST["Message built from<br/>reason and deadline"]
  S -->|"no"| C{"Code in the<br/>catalog?"}
  C -->|"yes"| O["Catalog copy, plus<br/>the flow override"]
  O --> W["429 adds the wait"]
  C -->|"no"| H{"Status?"}
  H -->|"429"| R["Timed wait"]
  H -->|"401, 403"| J["Request blocked"]
  H -->|"0 or 5xx"| U["Could not reach<br/>the service"]
  H -->|"other"| F["The flow's fallback"]
```

| Step          | Decides                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------- |
| Sending stop  | `EMAIL_SENDING_STOPPED` with its reason and `until`; the deadline prints in the reader's zone                   |
| Code          | `normalizeAuthErrorCode`; `VALIDATION_ERROR` tries the field parser first                                       |
| Flow override | `AUTH_ERROR_COPY_BY_FLOW`, today only the reset-link wording                                                    |
| Wait          | `Retry-After`. BetterAuth sends `X-Retry-After`, which `withRetryAfter` copies and `useRetryAfterCapture` reads |
| Status        | A code-less 401 or 403 from `/api/auth/*` means the request never reached a handler, usually `trustedOrigins`   |

OAuth and SSO callbacks redirect with a lowercase `?error=` code, which is upper-cased, with underscores for spaces, before lookup. An unknown code gets the flow fallback, never the raw string.

## 3. The catalog

Each `AuthErrorCopy` has a `title`, a `description`, and optionally the `field` it renders under, `needsVerification`, and an `action` from a closed set (such as `forgot-password`, `resend-verification`, `switch-to-sso`, `contact-support`, `enroll-2fa`). Invitation keys are picked by the invite page from the response status. A page links the actions it can serve and renders them with `components/auth/AuthErrorAffordance.tsx`. `retry` draws no button, and a dismissed passkey prompt (`isPasskeyCancellation`) shows nothing.

`__tests__/auth/auth-error-callback-codes.test.ts` pins every code the callbacks redirect with, and the codes the auth routes mint, to their own entry.

## 4. Codes this codebase mints

| Code                                                                                   | Minted by                                                                                                | Status        |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------- |
| `PASSWORD_COMPROMISED`, `PASSWORD_TOO_LONG`                                            | `lib/auth/password-policy.ts`                                                                            | 400           |
| `NAME_INVALID`, `INVALID_OTP_TYPE`                                                     | `lib/auth/core-policy.ts`                                                                                | 400           |
| `EMAIL_NOT_VERIFIED`                                                                   | BetterAuth on an unverified sign-in; `user.create.before` on an unverified social email                  | 403           |
| `EMAIL_SENDING_STOPPED`                                                                | `lib/auth/sending-stop-policy.ts`                                                                        | 503           |
| `SSO_REQUIRED`                                                                         | The session veto (`lib/sso/enforce-session.ts`)                                                          | 403           |
| `SSO_EMAIL_DOMAIN_MISMATCH`, `SSO_ACCOUNT_ALREADY_LINKED`, `SSO_ORGANIZATION_INACTIVE` | `lib/sso/account-domain.ts`                                                                              | `?error=`     |
| `SSO_ID_TOKEN_MISSING`, `SSO_EMAIL_NOT_VERIFIED`, `SSO_HOSTED_DOMAIN_MISMATCH`         | `lib/sso/idp-claims.ts`                                                                                  | `?error=`     |
| `SSO_NOT_PROVEN`                                                                       | Turning enforcement on before an owner has signed in                                                     | 409           |
| `SSO_PROVIDER_MISCONFIGURED`                                                           | Provider routes when the stored settings cannot be read                                                  | 200, 409      |
| `STAFF_PASSWORD_SIGN_IN_ONLY`                                                          | The session and account hooks, for operators                                                             | 403           |
| `TWO_FACTOR_REQUIRED`                                                                  | `requireApiAuth` (428); operator `/two-factor/disable`; unenrolled credential or profile change (403)    | 428, 403      |
| `TWO_FACTOR_OPERATORS_ONLY`, `TWO_FACTOR_ALREADY_VERIFIED`, `TRUST_DEVICE_DISABLED`    | `lib/auth/two-factor-policy.ts`                                                                          | 403, 400      |
| `TWO_FACTOR_SECRET_UNREADABLE`                                                         | 2FA verify and the re-auth route, when the stored secret no longer decrypts                              | 422           |
| `PASSKEY_OPERATORS_ONLY`, `PASSKEY_USER_VERIFICATION_REQUIRED`                         | `lib/auth/passkey-policy.ts`                                                                             | 403, 400, 401 |
| `REAUTH_REQUIRED`                                                                      | `lib/auth/step-up.ts`, `requireFreshSession`, `withOpsAction({ stepUp })`                                | 403           |
| `IDENTITY_CHANGED`                                                                     | `requireApiAuth({ expectUser })`, `requireOrgAccess`, `withOpsAction`, and BetterAuth credential changes | 409           |
| `SESSION_LOOKUP_FAILED`                                                                | Guards, `apiError`, `/api/auth/get-session`                                                              | 503           |
| `SELF_RESET_FORBIDDEN`                                                                 | An admin's 2FA reset of themselves                                                                       | 403           |
| `RECOVERY_LINK_INVALID`                                                                | `/two-factor-recovery/confirm`                                                                           | 400           |
| `RATE_LIMITED`                                                                         | Edge and handler limiters                                                                                | 429           |

`INVALID_OTP_TYPE` and `TWO_FACTOR_ALREADY_VERIFIED` have no catalog entry, so the status copy applies. The re-auth route's own refusals (`INVALID_PASSWORD`, `INVALID_CODE`, `TOTP_REQUIRED`, `TOTP_NOT_ENABLED`, `NO_PASSWORD`, `SESSION_EXPIRED`) carry their own sentence, which the dialog shows. The challenge page's codes and next steps are in [operator sign-in](./sign-in-flows.md#3-operator-sign-in-password-and-authenticator). `REAUTH_REQUIRED` and `IDENTITY_CHANGED` are rarely rendered: `fetchWithReauth` and `withReauth` open the dialog and retry once ([step-up](./sign-in-flows.md#5-step-up-proving-it-again)), and `fetchWithIdentity` reloads the tab on 409.

## 5. Adding a code

1. Mint it in exactly one place, with `{ code, message }` on the `APIError` or the JSON body.
2. Add its `entry()` to `AUTH_ERROR_COPY`. A missing entry falls back rather than breaks, and the catalog tests catch it.
3. Ask whether the sentence reveals anything about another person's account. If it does, collapse it into a generic code.

There are no account-state hints after failed attempts, no password lockout code (the per-account wait answers the same 429 as the per-IP limit) and no `forgot` override, which could vary on whether an address exists.

## Where in code

- `lib/labels/auth-errors.ts`, `components/auth/AuthErrorAffordance.tsx`, `components/auth/useRetryAfterCapture.ts`, `lib/email/sending-stop-copy.ts`.
- Tests: `__tests__/auth/auth-error-catalog.test.ts`, `auth-errors.test.ts`, `auth-error-callback-codes.test.ts`, `sending-stop-screens.test.ts`.

## Deprecated & Superseded Approaches

- **Link-verification copy** (`EMAIL_ALREADY_VERIFIED`, "links last 1 hour"): verification is a 6-digit code.
- **`USER_ALREADY_EXISTS`**: sign-up answers a duplicate address like a new one.
- **Split catalog files** (`auth-error-codes.ts`, `auth-errors.catalog.ts`, the code unions) and `SSO_PROVIDER_UNREACHABLE`.
- **Per-account lockout codes** from the graded disclosure gate. Only the 2FA lockout remains.
