# Staff onboarding, sign-in and recovery

| Field         | Value                                                                                                                                                                                                                                                                              |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status        | Live                                                                                                                                                                                                                                                                               |
| Audience      | Engineers, ADMINs, on-call                                                                                                                                                                                                                                                         |
| Last reviewed | 2026-10-27                                                                                                                                                                                                                                                                         |
| Source        | `lib/auth/operators.ts`, `lib/auth/operator-session-policy.ts`, `lib/auth/two-factor-policy.ts`, `lib/auth/passkey-policy.ts`, `lib/auth/step-up.ts`, `app/api/admin/team/members/**`, `scripts/bootstrap-admin.ts`, `lib/auth.ts`, `lib/auth-guard.ts`, `lib/auth/qa-accounts.ts` |

An **operator** is a user with role `STAFF` or `ADMIN`. Operators can read
customer data and move money, so they get a stricter regime than consumers:

| Rule                 | Operators                                                           | Consumers                                   |
| -------------------- | ------------------------------------------------------------------- | ------------------------------------------- |
| Sign-in methods      | Email + password + authenticator code, or a registered passkey      | Password, Google, GitHub, SSO               |
| Second factor        | Mandatory TOTP and 10 single-use backup codes; optional passkeys    | None                                        |
| Sensitive actions    | Re-authenticate within 15 minutes: password + TOTP code, or passkey | Re-authenticate within 15 minutes: password |
| Session lifetime     | 12 h from sign-in, ended by 2 idle hours; 1 h until 2FA is enrolled | 30 days, sliding                            |
| Linked social or SSO | Refused                                                             | Allowed (verified emails only)              |
| Created by           | An ADMIN on the Team page, or the bootstrap script                  | Self sign-up                                |

## 1. Onboarding

```mermaid
sequenceDiagram
  autonumber
  participant A as ADMIN (Team page)
  participant API as POST /api/admin/team/members
  participant BA as BetterAuth (server call)
  participant S as New operator
  participant BO as Back office

  A->>API: email, name, role, reason (fresh session required)
  API->>API: users.moderate (ADMIN only), 20 per hour per admin
  API->>BA: auth.api.createUser (random 32-byte password)
  API->>API: Staff or AdminProfile row, OpsActionLog row
  API->>BA: requestPasswordReset (30 min link, worded as an invite)
  BA-->>S: "Set your Familiarise staff password" email
  S->>BA: set password, then sign in
  BA-->>S: session (1 h cap), password and profile changes refused
  S->>BO: open back office
  BO-->>S: redirect to /auth/two-factor/setup
  S->>BA: enrol TOTP (password required), save backup codes
  BA->>BA: end every session, re-issue this one (12 h from sign-in), "authenticator added" email
  S->>BO: open back office
  BO-->>S: OperatorConsentGate: give own DPDP consent
  S->>BO: work
```

1. **Add.** An ADMIN opens the Team page and uses **Add staff** (email, name,
   role, and an audit reason of at least five characters).
   `POST /api/admin/team/members` is gated on `users.moderate` (ADMIN only),
   needs a fresh session (§4), is limited to 20 an hour per admin
   (`platform.staff-create`), and is written to `OpsActionLog`. An address that
   already has an account answers 409.
2. **Create.** `createBackofficeUser()` (`lib/auth/operators.ts`) calls
   `auth.api.createUser` server-side with no headers. The account gets a random
   password nobody sees, `emailVerified` and `onboardingCompleted`, and a
   linked `StaffProfile` or `AdminProfile`. It is the only way an operator is
   created.
3. **Invite.** The route sends BetterAuth's password-reset link. While the
   operator has no second factor, the email is worded as an invitation. The link
   is single-use and lasts 30 minutes. If it lapses, the ADMIN uses **Resend
   setup link** on the row (`POST /api/admin/team/members/{id}/setup-link`, same
   budget), or the operator uses **Forgot password**.
4. **Enrol.** On first sign-in every back-office page redirects to
   `/auth/two-factor/setup`, every operator API answers 428
   `TWO_FACTOR_REQUIRED`, and routes that read `getSession()` directly treat
   the operator as signed out (401). Until enrolment, `/change-password`,
   `/change-email` and `/update-user` answer 403 `TWO_FACTOR_REQUIRED`, so a
   password alone cannot lock the real person out. Enrolment needs the password
   (`allowPasswordless` is off), shows a QR code and the secret, verifies one
   code, then shows the backup codes once.
5. **Seal.** The `verify-totp` call that flips `twoFactorEnabled` ends every
   session of the operator (`user.update.after` with `isTwoFactorEnrolment` in
   `lib/auth/two-factor-policy.ts`) and the plugin issues the enrolling device a
   new one, so a session opened with the password alone never inherits the
   second factor. The operator gets an "authenticator
   added" email.
6. **Consent.** Nobody consents on an operator's behalf: `user.create.after`
   skips the signup consent rows and the consumer welcome email for
   `/admin/create-user`. The back-office layout shows `OperatorConsentGate`
   until the operator has given their own consent (`POST /api/user/consent`).

### Backup codes

Ten codes in a confusable-free lowercase alphabet (no `0/o`, `1/l/i`). The
`TwoFactor.backupCodes` column holds them as a JSON array, AES-encrypted with
`BETTER_AUTH_SECRET`, like the TOTP secret. They are **not hashed**: the
twoFactor plugin's storage hook can only encrypt and decrypt. Each code works
once. Regenerating them needs a fresh session and sends a "backup codes
regenerated" email; using one sends a "backup code used" email with the number
left.

### The first admin

```bash
npx tsx -r dotenv/config scripts/bootstrap-admin.ts \
  --email you@example.com --name "Your Name" [--print-link]
```

The script uses the same `createBackofficeUser()` path and refuses once any ADMIN
exists. `--print-link` prints the set-password link instead of emailing it, for
local development; it is refused when `NODE_ENV=production`. There is no
public setup page.

Email domain is never an authorization key: staff use a mix of personal and
company addresses, so there is no domain allowlist and no SSO for operators.

## 2. Sign-in

See [architecture.md §5.3](./architecture.md#53-staff-sign-in-password-plus-totp-or-a-passkey)
for the sequence. The rules:

- `session.create.before` allows an operator session only on
  `/sign-in/email`, `/two-factor/verify-totp`,
  `/two-factor/verify-backup-code`, `/passkey/verify-authentication` and
  `/change-password`. Anything else (Google, GitHub, SSO, email verification,
  any future plugin) is refused with `STAFF_PASSWORD_SIGN_IN_ONLY`.
- `account.create.before` refuses to link a social or SSO account to an
  operator, so there is no second way in to keep refusing.
- Trusted devices are refused (`TRUST_DEVICE_DISABLED`): every password
  sign-in asks for a code.
- Two lockouts bound code guessing. One challenge allows 5 wrong codes, then
  the pending cookie is void (`TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE`) and the
  operator signs in again. Ten consecutive wrong codes across challenges lock
  2FA verification for 15 minutes (`ACCOUNT_TEMPORARILY_LOCKED`) and send a
  lockout email. The per-IP limit on `/two-factor/verify-*` is 5 a minute.
- The challenge page (`/auth/two-factor`) explains an exhausted or expired
  challenge and offers **Sign in again**. If another tab has already finished
  the challenge, it goes straight to the destination.
- The session ends 12 hours after sign-in, or after 2 hours without a
  request, whichever comes first (`lib/auth/session-lifetime.ts`). A password
  change or 2FA enrolment does not restart the 12 hours.

## 3. Passkeys

Passkeys (`@better-auth/passkey`) are an extra, phishing-resistant way for an
operator to sign in. TOTP and backup codes stay mandatory as the recovery
factor.

- **Who.** Only an operator who has already enrolled TOTP may register one
  (`assertOperatorMayRegisterPasskey`, `PASSKEY_OPERATORS_ONLY`). Registration
  needs a fresh session and never mints a session itself.
- **Where.** Back-office **Settings** → `TwoFactorSettings` lists, adds,
  renames and deletes passkeys. Adding one sends a "passkey added" email.
- **Sign-in.** **Sign in with a passkey** on `/auth/signin`. User verification
  (device PIN or biometrics) is required on every ceremony
  (`PASSKEY_USER_VERIFICATION_REQUIRED`), and the sign-in is refused if the
  owner is no longer an enrolled operator. It satisfies the operator 2FA gate
  with no TOTP prompt.
- **Reset.** An admin 2FA reset deletes every passkey of the operator.

## 4. Step-up (re-authentication)

A session is **fresh** for 15 minutes from the later of `Session.createdAt` and
`Session.reauthenticatedAt` (`isFreshSession` in `lib/auth/step-up.ts`). A
gated action on a stale session answers 403 `REAUTH_REQUIRED`;
`<ReauthDialog>` (via `fetchWithReauth` / `withReauth` in
`lib/auth/reauth-client.ts`) asks the operator to confirm, then retries the
original call once.

`POST /api/user/reauthenticate` stamps `reauthenticatedAt` on the current
session. An operator gives the password **and** a TOTP code. An operator with
a passkey may instead sign in again with it: the new session is fresh by
creation. Consumers and consultants give their password; accounts with no
password (`NO_PASSWORD`, 409) are told to sign in again. The route is rate
limited per user (5 per 15 minutes).

Gated for operators:

| Surface                                 | Actions                                                                                                        |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| BetterAuth (`hooks.before`)             | `/two-factor/generate-backup-codes`, `/change-password`, `/change-email`, `/passkey/generate-register-options` |
| `withOpsAction({ stepUp: true })`       | Team: add, suspend, reactivate, resend setup link, reset 2FA                                                   |
| `withOpsAction({ stepUp: true })`       | Refunds and credits, payout override, SSO provider approval and enforcement                                    |
| `withOpsAction({ stepUp: (ctx) => … })` | A ban or suspension from a report or User 360; no other report decision                                        |
| `requireFreshSession`                   | Back-office payout processing and refund routes                                                                |

The same window guards consumer and consultant account deletion and payout
writes; see [architecture.md §5.5](./architecture.md#55-step-up-re-authentication).

## 5. Team page actions

All are ADMIN-only (`users.moderate`), take a reason, need a fresh session,
and write an `OpsActionLog` row. Any operator can view the roster
(`team.read`).

| Action            | Shown when                  | Route                                             | Effect                                                                                                                                                                                                                                                                 |
| ----------------- | --------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add staff         | Always                      | `POST /api/admin/team/members`                    | §1                                                                                                                                                                                                                                                                     |
| Resend setup link | Not enrolled, not suspended | `POST /api/admin/team/members/{id}/setup-link`    | New 30-minute set-password link                                                                                                                                                                                                                                        |
| Suspend           | Not yourself, not suspended | `PATCH /api/admin/team/members/{id}` `suspend`    | `banned` + `banExpires` (1 to 365 days, required) and **every session deleted**, in one transaction. Needs CANCEL typed and a fresh sign-in, as a ban from a report or User 360 does: their own bookings are cancelled after it commits. Refuses the last active ADMIN |
| Reactivate        | Suspended                   | `PATCH /api/admin/team/members/{id}` `reactivate` | Clears the ban                                                                                                                                                                                                                                                         |
| Reset 2FA         | Enrolled, not yourself      | `DELETE /api/admin/team/members/{id}/two-factor`  | In one transaction: deletes the TwoFactor row and passkeys, clears `twoFactorEnabled`, replaces the password with random bytes, deletes every session. Then emails a setup link and a reset notice                                                                     |

Reset refuses the caller's own account (403 `SELF_RESET_FORBIDDEN`), so an
ADMIN cannot use it to drop their own second factor; the refusal points them to
email-link recovery at the sign-in prompt (§6).

Runbooks: [staff off-boarding](../enterprise/50-operations/02-runbooks.md#staff-off-boarding)
and [lost authenticator](../enterprise/50-operations/02-runbooks.md#lost-authenticator-admin-2fa-reset).

## 6. Recovery

| Situation                                  | What happens                                                                                                                                                                                                                                                         |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Forgot password                            | **Forgot password** on the sign-in page. The reset deletes every session; the authenticator and passkeys are unchanged                                                                                                                                               |
| Lost authenticator, has a passkey          | Sign in with the passkey, then use a backup code or ask an ADMIN to reset; the TOTP secret cannot be re-shown                                                                                                                                                        |
| Lost authenticator, has a backup code      | "Use a backup code" on `/auth/two-factor`. Each code works once; back-office **Settings** generates a fresh set                                                                                                                                                      |
| STAFF, lost authenticator and backup codes | Another ADMIN confirms identity out of band, then **Reset 2FA**. The operator sets a new password from the emailed link and enrols again                                                                                                                             |
| ADMIN, lost authenticator and backup codes | "Can't use your authenticator or backup codes?" at the sign-in prompt: a one-time emailed link (below)                                                                                                                                                               |
| ADMIN, the email link is not possible      | Another ADMIN's **Reset 2FA**; with no other ADMIN, the owner's [break-glass SQL](../enterprise/50-operations/02-runbooks.md#break-glass-the-owner-clears-their-own-second-factor), rehearsed as written by `__tests__/db/break-glass-two-factor-runbook.db.test.ts` |

Because a reset rotates the password and sends the setup link to the
operator's mailbox, re-enrolment needs the mailbox, not the old password, which
may be what was compromised.

### Email-link recovery for an ADMIN

`lib/auth/two-factor-recovery.ts` is a Better Auth plugin with two endpoints;
the request and answer shapes are in `lib/auth/two-factor-recovery-contract.ts`.

- **`POST /api/auth/two-factor-recovery/request`** (no body). It reads the
  signed `two_factor` cookie of a live sign-in challenge, so the password was
  proven at most 10 minutes earlier; without one it answers 401
  `INVALID_TWO_FACTOR_COOKIE`. While email sending is stopped it answers the
  credential-mail refusal (503 `EMAIL_SENDING_STOPPED`, `sendingStopPolicy`)
  before anything else. Otherwise every account gets the same 200 answer, and
  the work runs after the response (`scheduleAfter`), so neither the body nor
  the timing tells an ADMIN from a STAFF account. Only an enrolled ADMIN gets a
  link: a 32-byte random token stored as a hashed `Verification` row (value =
  the user id, 15 minutes), sent as the credential email `TWO_FACTOR_RECOVERY`.
- **Refused for 48 hours after a password change.** The credential
  `Account.updatedAt` moves only when the password changes (a password sign-in
  leaves it alone), so the mailbox alone cannot reset the password and then
  recover. A refused request sends no link; it mails the account a "not
  available until" notice, posts to ops chat and writes
  `team.member.recover-2fa.refused`.
- **Throttles.** Per IP 3 requests an hour and 10 confirms per 15 minutes
  (`AUTH_RATE_LIMIT_RULES`); per account 3 requests per 24 hours
  (`twoFactorRecoveryLimiter`); per address the credential cap of 5 a day.
- **`POST /api/auth/two-factor-recovery/confirm`** `{ token }`. The page the
  link opens (`/auth/two-factor/recover`, no referrer) changes nothing until
  its button posts the token. One transaction does the rest
  (`resetSecondFactor`): it takes the link; checks by compare-and-set that the
  account is a non-banned ADMIN with a second factor; locks the credential
  `Account` row and checks that the password is the very one the link was made
  under (its version, `Account.updatedAt`, is part of the token, so it was
  already 48 hours old then); deletes the `TwoFactor` row, passkeys, every
  other `Verification` row of the user, the emailed codes stored under the
  address and every session; clears `twoFactorEnabled`; and saves the notices
  and the `team.member.recover-2fa.completed` row. The password is kept,
  because enrolling again needs it. Any refusal or failure rolls all of it
  back: a passing error does not use up the link, and of two links only one can
  complete, ending the other. A spent, expired or refused link answers 400
  `RECOVERY_LINK_INVALID`.
- **Work under way when the account is reset.** This reset, the admin's **Reset
  2FA** and the break-glass SQL all lock the `User` row before anything else.
  Issuing a link (`issueLink`) takes the same lock and then checks, in the
  transaction that saves the link, that the account still qualifies and that the
  sign-in challenge it was asked from still exists; the mail goes after the
  commit. A passkey registration checks its session again once the passkey is
  saved (`refusePasskeyOfEndedSession`, `lib/auth/passkey-policy.ts`), behind the
  same lock: if the session has ended, the passkey is removed and the answer is
  401 `SESSION_EXPIRED`. A passkey sign-in needs a passkey the reset deleted.
- **Who hears of it.** A request posts to ops chat and writes
  `team.member.recover-2fa.requested`. A use posts to ops chat; its notices, a
  "two-factor was reset" one to the account (bell `TWO_FACTOR_DISABLED`) and one
  email to every other active ADMIN, are staged with the reset itself.
- **What kills a link.** A password reset or change and the admin **Reset
  2FA** both delete the user's `Verification` rows, the link's included, and any
  password change also makes the version in the token stale.

STAFF keep the admin's **Reset 2FA**, which checks the person out of band and
rotates the password. Organisation operators, organisation SSO users and
collaborators never meet the second-factor prompt, so they never reach these
endpoints.

## 7. What is switched off

- **Admin plugin HTTP endpoints.** All `/admin/*` endpoints are in
  `disabledPaths`. `__tests__/security/admin-plugin-fenced.test.ts` reads the
  list from the installed plugin, so a new endpoint fails the test.
- **`/two-factor/get-totp-uri`.** Disabled: session plus password would hand a
  session thief the TOTP secret. Enrolment shows the URI from `/two-factor/enable`.
- **Impersonation.** Off. Support reads a customer's data through the back
  office. `Session.impersonatedBy` stays in the schema, unused.
- **Staff permissions inside BetterAuth.** `staffAc` grants only
  `user: list, get`; no `session` or `set-role` permissions.
- **Self-service 2FA removal** for operators (`/two-factor/disable` answers 403).
- **2FA for everyone else.** `/two-factor/enable` answers 403
  `TWO_FACTOR_OPERATORS_ONLY` for consumers and consultants.

## 8. Open items

| #   | Item                                                                                                                                             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Suspension is time-boxed (365 days at most) and lifts itself at the next sign-in after `banExpires`. There is no permanent off-boarding action.  |
| 2   | TOTP codes can be replayed within their ~90 s window; accepted, see [rate-limiting-and-abuse.md](./rate-limiting-and-abuse.md#7-accepted-risks). |

## 9. Two-factor policy, seeds and QA operators

Two-factor authentication is a deliberate, standing requirement for every `STAFF` and `ADMIN` account. There is no "skip for now" and no grace period for a real operator, and customers and experts never meet a 2FA wall. The reasoning is blast radius: one operator session can read every customer's contact details and support transcripts and can issue refunds, hold earnings, remove reviews and ban accounts, while a customer session exposes only that customer's own data. Passwords alone are the usual route into support tooling, and a second factor defeats both phishing and credential stuffing. This is the platform's policy choice rather than a statutory mandate; it is evidence of "reasonable security safeguards" and is not named by the DPDP Rules or CERT-In's directions.

The rules the code enforces:

- The `/two-factor/disable` endpoint answers 403 `TWO_FACTOR_REQUIRED` for an operator (`hooks.before` in `lib/auth.ts`). An operator cannot turn their own second factor off, so a stuck active session cannot "disable 2FA" and that is correct behaviour, not a defect.
- Recovery is a backup code; an emailed one-time link for an ADMIN (§6), which removes the second factor and keeps the password; or another ADMIN's **Reset 2FA** from the Team page, which deletes the `TwoFactor` row and passkeys, clears `twoFactorEnabled`, replaces the password with random bytes and ends every session in one transaction, then emails a set-password link.
- An un-enrolled operator is sent to `/auth/two-factor/setup` by `requireOperator`, and every back-office API behind the operator precondition answers 428 `TWO_FACTOR_REQUIRED` with `X-Auth-Action: enroll-2fa`; routes that read `getSession()` directly answer 401.

### QA operators skip 2FA off production

Production enforces 2FA for every operator. On deploy previews, branch deploys and local development, a short list of designated QA operator accounts is let through without a second factor, so back-office QA needs no authenticator:

- **The rule.** `isQaOperatorExemptFrom2fa(user, env)` in `lib/auth/qa-accounts.ts` is true only when the user is `STAFF` or `ADMIN`, their email is one of the exact addresses in `QA_OPERATOR_EMAILS` and is on the reserved `qa.familiarise.invalid` domain, and the build-inlined `NEXT_PUBLIC_SENTRY_ENVIRONMENT` is `preview` or `development`. That variable is `production` on the Netlify production context, `preview` on deploy previews and branch deploys, and `development` in the `dev` context and the local `.env`. A missing, empty or unrecognised value enforces 2FA, so a host that forgets to set it fails closed. Netlify's `CONTEXT` is not used because it exists only at build time.
- **Why it is so narrow.** Every deploy preview and every local checkout talks to the same production Postgres database, and preview URLs are public. Skipping 2FA for every operator whenever the deployment is not production would let one leaked real-admin password reach the production back office through any preview URL. So a real operator is enforced on every deployment, and a QA account is enforced on production.
- **Where it applies.** One helper, `needsOperatorTwoFactor`, feeds every gate that confines an unenrolled operator: `requireApiAuth`'s 428 precondition (`lib/auth-helpers.ts`), `requireOperator` and the page guards (`lib/auth-guard.ts`), `getSession()` (`lib/auth-server.ts`), and the auth pages' signed-in redirect (`app/auth/useSignedInRedirect.ts`). `session.create.before` in `lib/auth.ts` logs one `console.info` line per exempted sign-in (user id and environment, no Sentry event).
- **What does not change.** Sign-in rate limits, the per-account throttle, captcha, the one-hour session cap for an operator without 2FA, and step-up are untouched. Step-up still asks an operator for an authenticator code, so a QA operator who needs a fresh session for a sensitive action signs in again, which counts as fresh for 15 minutes. A QA account that has enrolled 2FA still meets the TOTP challenge, because the exemption only skips enrolment.

Every seeded operator lives on `qa.familiarise.invalid`. `.invalid` is a top-level domain reserved by RFC 2606 that never resolves, so no mail is ever delivered there: nobody outside can receive a password reset, a setup link or a lockout email for these accounts, and nobody can register a real inbox that collides with one. The exemption checks the domain as well as the exact address, so a public-mailbox address can never be exempted even if someone adds one to the list. QA signs in with the password alone, `SEED_OPERATOR_PASSWORD` from the local `.env`; never copy the value into a doc, prompt or PR. Because no reset mail can arrive, a forgotten or rotated password is fixed by reseeding or by the owner, not through forgot-password.

Four of the seven seeded operators are exempt and have no 2FA enrolled; the seed (`prisma/seedFiles/1a-create-users.ts`) leaves exactly these unenrolled and enrols the rest.

| Role  | Account                             |
| ----- | ----------------------------------- |
| ADMIN | `qa-admin-2@qa.familiarise.invalid` |
| STAFF | `qa-staff-1@qa.familiarise.invalid` |
| STAFF | `qa-staff-3@qa.familiarise.invalid` |
| STAFF | `qa-staff-4@qa.familiarise.invalid` |

The other three, `qa-admin-1`, `qa-admin-3` and `qa-staff-2`, keep TOTP and are the accounts to use when testing the 2FA flows themselves.

### How the seed enrols the TOTP operators

The seed never stores a published or constant secret. `deriveSeedOperatorTotpSecret()` in `prisma/seedFiles/seed-two-factor.ts` computes an HMAC-SHA256 of `seed-operator-2fa:totp:<lower-cased email>` keyed with `BETTER_AUTH_SECRET`, and `buildSeedOperatorTwoFactorRow()` encrypts it, with ten derived backup codes, the way Better Auth does. `seedOperatorEnrolmentUpdate()` builds the update that upserts the `TwoFactor` row by user, sets `twoFactorEnabled`, and clears `failedVerificationCount` and `lockedUntil`. The seed applies it to every TOTP operator, whether the user was created in this run or already existed, so a secret minted by a hand enrolment is replaced on the next seed.

- **Reading a code.** `npm run qa:totp -- <email>` (`scripts/auth/qa-totp.ts`) prints the current code and the seconds left. It refuses any address that is not one of these TOTP operators, and it needs the deployment's `BETTER_AUTH_SECRET`.
- **Repairing the live rows.** `scripts/auth/repair-qa-operator-2fa.ts` rewrites the rows of exactly these operators on the database `.env` names (`familiarise-dev`) and resets their counters. It is a dry run unless `--apply` is passed, it refuses every other address, and only the owner runs it with `--apply`.

The environment-by-environment picture, including why real operators keep 2FA on previews, is in [the environment split](../start-here/10-environment-split.md). To add or retire a QA account, edit `QA_OPERATOR_EMAILS` and this table in the same change, and check the live operator list (read-only) first.

## Deprecated & Superseded Approaches

- **`POST /api/user/staff`** created a STAFF account with an admin-chosen
  password and no audit row. It is deleted; **Add staff** on the Team page is
  the only door.
- **Password-only reset.** A 2FA reset used to leave the old password valid, so
  whoever held it enrolled next. Resets now rotate the password and email a
  setup link.
- **STAFF/ADMIN branches of the onboarding wizard.** Operators never onboard
  through `/form/onboarding`; `createBackofficeUser()` marks them onboarded.
- **Dropped from the original 2FA plan:** trusted devices, email or SMS OTP,
  hashed backup codes, and mandatory 2FA for org owners or payout consultants.
- **Self-service 2FA removal for operators**: refused by design; the removals are the ADMIN reset, an ADMIN's emailed recovery link and the owner's break-glass SQL.
- **"The only ADMIN is locked out: no in-app path"**: replaced by email-link recovery and the break-glass runbook.
- **Trusted devices for operators**: refused (`TRUST_DEVICE_DISABLED`), because a stolen password would otherwise skip the authenticator for 30 days.
- **A published constant TOTP secret for seed operators**: rejected, since a known password on a shared database plus a known secret would cancel the second factor.
- **Enrolling QA operators by hand and reverting by SQL**: replaced by the QA operator exemption off production.
- **Seeding `TwoFactor` rows for newly created operators only**: a hand enrolment left a secret the seed could not reproduce; the seed now upserts every TOTP operator.
