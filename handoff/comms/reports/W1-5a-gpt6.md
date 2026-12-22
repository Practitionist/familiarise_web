# W1-5a, outside review round 6 on PR #3613 (head reviewed `c6b20b75f`)

**Final head:** `fb17bdc6e` on `claude/comms-relay-quota`, pushed. `origin/dev` `16d74386d` is merged. Dev's later `65c2519bc` changes workflow docs only and was not merged, so the checked head stays the pushed one.

| Commit | Contents |
|---|---|
| `8393b0c1c` | Tests for findings 2 to 5 |
| `b1a0def80` | Fixes for findings 2 to 5 |
| `e417be643` | Tests for the finding-1 build |
| `88d48ee02` | The finding-1 build: sign-in slots |
| `efafe479c` | Fix after review: an admission with no stop answered null, and database tests that simulated future time now move the deadline into the database clock's past |
| `fb17bdc6e` | Merge of dev `16d74386d` |

## Per finding

### 1. P1: an admitted credential request can be dead-lettered by a stop that begins before its send

**Class:** legit. **Fix:** `88d48ee02`, tests `e417be643`. Built to the owner's choice, design A (reserve a slot first).

**Where today's code lost the mail** (`c6b20b75f`):
- **(a) A stop written between admission and the callback.** Admission is `sendingStopPolicy`'s before hook, `lib/auth/sending-stop-policy.ts:24`. The callbacks are in `lib/auth.ts:252` and `:630`. The stop can come from:
  - another sender's refusal (`recordSendingStop`);
  - a quota recording at 100%, from another send's headers or the relay's usage read;
  - an admin lowering the plan limit.

  The callback's `passCredentialGate` then closes, and `holdForStop` dead-letters the row as `stopped:`.
- **(b) Two admitted requests for the last slot.** Both are admitted at 99 of 100. The first send's headers record 100 and write the stop, so the second is closed. Or both pass their gates and Resend refuses the second.
- **(c) An unexpected 429.** Another sender's 429 opens a `RATE_LIMIT` stop with more than 3 s left, or the credential send's own 429 is not retried. Either way the row ends `stopped:`.

**The shape chosen, and why:**
- **Slots live on the account row.** A new JSONB column `signInSlots` (token to expiry) on `EmailSendingStop` is the simplest shape that meets every requirement:
  - The admission statement locks that row (`FOR UPDATE`). A racing request re-reads the row after the lock, so it sees the first request's slot. A count over a separate table would be read from the statement's start snapshot and would over-admit.
  - Expiry is part of room: only slots whose expiry is in the future count. The same statement drops expired ones, so no sweeper or job is needed.
  - No new table.
- **The admission statement** is `admitSignInMail`, one round trip from the before hook (and from the unverified-sign-in after hook). It:
  - refuses while the stop has more than 3 s left or its trial is held;
  - otherwise computes room = limit in force (the gate-read rule) − recorded use − live slots, for each window that has a limit;
  - with no room, refuses with the existing honest message;
  - otherwise adds a slot that expires after 10 minutes;
  - with no limit known, admits and reserves nothing.
- **Same work for every address:** one statement for every request, known or unknown.
- **Hand-off through the call, not a global:**
  - The request maps to its slot in a WeakMap keyed by the `Request`.
  - The credential callback calls `claimSignInSlot(request)` while the request runs. Its after-response task reads the slot, passes it as `deliver(..., { signInSlot })`, and returns it in a `finally`.
  - An after hook returns a slot no callback claimed, after the response.
  - A direct server call such as an operator setup link has no request, so it takes no slot.
- **Reserved sends:**
  - `gateFor` uses `passSlotGate`: a live slot passes a stop the limit wrote (`stopFromLimit`).
  - `confirmDispatch` passes the slot to `admissionHolds`, which admits a live slot unless the stop is a refusal's.
  - A refusal from Resend still stops it. That is the one remaining loss, documented, and reported once per message by `deliver()`.
- **Lower tiers count held slots:** `QuotaWindow.reserved` and `tierHold` count `used + reserved` for every tier except `SIGN_IN`.
- **For #3641 (invitations):** a sender takes a slot with `admitSignInMail(db, token)`, passes it as `signInSlot`, and returns it with `releaseSignInSlot`. Nothing in this PR builds it.

**Tests:**
- Database, "sign-in slots":
  - two concurrent admissions for the last slot, exactly one admitted;
  - an expired slot frees itself and is dropped, with no sweeper;
  - no limit known means admitted with nothing held;
  - 94 used plus 1 held holds required mail at 95%, and the release reopens it;
  - a reserved reset link passes a limit stop where an unreserved one is refused, and a refusal stop closes even the reserved send.
- `sending-stop-policy.real-instance.test`:
  - a known and an unknown reset request make the same one admission statement and get the same answer;
  - the unknown address's slot is returned; the known address's send keeps it.

**Not run red on the pre-build code:** the tests need the new module, so they could not run there.

**Re-review of `88d48ee02` against the eight requirements (restart on 21 December):**
1. **Atomic admission and the race.** One statement locks the row and decides. The concurrent database test admits exactly one of two requests for the last slot.
2. **Every request, same work.** Every request takes its slot with one statement before the answer, the same for a known and an unknown address. A slot no callback claimed is returned after the response (unknown address, an existing account's sign-up). A send that finds nothing to send (already verified, suppressed) returns it in its `finally`.
3. **A leaked slot frees itself.** Expiry is 10 minutes and is part of how room is computed. The admission drops expired slots; there is no job.
4. **Room.** Room = limit in force (the read-time rule) − recorded use − live slots, per window. The 95/80/50 lines count live slots too. With no limit known, every request is admitted and nothing is reserved.
5. **The reserved send.** `deliver()` takes the slot as `signInSlot` (passed through the call). `passSlotGate` and `admissionHolds` pass a stop the limit wrote; a refusal stop still closes the send, and that is reported once by `deliver()`.
6. **Schema.** One column, `signInSlots JSONB NOT NULL DEFAULT '{}'`, in the same unapplied folder.
7. **Usable by #3641.** `admitSignInMail`, `signInSlot`, `releaseSignInSlot`.
8. **Docs.** Updated.

**The re-review found one real defect.** With no stop at all, the SQL `blocked` evaluated to NULL, so every admission parsed as an error. The database test caught it. Fixed in `efafe479c` (`COALESCE`).

### 2. P1: `holdsTrial` accepted a lapsed lease; an ordinary send skipped the last gate check

**Class:** legit (reproduced). **Fix:** `b1a0def80`.

**Evidence:**
- `holdsTrial` (`lib/email/sending-stop.ts`) compared `trialUntil` by equality and ignored expiry.
- An ordinary send (no trial) had no check between its anchor and its call (`deliver.ts` `trialLostBeforeCall` returned at once; the relay's `trialLost(null)` returned false).

**Fix:** one helper, `confirmDispatch` (`lib/email/sending-stop.ts`). It is one transaction:
- `admissionHolds` reads the account row `FOR SHARE` on the database clock: an ordinary send admits only with no stop at all; a trial admits only with a live lease (`"trialUntil" > now()`) past an elapsed deadline.
- then the caller's conditional anchor write on the copy it holds.

A stop, a refusal or a new claim that commits meanwhile waits for it. Lock order: the account row (share), then the outbox or batch row. The stop writers lock only the account row and erasure only outbox rows, so there is no cycle. `holdsTrial`, `trialLost`, `keptTrialOrGate` and `trialLostBeforeCall` are deleted.

**Call sites of `confirmDispatch`:**
- `lib/email/deliver.ts`: `beforeCall`, for `attempt()`'s first call and for its credential retry;
- `jobs/email/retry-failed-emails.ts`: `relayRows` (single rows) and `drainBatches` (legacy batches).

These are all the provider calls; the webhook route makes none.

**Tests:**
- `sending-stop.test`: "admissionHolds › admits an ordinary send only with no stop, and a trial only while its lease is live on the database clock".
- `deliver.test` and `retry-failed-emails.test`: "makes no call when a refusal commits before a trial's last check" and "… before an ordinary send, with no stop at its gate's last check".
- Database: "makes no call under a trial whose lease lapsed on the database clock while the sender was paused".

### 3. P1: erasure after the anchor; inline sends stamped by id

**Class:** legit (verified in code). **Fix:** `b1a0def80`.

**Fix:** the anchor write is now the second statement of `confirmDispatch`, the last database step before the call. It uses the same predicate everywhere:
- inline: unsettled, `attempts = 0`, the anchor as known;
- relay rows: the same recipient, attempts and anchor, unsettled;
- batches: the same stored payload.

A lost check means no call.

**Guarantee (documented in `docs/email/README.md` and `docs/compliance/02-dpdp-and-privacy.md`):** an erasure that commits before that check prevents the send. Once the provider call has started, the email cannot be recalled. No row lock is held across the HTTP call, so that instant is the window.

**Tests (database), "an erasure that commits after the gate, before the last check":**
- a batch whose trial was claimed;
- an inline staged row scrubbed before its attempt.

### 4. P2: a limit stop put the relay to sleep; a stale read limit stayed in force

**Class:** legit (reproduced). **Fix:** `b1a0def80`.

- **(a)** `hasEmailRetryWork` now answers yes while a stop the limit wrote is active (`fromLimit`), so the usage read runs on the job's normal 15-minute cadence.
  Test: database "the idle probe during a stop the quota limit wrote › wakes the job for its usage read…".
- **(b)** The limit in force is decided when the row is read (`limitInForce`, used by `usageOf` for the gate and System health): the fresh read's limit if the read is under 24 h old, else the admin's, else none. The 100% stop applies the same rule in its statement.
  Test: database "the limit in force at the gate › stops applying Resend's limit a day after the last successful read…".

### 5. P3: the digest could report twice in one run

**Class:** legit. **Fix:** `b1a0def80`. The stage or render failure and the failed sends now go into one `createRunReport`, flushed once.

Test: `large-action-digest.test` "reports a run's stage failure and failed sends in one report, flushed once".

### Dev `16d74386d`, re-checked

- **New sends.**
  - `scripts/payments/cleanup-abandoned-payments.ts` now sends `sendPaymentLinkEmail` (`deliver()`, `PAYMENT_LINK`, no category: `REQUIRED`).
  - `scripts/trials/expire-unpaid-trials.ts` stages `TRIAL_CANCELLED` through `stageTrialLifecycleEmail` and `flushNotificationsAfter` (`stage()` then `attemptStaged`, `REQUIRED` or `OPTIONAL` by category).
  - The cancel, reschedule and reminder paths' sends are unchanged calls through `flushNotificationsAfter` / `attemptStaged`.
  - Every one goes through `deliver()` / `stage()` / `attempt()`. `mailTier` is total (credential, campaign, has a category, otherwise required), so no row falls outside the four tiers. `HELD_TIER_WHERE` covers every non-credential row, a null `entityRef` included.
- **Cron.** Dev raised the `abandoned-payments` and `appointment-reminders` timeouts (20 s to 24 s) and added scheduling gauges (`lib/cron/scheduling-ages.ts`). `drain-email-outbox`'s cadence and registry entry are unchanged, and finding 4 changes only its idle probe's answer, so nothing collides.
- **The fixes still hold against dev's code.**
  - Every new send still reaches the one pre-call check (`confirmDispatch`), because the new code calls the same entry points.
  - Dev adds no reader or door that these fixes filter.
  - The lock order is unchanged: dev takes no `EmailSendingStop` or outbox row locks.
- **Migration order.** The folder still sorts after dev's newest (`20261218100100_expert_published_rating_index`) and after #3604's `20261218230000_chat_channel`.

### Open-gate timing parity

`sending-stop-policy.real-instance.test` "answers a reset request for a known and an unknown address alike, after the same one stop read" now counts the one admission statement and finds the same answer. The send is scheduled after the response (`config-pin.test`).

## Checks on the final head (`fb17bdc6e`)

| Check | Command | Result |
|---|---|---|
| Generate, eslint, prettier, archaeology, session links, whole jest | scratchpad copy of `scripts/dev/pre-push-checks.sh` (`logs/W1-5a-gpt4/prepush12`) | all rc 0; jest 2212 of 2212 suites, 24078 of 24078 tests |
| Cold `tsc` | the script's run ran out of heap at 6 GB after the dev merge (`prepush12/tsc.log`); rerun under the lock after `prisma generate` with `--max-old-space-size=8192` (`tsc-r6.log`) | rc 0, no errors |
| Database tier, 26 files | `scripts/dev/db-tier-local.sh` (`db-tiers7.out`) | 26 of 26 suites, 312 of 312 tests |
| Migration history gate | `check-migrations.ts origin/dev`, throwaway Postgres 17 | ok, 46 migrations |
| Squawk | amended migration | 0 issues |
| Cron reference | `generate-cron-reference.ts --check` | matches |
| Red (round 6, findings 2 to 5) | unit on `8393b0c1c` (`red-r6.txt`): 7 of 133 failed; database on `8393b0c1c` (`db-red-r6.log`): the lapsed lease, the erasure after the gate (batch and inline), the probe during a limit stop, the gate-time limit (plus one precedence-table row) | red as expected |

The pre-push script's 6 GB heap for `tsc` is no longer enough on this branch merged with dev. CI may need the same raise; I did not change the repo script.

The shared Prisma client was regenerated from this worktree; regenerate from `/home/user/familiarise_web`.

## Docs, skills and comments

- `docs/email/README.md`:
  - "A request for credential mail takes a sign-in slot before it is answered", with a one-line rationale;
  - "The one remaining loss";
  - "One check right before every provider call";
  - "Erasure and mail on its way";
  - the probe during a limit stop;
  - the limit in force decided at read time;
  - "The limit that remains".
- `docs/compliance/02-dpdp-and-privacy.md`: "Mail already on its way" (the window).
- `.claude/skills/notifications/SKILL.md`: `confirmDispatch`, and sign-in slots with the remaining loss.
- Comments: `lib/email/sending-stop.ts` (`admissionHolds`, `confirmDispatch` with the lock order, `limitInForce`, `liveSlots`), `lib/email/sign-in-slot.ts`, `lib/auth/sending-stop-policy.ts`, `lib/auth.ts` callbacks, `lib/email/deliver.ts` (`beforeCall`, `passSlotGate`).
- No `.claude/agents` file or nested `AGENTS.md` states these rules (grep "sending stop|EmailSendingStop|holdsTrial" over `.claude/agents` and `**/AGENTS.md`).
- Migration: the same unapplied folder `20261219120000_email_sending_stop` gains `signInSlots JSONB NOT NULL DEFAULT '{}'`. It is not on dev.

## Needs decision

None.

## Not verified

- The instant between the last check and the start of the HTTP call: an erasure or stop that commits then is not seen. No lock is held across a network call.
- The slot hand-off on Netlify itself (the after hook and `scheduleAfter` order in a real request). It is pinned with the real Better Auth instance and an inline `scheduleAfter`.
- A refusal from Resend for an admitted request: the documented remaining loss. It is not provoked live.
- The new slot tests were not run red on the pre-build code; they need the new module.
- **Some slot hand-off paths are untested.** The hand-off is pinned for `/request-password-reset` through the real Better Auth instance. It is not pinned for `/sign-up/email` or `/email-otp/send-verification-otp` (whether emailOTP passes the same `Request` in `ctx.request`), or for the unverified sign-in's after-hook order. If a path's callback gets a different `Request`, its send runs with no slot and the slot is returned after the response. The cost is the credential gate's old behaviour for that send, not a lost slot.
- **The lower tiers' 80/50 lines with live slots** are pinned only at the 95% line.
- **A slot is held for up to 10 minutes** if its callback's scheduled task never runs. During that time room is understated by one per lost slot. Not measured under load.
- **`tsc` heap.** CI's typecheck memory on the merged head is unverified.
