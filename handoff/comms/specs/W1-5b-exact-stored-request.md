# W1-5b — The outbox row stores the exact request, and a retry or replay sends it unchanged

Worktree: `/home/user/worktrees/comms-relay-request` · Branch: `claude/comms-relay-request` (from `origin/dev` once #3613 is merged into it; check with `git merge-base --is-ancestor 6677be7e6 origin/dev` or the merge commit of #3613) · Deliver: one DRAFT PR into `dev`, under 150 changed files (expect 18 to 22). PR 2 of 4 in workstream W1-5 "Relay fidelity".

Read first, and treat as binding: `/tmp/claude-0/s/560398072242/scratchpad/specs/_common-rules.md`, root `AGENTS.md`, `prisma/AGENTS.md`, `lib/cron/AGENTS.md`, `docs/AGENTS.md`, `docs/email/README.md`, `.claude/skills/notifications/SKILL.md`, `.claude/skills/billing-guardrails/references/resend.md`, `.claude/skills/schema/SKILL.md`, and the design `/tmp/claude-0/s/560398072242/scratchpad/designs/W1-5-relay-fidelity.md` (rules X1 to X6; every `path:line` in it is from `3ad501fa7` and must be re-read). Where this spec and the design differ, this spec wins.

All line numbers below were read on `origin/claude/comms-relay-quota` at `6677be7e6` (the head of #3613). Re-read each one on your base before you rely on it.

## Check against the decision

The owner's decision (the row stores the exact request, headers and tags included; a retry or replay sends it byte for byte under the same key) is not built, is safe, and fits one PR. Two points the builder must know before starting:

- **`tags` has no producer yet.** No code in `lib/email/**`, `lib/newsletter/**` or `jobs/email/**` sets a Resend tag (grep for `tags:` outside Sentry calls finds none). This PR adds both columns in one migration as decided, stores `tags` from the wire request (always null until PR 3, W1-5c, adds the environment tag), and sends what is stored. That keeps PR 3 free of a schema change. If the owner prefers no column without a writer, the alternative is a second migration in PR 3 (open question 5).
- **A deploy preview of this PR breaks mail on the preview.** `scripts/ci/migrate-gate.ts:8-13` refuses a `production` or `branch-deploy` build while a migration is pending, but lets a `deploy-preview` build. The preview then writes `headers` and `tags` to `familiarise-dev`, which has no such columns until after the merge, so every `stage()` on the preview fails: outside a transaction it is reported and returns null (`lib/email/deliver.ts:224-235`); inside a caller's transaction it throws and rolls the business change back (`:223`). Production and the `dev` branch deploy are safe: their builds wait for `db-migrate.yml`, which fires the build hook after it applies the folder (`.github/workflows/db-migrate.yml:3-4`, `:176-179`). Say in the PR body that the preview must not be used for any flow that sends mail, as with #3609.

## Goal

Every `EmailOutbox` row keeps the request that `attempt()` gives Resend, including its `headers` and `tags`, and the relay and the admin replay send exactly that request under the row's key, deriving nothing. A send that Resend accepted but whose answer was lost is then always recognised by Resend's idempotency check instead of being refused as a different payload and paged as a dead letter.

## Current flow (file:line)

1. A sender renders a `RenderedEmail` `{from,to,subject,html,text?,replyTo?,headers?,deliveryPolicy?}` (`lib/email/deliver.ts:53-65`). The type's own comment says headers are "Sent inline only: the row does not persist them" (`:60-62`).
2. `stage()` (`:201-236`) and `stageScreened()` (`:332-359`) write the row through `stagedRowData` (`:268-292`): `recipient`, `fromAddress`, `replyTo` (after `withReplyTo`, `:141-143`), `subject`, `htmlBody`/`textBody` (`storedBodies`, `:146-154`, redacted for a credential), policy columns, `emailType`, `status`, `nextRetryAt` (+60 s), `lastError`, `entityRef`. No headers, no tags. `recordFailedEmail` (`:164-192`) writes the same columns for a send with no staged row.
3. `attempt()` (`:687-781`) sends `wirePayload` = the message minus `deliveryPolicy` (`sendWithRetry`, `:578`; `sendOnce`, `:518-521`), headers included, under `staged.idempotencyKey` = `<emailType>/failed-email/<rowId>` (`lib/email/idempotency.ts:8-14`).
4. The relay (`jobs/email/retry-failed-emails.ts:300-340`, `sendStoredRow`) sends `from: row.fromAddress ?? DEFAULT_FROM_ADDRESS` (`:307`), `to`, `subject`, `html`, `text`, `replyTo`, and `headers: reconstructUnsubscribeHeaders(row)` (`:313`), under the same row key (`:316-321`). `reconstructUnsubscribeHeaders` (`lib/email/unsubscribe.ts:151-185`) re-parses the body for a signed lifecycle link with a regex (`:22-23`) and re-verifies it with the current secret, or, for any body containing `/api/newsletter/unsubscribe`, builds a NEW URL with the relaying deploy's `getAppUrl()` (`:178-183`). It returns nothing when `canSignLinks()` is false (`:156`).
5. Where the two differ:
   - `NEWSLETTER_WELCOME` is sent inline with no headers (`lib/email/index.ts:495-520`), but its body holds `/api/newsletter/unsubscribe`, so the relay adds `List-Unsubscribe`.
   - A lifecycle email whose body link the regex does not match (an HTML-only body, where `&` is written `&amp;`), or a relaying deploy without the signing key, loses its headers on retry.
   - A newsletter-link body relayed by a deploy whose `getAppUrl()` differs gets a different URL.
   - Campaign messages carry headers built from the same `buildUnsubscribeUrl` (`lib/newsletter/campaign-message.ts:21-32`), so today they usually match; storing them removes the dependence.
6. Resend's answer to the same key with a different payload is 409 `invalid_idempotent_request` ([Resend, idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys)). `classifyResendError` names it `idempotency_mismatch` (`lib/email/classify.ts:29`) and `terminalReason` still handles it as terminal (`:101-105`), so the relay dead-letters a message that was delivered and pages `email-retry-terminal/invalid_idempotent_request` (`retry-failed-emails.ts:403-409`). The admin replay does not refuse that row (`lib/email/replay-policy.ts:54-68` has no case for it), so an operator can requeue it; within 24 hours it is refused again, after 24 hours it is a second email.
7. `docs/email/README.md:302` records the gap: "Accepted until the relay stores the exact request it sent."

## Target flow

- **X1. One wire request.** A single function in `lib/email/deliver.ts`, for example `wireRequest(message)`, returns exactly what `emails.send` receives: `withReplyTo` applied, `deliveryPolicy` removed, `headers` and `tags` kept (`tags` is added to `RenderedEmail` as the SDK's `Tag[]`, `{name, value}`, `node_modules/resend/dist/index.d.mts:635-644`). `stage()`, `stageScreened()` and `recordFailedEmail()` store its `headers` and `tags` (as JSON, null when absent). `attempt()` sends the same object. `RenderedEmail`'s comment at `:60-62` is replaced by the current rule in one line.
- **X2. The relay derives nothing.** `sendStoredRow` sends `{from: row.fromAddress, to: row.recipient, subject, html: row.htmlBody, text: row.textBody ?? undefined, replyTo: row.replyTo ?? undefined, headers, tags}`, where `headers` and `tags` are parsed from the row with Zod at this boundary (`z.record(z.string(), z.string()).nullable()` and `z.array(z.object({name, value})).nullable()`, the tag fields matching `^[A-Za-z0-9_-]{1,256}$`, the rule in the SDK type above). A row whose stored request does not parse, or whose `fromAddress` is null, is dead-lettered `review:stored_request_invalid` without a send and counted under one alert key per run. `reconstructUnsubscribeHeaders` and `NOTIFICATION_UNSUBSCRIBE_RE` are deleted; `DEFAULT_FROM_ADDRESS` stays (support code uses it, `lib/support/sla-sweep.ts:339`), only the relay's fallback goes.
- **X3. An idempotency mismatch is a review case, not a terminal page.** A 409 `invalid_idempotent_request`, inline or in the relay, dead-letters the row as `review:idempotency_mismatch: <message>` and is reported once per run (relay) or once per call (inline, through `reportSendFailures`) under its own fingerprint `["email-idempotency-mismatch"]`. `emailReplayRefusal` refuses it as `provider_review` (Resend may have delivered it). `terminalReason` no longer maps `idempotency_mismatch` (`classify.ts:104`). After this PR the case should not occur for rows staged after the deploy, so the event is a canary.
- **X4. The newsletter welcome sends its one-click headers inline.** `sendNewsletterWelcomeEmail` passes `headers: listUnsubscribeHeaders(unsubscribeLink)` (`lib/email/unsubscribe.ts:139-144`), so the stored request and the inline request both carry them, as campaign mail does.
- **X5. Headers are personal data.** They hold a user id and an HMAC (lifecycle) or the address and a token (newsletter). The 7-day `SENT` body scrub (`scripts/cleanup/prune-system-job-executions.ts:207-213`) also sets `"headers" = NULL`; its `WHERE` is unchanged, because a `SENT` row with headers always still has a non-empty `htmlBody` at its first scrub, so no index or predicate changes. Erasure (`lib/compliance/erasure/mail-footprint.ts:88-123`) sets `headers: Prisma.DbNull` in the three `updateMany` calls that redact the body. `tags` hold no personal data (environment, type) and are left.
- **X6. Admin replay** requeues the row unchanged (`app/api/admin/failed-emails/route.ts:171-177` already writes only `status`, `attempts`, `nextRetryAt`), so a replay sends the stored request. No change there beyond the refusal in X3.

## Schema change

One additive migration, `prisma/migrations/<yyyymmddhhmmss>_email_outbox_stored_request/migration.sql`, with a timestamp later than the newest folder on `origin/dev` when you branch (today `20261217120100_fee_schedule_self_approval_at_once_validate`; open PRs carry `20261218100000`, `20261218100100` (#3609) and `20261218230000` (#3604); whichever merges later `git mv`s its folder, `prisma/AGENTS.md` rule 11):

```sql
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "EmailOutbox" ADD COLUMN "headers" JSONB, ADD COLUMN "tags" JSONB;
COMMIT;
```

Nullable, no default, so Postgres changes only the catalogue (no table rewrite). No index, no CHECK: the types are enforced by Zod where the relay reads them. `schema.prisma` (`EmailOutbox`, `:8395-8429`): `headers Json?` and `tags Json?`, each with a one-line `///` saying it is what was sent to Resend. Write it with `npm run db:migrate:dev -- --create-only --name email_outbox_stored_request`, then `npx prisma generate` (and again from `/home/user/familiarise_web` when finished). `EmailBatchOutbox` is untouched: it already stores its payload verbatim (`retry-failed-emails.ts:728`) and has no new producer.

**Rows staged before the deploy.** They have null `headers` and `tags`, and the relay sends them without either. That is not a dual read: the relay sends what is stored, and nothing falls back to the old reconstruction (root `AGENTS.md` §1.2 forbids it). No backfill. What it costs, bounded to rows unsettled at the deploy:
- an optional email whose inline attempt timed out after Resend accepted it: the relay's request lacks the headers, Resend answers 409 `invalid_idempotent_request`, and X3 turns that into a `review:idempotency_mismatch` dead letter with one Sentry event, not a page per row; the recipient already has the email;
- an optional email Resend never saw (a quota hold, a 5xx, a definite refusal): it goes out once, without `List-Unsubscribe`; its footer link still works;
- a required notice: it carries no headers anyway, so nothing changes.
A read-only count before the merge (by the coordinator or the owner, never by the builder) bounds it: unsettled rows with `firstAttemptAt` set, and unsettled rows with `lastError` starting `quota:`.

## Idempotency and replay argument

- The key is unchanged: `<emailType>/failed-email/<rowId>` for every staged row (`idempotency.ts:8-14`), used by `attempt()` and the relay alike.
- Resend keeps a key for 24 hours and answers the same key with the same payload with the original response, without sending again ([Resend, idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys)). After this PR the relay's request is the stored copy of the inline one, so a retry of an accepted send returns the original id and the row settles `SENT`, one email.
- Which fields Resend compares is **not verified**: the page says "payload" and does not define it. The design assumes every body field, headers and tags included (the strict reading, which is the safe one).
- The 23-hour replay window (`lib/retry/provider-window.ts:1-23`) still stops any automatic resend after the key may have lapsed; this PR does not change it.
- Whether Resend caches a refused (4xx) answer under the key is **not verified** (the same page is silent); #3613 already recorded that a held row may be held once more if it does.
- Key order inside the JSON does not matter: the SDK rebuilds the wire body in a fixed order, so only values can differ (design §1.3, `node_modules/resend/dist/index.mjs`, re-read it on your base).

## Worked example

Ravi (`ravi@example.in`) subscribes to the newsletter on 20 December at 18:00 IST. Today: `sendNewsletterWelcomeEmail` stages row `0193f…a1` and sends it inline with no headers under key `NEWSLETTER_WELCOME/failed-email/0193f…a1`. Resend accepts it, but the 5 s budget (`EMAIL_BUDGET_MS.CONTACT_AND_NEWSLETTER`) runs out first, so the row stays `PENDING`. At 18:05 the relay finds `/api/newsletter/unsubscribe` in the body and adds `List-Unsubscribe: <https://familiarisenow.com/api/newsletter/unsubscribe?email=ravi%40example.in&token=…>` and `List-Unsubscribe-Post`. The payload differs under the same key: Resend answers 409 `invalid_idempotent_request`, the row is `DEAD_LETTER` with that text, Sentry gets `email-retry-terminal/invalid_idempotent_request` and ops chat gets ":warning: 1 email dead-lettered". Ravi did get his welcome. If an operator replays it the next day, he gets it twice.

After this PR: the inline send carries both headers (X4), the row stores `headers = {"List-Unsubscribe":"<https://familiarisenow.com/api/newsletter/unsubscribe?email=ravi%40example.in&token=…>","List-Unsubscribe-Post":"List-Unsubscribe=One-Click"}` and `tags = null`. At 18:05 the relay sends the identical request; Resend returns the original id; the row becomes `SENT` with that `resendId`. One email, no page.

Second case, an organisation: Neha, an organisation-funded learner of Acme Learning, gets an optional 1-hour reminder (`APPOINTMENT_REMINDER`, category `BOOKINGS`) whose inline send hits a 503 from Resend. The relay at the next run sends the stored `List-Unsubscribe` URL exactly as the inline attempt built it (`buildEmailUnsubscribeUrl`, `lib/email/unsubscribe.ts:124-132`), even if `LINK_SIGNING_SECRET` were missing on the relaying deploy. Her host's copy keeps the host's own stored headers.

## Repository rules that bind this PR

- Every send still goes through `stage`/`attempt`/`deliver`; the relay sends only stored rows. Do not add a second send path.
- Inside `prisma.$transaction(async (tx) => …)` every helper receives and queries `tx`: `stage({ tx })` and `stageScreened(tx, …)` already do; the new columns ride on the same insert.
- Status writes keep the compare-and-set on `status: UNSETTLED` (`retry-failed-emails.ts:213-223`, `deliver.ts:408-421`).
- One Sentry report per run (relay) or per call (fan-out); never per row. The new `review:stored_request_invalid` and `review:idempotency_mismatch` keys go through the relay's `alerts` map (`retry-failed-emails.ts:627-638`).
- No feature flag, no env knob, no fallback read of the old reconstruction, no `@deprecated` re-export: delete `reconstructUnsubscribeHeaders` and its tests' use of it.
- Zod at the boundary where JSON leaves the database (the relay's parse), no `as` casts on the parsed value.
- Row ids stay `newId()`/`uuid(7)`; this PR mints none.
- Comments state only the current rule, in one or two lines, with no ticket numbers (the comment-archaeology guard). Do not copy the `#474`/`#1653` comments into new code.

## Tests to write first (each shown failing on `origin/dev` with #3613, then passing)

Unit (`__tests__/email/`; reuse the mocks in `retry-failed-emails.test.ts`, `deliver.test.ts` and `outbox-parity-and-unsubscribe.test.ts`, do not copy them):
1. **Inline and relay send the same request.** One table over: a required notice (no headers), an optional lifecycle email with unsubscribe headers, the newsletter welcome, the contact form (`replyTo` = the visitor), a campaign message (`campaignMessage`). For each, capture the argument `attempt()` passes to `emails.send`, stage the same message, run `runEmailRetryTick` on the stored row, and deep-equal the two arguments and the two idempotency keys. Fails today because the relay rebuilds headers (the welcome case and the HTML-only lifecycle case differ); passes after.
2. **The relay sends stored headers even when signing is unavailable.** A row with stored `List-Unsubscribe` and `canSignLinks()` false. Fails today because `reconstructUnsubscribeHeaders` returns undefined (`unsubscribe.ts:156`); passes after.
3. **A pre-deploy row (null `headers`, null `tags`) is sent with neither** and settles `SENT`. Fails today only if the field is missing from the select; write it to pin the rule.
4. **Stored request that does not parse, or a null `fromAddress`,** is dead-lettered `review:stored_request_invalid` with zero `emails.send` calls and one Sentry event for three such rows. Fails today because the relay sends `DEFAULT_FROM_ADDRESS`.
5. **Idempotency mismatch** (relay and inline): `DEAD_LETTER` with `review:idempotency_mismatch:`, one Sentry event per run with fingerprint `email-idempotency-mismatch`, and `emailReplayRefusal` answers `provider_review`. Fails today because it is terminal and replayable.
6. **The welcome sends `List-Unsubscribe` inline.** Fails today (no headers, `index.ts:506-519`).
7. **`classify.test.ts`**: `terminalReason("idempotency_mismatch")` is null.

Database tier (`__tests__/db/`, run through `scripts/dev/db-tier-local.sh`; extend `email-outbox-anchor.db.test.ts` or `outbox-status.db.test.ts`, and `erasure-mail-footprint.db.test.ts`, `messaging-retention.db.test.ts`):
8. `stage()` inside a real transaction writes `headers` and `tags` as JSON, and a rollback takes the row with it. Fails today (no column).
9. The 7-day scrub sets `headers` to null with the bodies and leaves `tags`. Fails today.
10. Erasure nulls `headers` on every row of the erased person, settled or not. Fails today.
11. **Organisation case:** an organisation-funded learner's optional reminder staged with headers is relayed with the same headers after an inline 503. **Collaborator case:** a co-presenter's `collaborator_accepted` row (required, no headers) relays with `headers` null. Both fail today on the column.

## Collaborator and organisation scope (required section in the PR body, answered from code)

Nobody's access changes. Who receives which email is unchanged. The new columns are never returned by any route: the admin list (`app/api/admin/failed-emails/route.ts`, permission `compliance.manage`, ADMIN_ONLY) selects named columns; check its `select` and keep `headers` out. For each of host expert, accepted co-presenter, removed collaborator, organisation owner or maintainer, organisation member, organisation-funded buyer, individual buyer and platform admin: "receives the same mail; a retry now carries the headers the first attempt carried; sees nothing new". Platform admin: replay still refuses credentials, held mail, accepted rows, recipient refusals and, new, an idempotency mismatch.

## Docs and skills to update in the same PR

- `docs/email/README.md`: the pipeline diagram (`:53-54`, `:99`, `:120`), section 3 item 6 (`:296`, which describes reconstruction), the bullet at `:302` (replace with the rule for rows staged before the deploy), the credential section only if wording about stored fields changes, and two lines under "Deprecated & Superseded Approaches": reconstructing headers on retry, and `invalid_idempotent_request` handled as terminal.
- `.claude/skills/notifications/SKILL.md`: one rule, "the relay sends the stored request; never derive headers or tags at send time".
- `docs/compliance` or the retention doc that lists what the 7-day scrub clears, if it names columns (grep for `htmlBody` under `docs/`).
- No generated job page changes (the registry is untouched); confirm with the generator's `--check`.
- Report which docs, skills and agent files you touched or checked.

## Out of scope

- The environment tag and the webhook filter (PR 3, W1-5c). This PR writes `tags` only from `RenderedEmail.tags`, which no sender sets.
- The organisation invitation as a credential (PR 4, W1-5d).
- The unstaged-timeout duplicate (design G7/X6: `recordFailedEmail` after an aborted send writes a row whose row key differs from the content-hash key the inline call used). Open question 3.
- `EmailBatchOutbox` and the legacy newsletter batch.
- Relay cadence and ordering (#3548). Resend's own suppression list (after this workstream, per the owner's answers).

## Merge order and conflicts

- Merge order of the workstream: **#3613 → this PR (W1-5b) → W1-5c → W1-5d.** W1-5c depends on this PR's columns and wire request. W1-5d does not depend on either and may be built in parallel and merged before W1-5c if it is ready first; it then conflicts with this PR only in `lib/email/classify.ts` (different lines) and `docs/email/README.md`.
- #3613: this PR is built on `dev` after it merges; it edits the same `sendStoredRow`, `settleFailedRow` and `settleFailedSend` that #3613 rewrote, so do not start before #3613 is in `dev`.
- Other people's open PRs (read-only check on 18 December, `gh api …/pulls?state=open` and each file list): none touches `lib/email/deliver.ts`, `jobs/email/retry-failed-emails.ts`, `lib/email/unsubscribe.ts`, `lib/email/index.ts`, the prune script or `mail-footprint.ts`. Schema conflicts are possible in `prisma/schema.prisma` with #3609, #3604, #3592, #3611 and #3601 (other models; a textual conflict only if a hunk is adjacent) and in migration ordering (rule above). #3600 edits `.claude/skills/notifications/SKILL.md` (whoever lands second merges the skill text). Dependabot #2678 bumps `resend` 6.35.0 → 6.43.2: re-read the `Tag` type and `emails.send` options on whichever version is on `dev`. Never push to, rebase or comment on another person's PR.

## Open questions for the owner

1. **Rows in flight at the deploy lose their headers on retry (P3, size none).** Options: (a) accept it, bounded to rows unsettled at the deploy, with a mismatch reported once as `review:idempotency_mismatch`; (b) keep reconstructing headers for rows with null `headers`. Recommended: (a). Reason: (b) is the fallback dual read root `AGENTS.md` §1.2 forbids and keeps the code this PR deletes; the cost of (a) is at most one optional email without `List-Unsubscribe`, or one review row for an email the person already has. Practice: Resend says a reused key with a different payload is refused, not resent ([idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys)), so (a) cannot cause a duplicate.
2. **A row with a null `fromAddress` (P3, XS).** Options: dead-letter it `review:stored_request_invalid`, or keep sending it from `DEFAULT_FROM_ADDRESS`. Recommended: dead-letter, after a read-only count shows none exist (every writer sets it: `deliver.ts:174`, `:281`, `:381`). Reason: the relay must not invent a field of the request.
3. **The unstaged-timeout duplicate (P3, S).** When `stage()` itself failed and the inline call then timed out, the relay later sends under a row key that differs from the content-hash key the inline call used, so an accepted first call becomes a second email. Options: leave it (it needs a database failure and a timeout together), or record such a row as `DEAD_LETTER review:delivery_unconfirmed`. Recommended: leave it out of this PR and list it; it is not about the stored request.
4. **Idempotency mismatch handling (P2, XS).** Recommended: dead-letter as a review case, refuse replay as `provider_review`, one event per run, as X3. Reason: a mismatch proves an earlier request under the key existed, so Resend may have delivered the message; a replay can only produce a second email or the same 409. Whether Resend compares headers and tags is not documented: **not verified**.
5. **Add `tags` now, with no writer until PR 3 (P3, XS).** Options: both columns in this migration (as decided), or `headers` only here and `tags` in PR 3's own migration. Recommended: both here. Reason: one schema PR, one approval in `db-migrate.yml`, one preview without mail; PR 3 then ships with no migration and can have a working preview.

## Size

About 18 to 22 files: the migration and `schema.prisma`; `lib/email/deliver.ts`, `classify.ts`, `replay-policy.ts`, `unsubscribe.ts`, `index.ts`, `send-report.ts` (fingerprint); `jobs/email/retry-failed-emails.ts`; `scripts/cleanup/prune-system-job-executions.ts`; `lib/compliance/erasure/mail-footprint.ts`; six or seven test files; `docs/email/README.md`; the notifications skill. Size M.

## Risk

- Medium. The change is in the hot path of every email. The equality test (test 1) is the guard: if it is green, the relay cannot send anything the inline path did not.
- The deploy preview cannot be used for any flow that sends mail (see the top). The owner tests the UI on the local schema database (`docs/prisma/10-check-a-schema-pr-locally.md`), not on the preview.
- Between the merge and the owner's approval of the `dev` migration run, the `dev` branch deploy keeps the previous build, because its build is refused while the migration is pending (`scripts/ci/migrate-gate.ts:8-13`). Production follows the same gate.
- Stored headers make each row slightly larger (two short header lines); the 7-day scrub removes them with the body.
- Resend behaviour marked not verified above (payload comparison, cached refusals) cannot be tested without a live key; every provider answer in tests is a stub, and nothing may be sent.

Sources used: [Resend, idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys); [Resend, send email (headers, tags, Idempotency-Key: 256 characters, 24 hours)](https://resend.com/docs/api-reference/emails/send-email).
