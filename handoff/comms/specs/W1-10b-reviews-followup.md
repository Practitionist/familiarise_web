# W1-10b — Reviews integrity follow-up on PR #3559

Worktree: `/home/user/worktrees/comms-reviews-integrity` · Branch: `claude/comms-reviews-integrity` (head `bf004c535`, draft PR #3559 into `dev`). Add commits to this branch; do not open a new PR. Read `/tmp/claude-0/s/560398072242/scratchpad/reports/W1-10.md` and the PR body first: they describe what is already built.

## The four owner decisions this carries out (16 December 2026)

1. A payment lost to a chargeback counts as refunded.
2. A credit-funded booking whose credits were all given back counts as refunded.
3. An anonymous review never shows the "Free session" or "Refunded" tag (it still does not count).
4. Scores catch up after a refund through ONE nightly job. No refund writer is edited.

Not changing: who may write a review, the two-track score model, the list order, a licensed organisation seat counting at list price.

## Items

### 1. Lost chargeback = refunded (S)
- `lib/reviews-engagement.ts`: `engagementPaymentSelect` also selects the payment's disputes with the fields `REFUNDABLE_BALANCE_SELECT.disputes` reads (`amountPaise`, `status`, `deductedAmountPaise`) in `lib/payments/refundable-balance.ts`. `fullyRefunded` passes them to `refundableBalancePaise` instead of `disputes: []`. Reuse that helper's own definition of a returned dispute (`disputeReturnedPaise`); do not write a second status list.
- An open or won dispute changes nothing. A lost dispute for the whole amount gives the tag "REFUNDED". A lost partial dispute plus refunds that together cover the amount also gives "REFUNDED".
- Do not edit `lib/payments/refundable-balance.ts`.

### 2. Credits all given back = refunded (S to M)
- First find, in code, the ONE record a credit return leaves for a credit-funded payment (candidates: `ReferralCreditUsage.reversedAt` / `restoredAt`, the `REFERRAL_CREDIT` `PaymentLeg` and its `sourceRef`, the ₹0 `Refund` row the first report mentions). State in the report which it is, with file and line of the writer.
- Extend `engagementPaymentSelect` to read it in the same statement, and make the rule: for a payment whose charged value is credits only (`amountPaise = 0`, `REFERRAL_CREDIT` leg above zero), it is refunded when every credit usage behind it has been given back. For a mixed payment (money plus credits) it is refunded only when the money is fully returned AND the credits are all given back.
- If the data cannot tell "all given back" from "partly given back" without changing a money writer, STOP this item, leave today's behaviour, and report exactly what is missing. Do not edit money code.

### 3. No tag on anonymous reviews (S, privacy)
- `sanitisePublicReview` in `lib/data/review-public.ts`: `engagement` is `null` when the review is anonymous. Same in the expert inbox projection (`lib/reviews-inbox.ts`, `toOwnReviewRow`).
- `countsTowardScore` is untouched: the anonymous review of a free or refunded engagement still does not count.
- Update the existing test in `__tests__/reviews/public-review-allowlist.test.ts` that pins `anonymous.engagement` to "FREE" (it becomes `null`), and add the inbox case.

### 4. Nightly score catch-up (S)
- ONE implementation function, registered in `lib/cron/cleanup-registry.ts`. Read `lib/cron/AGENTS.md` and `.claude/skills/jobs/SKILL.md` first, and copy the shape of a small existing housekeeping entry (title, description, `hasWork`, `run` under `withCronLock`, failure message). No `scripts/<domain>/…` + `jobs/…` + route wrappers, no GitHub Actions schedule, no Redis lock, no env knob.
- What it does: find the distinct experts who have a review on a booking where, since the job's last successful run (read from its `SystemJobExecution` history the way other registry jobs with a watermark do; if none do, use a fixed look-back of 48 hours, which is idempotent because recompute is), a refund reached `SUCCEEDED`, a dispute reached a returned status, or a credit usage was given back. For each, call the existing `recomputeConsultantRating` inside its own `prisma.$transaction`, passing `tx` (every helper inside receives `tx`).
- Bounded: honour the registry's `limit`; order deterministically so a later run picks up the rest.
- Failures: collect per-expert failures and report to Sentry ONCE per run with the count and a few ids; never capture inside the loop.
- The finder read: if it has three or more relation levels it passes `relationLoadStrategy: "join"`.
- If the registry needs the job listed anywhere else (ticker schedule map, admin system-jobs list, a docs table of jobs), update those in the same commit; keep any numbered list contiguous.

### 5. Docs (same PR)
- `docs/reviews/02-two-track-scoring.md`: the "What counts" table gains the chargeback and credits-returned rows with their new outcome; a short "When a score catches up" paragraph naming the nightly job. `docs/reviews/01-architecture.md`: the anonymous rule beside the existing "stripped for anonymous rows" text. The jobs doc that lists registry jobs gains the new one. Current architecture only; no history narration.
- Update the PR body: move the three resolved items out of "Needs decision", update the funding-shape table, add the job, refresh the checks numbers. Keep `Part of #3486` and `Part of #1558`. Drop the owner step wording that says the score waits for the next review; keep "run `npm run db:recompute-ratings` once after deploy".

## Collaborator and organisation scope (answer from code, in the PR body)
- An organisation-funded booking (`org_` intent, wallet or invoice leg) refunded in full to the organisation: its review is tagged "Refunded" and stops counting. Add a test.
- A co-presenter: the nightly job recomputes only the expert each review names; no copy exists, so a co-presenter's score does not move. Add an assertion to the job's database test.
- An organisation admin still sees only the published score.

## Tests (write each failing first, show it fails on `bf004c535`)
- Unit, `__tests__/reviews/review-engagement-tag.test.ts`: lost full chargeback, lost partial chargeback plus refund, open dispute, won dispute, credits all returned, credits partly returned, mixed money plus credits.
- Unit: anonymous public and inbox rows carry `engagement: null`.
- Database tier, beside `__tests__/db/reviews/review-engagement-counts.db.test.ts`: write a paid reviewed booking, settle a full refund on it by writing the rows directly, run the job function, read the changed score; then the organisation-funded case; then a second run that finds nothing to do.
- `__tests__/schema/join-loading-ratchet.test.ts` still passes.

## Rules
- Repo rules: `AGENTS.md` at the worktree root and the nested ones (`lib/cron/`, `lib/payments/`, `prisma/`, `docs/`). No ticket or issue numbers and no history in new comments; comments state the current rule in one or two lines. No inline eslint or ts escapes. No feature flags.
- No schema change is expected. If one is needed, STOP and report.
- `DATABASE_URL` in this container is a shared remote database: never run a migration, seed or writing script against it. Database tests run only through `scripts/dev/db-tier-local.sh` (disposable local Postgres 17; Docker is running, the image is cached). Never run `next dev`, `next build`, `prisma db push`, `prisma migrate dev/deploy`. Resend and Novu keys are real: send nothing.
- Heavy commands behind `flock /tmp/fw-heavy.lock`. No `git stash`. After any `prisma generate` in the worktree, regenerate from `/home/user/familiarise_web`.
- Only `gh api` REST works. Update the PR body with `gh api -X PATCH repos/practitionist/familiarise_web/pulls/3559 -f body=@file`. Keep the PR a draft.
- Commit trailer exactly `Co-Authored-By: Claude <noreply@anthropic.com>`; no session link, no model name.
- Before pushing: `scripts/dev/pre-push-checks.sh /tmp/claude-0/s/560398072242/scratchpad/logs/W1-10b` behind the lock. The comment guard is known to fail on three files already on `dev` (`cf-join-loading`, `e-join-loading`, `stream-join-loading` tests); anything else is yours.
- Finish-and-limit: these five items and nothing beside them. Anything that would need a change to money code, a schema change, or a product choice not written here goes under "Needs decision".

## Report
Write `/tmp/claude-0/s/560398072242/scratchpad/reports/W1-10b.md`: head SHA, what was done per item, where a credit return is recorded, checks with numbers, needs-decision, not-verified. Hand back a short summary.
