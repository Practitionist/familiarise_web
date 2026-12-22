# W2-1a: outside review round 6 on #3604

New head: `a6a14f54f`, pushed to `claude/comms-chat-channel`. GitHub reports the PR `clean`, with 220 changed files.

## Commits after `96fde0cc3`

| Commit | What it is |
| --- | --- |
| `498742214` | Tests (red first). |
| `09b18e141` | Both fixes, with docs and skills. |
| `2db4aa086` | The held write in the database test typed with the repo's `Tx`. |
| `68a0ef9d0`, `ee9d78d4f`, `a6a14f54f` | Dev merges: dev `44dcf9453`, then `16d74386d`, then the docs-only `65c2519bc`. |
| `a823337d2` | Dev's new `operational-health` test fixture gets the two chat gauges. |

## Findings

### 1. P1: a suspension committed during the scrub was recorded as ACTIVE — legit

**Evidence.** `scrub-user.ts` read the memberships before its transaction. Both the audit `previousStatus` and the webhook payload came from that early read. The red run on `498742214`, `/tmp/claude-0/s/560398072242/scratchpad/logs/W2-1a-gpt6/red-db.log`, recorded `ACTIVE` where `SUSPENDED` was expected.

**Fix (`09b18e141`).**
- Inside the scrub's transaction, straight after the `User` row update, `lockErasableMemberships` reads the person's `PENDING`, `ACTIVE` and `SUSPENDED` memberships with `SELECT … ORDER BY id FOR UPDATE`.
- The `ERASED` write updates exactly those ids.
- The audit rows, the webhooks and `affectedOrganizationIds` all come from that locked read.

**Lock order:** the `User` row, then the membership rows, then the expert profile. It is stated in the comment on `lockErasableMemberships` and in the new paragraph "The memberships are read under their own locks" in `docs/compliance/02-dpdp-and-privacy.md`; the compliance skill notes it too.

**Checked against every writer of `OrgMembership` status:**
- `transitionMembership` (suspend and reinstate), `member-removal.ts`, invitation accept, and the payout-routing CAS. Each takes the membership row and no user row afterwards: their audit, outbox and session writes carry no foreign key to `User`.
- Removal takes the expert profile after the membership. The scrub now does the same, which removes an inversion that existed before (the scrub used to update the profile before its membership write).
- The one opposite order is the `ORG_ONLY` free claim (`lib/digital-products/sale.ts` `holdLiveMembershipTx`): membership row, then a purchase naming the buyer, which takes `FOR KEY SHARE` on the user row. It can deadlock only a person's own scrub against their own claim, and Postgres then aborts one of the two. That pair predates this round, because the scrub's membership write always followed its user row. It is documented, not changed.
- Dev's `16d74386d` adds no membership writer.

**Test:** `chat-channel-erasure.db.test.ts` "records the suspension as the status the erasure replaced, so the sponsored seat does not count". A held suspension commits while the scrub waits on the membership row (the wait is observed in `pg_stat_activity`). Expected result: `previousStatus` is `SUSPENDED` and both people leave the DM. It failed first.

### 2. P2: a failed token revoke skipped the DM freeze — legit

**Evidence.** In `prepareStreamPrincipalDeletion`, the revoke threw before the freeze ran.

**Fix (`09b18e141`).** The freeze is always attempted. Either failure is thrown; when both fail, the two messages are joined into one. So the `STREAM` step records a single retry. Its retry freezes only chats that are still unfrozen (`frozen: false` in the query).

**Test:** `erasure-stream-principal-leg.test.ts` "freezes them even when the token revoke fails, records the step for retry, and a retry revokes without freezing again". It failed first (`/tmp/claude-0/s/560398072242/scratchpad/logs/W2-1a-gpt5/red7-revoke.log`).

**Mocks updated so the scrub's transaction has a locked-membership read:** `supportScrubModels` and `lockReads` in the fixtures, plus the megafix webhook test, which now returns its membership from the locked read.

## Dev merge `16d74386d`: how each conflict was resolved

- **`lib/cron/pending-ages.ts`:** kept both limit blocks (chat and scheduling). The one statement's `sqlGaugesSchema.pick` now lists `chatMarks` and `chatDirty`.
- **`lib/observability/betterstack-telemetry.ts`:** kept the chat gauges and the scheduling gauges.
- **`docs/jobs/03-job-machinery-catalog.md`:**
  - the gauge count is now sixteen;
  - the raw statement reads nine gauges;
  - the start-deadline list has `reconcile-chat-channels` in place of `reconcile-stream-memberships`, and keeps dev's `abandoned-payments` and `appointment-reminders`.
- **`docs/jobs/01-cron-jobs-reference.md`:** regenerated, and `--check` matches.
- **Gauge docs updated to sixteen, with the chat gauges.** The branch had never documented the chat gauges there.
  - `docs/maintenance/00-betterstack-setup.md`: two table rows, 3 h limits;
  - `docs/jobs/05-readiness-and-operating-gates.md`;
  - `docs/infrastructure/08-jobs-runtime-and-cold-start-review.md`;
  - `.claude/skills/jobs/references/cron-ticker.md`.
- **Dev's `operational-health` test fixture:** its idle gauge row gained the two chat gauges (`a823337d2`).
- **Migrations:** dev added no migration folder. `20261218230000_chat_channel` still sorts last, and the database tier's gate passed (46 migrations).

## Booking paths re-checked against dev

The PR's booking marks come from the trigger on `BookingStatusHistory`, so any transition that writes a history row marks the chat.
- **Cancel, reschedule (request, respond, auto-confirm), allocate, and incident rebook:** all finish inside the request through the `transition*` functions, which write history rows.
- **"Schedule remaining sessions":** a UI path that leads to the allocate screen.
- **A class scheduled in parts:** allocation's `transitionClassEvent` / `transitionParticipant`. The `event-data.ts` call count rose from 4 to 5.
- **`retime-series`:** logic unchanged.
- **Explicit chat doors:** all 16 files with `markChatDirty` / `scheduleChatPass` calls have the same count before and after the merge.
- **Round-5 and round-6 fixes:** dev changed no file in `lib/compliance`, `lib/enterprise` or `lib/stream/chat-channel`, and none of the reconciler's readers.

## Checks under the heavy lock

- **Pre-push copy on `ee9d78d4f`:** generate, cold tsc, eslint, prettier, the archaeology guard and the session-link check all passed (rc=0).
  - Whole jest: 2199 of 2200 suites, 23789 of 23791 tests. The one failure was the `operational-health` fixture.
  - After the fixture fix: `__tests__/maintenance` and `__tests__/observability` pass, 118 of 118 suites, 1202 of 1202 tests.
  - Whole jest was not rerun after that test-only fix.
- **Database tier** (`'__tests__/db/(stream/|booking/|enterprise/|cron/|.*erasure|.*compliance|.*chat|.*pending|self-service-deletion)'`): 225 of 225 suites, 1672 of 1672 tests, migration gate ok. It started on `ee9d78d4f` and ended on `a823337d2`; the only difference is the test fixture, which the tier does not load.
- **`a6a14f54f`:** adds only dev's Markdown files (Prettier checked). No checks were rerun.
- **Prisma client:** regenerated from `/home/user/familiarise_web`.

## Docs, skills, comments

- `docs/compliance/02-dpdp-and-privacy.md`: the membership lock order and the free-claim pair; freeze even when the revoke fails.
- `docs/stream/17-channel-lifecycle.md`: freeze even when the revoke fails.
- `.claude/skills/compliance/SKILL.md` and `.claude/skills/stream/SKILL.md`: the same two rules.
- Gauge docs: listed under the dev merge above.
- Code comments: `lockErasableMemberships` (lock order); `prepareStreamPrincipalDeletion`. The stale "collect memberships before the transaction" comment was deleted.
- Agents and nested AGENTS.md: none needed. `grep -rln "previousStatus\|lockErasable\|freezeOneToOne" .claude/agents lib/*/AGENTS.md` finds nothing.

## Needs decision

None.

## Not verified

- **Stream:** faked everywhere; the freeze against live Stream was not exercised.
- **Free-claim deadlock:** the `ORG_ONLY` free-claim pair was traced in code, not forced in a test.
- **Better Stack:** no alerts exist yet for `chatMarks` and `chatDirty`. The setup doc now lists their thresholds; creating the alerts is an owner console step.
- **Whole jest after `a823337d2`:** not rerun; only the affected suites were.
