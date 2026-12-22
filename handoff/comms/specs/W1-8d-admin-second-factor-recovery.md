# W1-8d: Way back in for an ADMIN who lost their second factor

Build spec. Read-only research against `familiarise_web` at `c26912aae` (18 December 2026). Nothing in the repository was changed, no SQL was run, no email was sent.

Owner decision (not re-opened): build both

- **A.** A break-glass runbook. The owner clears their own second factor with audited SQL in the Supabase dashboard, then enrols again at the next sign-in.
- **B.** An in-app email-link recovery for an ADMIN who cannot use their authenticator or backup codes.

---

## 1. Facts from the code

### 1.1 How two-factor works

- It is Better Auth's own `twoFactor` plugin, version `better-auth` 1.7.30. It is not custom. Config: `lib/auth.ts:648-661`. It uses TOTP plus 10 single-use backup codes, stored encrypted (`storeBackupCodes: "encrypted"`). The pending-challenge cookie lives 600 s (`twoFactorCookieMaxAge`, `lib/auth.ts:654`).
- Only operators (STAFF, ADMIN) may enable it (`assertOperatorMayEnableTwoFactor`, `lib/auth/two-factor-policy.ts:20-31`). An operator may never disable it (`/two-factor/disable` answers 403, `lib/auth/two-factor-policy.ts:72-79`). Trusted devices are refused (`:41-50`).
- **Where the secrets live:**
  - `TwoFactor` table (`prisma/schema.prisma:8495-8517`): one row per user (`userId @unique`). It holds `secret` (encrypted TOTP seed), `backupCodes` (an encrypted JSON array), `verified`, `failedVerificationCount` and `lockedUntil`.
  - `User.twoFactorEnabled` (boolean, baseline `migration.sql:527`).
  - `Passkey` table (`prisma/schema.prisma:8470-8486`). An enrolled operator may add passkeys. A passkey can mint an operator session on its own (`/passkey/verify-authentication` in `OPERATOR_SESSION_PATHS`, `lib/auth/operator-session-policy.ts:23-29`).
  - `Verification` table (`prisma/schema.prisma:1020-1033`). It holds the pending sign-in challenge (`2fa-<random>` → value = userId) and its attempt counter (`2fa-attempts-…`). Every identifier is stored as a SHA-256 hash (`verification: { storeIdentifier: "hashed" }`, `lib/auth.ts:300`; applied to every identifier in `node_modules/better-auth/dist/db/internal-adapter.mjs:781-783`).
- Lockout is 10 wrong codes, then a 15-minute lock. This is shared by sign-in and step-up (`lib/auth/two-factor-lockout.ts:3-5`; the plugin's own lockout is in `.../two-factor/verify-two-factor.mjs:120-185`).

### 1.2 What a sign-in looks like when the second factor is needed

1. `POST /api/auth/sign-in/email` checks the password. The plugin's after-hook deletes the new session and creates a `2fa-<random>` Verification row (value = userId, 10 min). It sets the signed cookie `better-auth.two_factor` and answers `twoFactorRedirect: true` (`.../two-factor/index.mjs:286-364`).
2. `app/auth/signin/SignInForm.tsx:266-271` sends the browser to `/auth/two-factor`.
3. `app/auth/two-factor/page.tsx` takes a TOTP or a backup code. Its only help links are "Lost your authenticator? Use a backup code" and "Start over" (`:185-202`).
4. On success the plugin consumes the challenge and creates the session (`verify-two-factor.mjs:27-66`).

**Key point for B:** the server can learn whose challenge this is from the signed cookie alone. The repo already does this in `lockoutNotice` (`lib/auth/security-event-hook.ts:75-94`: `ctx.getSignedCookie(...)` then `internalAdapter.findVerificationValue(identifier)` gives the userId). So the recovery request needs no email field. It is bound to a sign-in attempt that already proved the password within the last 10 minutes.

### 1.3 Operator without an enrolled second factor

- The session gate allows `/sign-in/email` for an operator. Before enrolment that session is real, but it is fenced (`lib/auth/operator-session-policy.ts:12-15`).
- Pages: `requireOperator` redirects to `/auth/two-factor/setup` (`lib/auth-guard.ts:147-156`). APIs answer 428 `TWO_FACTOR_REQUIRED` with `X-Auth-Action: enroll-2fa` (`lib/auth-helpers.ts:119-131`). The rule is `needsOperatorTwoFactor` (`lib/auth/qa-accounts.ts:57`).
- An unenrolled operator session lasts at most 1 hour (`UNENROLLED_OPERATOR_SESSION_MAX_AGE_MS`, `lib/auth/session-lifetime.ts:22`).
- Enrolling needs the account password (`allowPasswordless` is off, `lib/auth.ts:645-647`). Enrolment ends every other session and sends an "authenticator added" notice (`lib/auth.ts:433-442`).

So, once B clears the second factor, "force enrolment before the back office opens" is already enforced. Nothing new is needed.

### 1.4 Sessions and step-up

- Operator sessions last 12 h and end after 2 h idle (`lib/auth/session-lifetime.ts:20,26`). The cookie cache is off, so a revoke takes effect on the next request (`lib/auth.ts:364`).
- Step-up: a session counts as fresh for 15 min after it was created or re-authenticated (`lib/auth/step-up.ts:9,21-33`). `withOpsAction(..., { stepUp: true })` requires it.
- Ending sessions goes through `revokeAllUserSessions(tx, userId)` (`lib/auth/session-revoke.ts:72-77`). After commit, `stampSessionEnds(ended)` writes the CERT-In access log (`lib/auth/session-access-log.ts:213`).

### 1.5 The existing reset route and its refusal

`DELETE /api/admin/team/members/[userId]/two-factor` (`app/api/admin/team/members/[userId]/two-factor/route.ts`):

- It is `withOpsAction("users.moderate", "team.member.reset-2fa", …, { stepUp: true })` (`:21-24, :119`).
- It refuses the caller's own account: `SELF_RESET_FORBIDDEN`, "Ask another administrator to reset your two-factor authentication." (`:32-38`).
- It refuses a non-operator (`:58-64`).
- In one transaction (`:66-82`) it:
  - deletes the `TwoFactor` row and the passkeys;
  - deletes the Verification rows where `value = userId`;
  - sets `twoFactorEnabled = false`;
  - replaces the password with `!disabled:<random>`;
  - ends every session.
- After commit it sends a set-password link and the `two-factor-reset-by-admin` security notice (`:98-115`).
- The Team page hides the action on your own row (`app/dashboard/(backoffice)/[tree]/team/team-row-actions.ts:91`).

The current runbook says "Keep at least two ADMINs" (`docs/enterprise/50-operations/02-runbooks.md:191-194`). That contradicts the one-admin team. The recovery table also says "The only ADMIN is locked out: No in-app path" (`docs/authentication/staff-onboarding.md:203-210`). `scripts/bootstrap-admin.ts` cannot help, because it refuses once any ADMIN exists (runbooks `:193`).

### 1.6 How credential email is sent today

- **Types:** `CREDENTIAL_EMAIL_TYPES` = `EMAIL_VERIFICATION`, `PASSWORD_RESET`, `STAFF_INVITE` (`lib/email/classify.ts:41-58`). The outbox row stores a redacted body (`REDACTED_CREDENTIAL_BODY`). The relay never replays the row. It dead-letters it as "not replayed" (`docs/email/README.md:164-185`).
- **Timing:** the send starts after the response (`scheduleAfter`, `lib/auth.ts:259-271`), so response time does not reveal the account.
- **Retry:** one in-process retry with the same idempotency key, after a 429 (not a quota error), a 5xx, a timeout or a connection error (`lib/email/deliver.ts:472-603`). If Resend may have accepted it, the row is dead-lettered `review:delivery_unconfirmed` and never resent (`:481, :604-617`).
- **Cap:** at most 5 mails per address, per type, per rolling 24 hours (`RECIPIENT_CAPPED_EMAIL_TYPES`, `RECIPIENT_DAILY_CAP`, `lib/email/recipient-cap-policy.ts`).
- **Shape of a sender:** `sendPasswordResetEmail` (`lib/email/index.ts:164-186`) uses `defineDirectEmailSender`, `SENDERS.security` and `EMAIL_BUDGET_MS.AUTH`. Email type is a plain string column (`EmailOutbox.emailType String`), so a new type needs no migration.
- **What already kills tokens:** a password reset or change deletes every Verification row with `value = userId` (`onPasswordChanged`, `lib/auth/account-lifecycle.ts:197-208`). So a recovery token stored with value = userId dies with a password reset, and with the admin reset.

### 1.7 Audit and alerts the back office uses

- `OpsActionLog` (`prisma/schema.prisma:3603-3620`). It is append-only by trigger (`prisma/migrations/0_baseline_11_platform_guards/migration.sql:7-37`). Inserts are allowed. You write it with `recordOpsAction(db, input)` (`lib/backoffice/ops-action-log.ts:45-64`). That works outside `withOpsAction` too: ten other callers do so, for example `lib/maintenance.ts:235`.
- **"Security events"** are not a table. They are the email plus bell sent by `sendSecurityEventEmail(user, event)` (`lib/auth/security-email.ts:52-99`). The kinds are in `emails/auth/SecurityEventEmail.tsx:11-19`. The bell kind is chosen in `securityBellKind` (`lib/auth/security-email.ts:10-33`).
- **Ops chat:** `postOpsChat(text)` (`lib/observability/ops-chat.ts:8`). It never throws, and it does nothing when `SLACK_OPS_WEBHOOK_URL` is unset.
- **`SystemEvent`** (`prisma/schema.prisma:3576`) exists for platform events. B does not need it.

### 1.8 Rate-limit helpers

- **Per IP (Better Auth):** `AUTH_RATE_LIMIT_RULES` (`lib/auth/rate-limit.ts:113-155`), stored in Upstash. It fails open. Examples: `/request-password-reset` is 3 an hour, and `/two-factor/verify-*` is 5 a minute.
- **Per key (Upstash):** `makeLimiter(n, window, prefix)` (`lib/rate-limit.ts:16-27`). It is sliding-window and fails open after 500 ms.
- **Per address:** the 5-a-day recipient cap above.

### 1.9 Open PR #3613 (sending is stopped for quota)

Branch `claude/comms-relay-quota`, worktree `/home/user/worktrees/comms-relay-quota`.

- **Today**, the "stop" is a marker on held outbox rows. `mailHeldForQuota` reads it (`lib/email/quota-hold.ts:70-76` in that worktree). Credential rows are never held. The relay dead-letters them without sending (`deferDueMail`, `:34-57`).
- **The owner's latest answers for #3613** (rework not yet in the branch):
  - The stop becomes **one Postgres row**: "sending is stopped until <time>".
  - While it is set, sign-up code and reset-link requests **say so honestly**, instead of claiming the mail was sent.
  - An unconfirmed email held past 23 h is closed as unconfirmed.
  - A 429 is retried. Every other unknown 4xx is final.
- **How B must behave while sending is stopped:**
  - **Request.** Read the stop row before answering. If sending is stopped, answer: "Email is paused until <time, IST>. We did not send a recovery link. Try again after that time, or use the break-glass steps." Send nothing, write no audit row and post nothing (the stop has its own ops-chat line). This reveals nothing about the account, because the stop is account-wide, and the check runs before any role or account check.
  - **Confirm.** If the link is used while sending is stopped, the reset still happens. The ops-chat alert and the audit row are written at once. The "your second factor was reset" email is ordinary required mail, so #3613 holds it and sends it after the reset time. The ops-chat line is the signal outside the mailbox that does not wait.
  - **Order of work.** Build B after #3613's rework merges, and call its stop-check function. If B lands first, leave out the stop check, and #3613 adds it next to the sign-up code and reset link. See Q5.

### 1.10 Who has back-office accounts

`isBackofficeRole` is true only for `ADMIN` and `STAFF` (`lib/auth/operator-session-policy.ts:31-33`). `ORG_OPERATOR` and `USER` are not back office.

Operators cannot sign in with Google, GitHub or organisation SSO. They are refused both when the session is created (`lib/auth.ts:467-473`) and when the account is linked (`:563-569`).

---

## 2. Design for B

### 2.1 Shape

One small Better Auth plugin, `lib/auth/two-factor-recovery.ts`, registered in `lib/auth.ts` next to the other policy plugins. It has two endpoints, mounted under `/api/auth`. The repo has no `createAuthEndpoint` yet. This is the first one.

Why a plugin and not a Next route:

- It can read the signed `two_factor` cookie (`ctx.getSignedCookie`).
- It can use the atomic `internalAdapter.consumeVerificationValue`.
- It gets the per-IP rules in `AUTH_RATE_LIMIT_RULES` and the stamped client IP.
- It gets the existing `hooks.after` (token stripping).
- A Next route would have to re-implement cookie signature checks.

**No schema change.** The token is one more row in `Verification`, which hashes identifiers already.

| Endpoint | Body | What it does |
| --- | --- | --- |
| `POST /api/auth/two-factor-recovery/request` | none | Starts recovery for the account named by the live challenge cookie |
| `POST /api/auth/two-factor-recovery/confirm` | `{ token }` (Zod) | Uses the link: clears the second factor |

Page `app/auth/two-factor/recover/page.tsx`: the email link opens it as `/auth/two-factor/recover?token=…`. On load it shows one button, "Reset my second factor". **A GET never changes anything**, the same rule the unsubscribe pages follow, because mail scanners open links. The button POSTs `confirm`. `/auth/` is already a public prefix (`middleware.ts:50`).

The page must leak no referrer: set `<meta name="referrer" content="no-referrer">` or the route's Referrer-Policy header. After the POST it should also replace the URL without the token.

### 2.2 Who may use it: ADMIN only

Decision: **ADMIN only**.

- STAFF already have a safe way back: an ADMIN's Reset 2FA. That route checks the person out of band and also rotates the password.
- Giving STAFF an email path would widen the mailbox attack (section 4) to every staff account, for no gain.
- The rule is one role compare. It does not depend on how many admins exist, so it respects the removal of `countActiveAdmins`.

A STAFF challenge gets **exactly the same answer** as an ADMIN's, and no mail is sent. The page copy says so: "Administrators get a recovery link by email. Staff: ask an administrator to reset your two-factor."

### 2.3 Request (`/two-factor-recovery/request`)

1. Read the `two_factor` signed cookie, then `findVerificationValue` (the same pattern as `lockoutNotice`).
   - No cookie, or the challenge has expired: 401 `INVALID_TWO_FACTOR_COOKIE`, the same code the page already treats as "challenge ended, sign in again".
   - The challenge is **not** consumed. The user can still type a code if they find their phone.
2. If sending is stopped (#3613's row), give the honest answer from 1.9 and stop.
3. Per-account limit: `makeLimiter(3, "24 h", "rl:2fa-recovery")` keyed by userId. If it is spent, give the uniform answer and do nothing else.
4. Load the user (`role`, `email`, `name`, `twoFactorEnabled`) and the credential `Account.updatedAt`. Then:
   - **Not ADMIN, or not enrolled:** give the uniform answer. Do nothing else.
   - **ADMIN whose password changed in the last 72 h** (credential `Account.updatedAt`, see section 4 for why; the window is Q1): send **no link**. After the response, send a non-credential notice to the mailbox: "Email recovery is not available until <time> because your password changed recently. If you did not change it, see the break-glass steps." Post ops chat: "2FA recovery refused for <ADMIN email>: password changed <ago>." Write an `OpsActionLog` row `team.member.recover-2fa.refused`.
   - **ADMIN, otherwise:**
     - Mint a token: `randomBytes(32).toString("base64url")`. This is a secret, so it is allowed under the UUIDv7 rule.
     - `createVerificationValue({ identifier: "operator-2fa-recovery-<token>", value: userId, expiresAt: now + 15 min })`.
     - Before minting, delete any earlier recovery row for this user. With hashed identifiers you cannot select by prefix, so keep it simple: the one-time consume plus the 15-minute life is enough, and the limit caps outstanding links at 3. Say so in the test.
     - Write `OpsActionLog` `team.member.recover-2fa.requested`. Use actor = the user, `actorRole` "ADMIN", surface "users.moderate", target `User:<id>`, a fixed reason "Self-service email recovery requested at the sign-in prompt", and `after: { ip, expiresAt }`.
     - After the response (`scheduleAfter`, label `auth:2fa-recovery`): send the link as the new credential type `TWO_FACTOR_RECOVERY`, and post ops chat: ":warning: 2FA email recovery requested for <ADMIN email> from <IP>. If this was not them, act now."
5. **The uniform answer** (200): "If this account can use email recovery, a link is on its way. It works once, for 15 minutes. Staff: ask an administrator."

The wrong-password case is unchanged: it never reaches this page. So the endpoint reveals nothing beyond what the prompt already reveals (that the password was right and the account has a second factor).

### 2.4 The email

- New sender `sendTwoFactorRecoveryEmail` in `lib/email/index.ts`, same shape as `sendPasswordResetEmail`.
  - Template: `emails/auth/TwoFactorRecoveryEmail.tsx`.
  - From `SENDERS.security`. Subject "Reset your Familiarise two-factor sign-in".
  - Budget `EMAIL_BUDGET_MS.AUTH`. Entity ref `user:<id>`.
- Add `TWO_FACTOR_RECOVERY` to `CREDENTIAL_EMAIL_TYPES` (`lib/email/classify.ts`). That gives a redacted body, one retry, no replay, and dead-letter when unconfirmed.
- Add it to `RECIPIENT_CAPPED_EMAIL_TYPES`. That gives a second, per-address cap of 5 a day.
- It goes through `deliver()` (AGENTS §4.6), so the pre-launch `EMAIL_DELIVERY_MODE` guard sees it.
- Body text: "Someone signed in to your account with the right password and asked to reset two-factor. If it was you, open this link within 15 minutes. It removes your authenticator and backup codes and signs you out everywhere; you then sign in with your password and set up a new authenticator. If it was not you, change your password now and tell the team: your password is known to someone else."

### 2.5 Confirm (`/two-factor-recovery/confirm`)

1. `consumeVerificationValue("operator-2fa-recovery-<token>")`. This is atomic and single use, and an expired row returns null. If it returns null, answer 400 `RECOVERY_LINK_INVALID`: "This link has expired or was already used. Sign in again to request a new one."
2. In one `prisma.$transaction(async (tx) => …)`, with every call on `tx`:
   - Re-read the user. If they are no longer ADMIN, or are banned, roll back with the same 400.
   - `tx.twoFactor.deleteMany({ where: { userId } })`.
   - `tx.passkey.deleteMany({ where: { userId } })`. This matches the admin reset. A passkey is a second way in, and the attacker may have planted one.
   - `tx.verification.deleteMany({ where: { value: userId } })`. This kills pending challenges and any other recovery links.
   - `tx.user.update({ data: { twoFactorEnabled: false } })`.
   - `revokeAllUserSessions(tx, userId)`.
   - `recordOpsAction(tx, …)` with action `team.member.recover-2fa.completed`, `before`/`after` counts in the same shape as the admin reset, and the IP.
   - **The password is kept.** The person proved it at most 15 minutes ago, and they need it to enrol again (`allowPasswordless` is off).
   - **Edge case:** the token is consumed before the transaction. If the transaction fails, the link is spent, and the person requests another. That is acceptable, and simpler than consuming inside the transaction (the hashed identifier format belongs to Better Auth).
3. After commit:
   - `stampSessionEnds(ended)`.
   - `sendSecurityEventEmail(user, { kind: "two-factor-reset-by-email-link" })`. This is a new kind, and its bell maps to `TWO_FACTOR_DISABLED`. Email text: "Your authenticator, backup codes and passkeys were removed using an emailed link, from <IP> at <time>. If this was not you, your password and your email are both known to someone. Use the break-glass steps."
   - Post ops chat: ":rotating_light: 2FA for <ADMIN email> was reset by email link from <IP>. They must enrol again at next sign-in."
   - Email every **other** active ADMIN, if any exist (see Q3). Reading "the other ADMINs" is a list, not a count rule. It works the same with one admin or with ten.
4. Answer: "Two-factor is reset. Sign in with your password to set up a new authenticator." Link to `/auth/signin`.

The next sign-in creates an unenrolled operator session. It is fenced to `/auth/two-factor/setup` for at most 1 hour. Enrolment needs the password, then ends other sessions and sends "authenticator added". All of this exists already.

### 2.6 Challenge page change

`app/auth/two-factor/page.tsx`: add a third link under the backup-code toggle: "Can't use your authenticator or backup codes?" It opens a short panel that explains what happens and has the button "Email me a recovery link". The button POSTs `request` and shows the answer. Map the new codes in `lib/labels/auth-errors.ts`: `RECOVERY_LINK_INVALID` and the paused-email code from #3613.

### 2.7 Throttles

- **Per IP:** add these to `AUTH_RATE_LIMIT_RULES`:
  - `"/two-factor-recovery/request": { window: HOUR, max: 3 }`
  - `"/two-factor-recovery/confirm": { window: 15 * MINUTE, max: 10 }`

  The `/two-factor/*` wildcard does not match `/two-factor-recovery/…`. That is why this name was chosen.
- **Per account:** `rl:2fa-recovery` at 3 per 24 h, plus the per-address cap of 5 a day.
- Both Upstash limiters fail open. When Redis is down, the remaining guards are the need for a live challenge (password) and the 5-a-day recipient cap, which is stored in Postgres.

### 2.8 The existing admin reset route

Change only the refusal text (`route.ts:35`). New text: "You cannot reset your own two-factor here. Sign out, sign in again and choose 'Can't use your authenticator or backup codes?'." The route's Verification delete (`value: userId`) already kills an outstanding recovery link. No logic change.

### 2.9 Cooling-off delay: recommend no, for now

A delayed reset (for example 30 minutes, cancellable) needs:

- a pending state;
- a cancel route;
- either a read-time "is it due" check at sign-in or a job.

That is the multi-step state machine AGENTS §1.2 forbids unless a live flow needs it. And its cancel link would arrive in the same mailbox the attacker already reads.

The 72-hour password-change rule (2.3) closes the real hole. The ops-chat alerts give a signal outside the mailbox. See Q2 if the owner still wants the delay (size M).

---

## 3. Runbook for A (break-glass SQL)

**Where:** rewrite the section "Lost authenticator (admin 2FA reset)" in `docs/enterprise/50-operations/02-runbooks.md` (lines 177-194). Remove "Keep at least two ADMINs" and the claim that only direct database access helps. The section keeps the existing anchor, `#lost-authenticator-admin-2fa-reset`, so the link from `docs/authentication/staff-onboarding.md:200` still works.

Also update the recovery table in `docs/authentication/staff-onboarding.md` §6 (lines 203-210):

- Replace "The only ADMIN is locked out: No in-app path".
- Add a row "ADMIN, lost authenticator and backup codes: 'Can't use your authenticator?' at the sign-in prompt (email link)".
- Add a row "ADMIN, email link not possible: break-glass SQL", pointing at the runbook.

**Skill pointer:** no skill covers auth. Add one line to the "Back office" section of `.claude/skills/support/SKILL.md`: "Lost second factor: Team › Reset 2FA for staff; email recovery or the break-glass runbook for an ADMIN." Alternatively, put it next to the operator-2FA lines in `.claude/skills/go-live/SKILL.md`.

### When to use it

- The ADMIN cannot use the authenticator or any backup code, **and**
- the email link is not possible (the password changed recently, email is paused, the mailbox is lost, or the link failed), **and**
- no other ADMIN can use Team › Reset 2FA.

You run it yourself, in the Supabase dashboard of **familiarise-prod**. That dashboard has its own login and MFA. Never hand the SQL to an agent.

### Steps

Paste the ADMIN's id in place of `00000000-0000-0000-0000-000000000000` everywhere. The Supabase SQL editor has no variables.

**Step 1. Read-only check.** Confirm it is the right person and see what will change.

```sql
SELECT u.id, u.email, u.role, u."twoFactorEnabled",
       (SELECT count(*) FROM "TwoFactor"    t WHERE t."userId" = u.id) AS two_factor_rows,
       (SELECT count(*) FROM "Passkey"      p WHERE p."userId" = u.id) AS passkeys,
       (SELECT count(*) FROM "Session"      s WHERE s."userId" = u.id) AS sessions,
       (SELECT count(*) FROM "Verification" v WHERE v.value   = u.id::text) AS pending_tokens
FROM "User" u
WHERE u.email = lower('owner@example.com');
```

**Step 2. The reset, in one transaction.**

```sql
BEGIN;

-- Stop unless the id is an ADMIN.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "User"
                 WHERE id = '00000000-0000-0000-0000-000000000000'::uuid
                   AND role = 'ADMIN') THEN
    RAISE EXCEPTION 'not an ADMIN: nothing changed';
  END IF;
END $$;

-- End every session and close its CERT-In access-log row.
WITH ended AS (
  DELETE FROM "Session"
  WHERE "userId" = '00000000-0000-0000-0000-000000000000'::uuid
  RETURNING id
)
UPDATE "SessionAccessLog"
SET "endedAt" = now(), "endReason" = 'REVOKED'
WHERE "sessionId" IN (SELECT id FROM ended) AND "endedAt" IS NULL;

DELETE FROM "TwoFactor"    WHERE "userId" = '00000000-0000-0000-0000-000000000000'::uuid;
DELETE FROM "Passkey"      WHERE "userId" = '00000000-0000-0000-0000-000000000000'::uuid;
DELETE FROM "Verification" WHERE value    = '00000000-0000-0000-0000-000000000000';

UPDATE "User"
SET "twoFactorEnabled" = false, "updatedAt" = now()
WHERE id = '00000000-0000-0000-0000-000000000000'::uuid;

-- The audit note. OpsActionLog is append-only, so it cannot be edited later.
INSERT INTO "OpsActionLog"
  (id, "actorUserId", "actorRole", surface, action, "targetKind", "targetId",
   reason, before, after, "correlationId", "createdAt")
VALUES
  (uuidv7(),
   '00000000-0000-0000-0000-000000000000'::uuid, 'ADMIN', 'users.moderate',
   'team.member.reset-2fa.break-glass', 'User',
   '00000000-0000-0000-0000-000000000000',
   'Break-glass: lost authenticator and backup codes; cleared by the owner in the Supabase dashboard. <one line: why the email link was not used>',
   '{"twoFactorEnabled": true}'::jsonb,
   '{"twoFactorEnabled": false, "via": "supabase-sql"}'::jsonb,
   'user:00000000-0000-0000-0000-000000000000',
   now());

COMMIT;
```

**Which rows it touches:**

- `Session`: all of the user's rows, deleted.
- `SessionAccessLog`: those sessions are stamped `REVOKED`.
- `TwoFactor`: one row, deleted.
- `Passkey`: all of the user's rows, deleted.
- `Verification`: the user's pending challenges, reset links and recovery links, deleted.
- `User`: one row updated (`twoFactorEnabled`, `updatedAt`).
- `OpsActionLog`: one row inserted.

The password is **not** changed. If the password may be compromised as well, finish these steps and then use "Forgot password" before enrolling.

**Step 3. Verify.**

- Run Step 1 again. Expect `twoFactorEnabled = false` and zero `two_factor_rows`, `passkeys`, `sessions` and `pending_tokens`.
- Check the audit row:

  ```sql
  SELECT action, "createdAt" FROM "OpsActionLog"
  WHERE "targetId" = '00000000-0000-0000-0000-000000000000'
  ORDER BY "createdAt" DESC LIMIT 3;
  ```

**Step 4. Enrol again and tell the team.**

- Sign in with your password. You land on `/auth/two-factor/setup`. Enrol, save the new backup codes, and expect the "authenticator added" email.
- Post one line in ops chat by hand: "Break-glass 2FA reset done for <email>; enrolled again at <time>." SQL sends no notices.

**Copy discipline:** this SQL is written by an agent but runs only in the owner's session. The doc must say "Do not run through the Supabase MCP or any agent". Production writes through MCP need the owner's approval in any case (AGENTS §2.3).

---

## 4. Threat notes

### Before and after this change

| Attacker holds | Today | After B |
| --- | --- | --- |
| **Mailbox only** | Can reset the password by email. Cannot pass TOTP. No way in. | Can reset the password, then reach the prompt with the new password, then request a link. **Without the 72-hour rule this is a full takeover.** With it, the request is refused for 72 h after the reset. The refusal posts to ops chat, and the owner's own sign-in fails (password changed) and the "password changed" email arrives. Net: no way in within the window, and loud signs. |
| **Password only** | Reaches the prompt. Cannot pass TOTP. 10 wrong codes lock the account for 15 min and send an email. | Can reach the prompt and request a link. The link goes to the owner's mailbox, and ops chat says "recovery requested from <IP>". Still no way in. The owner learns the password is known. |
| **Password and mailbox** | No way in (TOTP). | **Way in**: clear 2FA, sign in, enrol their own authenticator. Every step posts to ops chat and writes an audit row. The mailbox gets "reset by email link" and "authenticator added", which the attacker may delete. This is the accepted cost of the owner's decision (B = password + mailbox). |
| **A stolen live session** | Full access until expiry (12 h, or 2 h idle). Step-up actions need a fresh code. Cannot remove 2FA. | Same. B adds nothing to a session holder: the endpoints need a pending challenge, not a session. A recovery by the real owner **ends** the stolen session. |
| **A stolen recovery link** (scanner, forwarded mail) | n/a | Works once, for 15 minutes. A GET changes nothing. It clears 2FA but grants no session. The thief still needs the password. |

**Residual risk:** password and mailbox together. Mitigations: ops chat, audit rows, notices to other ADMINs, and the 72-hour rule. The strongest extra step would be a delay with a cancel path outside the mailbox (Q2).

### How established products do it

- **GitHub:** with a lost 2FA and no recovery codes, you start a recovery request. It needs a verified device, an SSH key or a token, and GitHub Support reviews it within about three business days. If you know the password, GitHub can also send a one-time code to the verified email. [GitHub Docs](https://docs.github.com/en/authentication/securing-your-account-with-two-factor-authentication-2fa/recovering-your-account-if-you-lose-your-2fa-credentials)
- **Google Workspace super admin:** another super admin generates backup codes. With no other admin, the super admin uses Google's recovery form, which includes domain ownership checks. Google advises more than one super admin and a spare security key. [Recover an account protected by 2-Step Verification](https://knowledge.workspace.google.com/admin/security/recover-an-account-protected-by-2-step-verification), [Recovering administrator access](https://support.google.com/a/answer/33561), [Admin security best practices](https://support.google.com/a/answer/9011373)
- **AWS root user:** self-service MFA reset after proving **both** the root email (link) and the phone number (call). Otherwise, AWS Support. [AWS IAM: lost or broken MFA](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_mfa_lost-or-broken.html), [AWS Security Blog](https://aws.amazon.com/blogs/security/reset-your-aws-root-accounts-lost-mfa-device-faster-by-using-the-aws-management-console)
- **Stripe:** a backup code; otherwise the account owner files a recovery form with identity checks (1 to 3 business days). Team members are reset by an owner or admin. [Stripe support](https://support.stripe.com/questions/sign-in-to-your-stripe-account-without-a-two-step-authentication-device-or-backup-code)
- **Razorpay (Indian payments SaaS):** an account owner who lost their device contacts Razorpay Support to reset 2FA. The owner resets 2FA for team members. [Razorpay sign-in security](https://razorpay.com/docs/payments/dashboard/account-settings/security-sign-in), [RazorpayX 2FA](https://razorpay.com/docs/x/manage-teams/2fa/)
- **Zoho:** backup codes, or an organisation admin resets MFA. There is no documented self-service path for a super admin. [Zoho: recover through an administrator](https://help.zoho.com/portal/en/kb/accounts/account-recovery/contact-administrator-to-recover-account/articles/recover-account-access-through-admin)
- **NIST SP 800-63B-4** (final, 2025): account recovery must notify the subscriber, and an emailed recovery code is allowed as a recovery (not authentication) channel. [NIST SP 800-63B-4](https://csrc.nist.gov/pubs/sp/800/63/b/4/final), summary by [WorkOS](https://workos.com/blog/security-questions-nist-800-63b-4-account-recovery). This is from secondary summaries; check §4.2 before quoting it.

**Which practice this follows:**

- B follows the **AWS root** pattern: self-service, after proving two things the owner controls (here the password and the mailbox), plus notifications (NIST).
- A follows **Google and Stripe**: when self-service is not possible, recovery goes through a separate, strongly authenticated channel. Here that is the Supabase dashboard with its own MFA, not a vendor's support desk.
- Familiarise has no human review step like GitHub's or Stripe's. The 72-hour password rule and the ops-chat alerts stand in for it, partly.

---

## 5. Scope: who this touches

| Account kind | Role | Meets a 2FA prompt? | Affected by B? | Affected by A? |
| --- | --- | --- | --- | --- |
| Owner | ADMIN | Yes | **Yes**, may request a link | Yes, the runbook is for them |
| Staff | STAFF | Yes | No link. Same answer, told to ask an ADMIN. Admin Reset 2FA is unchanged. | No; the runbook says to use Team › Reset 2FA |
| Learner, expert, consultant | USER | No (consumers cannot enable 2FA, `two-factor-policy.ts:20-31`) | No | No |
| Organisation owner or member | USER / ORG_OPERATOR | No | No | No |
| Organisation SSO user | USER (via `/sso/callback/:providerId`) | No. SSO sessions are never challenged, and operators may not use SSO (`lib/auth.ts:454-473`). | No. They never see the prompt. | No |
| Collaborator (co-presenter) | USER | No | No | No |

The organisation SSO user sees no change. Their sign-in goes through their identity provider, and any second factor there belongs to their organisation's IdP.

---

## 6. Build list

### Schema

**None.** The token uses the existing `Verification` table. Email type is a free string. The audit rows go to existing `OpsActionLog`. No new migration folder.

### Files to change (expected)

| File | Change |
| --- | --- |
| `lib/auth/two-factor-recovery.ts` (new) | The plugin with the two endpoints (2.3, 2.5) |
| `lib/auth.ts` | Register the plugin after `twoFactor()` |
| `lib/auth/rate-limit.ts` | Two rules (2.7) |
| `lib/rate-limit.ts` | `twoFactorRecoveryLimiter = makeLimiter(3, "24 h", "rl:2fa-recovery")` |
| `lib/email/classify.ts` | `TWO_FACTOR_RECOVERY` in `CREDENTIAL_EMAIL_TYPES` |
| `lib/email/recipient-cap-policy.ts` | Add `TWO_FACTOR_RECOVERY` |
| `lib/email/index.ts` | `sendTwoFactorRecoveryEmail`; the "recovery not available yet" notice (or a security-event kind); optionally the other-ADMINs notice (Q3) |
| `emails/auth/TwoFactorRecoveryEmail.tsx` (new) | The link email |
| `emails/auth/SecurityEventEmail.tsx`, `lib/auth/security-email.ts` | New kinds: `two-factor-reset-by-email-link` (bell `TWO_FACTOR_DISABLED`) and `two-factor-recovery-unavailable` (bell `SECURITY_UPDATE`) |
| `app/auth/two-factor/page.tsx` | "Can't use your authenticator or backup codes?" panel |
| `app/auth/two-factor/recover/page.tsx` (new) | Button page, no write on GET, no referrer |
| `lib/auth-client.ts` | A client call for the two endpoints (or plain `fetch`) |
| `lib/labels/auth-errors.ts` | `RECOVERY_LINK_INVALID`; the paused-email code from #3613 |
| `app/api/admin/team/members/[userId]/two-factor/route.ts` | Refusal text only |
| #3613's stop-check function | Called from request (after #3613 merges) |

### Tests to write first

New file `__tests__/auth/two-factor-recovery-real-instance.test.ts`. It runs against a real Better Auth instance, as `two-factor-real-instance.test.ts` does:

- "answers 401 INVALID_TWO_FACTOR_COOKIE without a live challenge"
- "sends one TWO_FACTOR_RECOVERY link for an ADMIN challenge, after the response"
- "answers a STAFF challenge with the same body and sends nothing"
- "a link works once: the second confirm answers RECOVERY_LINK_INVALID"
- "an expired link changes nothing"
- "a GET of the recover page changes nothing"
- "confirm deletes the TwoFactor row, passkeys, pending challenges and every session, sets twoFactorEnabled false, and keeps the password"
- "the next password sign-in is an unenrolled operator session fenced to /auth/two-factor/setup"
- "a password reset kills an outstanding recovery link"
- "the admin Reset 2FA kills an outstanding recovery link"
- "refuses within 72 hours of a password change, sends the not-yet notice and posts ops chat"
- "email sign-in does not move the credential Account.updatedAt" (pins the 72-hour signal)

New file `__tests__/auth/two-factor-recovery.test.ts`, unit tests with mocks:

- "writes OpsActionLog requested and completed rows inside the transaction"
- "posts ops chat on request and on use"
- "emails the other active ADMINs on use and skips the user themself" (if Q3 is yes)
- "per-account limit: the fourth request in 24 h sends nothing and answers the same"
- "says honestly that email is paused, before any account read" (after #3613)
- "confirm queries only tx inside the transaction"

Changes to existing test files:

- `__tests__/email/classify.test.ts`: "TWO_FACTOR_RECOVERY carries a credential"
- `__tests__/email/deliver.test.ts`: the credential retry and redaction case for the new type
- `__tests__/auth/config-pin.test.ts`: "registers the two-factor recovery plugin and its rate rules"
- `__tests__/auth/two-factor-challenge-page.test.tsx`: "offers email recovery and shows the uniform answer"
- `__tests__/auth/two-factor-recover-page.test.tsx` (new): "posts only on the button"
- `__tests__/backoffice/team-members-doors.test.ts`: the new refusal text
- `__tests__/auth/security-event-hook.test.ts` (or a security-email test): the new kinds map to bells

### Docs and skills to update

- `docs/enterprise/50-operations/02-runbooks.md`: runbook A (section 3).
- `docs/authentication/staff-onboarding.md`: §5 (the self-reset text), §6 recovery table, §9 ("Recovery is a backup code, an email link for an ADMIN, or another ADMIN's Reset 2FA").
- `docs/authentication/rate-limiting-and-abuse.md`: the new rules and limiter.
- `docs/email/README.md`: the "Single-Use Credentials" list (line 166) and the redacted-types line (46).
- `.claude/skills/support/SKILL.md`: the one-line pointer.

Keep each doc's closing `## Deprecated & Superseded Approaches`. Add one line: "Only-ADMIN lockout had no in-app path; replaced by email recovery and the break-glass runbook."

### Size

| Part | Size |
| --- | --- |
| A (docs only) | XS |
| B (one plugin, one page, one template, about 12 named tests, docs) | **M** |
| Total, one pull request | M |
| Cooling-off delay, if chosen (Q2) | Another M |

### What cannot be verified without a browser or a real email

- The full flow in a browser: signed cookie, prompt, button, email link on another device, recover page, sign in, enrol.
- That the email arrives and renders (Resend, live keys: **do not** send from a session; the owner tests on a preview with `EMAIL_DELIVERY_MODE` set so only their address passes).
- That mail scanners opening the link change nothing in practice.
- That `SLACK_OPS_WEBHOOK_URL` is set in production, so the alerts actually post.
- The honest "email is paused" answer against #3613's real stop row.
- Runbook A against the real `familiarise-prod` (owner only). Rehearse it once on a local database.

---

## 7. Open questions for the owner

**Q1. How long after a password change is email recovery refused?** (P1, XS)

Without this rule, the mailbox alone is enough to take over the ADMIN account (reset the password, then recover).

- **(a) 72 hours. Recommended.**
- (b) 7 days.
- (c) 24 hours.
- (d) None: accept that the mailbox alone is a way in.

Side effect: after your own password change, you also wait, or use the runbook.

**Q2. Add a cooling-off delay (the reset takes effect 30 minutes after the link is used, cancellable)?** (P3, M)

- **(a) No, not now. Recommended.** It adds a pending state and a cancel path, and the cancel link would land in the same mailbox. Q1 plus ops chat cover the main risk.
- (b) Yes, 30 minutes, cancellable from ops chat or by any other ADMIN.
- (c) Yes, 24 hours, like GitHub's review.

**Q3. Email every other active ADMIN when a recovery is used (and when one is requested)?** (P2, XS)

- **(a) Yes, on use. Recommended.**
- (b) On request and on use.
- (c) No; ops chat is enough.

This works the same whether there is one admin or ten. It is not an admin-count rule.

**Q4. ADMIN only, or every back-office account?** (P2, XS)

- **(a) ADMIN only. Recommended.** STAFF keep the admin's Reset 2FA, which checks the person out of band and rotates the password.
- (b) STAFF too.

**Q5. Build order with #3613.** (P1, XS)

- **(a) Build B after #3613's rework merges and call its stop check. Recommended.**
- (b) Build B now without the check, and #3613 adds it.

**Q6. Should break-glass A also force a new password?** (P3, XS)

- **(a) No. Recommended.** The runbook says: if you suspect the password too, use "Forgot password" before enrolling.
- (b) Yes. The SQL disables the password like the admin reset, then you set a new one from the reset link (needs email to be working).

---

## Owner's answers (18 December, through the ask tool): these override the open questions above

- **Q1 refusal window after a password change: 48 hours** (not 72). Use 48 hours everywhere this spec says 72.
- **Q2 cooling-off delay: no, not now.**
- **Q3: every other active ADMIN is emailed when a recovery link is used** (none exist today; no rule may depend on how many admins there are).
- **Q4: ADMIN only.** STAFF keep the admin's "Reset 2FA" on the Team screen.
- Q5 (orchestrator default): build after #3613's rework merges, because the request reads #3613's "sending is stopped" row.
- Q6 (orchestrator default): the break-glass runbook does not force a new password; it points to "Forgot password" when the password is suspect.
