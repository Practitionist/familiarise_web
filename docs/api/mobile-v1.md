---
title: The app's API, version 1
type: reference
audience: engineers of the website and of the app
status: live
last-reviewed: 2026-12-28
---

# The app's API, version 1

This page answers one question: what the phone app may call on the website, and what it gets back. The app calls only `/api/mobile/v1`. The website's other routes serve its own pages and change without notice.

**Frozen means:** a field here is never renamed, removed or given another meaning. A field may be added. Anything else becomes a `v2` beside it. Names are the website's own words, ids are UUIDs, times are UTC with `Z` and money is an integer that ends in `Paise`.

A door is thin. It signs the person in, checks the input, calls the function the website itself uses, and picks fields. It never repeats a rule.

## 1. The token

A door that opens a session answers a token. The app keeps it and sends it back unchanged as `Authorization: Bearer <token>`. It is the signed value of the website's session cookie, so every session rule of the website holds for it, and it stays the same while the session slides. Only a password change gives a new one.

```mermaid
flowchart LR
  accTitle: How a token becomes a session
  accDescr: Edge middleware drops the cookie of a request to the app's API and puts the bearer token in its place. The door's guard then reads the session as every other route does.
  A["App<br/>Authorization: Bearer"] --> M["Edge middleware:<br/>drop Cookie,<br/>token becomes the cookie"]
  M --> G["requireMobileUser:<br/>session, ban, role"]
  G --> S["The website's<br/>own functions"]
```

- The translation happens under exactly `/api/mobile/v1`, on a path of plain segments. A token on any other path is ignored.
- A browser's cookie under `/api/mobile/v1` is ignored.
- Middleware marks each request it treated this way, and a door answers 404 without the mark. A host may tidy a path such as `/api//mobile/v1` after middleware has read it.
- No door ever sends `Set-Cookie`. The token is in the JSON body of the four doors that open a session, and nowhere else.

| The caller                    | Answer of every signed-in door                                 |
| ----------------------------- | -------------------------------------------------------------- |
| No session, or one that ended | 401 `UNAUTHENTICATED`                                          |
| A suspended account           | 403 `ACCOUNT_SUSPENDED`                                        |
| A `STAFF` or `ADMIN` account  | 403 `OPERATOR_ACCOUNT_WEB_ONLY`                                |
| The session could not be read | 503 `SESSION_LOOKUP_FAILED`. It says nothing about the session |

## 2. Doors

Bodies are JSON. Answers have `Cache-Control: private, no-store`. The strict response schemas are in `schemas/mobile/v1/`, and `schemas/mobile/v1/examples/` has one example per answer, the same files the app's tests read.

| Door                                | Body                                     | Answer                                                          |
| ----------------------------------- | ---------------------------------------- | --------------------------------------------------------------- |
| `GET /config`                       | none, no sign-in                         | 200: oldest app version, sign-in methods, features              |
| `POST /auth/sign-up`                | `name`, `email`, `password`              | 202, no body. The same for a new and for a known address        |
| `POST /auth/verify-email`           | `email`, `code`, `password`              | 200 with a token                                                |
| `POST /auth/resend-code`            | `email`                                  | 202, no body                                                    |
| `POST /auth/sign-in`                | `email`, `password`                      | 200 with a token                                                |
| `POST /auth/google`                 | `idToken`, `nonce`                       | 200 with a token                                                |
| `POST /auth/forgot-password`        | `email`                                  | 202, no body                                                    |
| `POST /auth/reset-password`         | `email`, `code`, `newPassword`           | 204. Every session of the account ends                          |
| `POST /auth/change-password`        | `currentPassword`, `newPassword`         | 200 with a **new** token. Every other session ends              |
| `GET /auth/session`                 | none                                     | 200: `session.expiresAt` and `user`                             |
| `POST /auth/sign-out`               | none                                     | 204, also when the session is already over                      |
| `GET /auth/sessions`                | none                                     | 200: a list of devices                                          |
| `DELETE /auth/sessions/{id}`        | none                                     | 204, also for an id that is not one of the person's             |
| `POST /auth/sessions/revoke-others` | none                                     | 204                                                             |
| `GET /onboarding`                   | none                                     | 200: where the person stands, what is missing, the form's rules |
| `POST /onboarding`                  | the answers and consent                  | 200: the person, and whether the expert check was filed         |
| `POST /onboarding/gate`             | `dateOfBirth` and consent                | 200, for an invited person or a member of an organisation       |
| `POST /onboarding/expert`           | the answers and consent                  | 200: adds the expert side to a finished person                  |
| `GET /onboarding/draft`             | none                                     | 200: the kept answers, or `draft: null`                         |
| `PUT /onboarding/draft`             | `baseVersion`, `path`, `step`, `answers` | 200: the new `version`                                          |
| `DELETE /onboarding/draft`          | none                                     | 204                                                             |

**Lists** take `?limit` (20 when absent, at most 50) and `?cursor`, and answer `{ items, nextCursor }`, newest first. `nextCursor` is null on the last page.

**A device's `label`** is made from the `User-Agent` of its sign-in. `Familiarise/1.0.0 (Android 14; Google Pixel 8)` becomes "Familiarise app on Google Pixel 8".

### Rules of the sign-in doors

- **Verifying needs the code and the sign-up password**, as on the web ([sign-in flows](../authentication/sign-in-flows.md)).
- **The reset is by code.** The web sends a link, and the code's own paths under `/api/auth` stay off. A code is 6 digits, lives 10 minutes and takes 5 tries. An account that only ever used Google gets its first password this way.
- **Changing the password** counts the right current password as the fresh proof the change needs. Every other sensitive action still asks for proof from the last 15 minutes.
- **Google** signs in an existing account and never creates one. The app gives Google the lower-case hexadecimal SHA-256 of a random nonce and sends the nonce itself. A token opens one session, and `/api/auth` takes no ID token.
- **Google is added to an account** by email only when Google runs the mailbox, as on the web.
- **An organisation that enforces its own sign-in** is answered with 403 `SSO_REQUIRED`.

### Rules of the onboarding doors

- **One set of rules.** The doors call the web wizard's own functions, and `missing` is found by the submit's own schemas ([onboarding](../onboarding/README.md)).
- **Answers are flat, by the wizard's names** (`ANSWER_FIELDS` in `schemas/mobile/v1/onboarding.ts`), the same in a draft and in a submit. A date of birth is `YYYY-MM-DD`, weekly hours are minutes after midnight UTC, and `timezone` is required because a server cannot guess it. The email is always the account's.
- **State.** `GATE` is an invited person or an organisation's member, who gives a date of birth and consent only. `WIZARD` is everybody else who has not finished. `COMPLETE` with `canAddExpert` may add an expert profile.
- **Steps have names, not numbers.** A web draft at "Your hours" opens in the app at `availability`.
- **One draft for both.** A save names the version it started from. When the web saved meanwhile, the answer is 409 `DRAFT_CONFLICT` and the newer answers stay. Consent is asked at the submit and never kept.
- **The three submits need an `Idempotency-Key`** of 10 to 255 characters. A repeat with the same key and body does nothing and answers the same. A refusal frees the key.
- **An expert needs a field, a description and one weekly time or date** to finish, as in the web wizard. A draft may lack anything. Documents for the expert check can wait: `verification` is then `DEFERRED`.

**Example.** Priya starts as an expert on her laptop, stops at "Your hours" and opens the app. `GET /onboarding` answers `draft.step: "availability"` and lists `weeklySlots`, `termsAccepted` and `privacyAccepted` as missing. She adds Monday 09:30 to 10:30 IST (240 to 300), accepts the terms and submits.

**Example.** Priya Anderson signs in on her phone on Monday 11 January 2027 at 10:00 IST and gets a token whose session ends on 10 February. At 18:00 she changes her password: her laptop is signed out, the phone's old token stops working, and the answer holds the token the phone uses from then on.

## 3. Errors

Every answer of a door or of the edge that is not 2xx has one shape:

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "Check the marked fields.",
    "fields": { "email": ["Enter an email address."] }
  },
  "requestId": "019b5c21-44e7-7d90-9c2b-a1f5e0736b66"
}
```

`code` never changes, `message` may. `fields` names the fields a refusal is about. `requestId` is in the server's log beside the code. On a call that carries a token, 401 always means that the session is over. The other two 401 codes, `INVALID_CREDENTIALS` and `INVALID_ID_TOKEN`, come only from sign-in and Google, which are called without one. A method that a path does not have is the one exception to the shape: Next answers 405 without a body.

| Status | Code                                             | Meaning                                                                     |
| ------ | ------------------------------------------------ | --------------------------------------------------------------------------- |
| 400    | `INVALID_ID`                                     | An id in the path or a cursor is not an id                                  |
| 401    | `INVALID_CREDENTIALS`                            | Sign-in: the email or the password is wrong                                 |
| 401    | `INVALID_ID_TOKEN`                               | The Google token did not verify, or was used before                         |
| 403    | `INVALID_CREDENTIALS`                            | Verify: not the password this account signed up with                        |
| 403    | `EMAIL_NOT_VERIFIED`                             | Sign-in: the password is right, and a new code was mailed                   |
| 403    | `PROVIDER_EMAIL_NOT_TRUSTED`                     | Google does not run this mailbox. The same whether or not an account has it |
| 403    | `ACCOUNT_NOT_LINKED`                             | An account has this address and Google may not be added to it               |
| 403    | `SSO_REQUIRED`                                   | The person's organisation has its own sign-in                               |
| 404    | `NO_ACCOUNT_FOR_GOOGLE`                          | No account goes with this Google sign-in, and none is created               |
| 404    | `NOT_FOUND`                                      | No such door                                                                |
| 400    | `IDEMPOTENCY_KEY_REQUIRED`                       | An onboarding submit without a key                                          |
| 403    | `GATE_NOT_ELIGIBLE`                              | The gate is for invited people and members                                  |
| 409    | `DRAFT_CONFLICT`                                 | A newer draft was saved on another device                                   |
| 409    | `ALREADY_ONBOARDED`                              | Onboarding was finished before, with another path or on another device      |
| 409    | `EXPERT_NOT_AVAILABLE`, `IDENTITY_ALREADY_ADDED` | The person may not add an expert profile, or has one                        |
| 409    | `PHONE_TAKEN`                                    | Another account has this phone number                                       |
| 409    | `IDEMPOTENCY_IN_FLIGHT`                          | The first request with this key is still running                            |
| 422    | `IDEMPOTENCY_KEY_REUSED`                         | The key was used with another body                                          |
| 422    | `INVALID_SELECTION`, or a code of the hours      | A choice or a time the website does not take                                |
| 409    | `NO_PASSWORD`                                    | Change password: the account has none yet                                   |
| 422    | `VALIDATION_FAILED`                              | A field is missing or breaks a rule                                         |
| 422    | `INVALID_CREDENTIALS`                            | Change password: the current password is wrong                              |
| 422    | `INVALID_CODE`                                   | The code is wrong and can be tried again                                    |
| 422    | `CODE_EXPIRED`                                   | No code can be tried any more                                               |
| 422    | `PASSWORD_COMPROMISED`                           | The new password is in a known breach                                       |
| 429    | `RATE_LIMITED`                                   | Too many requests. `Retry-After` says how long to wait                      |
| 429    | `TOO_MANY_CODES`                                 | Too many codes for this address. `Retry-After` says how long to wait        |
| 500    | `INTERNAL_ERROR`                                 | A fault, reported to Sentry                                                 |
| 503    | `EMAIL_UNAVAILABLE`                              | The site cannot send mail                                                   |
| 503    | `PROVIDER_UNAVAILABLE`                           | Google sign-in is not set up on this server                                 |
| 503    | `MAINTENANCE`                                    | The site is in maintenance                                                  |

## 4. Limits and maintenance

A door calls Better Auth directly, so the limiter, the captcha and the origin check of `/api/auth` do not run for it. The doors have their own budgets in Upstash. Addresses are stored as digests, and a budget is counted for every address, known or not. A mobile carrier puts many phones behind one IP address, so budgets per IP are wide.

| Budget                     | Covers                                                 | Key                 |
| -------------------------- | ------------------------------------------------------ | ------------------- |
| 600 / min                  | The whole API, at the edge                             | IP                  |
| 100 / 15 min for each door | Sign-in, verify, Google, reset                         | IP (IPv6: the /64)  |
| 40 / hour for each door    | Sign-up, resend, forgot                                | IP (IPv6: the /64)  |
| 5 codes / hour             | Verification codes, and apart from them reset codes    | Address             |
| 10 wrong tries / 15 min    | Sign-in and verify together, and apart from them reset | Address and network |
| 20 wrong codes / day       | Verify                                                 | Address             |
| 5 / 15 min                 | Change password, shared with the web's step-up dialog  | Person              |
| 60 / 15 min                | The devices, shared with the web's list                | Person              |

The website's own wait after wrong passwords and its daily cap on mail to one address apply on top ([rate limiting](../authentication/rate-limiting-and-abuse.md)).

**Maintenance.** `/config`, `/auth/session` and `/auth/sign-out` answer in every phase, so an app is never signed out by maintenance. While the site is offline, every other door answers 503 `MAINTENANCE`. While only bookings and money are frozen, the sign-in doors stay open, like `/api/auth`. A new write is blocked in that phase unless it is declared open; the test below fails when it is neither.

## 5. Adding a door

1. Write the route with `mobileDoor` and, for a signed-in person, `requireMobileUser` (`lib/mobile/v1/door.ts`).
2. Put a strict response schema in `schemas/mobile/v1/` and one example in `schemas/mobile/v1/examples/`, and add both to `__tests__/mobile/contract.test.ts`. The app's repository gets the same file.
3. Give a write its line in `WRITE_BLOCKED_IN_DEGRADED` (`lib/maintenance-edge.ts`).
4. Test the door through the middleware, as `__tests__/db/mobile-auth-doors.db.test.ts` does.
5. Add it to this page.

## Where in code

- `app/api/mobile/v1/`, `schemas/mobile/v1/`, `lib/mobile/v1/`.
- `middleware.ts`, with `lib/mobile/v1/bearer.ts` and `path.ts`.
- `lib/onboarding/`, shared with the web wizard.
- `lib/auth/browser-cookies.ts`, `mobile-google-policy.ts`, `password-reset-code.ts`, `record-reauthentication.ts`.
- Tests: `__tests__/mobile/`.

## Deprecated & Superseded Approaches

- **The app's own backend**, which read this database and issued its own tokens. The app moves to this API, and a session of one is unknown to the other.
- **`cancellation-api-mobile.md` and `support-tickets-mobile.md`**, guides that told the app to call the website's own routes with a bearer token. Those routes never read one.
- **Better Auth's `bearer` plugin**, considered for the token. It works for the whole site, and this one is wanted on one path only.
