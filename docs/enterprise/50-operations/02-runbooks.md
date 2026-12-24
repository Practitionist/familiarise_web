---
title: Operational runbooks
type: how-to
band: 50-operations
audience: operators and on-call engineers
status: live
last-reviewed: 2026-12-24
---

# Operational runbooks

What do I do to enforce the content security policy, rotate the single sign-on key, cut off a staff member, or get someone past a lost authenticator? A short runbook for opening a new organisation is here too.

Money procedures are in the finance pages: [money runbooks](../../finance/70-operations/05-money-runbooks.md), [ledger drift](../../finance/70-operations/06-ledger-drift-runbook.md), [webhook recovery](../../finance/70-operations/04-webhook-recovery.md) and [the go-live checklist](../../finance/70-operations/07-go-live-checklist.md). Scheduled jobs, running one by hand and reading a failed run are in [jobs](../../jobs/README.md).

## Onboarding a new organisation

1. The creator needs the platform role `ORG_OPERATOR` (or `ADMIN`); a new account becomes one by creating its first organisation during onboarding. Experts and learners join by invitation.
2. They use the create wizard under `/dashboard/org-workspace/<id>/create`. Nothing is written until the launch step, so dropping out leaves no rows.
3. The organisation, the owner's membership and, for a sponsor, the billing account are written in one transaction. The organisation starts `PENDING_VERIFICATION`.
4. A sponsor in India needs a GST state or GSTIN. Payment terms default to 30 days and accept 0 to 180. Agree them with finance before an invoice-funded sponsor books.
5. For single sign-on, verify the domain by its DNS TXT record first. `enforceSSO` also needs a provider that staff approved and that has signed someone in ([sign-in](../../authentication/sso.md)).

## Content Security Policy (CSP)

Launch ships `Content-Security-Policy-Report-Only`. `next.config.mjs` reads
`ENABLE_CSP_ENFORCE` **at build time**; only `true` switches the header to
`Content-Security-Policy`. Only an enforced build sends violations, straight to Sentry's security
endpoint (derived from `NEXT_PUBLIC_SENTRY_DSN`) via `report-uri` and
`report-to csp-endpoint`; there is no app-side report route. A report-only build,
or a build without a DSN, sends no reports.

> ⚠️ **Every change here is a redeploy, not a config push.** The value is baked
> into the `headers()` output when the config is evaluated.

**Switching enforcement on:**

1. **Observe.** Report-only builds send nothing to Sentry, so open a deploy
   preview with the browser console open and walk `/`, `/auth/signin`, an org
   billing page, a Razorpay checkout and a Stream call. Each `[Report Only]`
   console line names the violated directive and blocked URI. A blocked URI that
   is a real dependency (new SDK, new Stream region, a payment origin) is a
   candidate; browser extensions are noise.
2. **Fix.** Add legitimate origins to the matching directive in
   `CSP_DIRECTIVES` (`next.config.mjs`), deploy, and keep observing until only
   noise remains. A cluster on one suspicious `blocked-uri` (for example a
   `data:` payload) is an attack the window surfaced: leave it out.
3. **Enforce.** Set `ENABLE_CSP_ENFORCE=true` in the production build
   environment and redeploy. `curl -sI` the site and confirm the header key is
   `content-security-policy`. Violation reports to Sentry start with this build,
   so watch the error quota for the first day.
4. **Smoke.** Load `/`, `/auth/signin`, an org billing page and a Razorpay
   checkout end to end. Checkout is the highest-risk path: a missing
   `frame-src` or `script-src` entry breaks payments for everyone.

**Rollback.** Remove `ENABLE_CSP_ENFORCE` (or set it to anything but `true`)
and redeploy. Re-enable in the same change that fixes the allow-list.

**Never add** `*`, `data:` in `script-src`, or wildcard schemes. The allow-list
and per-directive rationale:
[`04-security-headers.md`](../20-iam-and-security/04-security-headers.md).

## SSO secret key rotation

`AUTH_CONFIG_ENCRYPTION_KEY` encrypts each OIDC provider's client secret at
rest. To rotate it:

1. Set `AUTH_CONFIG_ENCRYPTION_KEY` to the new key and
   `AUTH_CONFIG_ENCRYPTION_KEY_PREVIOUS` to the old one. Redeploy. Reads accept
   either key; writes use the new one.
2. Re-encrypt every stored secret with the new key:

   ```bash
   npx tsx -r dotenv/config scripts/rotate-sso-secret-key.ts
   ```

3. Continue only when it prints `Re-encrypted N of N` and exits 0. Otherwise
   fix the failing provider and run it again (it is safe to re-run).
4. Remove `AUTH_CONFIG_ENCRYPTION_KEY_PREVIOUS` and redeploy.

`BETTER_AUTH_SECRET` is a different secret: it signs session cookies and
encrypts TOTP secrets and backup codes. Replacing it outright signs everyone out
and breaks every operator's 2FA. Rotate it with BetterAuth's versioned
`BETTER_AUTH_SECRETS` (`2:new,1:old`) so old values still decrypt. Detail:
[`sso.md`](../../authentication/sso.md).

## Staff off-boarding

There is no permanent removal or role change in the app **(planned)**. To cut an operator off:

1. An `ADMIN` opens **Team**, picks the operator and chooses **Suspend**, with a reason (at least 5 characters) and a length of 1 to 365 days.
2. Suspend bans the account and deletes every session in one step, so access ends on the operator's next request. It refuses to suspend yourself or the last `ADMIN` who can sign in, and writes an `OpsActionLog` row.
3. The ban lifts at the first sign-in after it ends. Put the end date in a calendar and suspend again until a permanent action exists.

**Reactivate** on the same page lifts a suspension early. See [staff onboarding](../../authentication/staff-onboarding.md).

## Lost authenticator (admin 2FA reset)

Pick the first path that fits.

```mermaid
flowchart TD
  accTitle: Recovering a lost authenticator
  accDescr: A backup code is tried first. Staff are reset by an administrator. An administrator uses an emailed link, else another administrator resets them, else the owner runs break-glass SQL.
  S["Cannot pass the second step"] --> B{"A backup code left?"}
  B -->|yes| U["Use it, then make new codes"]
  B -->|no| R{"STAFF or ADMIN?"}
  R -->|STAFF| T["An ADMIN: Reset 2FA on Team"]
  R -->|ADMIN| E{"Email link possible?"}
  E -->|yes| L["Recovery link at sign-in"]
  E -->|no| A{"Another ADMIN?"}
  A -->|yes| T
  A -->|no| G["Break-glass SQL"]
```

The email link is not possible when the password changed in the last 48 hours, email is stopped, the mailbox is lost or the link fails.

### Reset 2FA for another operator

1. Confirm the operator's identity **out of band** (a video call, a manager). Whoever holds the mailbox at this point sets the next password and enrols the new authenticator.
2. An `ADMIN` opens **Team** and chooses **Reset 2FA** with a reason, and confirms their own sign-in again. In one transaction this deletes the TOTP secret, backup codes, passkeys and pending codes, clears `twoFactorEnabled`, replaces the password with an unusable value and ends every session. It is audited as `team.member.reset-2fa`.
3. The operator gets a set-password link and a notice by email, sets a new password and is sent straight to `/auth/two-factor/setup`; nothing else is reachable until they enrol.

An `ADMIN` cannot reset their own account here (`SELF_RESET_FORBIDDEN`).

### Email-link recovery for an ADMIN

At the sign-in prompt, after the password, choose **Can't use your authenticator or backup codes?** then **Email me a recovery link**. Every account gets the same answer. Only an enrolled `ADMIN` whose password has not changed in 48 hours gets a link, at most 3 requests in 24 hours.

The link works once, for 15 minutes, and its page changes nothing until the button is pressed. Using it removes the authenticator, backup codes and passkeys, ends every session and keeps the password. The next sign-in goes to `/auth/two-factor/setup`.

A request and a use each post to ops chat and write `team.member.recover-2fa.requested`, `.refused` or `.completed`. A use also emails the account and every other active `ADMIN`. An alert nobody on the team expects means someone holds the password: change it and check the mailbox.

### Break-glass: the owner clears their own second factor

Use this only when all three hold: the ADMIN cannot use the authenticator or
any backup code; the email link is not possible (the password changed within
48 hours, email is stopped, the mailbox is lost or the link failed); and no
other ADMIN can use **Reset 2FA**.

The owner runs it in person in the Supabase dashboard of **familiarise-prod**,
which has its own sign-in and second factor. **Do not run it through the
Supabase MCP or any agent**, and never hand it to one.

Find the ADMIN's id first: open the `User` table in the Table Editor, filter by
`email` and copy the `id`. Paste it in place of
`00000000-0000-0000-0000-000000000000` everywhere; the SQL editor has no
variables.

The three blocks below are rehearsed, exactly as written, by
`__tests__/db/break-glass-two-factor-runbook.db.test.ts` on the disposable
database tier, which reads them from this page by their
`break-glass-sql:` markers: edit them here only, and keep the markers.

**Step 1. Read only: check that `email` is the right person, and what will change.**

<!-- break-glass-sql:check -->

```sql
SELECT u.id, u.email, u.role, u."twoFactorEnabled",
       (SELECT count(*) FROM "TwoFactor"    t WHERE t."userId" = u.id) AS two_factor_rows,
       (SELECT count(*) FROM "Passkey"      p WHERE p."userId" = u.id) AS passkeys,
       (SELECT count(*) FROM "Session"      s WHERE s."userId" = u.id) AS sessions,
       (SELECT count(*) FROM "Verification" v
        WHERE v.value = u.id::text
           OR v.identifier IN (
             SELECT rtrim(translate(encode(sha256(convert_to(kind || '-otp-' || lower(u.email), 'UTF8')), 'base64'), '+/', '-_'), '=')
             FROM unnest(ARRAY['email-verification', 'forget-password']) AS kind)) AS pending_tokens
FROM "User" u
WHERE u.id = '00000000-0000-0000-0000-000000000000'::uuid;
```

**Step 2. The reset, in one transaction.**

<!-- break-glass-sql:reset -->

```sql
BEGIN;

-- Stop unless the id is an active ADMIN. The user and password rows stay locked, so no password change,
-- recovery link or passkey is saved beside this.
DO $$
BEGIN
  PERFORM 1 FROM "User"
  WHERE id = '00000000-0000-0000-0000-000000000000'::uuid
    AND role = 'ADMIN' AND NOT banned FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not an active ADMIN: nothing changed';
  END IF;
  PERFORM 1 FROM "Account"
  WHERE "userId" = '00000000-0000-0000-0000-000000000000'::uuid
    AND "providerId" = 'credential' FOR UPDATE;
END $$;

-- End every session and close its access-log row.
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
-- Emailed codes are stored under a hash of the address, not under the id.
DELETE FROM "Verification" v
USING "User" u, unnest(ARRAY['email-verification', 'forget-password']) AS kind
WHERE u.id = '00000000-0000-0000-0000-000000000000'::uuid
  AND v.identifier = rtrim(translate(encode(sha256(convert_to(kind || '-otp-' || lower(u.email), 'UTF8')), 'base64'), '+/', '-_'), '=');

UPDATE "User"
SET "twoFactorEnabled" = false, "updatedAt" = now()
WHERE id = '00000000-0000-0000-0000-000000000000'::uuid;

-- The audit row. OpsActionLog is append-only, so it cannot be edited later.
INSERT INTO "OpsActionLog"
  (id, "actorUserId", "actorRole", surface, action, "targetKind", "targetId",
   reason, "before", "after", "correlationId", "createdAt")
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

It deletes the user's sessions (stamping their access-log rows `REVOKED`),
their `TwoFactor` row, passkeys and pending tokens (sign-in challenges, reset
and recovery links, emailed codes); updates one `User` row; and inserts one `OpsActionLog`
row. The password is **not** changed: if it may be known to someone else,
finish these steps and then use **Forgot password** before enrolling.

It changes the same rows as the email link, and differs from it on purpose in
four ways: it needs no link and no second factor on record, it does not wait 48
hours after a password change (that is one of the reasons to use it), its audit
row is `team.member.reset-2fa.break-glass`, and it sends nothing: no notice to
the account or the other ADMINs and no ops-chat line (Step 4 posts it by hand).

**Step 3. Verify.** Run Step 1 again: expect `twoFactorEnabled = false` and
zero `two_factor_rows`, `passkeys`, `sessions` and `pending_tokens`. Then:

<!-- break-glass-sql:audit -->

```sql
SELECT action, "createdAt" FROM "OpsActionLog"
WHERE "targetId" = '00000000-0000-0000-0000-000000000000'
ORDER BY "createdAt" DESC LIMIT 3;
```

**Step 4. Enrol again and tell the team.** Sign in with the password; you land
on `/auth/two-factor/setup`. Enrol, save the new backup codes and expect the
"authenticator added" email. SQL sends no notices, so post one line in ops chat
by hand: "Break-glass 2FA reset done for <email>; enrolled again at <time>."

`scripts/bootstrap-admin.ts` cannot help here: it refuses once any ADMIN exists.

## Where in code

- CSP: `next.config.mjs` (`CSP_DIRECTIVES`). Key rotation: `scripts/rotate-sso-secret-key.ts`, `lib/sso/secret-crypto.ts`.
- Staff: `app/api/admin/team/members/[userId]/route.ts`, `app/api/admin/team/members/[userId]/two-factor/route.ts`, `lib/auth/two-factor-recovery.ts`.
- Onboarding: `app/api/organizations/route.ts`.

## Deprecated & Superseded Approaches

- "Keep at least two ADMINs" and "only database access helps": the only-ADMIN lockout now has the email link and the break-glass SQL, and no rule depends on how many ADMINs exist.
- A consent-withdrawal call by an operator, with a JSON body, and a retention variable for consent rows. Only the member withdraws ([consent](../40-compliance-and-data/01-compliance-dpdp-gst-tds-msme.md)).
- Scheduled jobs on GitHub Actions. The Netlify ticker runs them.
