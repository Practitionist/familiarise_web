# W2-5 / #3603 — outside review round 3: verdicts (written before any code change)

Head reviewed: `7761d9cfa`, with `dev` at `c26912aae` merged locally (a clean merge; the generated cron reference still matches).

| # | Finding | Verdict | Evidence |
| --- | --- | --- | --- |
| P1-a | An inline campaign send can go out after consent withdrawal commits | **real** | See below |
| P1-b | A durably queued confirmation releases the signup cooldown | **real** | See below |
| P1-c | A warm-up straddling the rollout mails people twice | **real in code, does not arise in the data**; no code change | See below |
| P2 | One Sentry event per failed campaign recipient | **real** | See below |

## P1-a: inline send after a consent withdrawal

- `sendOne` (`lib/newsletter/campaign-send.ts`) reads the member `FOR SHARE` only inside the staging transaction. The commit releases that lock before `attempt()` runs.
- `attempt()` (`lib/email/deliver.ts`, `recheckRecipient`) rechecks only the account delivery policy, which campaign mail does not carry, and suppression.
- A newsletter unsubscribe or consent withdrawal writes no suppression row.
- The campaign consent check `campaignSendRefusal` runs only in the relay (`jobs/email/retry-failed-emails.ts`, next to `reminderSuperseded`).

## P1-b: a queued confirmation releases the cooldown

- `subscribe()` (`lib/newsletter/service.ts`, `if (!sent.success)`) releases the claim on every `success: false`.
- `deliver()` returns `{ success: false, staged: true }` with the `EmailOutbox` row still PENDING in two cases: an inline timeout (`attempt`, the `isAbort` branch leaves the row) and a transient provider error (`settleRow` writes `lastError` only).
- The relay then delivers that row. A repeat signup inside the hour reclaims the cooldown and stages a second row.

## P1-c: a warm-up straddling the rollout

**In code.** The legacy route (`dev` before this PR) upserted an `EmailBatchOutbox` row before every warm-up, full or test batch send, so every legacy send left a batch row. The new door excludes only `CampaignRecipient` rows. So a legacy warm-up followed by a new-build full send of the same message would reach the warm-up group again. Batch rows are pruned 30 days after `SENT` and 90 days after `DEAD_LETTER` (`scripts/cleanup/prune-system-job-executions.ts`, `SENT_OUTBOX_RETENTION_DAYS`, `DEAD_LETTER_OUTBOX_RETENTION_DAYS`). On its own, then, an empty table would not rule out a warm-up sent more than 30 days ago.

**In the data (read-only Supabase queries, 18 December):**

| Project | Created | `EmailBatchOutbox` rows | `OpsActionLog` `newsletter.broadcast` | `EmailEvent` from `newsletter@` | SUBSCRIBED members | First job run |
| --- | --- | --- | --- | --- | --- | --- |
| `familiarise-prod` | 2026-12-11 | 0 | 0 | 0 | 0 | 2026-12-11 |
| `familiarise-dev` | 2026-12-11 | 0 | 0 | 0 | 34 | none |

- Neither database is older than the 30-day prune window.
- No newsletter send was ever audited, and no provider event from the newsletter sender exists (`EmailEvent` is kept for a year).
- No other code path sent `NEWSLETTER_BROADCAST`: the legacy route was the only writer, and its test mode also wrote a batch row.

So no legacy warm-up exists, and no import is written. A merge-time check goes in the PR body.

## P2: one Sentry event per failed recipient

`attempt()`'s catch calls `reportSendFailure`, which runs `Sentry.captureException` for every non-timeout failure. `runCampaignTick` aggregates only thrown errors, and `attempt` never throws. So N provider rejections in one run produce N events.

It cannot be closed without changing `lib/email/deliver.ts`, because the capture is inside `attempt`. #3613 changes that file and adds `reportSendFailures` / `attemptEach`. Left as a recorded follow-up.

## Addendum: the inline threads (posted 08:22 UTC)

### Thread 4974814153, P1 "recheck marketing consent before the first provider call"

This is the same finding as P1-a. It also asks that a refused row settle as skipped, which the fix does: the outbox row is dead-lettered as `policy:newsletter_consent_withdrawn`, and the mirror copies it to `SKIPPED`.

### Thread 4974814161, P2 "keep outbox outcomes until the campaign has recorded them" — **real**

- `settleStaged` copies an outcome only through `UPDATE … FROM "EmailOutbox" AS o WHERE o."id" = r."id"`, an inner join.
- `prune-system-job-executions` deleted `SENT` rows after 30 days and `DEAD_LETTER` rows after 90 days with no regard to campaign recipients (`expiredEmailWhere`).
- So a recipient still `STAGED` past that window, because the step was starved or failing on that campaign, loses its row and its campaign never finishes.
- This needs a stall of 30 days or more, but nothing prevents one.

## Fixes (test first)

### P1-a

`sendOne` now calls `campaignSendRefusal`, the same function the relay calls, after the staging commit and before `attempt()`. A refusal dead-letters the outbox row with a compare-and-set on `UNSETTLED`, and the mirror settles the recipient as `SKIPPED`.

Test: a database case withdraws the consent artifact on its own connection after staging, before the commit. Red on `ada2b7bda`, green after.

### P1-b

On `success: false`, `subscribe()` counts unsettled `NEWSLETTER_CONFIRM` rows for `newsletter:<email>`. If one is waiting for the relay, the claim is kept and the signup answers `CONFIRMATION_SENT`. Otherwise the claim is released.

Tests: a unit case and a database case, both red on `ada2b7bda`, green after.

**Edge left open:** a message whose staging failed and whose inline send also failed is recorded by `recordFailedEmail` without an `entityRef`, so the count does not see it. Staging fails only on a database error.

### P1-c

No code change. The PR body records the live counts, the 30-day prune caveat and a merge-time check.

### P2-retention

`expiredEmailWhere` now excludes, by `id notIn`, the settled outbox rows whose campaign recipient is still `STAGED`. A small `$queryRaw` finds them: `CampaignRecipient` filtered on `status = 'STAGED'`, joined to `EmailOutbox` on the primary key. That set is normally empty, because the mirror runs every tick.

The lookup uses the new `CampaignRecipient_status_idx`, added to this PR's own unapplied migration, and probes `EmailOutbox_pkey`.

Test: a database case where a `SENT` row 40 days old with a `STAGED` recipient survives the prune, is copied by the next run, then is pruned. Red on `3c8735158`; result below.

### P2-Sentry

Left as a recorded follow-up. It needs `lib/email/deliver.ts`, which #3613 changes.

## Migration order

The folder was renamed to `20261216130000_newsletter_campaigns` so it sorts after #3588's `20261216120100_erasure_clears_removed_reply_validate`. It is applied nowhere.

## Outcome (takeover, pushed)

Head `b68ea4f75` (pushed; `dev` at `74b78c9ad` merged, a clean merge; the generated cron reference still matches).

- P1-a closed: `sendOne` calls `campaignSendRefusal` (the relay's one function) after the staging commit, before `attempt()`; a refusal dead-letters the row on `UNSETTLED` and the mirror settles the recipient `SKIPPED`.
- P1-b closed: `subscribe()` keeps the claim while an unsettled `NEWSLETTER_CONFIRM` row exists for the address.
- P1-c: no code; PR body carries the live counts and the merge-time check.
- P2-retention closed: prune excludes settled outbox rows whose recipient is still `STAGED` (`CampaignRecipient_status_idx`, then `EmailOutbox_pkey`).
- P2-Sentry: not closed; recorded follow-up in the PR body, needs #3613's helper in `lib/email/deliver.ts`.
- Red proof redone by the takeover: with the three fixes reversed in the working tree, the newsletter DB suite had 3 failed / 10 passed (exactly the three new cases) and the unit suite 1 failed / 10 passed.
- Pre-push on `b68ea4f75`: all steps rc=0, jest 2,178/2,178 suites, 23,551/23,551 tests. DB tier on `09574a2d3` (touched suites): 10/10 suites, 52/52 tests; migration gate ok (36 migrations).
- Docs: `docs/email/README.md` (sentence order), `docs/jobs/messaging-retention.md` (retention exception), `.claude/skills/growth/SKILL.md` rule 5, `campaignSendRefusal` doc comment.
- Both inline threads resolved. PR: 46 changed files.
