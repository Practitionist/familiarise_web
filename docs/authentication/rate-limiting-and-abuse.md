---
title: Rate limiting and abuse controls
type: explanation
audience: engineers and on-call
status: live
last-reviewed: 2026-12-24
---

# Rate limiting and abuse controls

This page answers one question: what slows or refuses abuse of the sign-in surface, on which key, and what happens when a vendor is down.

## 1. Which limiter answers a request

Look for the split: BetterAuth limits its own paths, and the edge middleware limits only routes BetterAuth never sees, so nothing is counted twice.

```mermaid
flowchart TB
  accTitle: Which limiter answers a request
  accDescr: The edge middleware limits app routes, BetterAuth limits its own paths by IP and path, its plugins add Turnstile and a per-account wait, route handlers add per-account limits, and the mail send core caps mail per recipient.
  R["Request"] --> M["Edge middleware:<br/>app routes, per IP"]
  M --> P{"BetterAuth path?"}
  P -->|"yes"| B["BetterAuth limiter:<br/>IP and path"]
  B --> T["Turnstile on mail paths,<br/>wait on sign-in"]
  P -->|"no"| H["Handler limiter:<br/>account, user or IP"]
  T --> C["Mail cap:<br/>per recipient and type"]
  H --> C
```

| Layer                  | Covers                                  | Store                          | Key                              |
| ---------------------- | --------------------------------------- | ------------------------------ | -------------------------------- |
| BetterAuth limiter     | Every `/api/auth/*` endpoint and plugin | Upstash (`customStorage`)      | `sha256(clientIp + "\|" + path)` |
| Edge and handler       | App routes on the auth path             | Upstash (`@upstash/ratelimit`) | IP, user or account digest       |
| Per-account wait       | Wrong passwords for one address         | Upstash                        | Address digest, and with prefix  |
| Per-recipient mail cap | Mail a stranger can aim at an address   | Upstash                        | Address digest and mail type     |

Turnstile, the wait and the mail cap do not depend on the IP alone, so a pool of proxies gets no fresh budget from them. Running the limiter inside BetterAuth covers `/two-factor/*` and any future plugin path, with the router's own path matching.

## 2. The BetterAuth limiter

`lib/auth/rate-limit.ts`. It is always on, previews included (BetterAuth's default is production only). A Lua script runs `INCR` and the first `PEXPIRE` together, so a counter never lacks a TTL. The key is hashed because a path can carry a secret (`/reset-password/:token`). It **fails open**: a Redis error or a reply slower than 500 ms lets the request through and sends a throttled Sentry event (`auth:rate-limit-store`), so a Redis outage never locks everyone out.

The client IP is `x-familiarise-client-ip`, which the edge middleware overwrites on every request, so a client cannot forge it. IPv6 is keyed on the /64. Loopback is skipped outside production. BetterAuth sends only `X-Retry-After`, and `withRetryAfter` copies it into `Retry-After`.

| Path                                   | Budget per IP    | Why                                                                   |
| -------------------------------------- | ---------------- | --------------------------------------------------------------------- |
| `/sign-in/email`                       | 30 / 15 min      | Room for typos, far below a scripted sweep                            |
| `/change-password`, `/verify-password` | 5 / 15 min       | Signed-in guessing                                                    |
| `/two-factor/verify-*`                 | 5 / min          | Code guessing, on top of the account lock                             |
| `/two-factor/*`                        | 10 / min         | Enrolment and backup codes                                            |
| `/passkey/verify-authentication`       | 30 / 15 min      | A full credential                                                     |
| `/passkey/*`                           | 20 / min         | A handful of clicks                                                   |
| `/sign-up/email`                       | 40 / hour        | Sends mail to a typed address                                         |
| `/request-password-reset`              | 20 / hour        | Mails anyone's inbox                                                  |
| `/email-otp/send-verification-otp`     | 40 / hour        | Mails anyone's inbox                                                  |
| `/two-factor-recovery/request`         | 3 / hour         | An admin's emailed recovery link                                      |
| `/reset-password`, `/reset-password/*` | 20 and 10 / hour | Single-use token, the second effectively per token                    |
| `/email-otp/verify-email`              | 40 / 15 min      | A code dies after 5 wrong tries; the password shares the sign-in wait |
| `/two-factor-recovery/confirm`         | 10 / 15 min      | A single-use token                                                    |
| `/sign-in/social`, `/callback/*`       | 30 / 15 min      | Flaky networks retry, and a 429 reads as "Google is broken"           |
| `/sign-in/sso`                         | 300 / 15 min     | Enforcement signs a whole office out behind one NAT address           |
| `/sso/callback/*`                      | 1000 / 15 min    | State and PKCE are single-use, so this only stops floods              |
| `/get-session`, `/sign-out`            | unlimited        | Read on every focus; never strand a user signing out                  |
| anything else                          | 100 / min        | Default                                                               |

The first matching rule wins and `*` matches one segment, so specific patterns come first. The three mail-sending budgets are per address of a network, and a classroom, an office or a mobile carrier can share one, so they are wide: Turnstile and the daily cap per recipient are what stop abuse there. These rules replace the email-code plugin's own default.

A verification code is 6 digits, lives 10 minutes and is stored hashed. Five wrong tries kill it whichever IP sent them, so a distributed guesser gets 5 guesses per code. Only `email-verification` codes can be requested over HTTP (`INVALID_OTP_TYPE` otherwise).

## 3. Edge and handler limiters

Declared with `makeLimiter` in `lib/rate-limit.ts`, each with its budget and Redis prefix. They fail open too. Account keys are digests, because Redis keys are plain text at rest.

| Route                                               | Budget                      | Where   |
| --------------------------------------------------- | --------------------------- | ------- |
| `GET /api/auth/sso/domain-check`                    | 1000 / hour per IP          | Edge    |
| `POST /api/organizations/invitations/accept`        | 60 / hour per IP            | Edge    |
| `GET /api/invitations/preview`                      | 30 / min per IP             | Handler |
| `/api/user/sessions*`, except `/current`            | 120 / 15 min per IP         | Edge    |
| The same                                            | 60 / 15 min per user        | Handler |
| `/api/admin/users/[userId]/sessions*`               | 120 / 15 min per staff user | Handler |
| `POST /api/admin/team/members` and `.../setup-link` | 20 / hour per admin         | Handler |
| `POST /api/user/reauthenticate`                     | 5 / 15 min per user         | Handler |
| `POST /api/auth/two-factor-recovery/request`        | 3 / 24 h per account        | Plugin  |
| `POST /api/user/email-change`                       | 5 / hour per user           | Handler |
| `/api/user/email-change/undo*`                      | 10 / 15 min per IP and door | Handler |
| `/api/privacy/*`                                    | 10 / 15 min per IP and door | Handler |
| `GET /api/referrals/code/check/[code]`              | 10 / min per IP             | Handler |

The app's doors under `/api/mobile/v1` have budgets of their own, listed in [the app's API](../api/mobile-v1.md#4-limits-and-maintenance).

`/current` is exempt because every open tab calls it on focus. The referral check answers only whether the code is valid, the referrer's first name and the programme terms, so it cannot harvest full names.

## 4. Breached passwords

`breachedPasswordCheck` (`lib/auth/password-policy.ts`) runs before `/sign-up/email`, `/change-password`, `/reset-password` and the app's reset by code, so a refused reset does not burn its link. It sends only the first 5 hex characters of the password's SHA-1 to the Have I Been Pwned range API, with `Add-Padding: true`. Any match is refused with `PASSWORD_COMPROMISED`; over 72 bytes is `PASSWORD_TOO_LONG`. After 2 seconds or an error it **fails open** and reports `auth:hibp`. It replaces BetterAuth's own plugin, which fails closed and would turn an outage of that service into a sign-up outage. Operator accounts are created with a random password that is never used, so they are not checked.

## 5. The other controls

### Turnstile

Cloudflare Turnstile guards `/sign-up/email`, `/request-password-reset` and `/email-otp/send-verification-otp`, the endpoints that send mail to an address the caller types. Sign-in has no captcha: it sends nothing until the password matched, and it is the main conversion path.

- **Server.** BetterAuth's `captcha` plugin with provider `cloudflare-turnstile` (`lib/auth/captcha.ts`), with `endpoints` overridden because the default list includes sign-in. It applies to HTTP calls only, so the operator setup link is not affected.
- **Client.** `components/auth/Turnstile.tsx` renders one widget that most visitors never see and sends the token in `x-captcha-response`. A token is single-use and lives 300 seconds, so the widget resets after every submit and renews an idle one. A form with no token yet shows the `MISSING_RESPONSE` copy instead of sending, so it spends no budget. A live region announces the check.
- **When the widget fails.** A blocked script, one that does not answer within 15 seconds, a widget error and a challenge that ran out of time each say so and offer **Try the check again**, which loads it from the start. The form still sends nothing without a token. The second failure on a page writes one `AUTH_CAPTCHA_WIDGET_FAILED` warning, with the reason, to Sentry Logs. An alert on it is a rule made in Sentry (Alerts, on logs with that message, environment `production`).
- **Errors.** No token is 400 `MISSING_RESPONSE`, a refused one 403 `VERIFICATION_FAILED`.
- **Outage.** It **fails closed**: the plugin waits up to 10 seconds for Cloudflare and answers 500, so sign-up, reset requests and code resends stop while sign-in keeps working.
- **Hostname.** When `NEXT_PUBLIC_SENTRY_ENVIRONMENT` is `production`, a token must have been made on the hostname of `BETTER_AUTH_URL`. Previews have a hostname per pull request and get no check.
- **Keys.** With either `TURNSTILE_SECRET_KEY` or `NEXT_PUBLIC_TURNSTILE_SITE_KEY` unset, the plugin is not installed and no widget renders, so the two halves cannot disagree. Production logs `AUTH_CAPTCHA_DISABLED` rather than failing at boot, because a throw in `lib/auth.ts` would take down sign-in.
- **CSP.** `challenges.cloudflare.com` is in `script-src` and `frame-src`.

The contact form checks the same token with its own call and also refuses when the check cannot run ([support intake](../support/01-intake-and-flows.md)). The test-key list, the always-fail secret and the hostname rule live in `lib/turnstile.ts`, which both read. Use Cloudflare's [published test keys](https://developers.cloudflare.com/turnstile/troubleshooting/testing/) locally (`.env.sample` ships the always-pass pair) and on previews, never on production.

### Why a test key on production refuses

**Decided** 5 November 2026. **Enforced by** `turnstileVerifySecret()` in `lib/turnstile.ts`. When the environment is `production` and either key is a published test key, the plugin stays installed but verifies with the always-fail secret, so the three endpoints answer 403 until the real keys are set. One `console.error` and one `AUTH_CAPTCHA_TEST_KEYS_IN_PRODUCTION` log warning per cold start name the variable, and nothing is reported during `next build`. Every outcome is then a refusal, and BetterAuth's own path matching still decides which requests are checked.

| Considered                      | Why not                                                                                 |
| ------------------------------- | --------------------------------------------------------------------------------------- |
| Skip the plugin                 | Fail open: bots could sign up and trigger reset mail                                    |
| Throw while `lib/auth.ts` loads | It serves every route, so a captcha setting would take down sign-in and the back office |

**Example.** A preview's always-pass site key is copied into production. Sign-up is refused until it is replaced; sign-in is untouched.

### The wait after wrong passwords

`lib/auth/account-throttle.ts` slows guessing against one address without letting a stranger lock its owner out. It counts `INVALID_EMAIL_OR_PASSWORD` answers on `/sign-in/email` twice, each in a 15-minute window.

```mermaid
flowchart TB
  accTitle: Growing waits after wrong passwords
  accDescr: Each failure counts for the address and for the address from one network prefix. Ten address failures wait 30 seconds, twenty wait 2 minutes, and forty from one prefix wait 15 minutes there only.
  F["Wrong password"] --> A["Count for the address"]
  F --> N["Count for address<br/>and network prefix"]
  A -->|"10"| W1["Wait 30 s"]
  A -->|"20"| W2["Wait 2 min, the most"]
  N -->|"40"| W3["Wait 15 min,<br/>that network only"]
```

- **Why two counts.** A botnet across many networks can only push the address-wide wait to 2 minutes, which caps stuffing at roughly 25 guesses in 15 minutes per account. The 15-minute wait lands only on the guessing network (/24 for IPv4, /48 for IPv6).
- **Clearing.** A right password, including a pending 2FA challenge, or a completed reset clears the address count and the caller's network count.
- **The answer** is a 429 identical to BetterAuth's own, keyed on the typed address whether or not it exists, so it reveals nothing. It is checked before the password is hashed. There is never a sleep or a permanent lock. It **fails open** and reports `auth:account-throttle`.

**Example.** A stranger sends 40 wrong passwords for Priya Anderson's address. Their next try waits 15 minutes. Priya, on another network, waits at most 2 minutes, and a password reset clears her counts.

### The mail cap

`deliver()` refuses a send when the address already got 5 mails of that type in 24 hours, for the types a stranger can aim: `EMAIL_VERIFICATION`, `PASSWORD_RESET`, `EXISTING_ACCOUNT_SIGN_UP` and `GRIEVANCE_RECEIPT`, plus `STAFF_INVITE`, `TWO_FACTOR_RECOVERY`, `EMAIL_CHANGE_CODE` and `EMAIL_CHANGE_UNDO` in buckets of their own, so a reset flood cannot spend an invitation's budget (`lib/email/recipient-cap.ts`). It fails open. Auth mail leaves after the response, so the pages state the limit instead of saying whether one was dropped. A contact-form receipt is staged inside a transaction, so `POST /api/contact` asks `overRecipientCap()` first and skips only the receipt ([email](../email/README.md)).

### Why the responses reveal no account

- A new address, an existing one and a sign-up that loses the unique race all answer `{ token: null, user }` with the same keys (`canonicalSignUpUser`).
- The owner of an existing address is told ("someone tried to sign up"), not the caller.
- Reset, code and existing-account sends only schedule with `scheduleAfter`, and other auth mail runs in `advanced.backgroundTasks`, so response time does not differ.
- A code is sent only to an existing, unverified account, while the endpoint answers success.

Someone may sign up with an address that is not theirs and a password of their own. That password never becomes usable by the owner's code alone: verifying needs **the code and the sign-up password** (`lib/auth/verification-password.ts`). An owner who did not choose the password is sent to password reset, which replaces it, verifies the address and ends every session. The password is checked before the code is spent and counts towards the same wait as a wrong password at sign-in. A never-verified account is purged after 7 days ([sign-in flows](./sign-in-flows.md#an-account-that-never-verifies)).

Reset and verification identifiers are stored as SHA-256 hashes (`verification.storeIdentifier`), so a leaked table yields no usable link or code.

## 6. Deliberately absent

| Not built           | Why                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------ |
| Captcha on sign-in  | Sign-in sends no mail; the per-account wait covers credential stuffing               |
| Password lockout    | It lets anyone lock out any victim. Growing waits and the operator 2FA lock cover it |
| Email codes as 2FA  | They share a channel with password reset                                             |
| Break-glass account | A standing bypass is a standing target. Recovery is the operator reset paths         |
| Account-state hints | A graded answer tells a caller which accounts exist                                  |

## 7. Accepted risks

| Risk                 | What can happen                                                                                | Why it is accepted                                                                                                            |
| -------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| TOTP replay window   | The plugin verifies one step either side with no used-code guard, so a code lives about 90 s   | The password is still needed, and 5 codes per challenge plus 10 failures per account bound guessing. Passkeys resist phishing |
| 2FA lockout by abuse | Anyone with an operator's password can spend 10 wrong codes and pause their 2FA for 15 minutes | It needs the password, and the lockout email makes the attempt visible                                                        |

## 8. Adding a limit

- **A BetterAuth path:** add a rule to `AUTH_RATE_LIMIT_RULES`, specific patterns first. Nothing else is needed.
- **Anything else:** `makeLimiter` in `lib/rate-limit.ts`, then an edge rule in `middleware.ts` (by IP) or a call in the handler (by account or token, hashing any address).

## Where in code

- `lib/auth/rate-limit.ts`, `account-throttle.ts`, `password-policy.ts`, `password-rules.ts`, `captcha.ts`, `core-policy.ts`.
- `lib/turnstile.ts`, `lib/rate-limit.ts`, `middleware.ts`, `lib/email/recipient-cap.ts`, `recipient-cap-policy.ts`, `components/auth/Turnstile.tsx`.

## Deprecated & Superseded Approaches

- **Verification-link limits.** Those endpoints are off; a typed code replaced them.
- **Awaited auth mail**, which made response time reveal whether an account existed.
- **SSO budgets of 20 and 30 per 15 minutes**, which an office-wide sign-out exhausted.
- **IP keys read from `x-forwarded-for` or `x-nf-client-connection-ip` in Node.** Client-controlled, or the edge's own address, which shared every budget among all visitors. Read only the stamped header.
- **Per-IP-only limits and a 15-minute wait per address from anywhere**, which a stranger could re-arm to keep an owner out.
- **Hourly mail caps in `lib/auth.ts`** and an existing-account limiter, replaced by the daily cap inside `deliver()`.
