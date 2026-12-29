---
title: Operator onboarding, sign-in and recovery
type: explanation
audience: engineers, platform admins and on-call
status: live
last-reviewed: 2026-12-24
---

# Operator onboarding, sign-in and recovery

This page answers one question: how an operator is added, signed in, recovered and removed. An **operator** is a `STAFF` or `ADMIN` account. Operators can read customer data and move money, so they have a stricter regime than customer accounts.

| Rule            | Operators                                                           | Customer accounts               |
| --------------- | ------------------------------------------------------------------- | ------------------------------- |
| Ways in         | Email, password and authenticator code, or a passkey                | Password, Google, LinkedIn, SSO |
| Second factor   | A mandatory authenticator (TOTP) with 10 single-use backup codes    | None                            |
| Session         | 12 hours from sign-in, ended by 2 idle hours; 1 hour until enrolled | 30 days, sliding                |
| Linked accounts | Refused                                                             | Allowed with verified email     |
| Created by      | An admin on the Team page, or the bootstrap script                  | Self sign-up                    |

## 1. Onboarding

Look for where the password alone stops being useful: before enrolment, only the setup page opens.

```mermaid
sequenceDiagram
  accTitle: Adding an operator, from the Team page to the first day
  accDescr: An admin creates the account with a random password, the new operator sets a password from an emailed link, enrols an authenticator, which ends every other session, and gives their own consent before working.
  participant A as Admin
  participant S as Server
  participant O as New operator
  A->>S: add staff (email, name, role, reason)
  S->>S: createUser, profile row, audit row
  S-->>O: set-password email (30 minute link)
  O->>S: set password, then sign in
  S-->>O: session capped at 1 hour
  O->>S: open the back office
  S-->>O: redirect to the two-factor setup page
  O->>S: enrol authenticator, save backup codes
  S->>S: end every session, keep this one
  S-->>O: consent dialog
  O->>S: agree
  S-->>O: back office
```

1. **Add.** An admin uses **Add staff** on the Team page, with an email, a name, a role and an audit reason of at least five characters. `POST /api/admin/team/members` needs the `users.moderate` key (`ADMIN` only) and a fresh sign-in, allows 20 accounts an hour per admin and writes an `OpsActionLog` row. An address that already has an account answers 409.
2. **Create.** `createBackofficeUser()` (`lib/auth/operators.ts`) is the only way an operator comes into existence. It calls `auth.api.createUser` on the server with a random password nobody sees, sets `emailVerified` and `onboardingCompleted`, and creates a `StaffProfile` or `AdminProfile`. If the profile cannot be written, the user is deleted so the address can be retried.
3. **Invite.** The link is BetterAuth's password reset, worded as an invitation while the account has no second factor. It works once, for 30 minutes. A failed email does not fail the request (`setupLinkSent: false`). If the link lapses, the admin uses **Resend setup link**, or the operator uses **Forgot password**.
4. **Enrol.** Until enrolment, back-office pages redirect to `/auth/two-factor/setup`, operator APIs answer 428 `TWO_FACTOR_REQUIRED`, and code that reads `getSession()` treats the operator as signed out. `/change-password`, `/change-email` and `/update-user` answer 403, so a password alone cannot lock the real person out. Enrolment needs the password, shows a QR code and the secret, verifies one code and then shows the backup codes once.
5. **Seal.** The verification that turns 2FA on ends every other session (`isTwoFactorEnrolment`), so a session opened with the password alone never inherits the second factor. The operator gets an "authenticator added" email.
6. **Consent.** Nobody consents on an operator's behalf, and the sign-up consent rows and welcome email are skipped for this account. The back-office layout shows `OperatorConsentGate`, which cannot be dismissed, until the operator has a core-processing consent record. The choices are to agree or to sign out.

### Changing someone's role

An admin moves a colleague between staff and admin from their row on the Team page. `PATCH /api/admin/team/members/{userId}` with `action: "change-role"` and `role` needs `users.moderate` (`ADMIN` only), a fresh sign-in and a reason, and writes a `team.member.change-role` row (`changeOperatorRole` in `lib/auth/operator-role.ts`).

- **It ends the old access for every new request.** The session holds no role of its own: every request reads it from the user row, and all the person's sessions end in the same transaction. A request already running may still finish under the old role. A page left open shows the old menu until it checks its session again, when it gets the focus back or is reloaded.
- **Nobody changes their own role** (409 `SELF_ROLE_CHANGE_FORBIDDEN`), and only staff and admin accounts can be changed (400 `NOT_AN_OPERATOR`).
- **An admin always remains.** A role change, a suspension, and a ban or suspension decided on a report first lock every admin who can sign in and check that the one acting still is one (`lockActingAdmin`, else 403 `NO_LONGER_ADMIN`). None works on oneself. Two admins acting on each other at the same moment take turns, so the second is refused.
- **The only admin can't leave.** While nobody else can sign in as an admin, that admin can't delete their account or be erased: both doors answer 409 `LAST_ADMIN` and say to make someone else an admin first. The erasure checks it in its own transaction, before it writes the account, under the same lock (`assertAnotherAdminStays`), so of two admins leaving at the same moment one stays. A data request goes back to `PENDING` and is processed once there is another admin.

**Example.** At 10:00 IST on Monday 11 January 2027 `qa-admin-1` adds a new staff member, who gets a link that works until 10:30. They set a password and sign in at 10:05, then enrol and agree by 10:12. Their session now ends at 22:05, twelve hours after that sign-in.

### Backup codes

Ten codes in the form `xxxxx-xxxxx`, from an alphabet without the look-alikes `0`, `o`, `1`, `l` and `i` (`generateBackupCodes`). `TwoFactor.backupCodes` holds them encrypted with the auth secret, like the authenticator secret. They are not hashed, because the plugin's storage can only encrypt and decrypt. Each works once. Making new ones needs a fresh sign-in, and both a regeneration and each use are mailed, with the number left.

### The first admin

```bash
npx tsx -r dotenv/config scripts/bootstrap-admin.ts \
  --email you@example.com --name "Your Name" [--print-link]
```

The script uses the same `createBackofficeUser()` path and refuses once any `ADMIN` exists. `--print-link` prints the link instead of emailing it, for local development, and is refused when `NODE_ENV=production`. There is no public setup page. An email domain is never an authorisation key: staff use personal and company addresses, so there is no domain allowlist and no SSO for operators.

## 2. Sign-in

The sequence, the codes a wrong attempt answers and the paths that may create an operator session are in [sign-in flows](./sign-in-flows.md#3-operator-sign-in-password-and-authenticator). Two lockouts bound code guessing: 5 wrong codes void one challenge, and 10 wrong codes in a row pause verification for 15 minutes and mail the operator. Trusted devices are refused. The 12-hour and 2-hour limits are in [lifetimes](./architecture.md#31-lifetimes); a password change or enrolment does not restart the clock.

## 3. Passkeys

A passkey is an extra, phishing-resistant way in ([flow](./sign-in-flows.md#4-passkey-sign-in-operators)). Only an operator who has enrolled an authenticator may register one, in back-office **Settings**, and the authenticator stays mandatory as the recovery factor. A two-factor reset deletes every passkey of the operator.

## 4. Step-up (re-authentication)

A sensitive action needs a session opened or re-proven in the last 15 minutes. An operator gives the password and an authenticator code, or signs in again with a passkey. The route decides what is gated; examples are in [step-up](./sign-in-flows.md#5-step-up-proving-it-again).

## 5. Team page actions

All are `ADMIN` only (`users.moderate`), need a fresh sign-in and a reason, and write an `OpsActionLog` row. Any operator can view the roster (`team.read`), and a `STAFF` viewer sees counts of their own actions only.

| Action            | Offered when                | Effect                                                                                                                                                                                              |
| ----------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add staff         | Always                      | Section 1                                                                                                                                                                                           |
| Resend setup link | Not enrolled, not suspended | A new 30-minute set-password link, on the same hourly budget                                                                                                                                        |
| Suspend           | Not yourself, not suspended | Bans for 1 to 365 days and deletes every session in one transaction. Needs `CANCEL` typed, because their own bookings are then cancelled. Refuses the only unsuspended admin                        |
| Reactivate        | Suspended                   | Lifts the ban                                                                                                                                                                                       |
| Reset 2FA         | Enrolled, not yourself      | In one transaction deletes the authenticator, passkeys and pending codes, clears `twoFactorEnabled`, replaces the password with random bytes and ends every session. Then mails a link and a notice |

A reset of your own account is refused (403 `SELF_RESET_FORBIDDEN`), so an admin cannot drop their own second factor this way. Runbooks: [staff off-boarding](../enterprise/50-operations/02-runbooks.md#staff-off-boarding) and [lost authenticator](../enterprise/50-operations/02-runbooks.md#lost-authenticator-admin-2fa-reset).

## 6. Recovery

Pick the first branch that fits. A forgotten password alone is **Forgot password**: the reset ends every session and leaves the authenticator and passkeys unchanged.

```mermaid
flowchart TB
  accTitle: Recovering from a lost authenticator
  accDescr: A passkey or a backup code still gets you in. Without either, a staff member needs an admin to reset, and an admin uses an emailed link, another admin, or the owner's database script.
  L{"Still have a passkey<br/>or backup code?"}
  L -->|"yes"| IN["Sign in with it"]
  L -->|"no"| R{"Role?"}
  R -->|"STAFF"| SR["An admin's Reset 2FA"]
  R -->|"ADMIN"| M{"Emailed link<br/>possible?"}
  M -->|"yes"| E["Self-service link"]
  M -->|"no, another admin"| SR
  M -->|"no, no other admin"| BG["Owner's break-glass SQL"]
```

| Branch          | What happens                                                                                                                                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Passkey or code | The secret cannot be shown again, so the authenticator is replaced by a reset. A backup code (**Use a backup code** on `/auth/two-factor`) works once, and **Settings** makes a new set                                |
| Admin's reset   | Confirm the person **out of band** first: whoever holds the mailbox sets the next password. The old password stops working, so re-enrolment needs the mailbox, not a password that may be compromised                  |
| Self-service    | Below. The password is kept, because enrolling again needs it                                                                                                                                                          |
| Break-glass     | The owner runs the [audited SQL](../enterprise/50-operations/02-runbooks.md#break-glass-the-owner-clears-their-own-second-factor), which `__tests__/db/break-glass-two-factor-runbook.db.test.ts` rehearses as written |

### Email-link recovery for an admin

`lib/auth/two-factor-recovery.ts` is a BetterAuth plugin with two endpoints. It is for an admin who is at a live sign-in challenge, so the password was proven at most 10 minutes earlier. Look for the three checks that decide whether a link is made.

```mermaid
sequenceDiagram
  accTitle: Emailed second-factor recovery for an admin
  accDescr: The request is refused while email sending is stopped or without a live challenge, and otherwise answers the same for every account. Only an enrolled admin whose password is older than 48 hours gets a link, whose confirmation resets the second factor in one transaction.
  participant B as Browser
  participant A as BetterAuth
  participant D as Postgres
  participant M as Resend
  B->>A: POST /two-factor-recovery/request
  alt email sending stopped
    A-->>B: 503 EMAIL_SENDING_STOPPED
  else no live challenge
    A-->>B: 401 INVALID_TWO_FACTOR_COOKIE
  else any account
    A-->>B: 200, the same for all
    A->>D: after the response, check role and password age
    alt enrolled admin, password older than 48 h
      A->>D: hashed token, 15 minutes
      A-)M: recovery link
    else password changed within 48 h
      A-)M: "not available until" notice
    end
  end
  B->>A: POST /two-factor-recovery/confirm (token)
  alt spent, expired or no longer valid
    A-->>B: 400 RECOVERY_LINK_INVALID
  else valid
    A->>D: reset the second factor in one transaction
    A-->>B: 200
  end
```

- **Who gets a link.** A `STAFF` account, a suspended or unenrolled one and a customer get the same 200 and nothing else, so neither the body nor the timing shows the role.
- **Why 48 hours.** A mailbox alone can reset a password, so without the wait it could reset and then recover. The credential `Account.updatedAt` moves only when the password changes.
- **Throttles.** Per IP 3 requests an hour and 10 confirms per 15 minutes, per account 3 requests in 24 hours, and at most 5 such emails a day per address.
- **The confirmation page** (`/auth/two-factor/recover`, which sends no referrer) changes nothing until its button posts the token. One transaction takes the link, checks the account is still an enrolled, unbanned admin whose password is the one the link was made under, deletes the authenticator, passkeys, other single-use tokens and every session, clears `twoFactorEnabled`, and saves the notices and the audit row. A refusal or failure rolls all of it back, so a passing error does not use up the link, and of two links only one can complete.
- **Concurrency.** This reset, the admin's reset and the break-glass SQL lock the `User` row first. Issuing a link takes the same lock before it checks the account and the challenge. A passkey registration re-checks its session behind that lock and removes the passkey if the session has ended (401 `SESSION_EXPIRED`).
- **Who hears of it.** A request posts to ops chat and writes `team.member.recover-2fa.requested` or `.refused`. A use writes `.completed`, posts to ops chat, mails the account and every other active admin.
- **What kills a link.** A password reset or change and an admin's **Reset 2FA** delete its row, and any password change also makes the token's version stale.

`STAFF` keep the admin's reset, which checks the person out of band and rotates the password. Organisation operators, SSO users and collaborators never meet the second-factor prompt.

## 7. What is switched off

- **Admin plugin endpoints.** All `/admin/*` paths are in `disabledPaths`, and `__tests__/security/admin-plugin-fenced.test.ts` reads the list from the installed plugin, so a new endpoint fails the test.
- **`/two-factor/get-totp-uri`.** A session and a password would hand over the authenticator secret. Enrolment shows it from `/two-factor/enable`.
- **Impersonation.** Support reads a customer's data through the back office. `Session.impersonatedBy` stays in the schema, unused.
- **Staff permissions in BetterAuth.** `staffAc` grants only `user: list, get`.
- **Self-service 2FA removal** for operators (`/two-factor/disable` answers 403, so a live session cannot turn it off), and **2FA for everyone else** (`TWO_FACTOR_OPERATORS_ONLY`).

## 8. Limits

- A suspension always has an end, at most 365 days, and lifts itself at the next sign-in after it. There is no permanent off-boarding action: the [runbook](../enterprise/50-operations/02-runbooks.md#staff-off-boarding) says what to do.
- Code replay and lockout by a stranger who knows the password are [accepted risks](./rate-limiting-and-abuse.md#7-accepted-risks).

## 9. Two-factor policy, seeds and QA operators

Two-factor is required for every `STAFF` and `ADMIN` account, with no "skip for now" and no grace period, and customer accounts never meet it. The reason is how far one account reaches: an operator session can read every customer's contact details and support transcripts and can refund, hold earnings, remove reviews and ban, while a customer session exposes only that customer. It is a platform policy, not a named statutory duty.

### QA operators skip 2FA off production

`isQaOperatorExemptFrom2fa(user, env)` in `lib/auth/qa-accounts.ts` is true only when all three hold: the user is `STAFF` or `ADMIN`; the email is one of the exact listed addresses on the reserved `qa.familiarise.invalid` domain; and the build-inlined `NEXT_PUBLIC_SENTRY_ENVIRONMENT` is `preview` or `development`. That variable is `production` on the Netlify production context, `preview` on deploy previews and branch deploys, and `development` in the `dev` context and a local `.env`. A missing or unknown value enforces 2FA, so a host that forgets to set it fails closed. Netlify's `CONTEXT` is not used because it exists only at build time.

- **One helper for every gate.** `needsOperatorTwoFactor` feeds `requireApiAuth`'s 428, the page guards, `getSession()` and the auth pages' redirect. An exempted sign-in logs one `console.info` line.
- **What does not change.** Rate limits, the sign-in wait, captcha and the 1-hour cap for an unenrolled operator stay. Step-up still asks for a code, so an exempt operator signs in again instead. An exempt account that enrolled meets the challenge, because the exemption only skips enrolment.
- **Why so narrow.** Previews are public URLs running new code. The exemption names fixed accounts that can never receive mail, so no leaked real admin password opens a preview without a second factor. [The environment split](../start-here/10-environment-split.md#3-why-real-operators-keep-2fa-on-previews) says why real operators keep 2FA everywhere.

`.invalid` is reserved by RFC 2606 and never resolves, so no reset, setup or lockout email can reach these accounts and nobody can register a colliding inbox. The exemption checks the domain and the exact address. They share `SEED_OPERATOR_PASSWORD` from the local `.env`; never copy it into a doc, prompt or pull request. Seeding over existing rows does not change a password: that takes a rebuilt database and then a seed ([secret rotation](../maintenance/09-secret-rotation-runbook.md#6-seed_operator_password-and-the-seeded-operators)).

The seed creates operators only with `SEED_WITH_STAFF=true`, never with `NODE_ENV=production`: one `ADMIN` and, in the small mode, six `STAFF`. Which of them enrol an authenticator is decided in the seed's own file, [`1a-create-users.ts`](../../prisma/seedFiles/1a-create-users.ts), from the list in [`qa-accounts.ts`](../../lib/auth/qa-accounts.ts).

### How the seed enrols the TOTP operators

The seed stores no published or constant secret. `deriveSeedOperatorTotpSecret()` in `prisma/seedFiles/seed-two-factor.ts` computes an HMAC-SHA256 of `seed-operator-2fa:totp:<lower-cased email>` keyed with `BETTER_AUTH_SECRET`, and encrypts it with ten derived backup codes the way BetterAuth does. So only someone who holds the deployment's auth secret can compute a code. The seed upserts the `TwoFactor` row of every TOTP operator, new or existing, sets `twoFactorEnabled` and clears the lock counters (`seedOperatorEnrolmentUpdate`).

- **Reading a code.** `npm run qa:totp -- <email>` prints the current code and the seconds left. It refuses any other address, and a different `BETTER_AUTH_SECRET` prints codes the deployment rejects.
- **Repairing the rows.** `scripts/auth/repair-qa-operator-2fa.ts` rewrites exactly these rows on the database `.env` names. It is a dry run unless `--apply` is passed, and only the owner passes it.

To add or retire an exempt account, check the live operator list (read-only), then change the list in `lib/auth/qa-accounts.ts`.

## Where in code

- `lib/auth/operators.ts`, `operator-session-policy.ts`, `two-factor-policy.ts`, `two-factor-recovery.ts`, `two-factor-recovery-contract.ts`, `passkey-policy.ts`, `step-up.ts`, `qa-accounts.ts`.
- `app/api/admin/team/members/`, `app/dashboard/(backoffice)/[tree]/team/`, `app/auth/two-factor/`, `components/dashboard/backoffice/OperatorConsentGate.tsx`.
- `scripts/bootstrap-admin.ts`, `scripts/auth/qa-totp.ts`, `scripts/auth/repair-qa-operator-2fa.ts`, `prisma/seedFiles/seed-two-factor.ts`.

## Deprecated & Superseded Approaches

- **`POST /api/user/staff`**, which set an admin-chosen password with no audit row. **Add staff** is the only door.
- **A 2FA reset that kept the old password**, so whoever held it enrolled next.
- **Operator branches of the onboarding wizard.** Operators never onboard through it.
- **Trusted devices, email or SMS codes and hashed backup codes**, dropped from the first 2FA plan.
- **"The only admin is locked out: no in-app path".** Replaced by email-link recovery and the break-glass runbook.
- **A constant TOTP secret for seed operators, hand enrolment of QA operators, and seeding rows only for new users.** All replaced by the derived secret, the exemption and the upsert.
