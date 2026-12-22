# W2-1a: outside review round 3 on #3604

Reviewed head: `99940d273`. `origin/dev` `c26912aae` merged cleanly into `6a3dbfd2d`; the cron reference `--check` passes and the migration still sorts last.

## Verdicts (written before any code change)

| # | Finding | Sev | Verdict | Evidence on the reviewed head |
| --- | --- | --- | --- | --- |
| 1 | A recent message blocks membership revocation along with deletion | P0 | **real** | `reconcile.ts:538-542`: past `purgeAt`, `reconcileOne` calls `purge` instead of `reconcileLive`. `purge` (`reconcile.ts:395-412`) returns at a recent `last_message_at` without touching members or the freeze. `settle` (`reconcile.ts:481-499`) then clears `dirtyAt` and sets `dueAt` to the message's retention date, so the new roster waits up to 180 days. |
| 2 | A stale purge can delete newly written messages | P0 | **real** | `purge` reads `last_message_at` from the batch's one `queryChannels` snapshot (`reconcileRows`, `reconcile.ts:580`) and calls `deleteChannels(…, hard_delete)` at once. The only revision check is `settle`'s CAS, which runs after the delete. Nothing stops another reconcile (scope pass, open route) from unfreezing the channel between the snapshot and the delete. |
| 3 | Stream failures bypass the run-level Sentry reporter | P2 | **real** | `stream()` (`reconcile.ts:133-135`) calls `withStreamCircuitBreaker(op)` with no reporter, so `reportStreamFailure` captures each failure (`stream-client.ts:265`). `recordFailure` (`reconcile.ts:518`) then adds the same failure to the run reporter. That makes one Sentry event per failed call plus the run's aggregate. |
| 4 | A sponsored group seat keeps granting chat after the buyer leaves the sponsor | P0 | **real** | Checkout stores the sponsor on the seat (`AppointmentParticipant.organizationId`, via `seatPayerOrganizationId`, `checkout/commit/index.ts:217`). `eventLinks` scopes the DM from the plan and appointment only (`desired-state.ts:310`). The event roster selects seats without their organisation (`desired-state.ts:428-431`), so `applyPeopleAndOrgs` checks departure only against the event's own scope. `resolveOrganization` (`marks.ts:312-332`) dirties only rows whose `organizationId` is the departed organisation, so a host-B event chat and a personal-scope DM are never re-read. The fold also creates the seat's host DM in the plan's scope (`marks.ts:221-224`). |
| 5 | A team-chat open can re-add an operator after their access was revoked | P0 | **real** | `openChatChannel` admits from a `preview` state computed before the reconcile (`reconcile.ts:860-872`). After `runReconcile` has settled the row, it calls `addPermittedCaller` (`reconcile.ts:898-900`) on that stale admission. An add landing after the revocation's own reconcile stays until the daily audit. |
| 6 | Staff can admit an unrelated user to a managed chat through `member.action.ts` | P0 | **real** (no UI entry point) | `addMemberToChannel` lets a privileged session through on a managed channel (`member.action.ts:76-84`), calls `channel.create()` and `addMembers` (`:99-122`), and audits the add. The only caller is `ChannelInfoAndManageDialog`, which hides **Add Members** on every managed channel for everyone (`ChannelInfoAndManageDialog.tsx:327`). A staff session that posts the server action directly still reaches it. **HOLD.** |
| 7 | Existing chats can miss both backfill and retention | P1 | **partly** | Real: the backfill marks only `SCHEDULED`/`COMPLETED` events (`backfill-chat-channel-marks.ts:42`), and the appointment fold creates group DM rows only for the host (`marks.ts:209-226`). A Stream channel with no ledger row is never read by the job. Partly, because the retired `expire-event-channels` also selected from Postgres (eligible DMs, `completionStatus` not cancelled), so it never cleaned those channels either; only the retired membership sweep walked Stream, and it removed members, never channels. **HOLD.** |
| 8 | The open route can recreate a cancelled or soft-deleted event chat | P1 | **real** | `seedFor` admits any event that is not `DRAFT` (`reconcile.ts:775`). A cancelled or soft-deleted event therefore gets a row, and `reconcileLive` creates its channel before freezing it. |
| 9 | A successful open can return a channel that does not exist (plan team, one member) | P1 | **real** | `PLAN_TEAM` uses `messaging`, so both `finish` (`desired-state.ts:756`) and `createStreamChannel` (`reconcile.ts:261`) require two people. A plan with only the host has `exists: false`, nothing is created, and `openChatChannel` still answers `ok: true` with the id (`reconcile.ts:901-905`). |
| 10 | A sponsored 1:1 room can mirror into the pair's personal thread | P1 | **real** | `resolveCanonicalMeetingChannel` scopes the DM from the plan's `organizationId` only (`mirror-room-chat.ts:80-82`). The ledger uses `bookingOrgId`, which falls back to `appointment.organizationId` (`marks.ts:157`, `desired-state.ts:269-274`). An organisation-funded booking on a personal plan therefore mirrors into `dm-…` while its ledger row is `dmo-…`. |

**Also on the PR as an unresolved bot thread (not in the review file's list):** P0 "Mark organisation event chats owned or staffed by a departing member", `marks.ts:328`. **Real**: `resolveOrganization` narrowed to a person matched event chats only through a seat, so a host or co-presenter leaving the organisation was not re-read until the audit. Fixed in `2dab2f1bb`: the organisation branch uses `eventRowsOfUser` (seats, hosts and collaborators). The new database case "dirties the organisation's event and team chats they host or present, with no seat of their own" covers a host and an accepted co-presenter, neither with a seat, and checks the team chat of the same plan. It was added to the red run. Desired state already removes a departed host or co-presenter from that organisation's event and team chats; only the mark was missing.

## Ordering arguments (findings 1, 2 and 5)

**1. Revocation versus deletion.**
- Writers: the reconciler is the only writer of members, the freeze and the delete.
- Fix: past `purgeAt`, the row goes through `reconcileLive` first, which applies removals and the freeze at once. Only the hard delete waits for the message rule.
- The row stays dirty until both the roster and the freeze are applied: `settle` clears `dirtyAt` only on that path.
- A row whose delete is postponed by a recent message is settled with `dueAt` at the message's retention date. The roster is already correct, so nothing is waiting on that date but the delete.

**2. Purge versus reopen.**
- Two writers can touch one channel's read-only state:
  - P, the purge: freeze, then delete;
  - R, any reconcile that reopens: `applyFrozen(…, null)` in a job run, a scope pass or the open route.
- What each can see: P works from a snapshot (row revision `r`, Stream's `last_message_at` at batch start). R works from its own snapshot, which can be newer.
- The serialiser is a Postgres row lock, `SELECT … FROM "ChatChannel" WHERE id = $1 FOR UPDATE`, held in one short transaction around the Stream writes that matter. All database work inside it goes through `tx`, as AGENTS §2.1 requires.

P's order:
1. `reconcileLive` freezes the channel. A frozen channel stores no new message; drill 3 showed a send answers 201 and is dropped.
2. Eligibility is computed fresh from Postgres (`desiredChatChannelStates` on the row, outside any transaction), immediately before the delete. If `purgeAt` has moved into the future, stop.
3. Open the lock transaction. Require the locked row to still have revision `r` and `purgedAt` null; a fold since step 2 moves the revision.
4. Read the channel fresh from Stream inside the lock. Require `frozen = true` and no message within 180 days.
5. Hard delete, write `purgedAt` and the settle with `tx`, and commit.

R's order: an unfreeze takes the same lock first. It requires its own snapshot revision and `purgedAt` null, unfreezes inside the lock, and commits. If the row moved, it is re-run.

Why no message can be lost:
- A message can be stored only while the channel is unfrozen.
- Every unfreeze is under the lock and re-checks the revision.
- P deletes only under the lock, after reading `frozen = true` and the newest message inside it.
- So between P's step 4 and step 5 nobody can unfreeze. An unfreeze before step 4 is seen at step 4: either `frozen = false`, or a message younger than 180 days.

The remaining window: a booking can commit after step 2 with its mark not yet folded. P then deletes a frozen channel that has no recent message. That is the same outcome as the booking arriving a second after the deletion, which the design allows: the revived row gets an empty channel, as drill 5 showed. No message is lost, because the channel was frozen throughout.

**5. Permitted add versus revocation.**
- Writers:
  - O, the open route, which adds a permitted caller (an operator or staff on a team chat);
  - V, a revocation: a role change or departure commits an `ORGANIZATION` mark in its own transaction, then its scope pass folds the mark (revision `+1`) and reconciles.
- Fix: O no longer adds after the reconcile. The caller is handed to the reconcile of that row as an add-if-admitted. Admission is evaluated against the state `reconcileRows` computes for the write, not the preview, and the add happens before the settle's revision CAS.
- Every order of O and V ends with the caller out:
  - V commits before O computes its state: O's state no longer admits the caller, so there is no add.
  - O computes, V commits and folds before O's settle: O's CAS fails, the row is re-run once at once with fresh state, and the caller is removed in the same request.
  - V's fold lands after O's settle: the row is dirty at the new revision, and V's scope pass (or the next job run) removes the caller.
- A role lost during the vendor call is the second or third case. The repair is that request's own re-run, or the revocation's own pass, never the daily audit.

## Staff and Support scope for the sponsored-seat fix (finding 4)

| Person | Event chat of B's (or a personal) webinar | DM with the host (and presenters) |
| --- | --- | --- |
| Buyer, seat funded by A, still a member of A | in (paid seat) | in, scope: plan's organisation if it has one, else A |
| Same buyer after leaving A (`SUSPENDED`/`REMOVED`/`ERASED`) | **out**; the A-funded seat no longer counts | **out**, unless another booking of the pair holds in that scope |
| Host or accepted co-presenter of organisation B's event, after leaving B | **out**; the departure mark now reaches it | n/a (they are the expert side) |
| Same buyer who also bought a personal seat | in (the personal seat counts) | in (personal scope, personal link) |
| Buyer on a personal seat, never in A | unchanged | unchanged |
| Host, co-host, moderator collaborator | unchanged; not seat-derived | unchanged |
| Organisation B's operators | unchanged (team chat only) | not on this path |
| Platform staff, Support | unchanged (permitted, never added) | unchanged |

## HOLD findings (verified, not implemented)

### 6. Staff manual add to a managed chat (`actions/stream/chat/member.action.ts`)

**Decided (a) by the orchestrator and fixed in `7755abf5e`.** `addMemberToChannel` refuses a managed channel for every caller, before any Stream call. The managed-branch audit is removed. `__tests__/stream/channel-actions.test.ts` "refuses staff too on a managed channel, before any Stream call or audit" failed first. The options as written before the decision:

**Who calls it.** Only `components/chat/ChannelInfoAndManageDialog.tsx` (`addMemberToChannel`, line 206). The dialog hides **Add Members** on every managed channel for every role (`canAddMembers = !isManagedChannel(channel.id)`, line 327). So no screen reaches the staff-on-managed branch; a staff session posting the server action directly does.

**What else the action does that must survive:**
- adds to non-managed channels (staff custom channels made by `createChannel`), by the creator or staff;
- its refusal of every add to a DM;
- the Stream upsert and consent check before an add (`upsertUserToStream`, refusing an unsyncable user).

The `recordOpsAction` audit exists only for the managed branch.

| Option | Size | Cost |
| --- | --- | --- |
| (a) Refuse manual adds on managed channels for everyone, staff included (`DERIVED_CHANNEL_MEMBERSHIP`). Staff keep the open route, which admits them to team chats. | S: one condition and one test; the managed-branch audit goes | Staff cannot put a person into an event chat or a DM by hand. No screen does that today, and Support's own entry is the intervention grant (`lib/stream/support-intervention.ts`), which the reconciler already respects. |
| (b) Keep the staff add and its audit row, and write a `CHANNEL` mark so the next reconcile removes the person | S | An unrelated person reads the chat until that reconcile, minutes at best. Membership is no longer purely derived, and the add is undone by design, so it serves no purpose. |
| (c) Route a staff add through a time-boxed support grant: audited, permitted by the reconciler while live, removed when it ends | M | The only shape that gives staff a real, bounded way in; needs a decision on who may grant and for how long. |

**Recommendation: (a).** Nothing uses the branch, and (c) can follow later if the owner wants staff entry to event chats.

### 7. Existing chats that miss both the backfill and retention

**Decided (b) by the orchestrator, with the owner's confirmation that production gets its own new Stream app.** No adoption code. Added in `dc763408a`: `backfill-chat-channel-marks.ts --list-unmanaged`. It pages Stream by `created_at` and prints managed channel ids with no `ChatChannel` row; it writes and deletes nothing. `__tests__/stream/chat-channel-backfill.test.ts` pins the listing, the keyset and that nothing is written; it failed first, because the function did not exist. The analysis as written before the decision:

**Live shared Stream app, read-only `queryChannels` on 18 December:**
- `team`: at least 1,001 channels. The count stops at Stream's 1,000 offset cap. Samples are seed and test channels (`webinar-…`, `class-…`, and legacy `webinar_…`, `temp…`, UUID ids), all with `member_count` 0.
- `messaging`: between 311 and 375 channels. Samples are `dm-…` pairs from the 7 December seed, `member_count` 0.

The live app is the shared development app. Production has 2 users (18 December facts).

**Were the retired sweeps cleaning these?** No.
- `expire-event-channels` selected from Postgres: DM-eligible bookings, and occurrences not cancelled or rescheduled. It never reached a channel without a matching row.
- `reconcile-stream-memberships` walked Stream by `created_at`, but only removed members; it never deleted a channel.

So these orphans already outlived both sweeps.

| Option | Size | Cost |
| --- | --- | --- |
| (a) The backfill also inventories managed channels in Stream (read-only `queryChannels`, keyset by `created_at` because offset stops at 1,000). For each managed id with no row it inserts a dirty ledger row, so the reconciler audits it and purges it on the usual dates. | M: about 150 lines and two tests | Hashed `dmo-`/`dmh-` ids name no pair, so DMs are adopted from the channel's members or its `dm_*` custom fields. An unparseable id is listed, not adopted. The owner-run backfill makes about 50 Stream reads for 1,400 channels. |
| (b) Nothing in code: production starts on a new, empty Stream app and today's app becomes development. Add a dry-run CLI that lists managed channels with no ledger row, for hand deletion. | S | Development keeps its orphans until someone deletes them by hand. No production risk, because production has none. |
| (c) (a) without the adoption: a read-only report job that counts orphans into the ops digest | S–M | Visibility without cleanup. |

**Recommendation: (b)**, given that production starts on a new app with no history. Choose (a) only if the owner keeps the shared app as production.

## Stream rate limits (300 calls a minute per endpoint)

**A 429 stops the run.** `stream()` in `lib/stream/chat-channel/reconcile.ts` turns a 429 (`isRateLimitError`) or an open breaker into `StopRun`.
- `reconcileRows` rethrows it, and `runReconcile` records `result.stopped = "rate_limited"`.
- The rows not yet tried keep their `dueAt` and attempts: nothing is settled, nothing is counted as a row failure, and the breaker does not report a 429 to Sentry.
- A 429 inside the purge's lock transaction rolls the transaction back and stops the run the same way. `removeMembers`' own catch rethrows anything but "not found".

One exception: the dormancy notice (`sendSystemMessage`) swallows every error by design. A 429 there loses that one courtesy message and the freeze still happens. That is pre-existing best-effort behaviour, so no change.

**Worst case per endpoint per minute.** A run lasts at most 24 seconds, holds 30 rows, and runs every 90 minutes, so at most one job run falls in any minute.

| Endpoint | Job run | After-commit pass or open (each) |
| --- | --- | --- |
| `UpdateChannelPartial` (freeze / unfreeze) | ≤ 100 (`FREEZE_WRITES_PER_RUN`; 30 rows means ≤ 30 in practice) | ≤ 10 (`SCOPE_NOW_MAX_ROWS`) |
| `UpdateUsers` (`upsertUsersToStream`, batched ≤ 100 users a call) | ≤ 30 (one per row that adds or creates) | ≤ 10 |
| `QueryChannels` | 1 per 30 rows, plus 1 fresh read per purge, so ≤ 31 | ≤ 1 + purges |
| `AddMembers` / `RemoveMembers` / `AssignRoles` | ≤ 30 each, more only for channels over 100 members (chunks of 100) | ≤ 10 each |
| `DeleteChannels` | ≤ 30 | ≤ 10 |
| `SendMessage` (dormancy notice) | ≤ 30 | ≤ 10 |

The job alone stays under a third of the limit. To reach 300 `UpdateChannelPartial` in a minute, about 20 after-commit passes that each freeze or unfreeze 10 chats would have to land in the same minute as a job run. That needs a burst of organisation-wide changes; if it happens, the run stops on the 429 and the marks keep the work.

The backfill makes no Stream call. `--list-unmanaged` makes one `QueryChannels` per 30 channels, sequentially: about 50 calls for the shared app's ~1,400 channels, well under 300 even if they all fall in one minute.

No fix was needed; the run loop already treats a 429 as "stop and try later".

## Tests that failed first

- **Unit tests on the tests-only commit `850e5ef5c`** (`node_modules/.bin/jest __tests__/stream/chat-channel-* __tests__/meetings/mirror-room-chat-read-only.test.ts`):
  - reconcile: 6 failed (purge ×4, reopen lock, run reporter);
  - open route: 4 failed (stale operator add, cancelled/deleted event, one-member team chat, missing channel);
  - mirror scope: 1 failed.
- Later, each test failed before its own fix:
  - `channel-actions.test.ts`, the staff refusal;
  - `chat-channel-backfill.test.ts`, the listing;
  - `dm-eligibility.test.ts`, the sponsor scope.
- **Database tier on `850e5ef5c`** (`scripts/dev/db-tier-local.sh … __tests__/db/stream/chat-channel-reconcile`): 3 failed and 7 passed of 10:
  - the two sponsored-seat cases;
  - the departing host and co-presenter case.

## Takeover outcome (second builder, 18 December)

Pushed head `a217cc4aa` (dev `7bcb8057f` merged). PR body has the "Review rounds / Outside review 3" table; threads 4974811136, 4974811148, 4974811162 and 4974811200 resolved; 0 unresolved.

- Every finding confirmed closed in code and test on the committed head. The three ordering arguments above were re-derived against the code; I agree with them.
- New, found while checking finding 3 and the 429 rule: `syncableMembers` called `upsertUsersToStream` outside `stream()`, so a 429 (or an open breaker) from the user sync failed rows one by one instead of stopping the run, and `upsertUsersToStream` captured each failure to Sentry. Fixed in `5e4b12617`: the run turns those into `StopRun`, and a server-trusted caller passes `failures` so the action reports through the run. Red first: the reconcile test (stopped was undefined) and the action test (no reporter reached the breaker).
- Added a pin that the purge's fresh eligibility read stops a delete (it fails with that read removed).
- Live rate limits read from Stream (read-only): DeleteChannels 60/min; UpdateChannel, UpdateChannelPartial, QueryMembers, UpdateUsers 300; SendMessage 1,000; QueryChannels, GetOrCreateChannel 10,000. Add, remove and role calls all count against UpdateChannel.
- Migration renamed to `20261218230000_chat_channel`.
- Docs, skills and HLD trimmed of the retired writers and sweeps; HLS no longer described as planned in the HLD.
- Checks: pre-push 2171/2171 suites, 23398/23398 tests; whole DB tier on `5e4b12617` 293/293 suites, 2321/2321 tests; DB suites the later dev merges touched were green on the final head.

## Final dev merge, phase 1 (18 December, third builder)

Local head `26eb774c1`, not pushed. The PR still shows `a217cc4aa`.

### Merges

All are merge commits with the trailer `Co-Authored-By: Claude <noreply@anthropic.com>`. Nothing was rebased.

1. `origin/dev` `4bc5f7934` merged into `fbd77d208`. Conflicts:
   - `.claude/skills/stream/SKILL.md`: the erasure line. Resolved by hand, with both facts written once: the STREAM step (`runStreamDeletionStep`) is the only issuer of the person's Stream delete (revoke, freeze, `streamDeleteIssuedAt`, task id, "not found" settles only a first delete); and the chat reconciler never reopens a DM with an erased side (`MEMBER_ERASED`), never adds or syncs an erased person, and issues no user delete. Dev's parenthesis about the dormant-chat sweep is dropped, because this PR retires that sweep. The wind-down clause keeps this branch's "while the reconciler makes its chats read-only".
   - `docs/jobs/01-cron-jobs-reference.md`: regenerated, and `--check` passes.
2. `origin/claude/comms-sends-in-tx-1` `4cd3ba56d` merged into `65dff7915`: no conflicts.
3. `origin/claude/comms-one-admin-rest` `53ee7a680` merged into `7e19b1e0c`. The only conflict was the generated cron reference, which was regenerated and passes `--check`. `lib/cron/schedule.ts`, `lib/cron/cleanup-registry.ts`, `docs/jobs/03-job-machinery-catalog.md` and `prisma/schema.prisma` auto-merged with both sides kept.
4. `origin/dev` moved during the run to `218f645b2`, which is #3610 squashed. It was merged into `26eb774c1`, and the tree is identical to `7e19b1e0c`'s (`ad797a1df`), so the pre-push results hold for it.

### Migration order

`20261218230000_chat_channel` sorts last. It comes after dev's `20261216130000_newsletter_campaigns` and #3602's `20261217120000_…` and `20261217120100_…_validate`.

`check-migrations.ts --files-only` against `origin/dev`, `origin/claude/comms-one-admin-rest` and `origin/claude/comms-sends-in-tx-1`: ok (43 migrations). The full gate inside the DB tier: ok, history matches `schema.prisma`.

### How the changes meet

- **#3588 with this PR (erasure and the reconciler).**
  - **Agree (read):**
    - The reconciler issues no `deleteUsers`. The only issuers are `deleteStreamPrincipal`, through the STREAM step, and `stream-sync`, which skips a person whose erasure is unsettled.
    - An erased person is removed from `candidates` and `permitted` for every kind, so they are never upserted, added or chosen as a creator.
    - A DM with an erased side has `required` cleared, so `exists` is false and the DM is never created. Its frozen reason is `MEMBER_ERASED`, the strongest, so it is never unfrozen.
    - The opener path adds only to `PLAN_TEAM`.
    - Two writers set frozen=true on a DM: the erasure's `freezeOneToOneChats` and the reconciler. Both writes are monotone for an erased pair.
  - **Gap A (read, not fixed): an unfreeze can land after the erasure's freeze.**
    - A reconcile reads the pair before `erasedAt` commits, and its desired state is "reopen" (a DORMANT DM whose pair booked again).
    - The erasure's STREAM step then freezes the DM.
    - The reconcile's `applyFrozen(null)` unfreezes it. The row lock serialises only with a purge, and the erasure writes no `ChatChannel` mark, so the settle's revision CAS does not fail.
    - Nothing refreezes the DM until that row's next audit, up to `LIVE_AUDIT_INTERVAL_MS` = 1 day.
    - The decision `2026-12-12-erasure-chat-freeze-holds.md` (point 2) closed this race for the retired sweep by re-reading both people after each unfreeze. The reconciler has no equivalent.
    - Smallest close (S): the scrub writes `markChatDirty(tx, [{ scope: "USER", scopeId: userId }])` in its transaction. A fold before the settle then fails the CAS and re-runs the row with fresh state, which refreezes it. A fold after the settle leaves the row dirty for the next pass.
  - **Gap B (ran, probe failed, not fixed): one erased seat freezes the whole group chat.**
    - In `applyPeopleAndOrgs`, `desired-state.ts`, `memberErased` is set for any kind when one candidate is erased. An EVENT or PLAN_TEAM chat with one erased paid seat or collaborator therefore reads `MEMBER_ERASED` and goes read-only for everyone, for good, because the erasure keeps the seat row.
    - Docs say otherwise: `docs/stream/17-channel-lifecycle.md:122` limits `MEMBER_ERASED` to "a `DIRECT` side", and `docs/compliance/02-dpdp-and-privacy.md:234` says class, webinar and collaborator chats stay open.
    - Probe: a copy of the desired-state harness plus one case, an event with `db.erased = [LEARNER]`, expecting `frozen` null. It received `"MEMBER_ERASED"`. Kept at `/tmp/claude-0/s/560398072242/scratchpad/probes/erased-event-seat.test.ts.txt` and not in the tree.
    - Smallest fix (S): set `memberErased` only when `row.kind === "DIRECT"`, and keep dropping the erased id from the other kinds.
  - **Stale doc (read, not fixed):** `docs/compliance/02-dpdp-and-privacy.md:234` still says the dormant-chat sweep (`expire-event-channels`) re-reads both people after each unfreeze. The sweep is retired by this PR. The sentence was already on `a217cc4aa`. I left it, because the true replacement depends on Gap A.
- **#3610 with this PR (outcome sweep).** #3610 does not edit `lib/backoffice/session-outcomes.ts`; only this PR does, through `claimNoShowTx(tx)` and `persistSeatRevocationInTx(tx)`. In the verdict transaction `writeSlotOutcomeTransaction` (read):
  - The chat mark comes from the `BookingStatusHistory` trigger. `transitionOccurrenceCompletion(tx)` writes history through `tx`, so the mark commits with the verdict.
  - #3610's email staging also runs on `tx`: `stageMissedRecordingNotices(tx, …)` calls `missedRecordingAudience(tx)` and `stageSessionOutcomeEmails(tx, …)`, and `onClassSessionVoided(tx, …, seatEmail)` reads and stages only through `tx`.
  - Neither was dropped. `harness-edges.ts` keeps this PR's removal of `channelsEnsuredMock` (no user is left) and #3610's `renderFault`, `stageFaultMock` and `markupEmailMock`.
- **#3602 with this PR (cron).** `reconcile-chat-channels` and `large-action-digest` each appear once in `TARGETS`, the limits, cadence, offset and timeout maps, and once in `CLEANUP_JOB_BUILDERS`. Neither has a second scheduler.

### Checks (ran, one lock hold each)

| Check | Head | Result |
| --- | --- | --- |
| Pre-push (`W2-1a-gpt3-prepush.sh`) | `7e19b1e0c`, same tree as `26eb774c1` | generate, cold tsc (195 s), eslint, prettier, archaeology and session-links all rc=0; jest 2175/2175 suites, 23453/23453 tests |
| DB tier (`db-tier-local.sh`) | `26eb774c1` | `__tests__/db/stream/`, `support/`, `booking/` (every harness-edges user), `reviews/review-public-surfaces`, `self-service-deletion`, `erasure-kept-records`, `fee-schedule-self-approval`: 210/210 suites, 1520/1520 tests; check-migrations ok |

The pre-push changed-file list held 304 files against dev, including #3602's files, because #3602 is not on dev yet. Today `origin/dev...HEAD` has 288 files; after #3602 lands it falls back to about the PR's own count.

### Docs and skills touched

- `.claude/skills/stream/SKILL.md`: the erasure line merged.
- `docs/jobs/01-cron-jobs-reference.md`: regenerated.

Nothing else was edited.

## Final dev merge, phase 2 (18 December, third builder)

Pushed head `ebfb4cb0d` (`a217cc4aa..ebfb4cb0d`, no force). PR #3604: 210 changed files against dev `3e49c8437` (`git diff origin/dev...HEAD --stat`; GitHub reports the same number). The pre-push script's ACMR list, which leaves out deletions, holds 189 files.

### Gap B: an erased member closed a group chat for good (commit `830287cc6`)

- **Bug (ran):** `applyPeopleAndOrgs` set `memberErased` for any kind.
- **Fix:** `Draft.kind`; the flag is set only when `draft.kind === "DIRECT"`. Event and team chats still drop the erased id from required and permitted.
- **Tests, each failed first (ran):**
  - unit, `chat-channel-desired-state.test.ts`: an event with an erased paid seat, and a team chat with an erased collaborator; both received `MEMBER_ERASED`.
  - database, `chat-channel-erasure.db.test.ts`: an event row and its Stream channel already `MEMBER_ERASED` are reopened by `reconcileChatScopeNow` (`updatePartial({ set: { frozen: false }, unset: ["frozen_reason"] })`, erased seat removed, row `frozenReason` null), while a DM with an erased side stays `MEMBER_ERASED`. On the old code the reopen was never called.
- **What the reopen needs (read):**
  - the desired state says frozen null;
  - `applyFrozen(null)` runs under `underRowLock` at the row's current revision; the fold of the CHANNEL mark bumps it, and the rows are re-read after the fold;
  - one freeze write from the 100-write budget (`reconcileChatScopeNow` has its own context);
  - the settle writes `frozenReason` null and `frozenAt` null (the CHECK holds).
- **Other readers of the old meaning (read):** none needs a change.
  - The open route's 423 for a team chat now no longer fires for an erased collaborator.
  - `FrozenChannelNotice`'s group text for `MEMBER_ERASED` shows only until the reopen.
  - The mirror is DM-only.
  - `frozenReason` has no other reader.

### Gap A: a reconcile in flight could undo the erasure's freeze (commit `830287cc6`)

- **Fix:**
  - `scrubUser` calls `markChatDirty(tx, [{ scope: "USER", scopeId: userId }])` right after the `erasedAt` update, in the same transaction.
  - The already-erased branch runs `anonymiseOwnReviewsTx` and the mark in one transaction. Folding repeated marks is harmless.
- **Cost (read):**
  - One `createMany` insert. `ChatChannelDirtyMark` has no foreign keys, so it cannot fail for a person with no chats.
  - The `USER` resolver is one `chatChannel.findMany` at fold time, outside any transaction.
- **Tests, each failed first (ran):**
  - unit, `erasure-stream-principal-leg.test.ts`: the mark is created on `tx` before the token revoke;
  - database, real `scrubUser` called inside the fake Stream `queryChannels` of a reconcile that had already read the pair:
    - mark folded before the reopen → never reopened, ends `MEMBER_ERASED`;
    - no fold → reopened, then the next pass (`reconcileChatScopeNow("USER", id)`) freezes it again with `MEMBER_ERASED` and removes the erased person;
    - a repeated scrub writes the mark again.
  - On the old code: reopened, stayed open, and no mark.
- **Test doubles updated:** three hand-built doubles that lacked the mark model (`erasure-recording-ownership`, `erasure-money-gate`, `ssrf-and-lifecycle-megafix`). They failed with `createMany` of undefined.

**Race argument:**
1. Writers of a DM's read-only state: the erasure's `freezeOneToOneChats`, which only freezes, and the reconciler, which freezes and is the only one to unfreeze.
2. Every reconciler unfreeze runs under the row's `FOR UPDATE` lock at the revision it read. Every settle is a compare-and-set on that revision. Only a fold changes the revision.
3. The erasure commits `erasedAt` and the `USER` mark together, before its Stream step freezes.
4. For a reconcile R that read the pair before that commit:
   - **The fold lands before R's unfreeze:** R's lock sees a new revision (`Moved`). R re-reads the row and its state (erased → `MEMBER_ERASED`), so it freezes instead.
   - **The fold lands between R's unfreeze and R's settle:** the compare-and-set fails, and R re-runs the row at once on fresh state and freezes it.
   - **The fold lands after R's settle:** the fold sets `dirtyAt` and `dueAt`. The pass that folded it, or the next job run (every 90 minutes; folding is that job's first step), reconciles the row and freezes it.
5. A reconcile that read the pair after the commit sees `erasedAt` and never unfreezes.
6. So the window is bounded by the next fold-and-reconcile, not by the daily audit.

### Docs and skills (in `830287cc6`)

- `docs/stream/17-channel-lifecycle.md`: the scrub in the explicit-door list; the erased-person paragraph; the three-way order; the testing map row.
- `docs/compliance/02-dpdp-and-privacy.md`: the dormant-chat-sweep sentence replaced.
- `.claude/skills/stream/SKILL.md`: the `USER` mark, `DIRECT` only, group chats drop the person.
- `.claude/skills/compliance/SKILL.md`: one sentence on the mark.
- `docs/enterprise/50-operations/03-monitoring.md`: the `expire-event-channels` row replaced by `reconcile-chat-channels` with its summary fields.
- `docs/README.md`: the index line.
- `docs/decisions/2026-12-12-erasure-chat-freeze-holds.md`: one dated status line pointing at the lifecycle page.

### Merge

- `git merge origin/dev` (`3e49c8437`) gave `ebfb4cb0d`. The only conflict was the generated reference, regenerated and `--check` ok.
- `git diff 830287cc6 HEAD --stat` is empty.
- Migration: `20261218230000_chat_channel` sorts after dev's newest `20261217120100_…_validate`. `--files-only` ok, 43 migrations; the full gate in the DB tier is ok.

### Checks on `ebfb4cb0d` (ran, each under the heavy lock)

- **Pre-push copy:** generate, cold tsc (214 s), eslint (6 s, 163 files), prettier, archaeology and session-links all rc=0. Jest **2175/2175 suites, 23456/23456 tests**.
- **eslint cache:** no cache is in use. There is no `.eslintcache`, and the script passes no `--cache`. A manual `--no-cache` run over the branch's 213 source files took 8 s, rc=0, with no output, so the earlier 8 s was genuine.
- **DB tier:** `__tests__/db/stream/`, `support/`, `booking/`, `reviews/review-public-surfaces`, `self-service-deletion`, `erasure-kept-records`, `erasure-clears-or-keeps`, `erasure-late-writers`, `fee-schedule-self-approval`: **213/213 suites, 1599/1599 tests**. Migration gate ok.
- **Before the merge:** `__tests__/stream __tests__/compliance __tests__/chat` gave 190/191 suites. The one failure was a double lacking the mark model; it was fixed, and then every unit suite that imports the scrub passed, 18/18 suites and 201/201 tests.
- The shared Prisma client was regenerated from `/home/user/familiarise_web` afterwards (rc=0).

### Delivery

- PR body patched: a "Found while merging dev" section, migration order, checks, overlap and Not verified, with `🤖 Generated with [Claude Code](https://claude.com/claude-code)` as the last line of our text. The platform appended its own footer after it.
- No comments posted.
- CI on `ebfb4cb0d` had started when I last looked (lint, TypeScript and guards in progress); its result was not followed.

### Not verified

- Gap A against real Stream: the race tests fake Stream, and two job processes on one row were not run.
- Preview: an event chat with an erased seat stays open for the others, and that person's DM shows the closed-account notice.
- The CI outcome on `ebfb4cb0d`.
