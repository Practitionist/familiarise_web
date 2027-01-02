---
title: Sign-in flows
type: explanation
audience: engineers changing a sign-in, sign-up or credential flow
status: live
last-reviewed: 2026-12-25
---

# Sign-in flows

This page answers one question: what happens, step by step, on each way in and each credential change. What a session then is, and how long it lasts, is in [architecture](./architecture.md). Where the browser goes afterwards is in [redirects and navigation](./redirects-and-navigation.md). Organisation single sign-on is in [SSO](./sso.md).

| Who              | Ways in                                                        |
| ---------------- | -------------------------------------------------------------- |
| Customer account | Email and password, Google, LinkedIn, their organisation's SSO |
| Operator         | Email and password plus an authenticator code, or a passkey    |

Three rules hold on every page under `/auth/`. A refusal stays on the page, under its field until that field is edited, or in a box until the next try. A reset link that cannot work says why and waits for the person. Sign in offers Google and LinkedIn first, then email, with company sign-in and the staff passkey folded under **Work or staff sign-in**.

## 1. Sign-up, the code and sign-in

Verifying needs the emailed code and the password chosen at sign-up, so whoever verifies holds both. Look for the two answers that do not reveal whether an address has an account.

```mermaid
sequenceDiagram
  accTitle: Email sign-up, verification code and later sign-in
  accDescr: Sign-up answers the same for a new and an existing address. The code verifies the address and opens a session. A later sign-in is refused generically for a wrong password and mails a new code to an unverified account.
  participant B as Browser
  participant A as BetterAuth
  participant D as Postgres
  participant M as Resend
  B->>A: POST /sign-up/email (name, email, password)
  alt password breached or over 72 bytes
    A-->>B: 400
  else new address
    A->>D: User unverified, credential Account
    A-)M: 6-digit code
    A-->>B: 200, token null
  else address already registered
    A-)M: "someone tried to sign up" notice
    A-->>B: 200, same shape
  end
  B->>A: POST /email-otp/verify-email (code, password)
  A->>D: emailVerified true, new Session
  A-)M: welcome
  A-->>B: cookie
  B->>A: later, POST /sign-in/email
  alt wrong email or password
    A-->>B: 401 INVALID_EMAIL_OR_PASSWORD
  else right password, unverified
    A-)M: new code
    A-->>B: 403 EMAIL_NOT_VERIFIED
  else ok
    A->>D: session gate, new Session
    A-->>B: cookie
  end
```

| Step            | Rules                                                                                                                                                                                                                                                                              |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-up         | Turnstile token, then the breach and 72-byte check, then a safe display name (`NAME_INVALID`). The breach check sends only a 5-character SHA-1 prefix to Have I Been Pwned, waits 2 seconds and **fails open**                                                                     |
| Duplicate       | A new, an existing and a race-lost sign-up all answer `200 { token: null, user }` with the same keys                                                                                                                                                                               |
| Code            | Needs the sign-up password too, which the page keeps in memory and asks for after a reload. 6 digits, 10 minutes, 5 wrong tries. A code goes only to an existing, unverified account. The page starts a 60-second resend cooldown and never sends on load                          |
| Sending stopped | While email sending is stopped, sign-up, resend, reset request and the ADMIN second-factor recovery request are refused with `EMAIL_SENDING_STOPPED` before anything is created; an unverified sign-in gets the same answer and no code. The refusal is the same for every address |
| Wrong password  | The answer is generic. Repeated failures for one address earn a growing wait ([rate limiting](./rate-limiting-and-abuse.md)). There is no permanent password lockout                                                                                                               |

**Example.** Priya Anderson signs up on Monday 11 January 2027 at 10:00 IST and gets a code that expires at 10:10. She mistypes it at 10:02 (`INVALID_OTP`), closes the laptop, and returns on Tuesday. Signing in with her password mails a fresh code and lands her on the verify page. She enters it and is signed in.

### Consent and welcome

The welcome goes out at the **first proven address**, never before (`lib/auth/account-lifecycle.ts`). No sign-in or verification step records consent; onboarding asks for it.

| Account          | Where consent is asked and recorded                                    | Welcome mail |
| ---------------- | ---------------------------------------------------------------------- | ------------ |
| Email sign-up    | The onboarding wizard, or the gate for someone an organisation invited | Yes          |
| Google, LinkedIn | The same                                                               | Yes          |
| Organisation SSO | The onboarding gate                                                    | Yes          |
| Operator         | The back office, on first visit                                        | No           |

An account created now holds none of the sign-up purposes until onboarding, so `checkConsent` answers no for each, and the account [cannot book or buy](../onboarding/02-identity-and-org-permutations.md#6-what-waits-for-onboarding).

A "new sign-in method linked" mail goes out only when a provider is added to an account that already had another way in.

### An account that never verifies, or never finishes

```mermaid
stateDiagram-v2
  accTitle: An account until it is onboarded or purged
  accDescr: A new email account stays unverified while codes are resent. A correct code or a completed reset verifies it, and onboarding finishes it. With nothing attached, an unverified account is deleted after seven days and an unfinished one after thirty.
  [*] --> Unverified: sign-up
  [*] --> Verified: Google, LinkedIn or SSO
  Unverified --> Unverified: resend or sign-in mails a code
  Unverified --> Verified: correct code
  Unverified --> Verified: completed password reset
  Unverified --> Deleted: 7 days, nothing attached
  Verified --> Onboarded: wizard or gate
  Verified --> Deleted: 30 days, nothing attached
  Onboarded --> [*]
  Deleted --> [*]
```

The `purge-unverified-users` job runs daily at 03:35 UTC and takes up to 200 accounts (`lib/auth/purge-unverified-users.ts`). Both windows count from the account's creation.

| Account                                     | Window  | Sign-in methods                |
| ------------------------------------------- | ------- | ------------------------------ |
| Address never verified                      | 7 days  | A password and no other method |
| Verified, `onboardingCompleted` still false | 30 days | Any                            |

It deletes only a `USER` account with no profile, booking, payment, invoice, referral or credit, membership, erasure request, grievance, support case, report or product purchase. A verified account is also spared while an invitation to its address is pending. The delete repeats these conditions, so a user who verifies, finishes or books mid-run survives. A date of birth refused as under 18 is never stored, so those accounts leave by the same rule. One its owner chose to keep stays 12 months more. An account that something keeps is [erased after 12 months unused](../compliance/07-contacts-invitations-and-sign-in-data.md#unfinished-accounts-nobody-uses).

Consent records outlive a verified account, withdrawn and under a pseudonym, and so does its session access log, without the user link. Stored mail to the address is redacted, and a newsletter subscription confirmed before the account existed stays; one linked to the account ends with it. Everything else goes. Uploaded files are staged with the delete as an erasure `STORAGE` step, which the erasure retry sweep repeats until they are confirmed gone.

**Example.** Rohan signs up with Google on 1 March and closes the wizard. His account is deleted on 31 March, unless a referral code he used keeps it.

### Why no session before the address is proven

**Enforced by** `requireEmailVerification` and `requireLocalEmailVerified`. Without it, someone could register a victim's address first and be linked into the account when the victim later signed in with Google. It also lets a duplicate sign-up answer exactly like a new one.

### Why a code and not a link

**Enforced by** `emailOTP` with `overrideDefaultEmailVerification`, and the link routes in `disabledPaths`. A link can be opened by a mail scanner or on another device, which proves neither the password nor the tab. A code alone would also activate a password that somebody else chose for the address, so the password is asked for with it. In local development the code is printed to the server console.

## 2. Google and LinkedIn

`POST /sign-in/social` redirects to the provider and the provider returns to `/api/auth/callback/<provider>`. A button renders only when the provider's client id and secret are set.

| Situation                                       | Outcome                                                                                   |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------- |
| New address, provider says it is verified       | A verified account with no password                                                       |
| New address, provider says it is unverified     | Refused, `EMAIL_NOT_VERIFIED`                                                             |
| Existing account, and Google runs the mailbox   | Linked. Google runs `@gmail.com` and Workspace addresses (the `hd` claim)                 |
| Existing account, any other verified address    | Refused, `LINK_FROM_SETTINGS`: sign in the usual way, then connect it in account settings |
| Existing password account that never verified   | Refused, `ACCOUNT_NOT_LINKED`; the message sends the user to password reset               |
| The account is an operator                      | Refused, `STAFF_PASSWORD_SIGN_IN_ONLY`, both at linking and at session creation           |
| The email domain is enforced by an organisation | Refused, `SSO_REQUIRED` ([SSO](./sso.md))                                                 |

**Enforced by** `identityPolicy` (`user.validateUserInfo`), which runs before any row is written, on the redirect and on the ID-token route. An address on a domain that enforces SSO is refused there too, and at email sign-up, so no unusable account is left behind.

There is no `trustedProviders`: a trusted provider would link into an existing account on its email claim alone. To add a provider, add it to `AUTH_PROVIDERS` in `lib/auth-providers.ts`, add its icon in `components/auth/auth-icons.tsx` and set `<ID>_CLIENT_ID` and `<ID>_CLIENT_SECRET`. Only add one that asserts a verified email, and decide in `lib/auth/identity-policy.ts` whether it runs the mailboxes it vouches for. LinkedIn does not, so it never links by email alone.

### Google sign-in on a deploy preview

Google accepts only registered addresses, with no wildcard, so a preview's own address is refused with `redirect_uri_mismatch`. A preview therefore goes through the dev site, with Better Auth's OAuth proxy:

1. The preview sends the visitor to Google with the dev site's callback address.
2. Google answers `dev.familiarisenow.com`. It exchanges the code, creates no user or session, and sends the profile back encrypted, valid for one minute.
3. The preview creates the user and the session.

The dev site must run a build with the proxy, and previews and `dev` must share one `BETTER_AUTH_SECRET`. **Enforced by** `previewSocialSignIn`, which returns nothing in production, where a preview could otherwise finish a sign-in.

## 3. Operator sign-in: password and authenticator

An operator is set up by an admin and starts with a set-password link ([staff onboarding](./staff-onboarding.md)). Look for where the password alone stops being enough.

```mermaid
sequenceDiagram
  accTitle: Operator sign-in with a password and an authenticator code
  accDescr: A correct password for an enrolled operator gives only a ten minute challenge, completed by a code. An unenrolled operator gets a one hour session confined to the setup page until the authenticator is confirmed.
  participant B as Browser
  participant A as BetterAuth
  participant D as Postgres
  B->>A: POST /sign-in/email
  alt enrolled
    A->>D: delete the password-only session
    A-->>B: twoFactorRedirect and a 10 minute challenge
    B->>A: POST /two-factor/verify-totp or verify-backup-code
    alt wrong code
      A-->>B: INVALID_CODE or INVALID_BACKUP_CODE
    else ok
      A->>D: new Session, 12 h cap
      A-->>B: cookie
    end
  else not enrolled
    A->>D: new Session, 1 h cap
    A-->>B: cookie, only the setup page opens
    B->>A: /two-factor/enable (password), then verify-totp
    A->>D: end every session, mail the operator
    A->>D: new Session keeping the sign-in time, 12 h cap
  end
```

| Code                                 | When                                                        | Next step                                    |
| ------------------------------------ | ----------------------------------------------------------- | -------------------------------------------- |
| `INVALID_CODE`                       | Wrong authenticator code                                    | Try again                                    |
| `INVALID_BACKUP_CODE`                | Wrong backup code                                           | Try again                                    |
| `TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE` | 5 wrong codes on one challenge                              | **Sign in again**                            |
| `INVALID_TWO_FACTOR_COOKIE`          | The 10-minute challenge expired, or another tab finished it | Sign in again, or go on if already signed in |
| `ACCOUNT_TEMPORARILY_LOCKED`         | 10 consecutive wrong codes: verification pauses 15 minutes  | Wait; a lockout email was sent               |
| `TWO_FACTOR_SECRET_UNREADABLE`       | The stored secret cannot be decrypted with the current key  | An admin reset; guessing is not counted      |

Accepted risks (replay of a code, lockout used to block someone) are in [rate limiting](./rate-limiting-and-abuse.md#7-accepted-risks).

Rules that hold around the two factors:

- Trusted devices are refused (`TRUST_DEVICE_DISABLED`): one would let a stolen password skip the authenticator.
- A session that already passed 2FA cannot verify codes again over HTTP (`TWO_FACTOR_ALREADY_VERIFIED`), because the lockout counter would not apply to it.
- Before enrolment, `/change-password`, `/change-email` and `/update-user` answer 403 `TWO_FACTOR_REQUIRED`, so the password alone cannot take the account.
- An operator cannot disable 2FA, and nobody else can enable it (`TWO_FACTOR_OPERATORS_ONLY`).
- Enrolment issues 10 backup codes, shown once.
- With no authenticator and no backup code left, an ADMIN asks for an emailed link ([staff onboarding](./staff-onboarding.md#6-recovery)) and a STAFF member asks an admin to reset.
- The challenge page first checks for a session, because the challenge cookie is one per browser.

Only these endpoints can create an operator session (`lib/auth/operator-session-policy.ts`): `/sign-in/email`, the two code verifications, passkey verification and `/change-password`, which re-issues a session that already passed both factors. Any other path, including a future plugin's, is refused with `STAFF_PASSWORD_SIGN_IN_ONLY`.

**Example.** A new admin, `qa-admin-1@qa.familiarise.invalid`, sets a password at 09:00 IST, signs in, and is held on the setup page. They scan the QR code and enter a code at 09:05. Every session ends, a new one is minted that keeps 09:00 as its start, and it ends at 21:00.

### Why operators use only these two ways in

**Enforced by** `refusesOperatorSession` and `refusesOperatorAccount`. The two-factor plugin challenges only the password sign-in, so a Google, LinkedIn or SSO callback would create a full session with no second factor. An allowlist of paths was chosen so that a new plugin cannot open a door by being added. Customer accounts have no TOTP, because there is no screen or recovery for it and social and SSO sign-ins would not challenge it.

## 4. Passkey sign-in (operators)

A passkey is a full sign-in of its own, with the device's PIN or biometrics as the second factor.

```mermaid
sequenceDiagram
  accTitle: Operator passkey sign-in
  accDescr: The browser asks for a challenge, the device verifies the user, and the server accepts only a verified passkey owned by an enrolled operator before making a 12 hour session.
  participant B as Browser
  participant A as BetterAuth
  participant D as Postgres
  B->>A: generate-authenticate-options
  A-->>B: WebAuthn challenge, user verification required
  B->>B: PIN or biometrics
  B->>A: verify-authentication
  A->>D: is the owner an enrolled operator?
  alt device did not verify the user
    A-->>B: PASSKEY_USER_VERIFICATION_REQUIRED
  else owner is not an enrolled operator
    A-->>B: PASSKEY_OPERATORS_ONLY
  else ok
    A->>D: session gate, 12 h cap
    A-->>B: cookie, no code prompt
  end
```

- Only an operator who has enrolled TOTP can register one, and registration needs a fresh session and never creates a session.
- A passkey saved while its session was ending is removed again, and the request answers `SESSION_EXPIRED`.
- The relying party is `BETTER_AUTH_URL` and resident keys are required.
- TOTP stays mandatory as the recovery factor. An admin's 2FA reset deletes the passkeys.

## 5. Step-up: proving it again

A gated change needs a session that was opened, or re-proven, within the last 15 minutes (`lib/auth/step-up.ts`, `Session.reauthenticatedAt`).

```mermaid
sequenceDiagram
  accTitle: Step-up before a sensitive change
  accDescr: A stale session is refused with REAUTH_REQUIRED, the dialog collects the password and for operators a code, the session is stamped and the original request is retried once.
  participant B as Browser
  participant G as Gated action
  participant R as reauthenticate route
  B->>G: sensitive write
  alt session fresh
    G-->>B: done
  else stale
    G-->>B: 403 REAUTH_REQUIRED
    B->>R: password, plus code for operators
    R-->>B: 200, session stamped
    B->>G: retry once
    G-->>B: done
  end
```

| Who           | Proof                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------- |
| With password | The password. An account with only social sign-in gets 409 `NO_PASSWORD` and signs in again |
| Operator      | Password and authenticator code (`TOTP_REQUIRED` without), or sign in again with a passkey  |

The route is limited to 5 tries per 15 minutes per user. Wrong codes count toward the same 10-try lockout as sign-in (429 `ACCOUNT_TEMPORARILY_LOCKED`). A wrong password answers `INVALID_PASSWORD`, a wrong code `INVALID_CODE`. The client helpers `fetchWithReauth` and `withReauth` open the dialog and retry once.

The table gives examples. The route decides, with its own `stepUp` option on a back-office action or a `requireFreshSession` call elsewhere, so check the route.

| Where                    | Actions                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| BetterAuth endpoints     | Change password or email, disable 2FA, regenerate backup codes, register, rename or delete a passkey (also refused with 409 `IDENTITY_CHANGED` for another account's tab)                                                                                                                                                                                                            |
| A customer's own account | Delete the account; expert payout accounts, instant payout and tax details                                                                                                                                                                                                                                                                                                           |
| Admin app routes         | An ADMIN's edit of another user, booking remediation, a System Health run of a job that can refund, pay or cancel, overturning a support case decision                                                                                                                                                                                                                               |
| Back-office actions      | Team membership, refunds and credits, disputes and incidents, payouts, release of an earnings hold, wallet and invoices, expert debt repayments and write-offs, lifting a seat removal, an organisation's funding source or credit limit, SSO approval and enforcement, staff cancel or reschedule, support case and chat actions, and a ban or suspension from a report or User 360 |

## 6. Password reset and change

```mermaid
sequenceDiagram
  accTitle: Password reset
  accDescr: The request answers the same for every address and mails a 30 minute link. A completed reset checks the password, ends every session and clears other tokens.
  participant B as Browser
  participant A as BetterAuth
  participant D as Postgres
  participant M as Resend
  B->>A: POST /request-password-reset
  A-->>B: same answer for any address
  A-)M: 30 minute, single-use link
  B->>A: POST /reset-password
  A->>A: breach check and 72-byte cap, before the token is spent
  A->>D: new hash, end every session, delete other tokens
  A-)M: password changed
```

- The `callbackUrl` a visitor came to sign in with goes through the reset: `/auth/forgot-password` asks with it in `redirectTo`, the mail link carries it, and `/auth/reset-password` hands it back to sign-in. Each step keeps only a path on this site (`resetReturnPath()` in `lib/navigation/auth-return.ts`).
- A completed reset verifies an unverified address, because it proves the inbox, and clears that address's sign-in wait.
- Because the check runs before the token is consumed, a refused password does not burn the link.
- An operator's first reset is their invitation: the mail says "set your password" and no "password changed" notice follows.
- `POST /change-password` needs a fresh session and the breach check. The Settings form asks to sign out other devices and keeps this one, whose new session keeps the original sign-in time. A "password changed" notice follows. The same form offers "I don't remember it", which requests a reset link for the signed-in address, because `/auth/forgot-password` turns signed-in visitors away.

A change of email has [its own page](./email-change.md).

The app resets by a 6-digit code instead of a link, and changes the password in one call that checks the current one first ([the app's API](../api/mobile-v1.md)).

**Example.** Priya asks for a reset at 18:00 IST. The link works until 18:30. She sets a new password at 18:05, every device is signed out, and she signs in again with the new one.

## 7. Security notices

Passkey added or removed, backup codes regenerated or used (with the number left), authenticator added and 2FA lockout are mailed. The notices from the plugin's own endpoints are sent after BetterAuth has committed, so a request that dies in between loses the notice. An admin reset and a lockout from a wrong step-up code are our own writes and stage the notice in the same transaction.

## Where in code

- `lib/auth/account-lifecycle.ts`, `core-policy.ts`, `password-policy.ts`, `password-rules.ts`, `sending-stop-policy.ts`, `purge-unverified-users.ts`, `social-providers.ts`, `preview-social-sign-in.ts`, `lib/auth-providers.ts`.
- `lib/auth/operator-session-policy.ts`, `two-factor-policy.ts`, `two-factor-lockout.ts`, `two-factor-recovery.ts`, `passkey-policy.ts`, `step-up.ts`, `reauth-client.ts`, `security-event-hook.ts`, `stage-security-event.ts`.
- `app/auth/`, `app/api/user/reauthenticate/route.ts`, `components/auth/ReauthDialog.tsx`.
- Tests: `__tests__/auth/`.

## Deprecated & Superseded Approaches

- **Verification links** and sign-in on click: replaced by the typed code. Delete any `?token=` handling on the verify page.
- **Welcome and consent before verification** for email sign-ups: it welcomed addresses nobody had proven.
- **An open enrolment window** where an unenrolled operator could change credentials and enrolment left password-only sessions alive.
- **An "email" query parameter on reset and verify links**: the address is handed between pages in browser storage.
