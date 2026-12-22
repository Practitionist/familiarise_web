# W1-5a, outside review round 6 on PR #3613 (head reviewed `c6b20b75f`)

**Final head:** HEADSHA on `claude/comms-relay-quota`. `origin/dev` is `44dcf9453`, merged earlier in `091586d50`.

| Commit | Contents |
|---|---|
| `8393b0c1c` | Tests for findings 2 to 5 |
| `b1a0def80` | Fixes for findings 2 to 5 |
| `e417be643` | Tests for the finding-1 build |
| `88d48ee02` | The finding-1 build: sign-in slots |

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

### Open-gate timing parity

`sending-stop-policy.real-instance.test` "answers a reset request for a known and an unknown address alike, after the same one stop read" now counts the one admission statement and finds the same answer. The send is scheduled after the response (`config-pin.test`).

## Checks on the final head

CHECKS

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
