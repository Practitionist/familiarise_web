# Concurrency & Locking

## Overview

Booking operations defend against double-booking, race conditions, and data corruption with three complementary mechanisms. The Redis distributed lock is a cheap first gate that removes common-case contention, but it is never the correctness guarantee on its own, because it can expire under a slow operation. The database is the source of truth: the booking transaction re-reads the contended state inside the transaction, and for one-to-one bookings the `occurrence_no_confirmed_overlap` exclusion constraint is the final backstop, with a violation surfacing as Postgres `23P01` (mapped to a 409). The platform-wide reasons are in [ADR 13](../enterprise/70-design-decisions/13-postgres-native-concurrency.md) and [ADR 14](../enterprise/70-design-decisions/14-async-queue-posture.md).

The first mechanism is a **Redis distributed lock**, acquired before the transaction opens. The lock functions live in `utils/appointmentlock.ts`.

The second mechanism is **in-transaction re-validation**, which carries the real correctness guarantee — though the two booking paths enforce it differently. For a one-to-one interval, the allocation transaction (default Read Committed isolation) re-scans committed appointments for a conflict inside the transaction, and the `occurrence_no_confirmed_overlap` exclusion constraint is the database backstop: a concurrent overlap that slips past the scan is rejected at write time with Postgres `23P01`, which `classifyError` (`lib/booking/allocation/classify.ts`) maps to a 409. The payment capture re-scans inside its own Serializable transaction, so of two concurrent captures for overlapping times one aborts with Prisma `P2034` and retries into a `doubleBookingBlocked` result (`lib/payments/webhooks/handlers.ts`). A capture that finds its time locked writes nothing (`CaptureLockBusyError`) and stays processing until the next try, unless its session has already started: then no lock can matter and it is refunded at once. For a finite-capacity event, checkout opens the transaction at `isolationLevel: "Serializable"` and recounts participants (tentative-inclusive) via `AppointmentParticipant`; PostgreSQL serializable snapshot isolation then aborts the loser of a last-seat race with Prisma error `P2034`.

The third mechanism is the **`occurrence_no_confirmed_overlap` database exclusion constraint**, defined in `prisma/migrations/0_baseline_04_booking_guards`. It is a `btree_gist` `EXCLUDE` on `AppointmentOccurrence` keyed on `expertProfileId WITH =` and `tstzrange("startsAt", "endsAt") WITH &&`, restricted to rows where `expertProfileId IS NOT NULL`, `NOT "isTentative"`, `"deletedAt" IS NULL` and `"completionStatus" NOT IN ('CANCELLED', 'RESCHEDULED')`. The range is half-open, so back-to-back sessions do not conflict. A companion CHECK, `occurrence_confirmed_requires_consultant_chk`, forbids a confirmed live occurrence without a host id, so the exclusion cannot be bypassed with a null.

The constraint covers only confirmed, non-tentative host rows. Every occurrence of every offering type (consultation, mentorship, webinar, class and trial) carries its host's `expertProfileId`, so a host can never hold two overlapping confirmed sessions of any type. It does not cover tentative holds, a co-host's time, an expert booking as a client, a learner's own overlapping bookings, or seat capacity; application code enforces those under the locks and the Serializable recounts described here. The constraint ships in the migration history.

**Source**: `utils/appointmentlock.ts`, `lib/payments/checkout/locks.ts`, `lib/payments/checkout/commit/index.ts`

---

## Architecture

```mermaid
sequenceDiagram
    participant Client as Client
    participant API as API Route
    participant Redis as Redis (Upstash)
    participant Prisma as Prisma Transaction
    participant DB as PostgreSQL

    Client->>API: Book slot request
    API->>Redis: SET key NX PX ttl (acquire lock)
    alt Lock acquired
        Redis-->>API: OK
        API->>Prisma: $transaction(async tx => ...)
        Prisma->>DB: BEGIN
        Prisma->>DB: Query existing appointments (conflict check)
        DB-->>Prisma: Existing slots
        Prisma->>Prisma: validateNoConflicts()
        alt No conflicts
            Prisma->>DB: INSERT appointment + slots
            Prisma->>DB: COMMIT
            DB-->>API: Success
        else Conflict found
            Prisma->>DB: ROLLBACK
            Prisma-->>API: Throw conflict error
        end
        API->>Redis: Lua DEL if value matches (release lock)
        Redis-->>API: Released
        API-->>Client: 200 / 409
    else Lock not acquired (after retries)
        Redis-->>API: null (key exists)
        API-->>Client: 409 Another booking in progress
    end
```

---

## Distributed Locking

Seven lock functions cover all booking-related operations. Each wraps the core `acquireLockWithRetry()` function with a domain-specific key pattern and error message.

| Function                             | Key Pattern                                                                                                           | Default TTL | Purpose                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lockConsultationApproval`           | `consultation-approval:{consultationId}`                                                                              | 60s         | Prevents concurrent approval of the same consultation                                                                                                                                                                                                                                                                                                                     |
| `lockMentorshipApproval`             | `mentorship-approval:{mentorshipId}`                                                                                  | 60s         | Prevents concurrent approval of the same mentorship                                                                                                                                                                                                                                                                                                                       |
| `lockSlotBatch` / `tryLockSlotBatch` | `slot-booking:{expertProfileId}:{atomStartISO}` — one key per 30-minute atom of the interval                          | 60s         | Prevents double-booking any part of an expert interval; shared by checkout, request-for-approval, AND trial scheduling (#1169 PR 1)                                                                                                                                                                                                                                       |
| `lockEventCheckout`                  | `event-checkout:{appointmentType}:{eventOrPlanId}`                                                                    | 60s         | Serializes checkout for a specific event (webinar/class/mentorship)                                                                                                                                                                                                                                                                                                       |
| `lockAutoAllocate`                   | `auto-allocate:{expertProfileId}`                                                                                     | 30s         | Serializes slot allocation for one expert, whose slots are discovered dynamically under the lock; lives `ALLOCATION_GRANT_TTL_MS`, the request budget plus 8 s                                                                                                                                                                                                            |
| `lockLearnerBooking`                 | `learner-booking:{learnerUserId}` — on request-for-approval acquired BEFORE the slot atoms, matching checkout's order | 60s         | Serializes booking activity for one learner across experts, closing the cross-consultant double-book the expert-keyed GiST net cannot see. On request-for-approval this is also what stops a user racing their own approval request against their own checkout (audit B8a); that route additionally caps each user at 3 ACTIVE pending requests (anti-scalper, audit B1). |
| `lockAppointment`                    | `appointment-lock:{appointmentId}`                                                                                    | 75s         | Legacy lock for appointment-level operations (cancel, reschedule, withdraw)                                                                                                                                                                                                                                                                                               |

Every booking-path acquisition now goes through a guarded front door (`acquireGuarded`): a Redis health probe plus the shared circuit breaker, failing CLOSED with a typed `BookingLockUnavailableError` (503) when Redis is unreachable, while genuine contention still fails OPEN with a retryable message. Interval locks retry less per key (5 attempts instead of 10) because a held atom almost always means a real concurrent booking, and the correct outcome is a fast 409 rather than a minute of backoff. A slot batch is taken atomically by one Lua script (`tryLockSlotBatch` in `utils/appointmentlock.ts`; `lockSlotBatch` is its waiting variant for buyer doors): every atom of every profile the write makes busy is set in one round trip or none is, with one shared TTL, so no atom's TTL is spent waiting on another. An acquire that times out releases whatever the script may have written (`releaseAbandonedBatch`).

All locks use Redis `SET key value NX PX ttl`:

- **NX** -- only set if key does not exist (mutual exclusion)
- **PX** -- expire in milliseconds (auto-cleanup on crash)

The lock value is a `crypto.randomUUID()`, used for safe release verification (see [Safe Release](#safe-release)).

`lockSlotBatch` throws `SlotLockError` (see `utils/errors/SlotLockError.ts`) with structured fields (`expertId`, `slotTime`, `retryAfterSeconds`) for type-safe error handling via `instanceof`. The retired `lockTrialSlot` no longer exists; trials take the same slot batch like every other direct writer.

> Cross-reference: `docs/upstash/redis/locking/` for Redis infrastructure and migration details.

---

## Retry Strategy

Lock acquisition retries up to 10 times with exponential backoff and jitter.

**Default configuration** (`DEFAULT_RETRY_CONFIG`):

| Parameter            | Value  | Description                        |
| -------------------- | ------ | ---------------------------------- |
| `retryCount`         | 10     | Maximum retry attempts             |
| `retryDelay`         | 200ms  | Base delay between retries         |
| `retryJitter`        | 200ms  | Random jitter added to each delay  |
| `exponentialBackoff` | `true` | Doubles base delay on each attempt |
| `driftFactor`        | 0.01   | Clock drift compensation (1%)      |

**Delay formula** (`calculateRetryDelay`):

```
delay = (retryDelay * 2^attempt) + random(0, retryJitter)
```

Example delays per attempt:

| Attempt | Base (ms) | + Jitter Range (ms) | Total Range (ms) |
| ------- | --------- | ------------------- | ---------------- |
| 0       | 200       | 0--200              | 200--400         |
| 1       | 400       | 0--200              | 400--600         |
| 2       | 800       | 0--200              | 800--1000        |
| 3       | 1600      | 0--200              | 1600--1800       |
| 4       | 3200      | 0--200              | 3200--3400       |

**Every Redis call is bounded.** No call a lock makes (the health `PING`, the `SET`, a release, a renewal, a slot-batch script) runs longer than `REDIS_CALL_TIMEOUT_MS` (1.5 s); a config's `callTimeoutMs` may only shorten it. A call that outlives the bound fails closed: an acquire answers `BookingLockUnavailableError` (503), a renewal reads as a lost grant, and a release returns and leaves the key to its TTL.

**One deadline across a request's tiers.** A buyer door takes up to three tiers. Checkout, the request door, the trial door and the incident rebook mint one `requestLockBudget()` (`REQUEST_LOCK_BUDGET_MS`, 8 s) and pass it to every tier, so a wait spent on one tier is not available to the next. Past the deadline a tier makes no Redis call and starts no wait; out of time is that tier's own busy answer (409), never a 503. One tier's full backoff ends by about 7.2 s, so a tier that wins on its last attempt still leaves the tiers after it time for an uncontended acquire. The lifecycle doors share a deadline the same way: cancel, webinar re-time and class series re-time (event key, then appointment key) and the reschedule door take their tiers from `requestLockTiers()`, which mints one 8 s deadline when the door starts acquiring; a cancel that re-runs as a paid cancel mints a fresh one for the second run. The allocator keeps its own short per-tier wait (`ALLOCATOR_LOCK_RETRY_CONFIG`, about 0.9 s) under the event key. A budgeted door (cancel, reschedule, the allocator) also ends every tier's wait 2 s before its commit deadline, so the write that follows can still start: see [Request budgets](#request-budgets).

**The learner key lives one attempt.** `LEARNER_LOCK_TTL_MS` is 60 s, and a writer re-arms it ahead of each write attempt, outside the transaction (`renewLearnerBooking`; checkout through its `renewOrAbort`, the request door before its transaction, the allocator in `bookingTransaction`'s `beforeAttempt`). A crashed request therefore blocks its user for at most a minute. A grant that is no longer ours answers `LEARNER_BOOKING_BUSY` and writes nothing.

**No Redis round trip inside a host-time write transaction.** Every grant is renewed ahead of each attempt, outside the transaction: the allocator renews its slot batch and learner key in `beforeAttempt`; webinar and class create and edit and the co-host accept renew the event key and the host batch inside the Serializable retry loop, before `prisma.$transaction` opens. A renewal that succeeds at instant T keeps the grant for the full TTL from T, which is sized above `maxWait` plus `timeout`, so renewing just before the transaction opens protects the same span as renewing as its first statement did, without holding the one pooled connection across a Redis call. The database's host-time locks are therefore the first statement of every host-time write transaction.

The effective TTL is reduced by the drift factor: `effectiveTTL = floor(ttl * (1 - driftFactor))`. For a 60-second lock, the effective TTL is 59,400ms. This accounts for clock skew between the application server and Redis.

---

## Safe Release

Lock release uses an atomic Lua script to prevent releasing another client's lock. This is critical because:

1. Client A acquires lock with value `uuid-A`
2. Lock TTL expires while Client A is still working
3. Client B acquires the same lock with value `uuid-B`
4. Client A finishes and tries to release -- without value checking, it would delete Client B's lock

**Lua script** (`releaseLock`):

```lua
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
```

- Returns `1` if the lock was successfully released (value matched).
- Returns `0` if the lock was already expired or owned by another client.
- The `GET` + `DEL` executes atomically within Redis (single-threaded Lua evaluation).

`releaseLock()` never throws. It catches all errors and logs them. This makes it safe to call from `finally` blocks without masking the original error. A single-key acquire whose `SET` errors (a timeout after the write may have landed) compare-deletes its own token before it retries or gives up (`releaseIfOurs`), so the key is never orphaned for the full TTL and the retry never meets its own key as contention.

---

## Lock Extension

For long-running operations, `extendLock()` implements a heartbeat pattern that extends the lock TTL without releasing and re-acquiring.

**Lua script** (`extendLock`):

```lua
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else
  return 0
end
```

- Checks ownership (value match) before extending.
- Uses `PEXPIRE` to set a new TTL in milliseconds.
- Default extension: 30,000ms (30 seconds).
- Returns `true` on success, `false` if ownership was lost.

**Usage pattern**: Call periodically during operations that may exceed the lock TTL. If `extendLock()` returns `false`, the operation should abort because another client may have acquired the lock.

---

## Event Capacity Control

Finite-capacity events — webinars and classes — must admit at most `maxParticipants` enrollments no matter how many buyers arrive at the same instant. There is no Redis counting semaphore for this; capacity is guarded entirely by the database. Two cooperating mechanisms enforce it, and `lib/payments/checkout/` is the single source (`locks.ts` for the mutex and the capacity read, `commit/index.ts` for the Serializable transaction).

The first is a **per-event distributed mutex**, `lockEventCheckout` (key pattern `event-checkout:{appointmentType}:{eventOrPlanId}`). It serializes checkouts for one event so the common case never contends, and it fails closed: if Redis is unreachable, `lockEventCheckout` throws `EventCheckoutLockUnavailableError` (HTTP 503) rather than letting an unlocked buyer through, because an unlocked checkout could clear the same finite capacity twice. Genuine contention — another buyer already holding the lock — is a benign retry-later case that fails open with a "please try again" message.

The second, and the real capacity guard, is a **Serializable participant recount inside the checkout transaction**. The checkout `prisma.$transaction` runs at `isolationLevel: "Serializable"`, and inside it the code re-reads every enrollment for the event and recounts participants with `countWebinarParticipants` (webinars) or `countUniqueParticipants` (classes, where a buyer enrolled across N sessions still counts once). The recount is tentative-inclusive: it counts the in-flight tentative slots of other concurrent checkouts, not only confirmed enrollments, so two buyers racing for the last seat both observe the contended rows. If the recount is at or above `maxParticipants`, the transaction rejects with a "Webinar is full" / "Class is full" 4xx. When two last-seat checkouts interleave such that neither sees the other's write under the snapshot, PostgreSQL serializable snapshot isolation aborts the loser with Prisma error `P2034`; exactly one enrollment commits. The mutex makes that abort rare; the Serializable recount is what makes the cap correct when it is not.

For the host's own time, the `occurrence_no_confirmed_overlap` exclusion constraint described in the [Overview](#overview) is the database-level backstop. Many participants legitimately share one webinar or class occurrence, so the constraint says nothing about how many people attend; it only stops the host from running two overlapping confirmed sessions. The attendance cap is the Serializable recount above.

This event-capacity design follows [ADR 13](../enterprise/70-design-decisions/13-postgres-native-concurrency.md): the database is the correctness authority and Redis is load-bearing only for cheap mutual exclusion, never for the count itself.

### Concurrent Checkout Flow

```mermaid
sequenceDiagram
    participant U1 as User A
    participant U2 as User B
    participant API as API
    participant Redis as Redis (mutex)
    participant Prisma as Serializable TX
    participant DB as PostgreSQL

    Note over DB: Webinar capacity: 1 free seat

    U1->>API: Checkout webinar
    U2->>API: Checkout webinar (same instant)

    API->>Redis: lockEventCheckout(WEBINAR, id)
    Redis-->>API: U1 acquires, U2 retries or waits

    API->>Prisma: $transaction (Serializable) for U1
    Prisma->>DB: Recount participants (tentative-inclusive)
    DB-->>Prisma: count < max
    Prisma->>DB: INSERT tentative slot + COMMIT
    API-->>U1: Proceed to payment

    API->>Prisma: $transaction (Serializable) for U2
    Prisma->>DB: Recount participants (tentative-inclusive)
    DB-->>Prisma: count >= max (sees U1) -> "Webinar is full"
    Note over Prisma,DB: If snapshots overlap, SSI aborts U2 with P2034 instead
    API-->>U2: 4xx Webinar is full
```

---

## Prisma Transaction Layer

All slot allocation and cancellation operations run inside Prisma interactive transactions. The booking doors cut each transaction's limits from the request budget below; the other writers keep fixed limits:

| Operation                                  | Timeout                                      | Max Wait                                 | Source                                                     |
| ------------------------------------------ | -------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------- |
| Slot allocation (auto/manual/requested)    | what is left of the request's 22 s           | 500 ms to 2 s of what is left            | `lib/booking/allocation/modes/*.ts`, `writeTxOptions`      |
| Appointment cancellation                   | what is left before its 16 s commit deadline | 500 ms to 2 s of what is left            | `appointments/[id]/cancel/route.ts`, `writeTxOptions`      |
| Appointment reschedule (the release)       | what is left before its 16 s commit deadline | 500 ms to 2 s of what is left            | `appointments/[id]/reschedule/route.ts`, `writeTxOptions`  |
| Payment / checkout commit                  | what is left of the request's 22 s           | 500 ms to 2 s of what is left            | `lib/payments/checkout/commit/index.ts`, `commitTxOptions` |
| Support, moderation and maintenance writes | `ALLOCATION_TX_TIMEOUT_MS` (30s default)     | `ALLOCATION_TX_MAX_WAIT_MS` (8s default) | constants in `lib/prisma.ts`                               |
| Webinar CRUD                               | 10s                                          | 5s                                       | `app/api/bookings/webinars/crud-with-plan/route.ts`        |

### Request budgets

The edge answers 504 at about 26 s. When the host stops the function behind it has not been measured; a function that is cut never runs its `finally`, so its Redis grants stay until their TTL. Every door that writes under these locks is therefore built to finish or refuse inside one budget: `REQUEST_DEADLINE_MS`, 22 s from the instant the request started (`requestDeadline()` in `lib/api/request-budget.ts`). Checkout's `checkoutDeadline` is cut from the same module.

| Door                                | Commits by          | Lock wait                                                  | Out of time before the commit answers            |
| ----------------------------------- | ------------------- | ---------------------------------------------------------- | ------------------------------------------------ |
| Checkout                            | 22 s (a seat: 16 s) | ends by 12 s                                               | 503 `DATABASE_BUSY`, "your card was not charged" |
| Cancel                              | 16 s                | 8 s, never past 14 s                                       | 423 `APPOINTMENT_BUSY`, "nothing was changed"    |
| Reschedule (the release)            | 16 s                | 8 s, never past 14 s                                       | 423 `APPOINTMENT_BUSY`, "nothing was changed"    |
| Allocator (auto, manual, requested) | 22 s                | about 0.9 s a tier (event tier about 7 s), never past 20 s | 409 `LOCK_CONTENTION`, "nothing was changed"     |

- **A write gets what is left.** `writeTxOptions` (`lib/api/request-budget.ts`) refuses a first attempt with under 2 s left and a replay with under 3 s; otherwise the connection wait is what is left less 4 s, between 500 ms and 2 s, and the run gets the rest. `bookingTransaction` (`lib/db/booking-transaction.ts`) cuts these per attempt, after the lock renewals, and its first statement refuses when the connection arrived past the deadline. Example: a cancel whose reads took 5 s opens its transaction with a 2 s wait and a 9 s run; one that reaches its locks with 1.9 s left before 16 s is refused without a Redis call.
- **Out of time is a typed refusal with nothing committed.** `ranOutOfTime` is true for the budget's own `RequestBudgetSpentError` and for Prisma's P2028 when it never started the transaction or rolled it back at its timeout. Cancel and reschedule answer `BookingOutOfTimeError` (`lib/booking/out-of-time.ts`): the appointment lock's own 423 `APPOINTMENT_BUSY` with "We couldn't finish this in time, so nothing was changed. Please try again in a moment." The allocator answers its lock answer, 409 `LOCK_CONTENTION`, with the matching sentence. Each of these refusals reaches Sentry once as a warning that carries the original error, under one fingerprint per door: `asOutOfTime(error, door)` reports `["cancel", "OUT_OF_TIME"]` or `["reschedule", "OUT_OF_TIME"]` where it mints the refusal, and the allocator reports `["allocator", "OUT_OF_TIME"]`. When the cause is pool exhaustion ("Unable to start a transaction"), the Sentry config regroups the event into its shared `prisma-pool-exhaustion` issue (`sentry.shared.config.ts`); the `op` tag still names the door. A driver `Query read timeout` stays a 500, because the COMMIT it cut off may have landed.
- **After the commit nothing fails for time.** The cancel commits by 16 s and keeps the last 6 s for what follows. Each durable step stops at the 22 s deadline and leaves the rest to its sweep: the gateway order cancels stop starting (an order left open lapses at the gateway, and a late capture is refunded by the capture-after-release path); the 1:1 refund drive is not started and the route answers `refund.status: "PENDING"`, the marker stamped in the commit waiting for `retry-auto-refunds`; the whole-event refund bite counts its seats `deferred`; the Stream seat revocation is left to `drain-vendor-revocations`. The cancel's bells and emails are staged after the commit on the global client, so they always run; a request cut before it stages them loses them.
- **A reschedule starts no auto-confirm past the deadline.** The release commits by 16 s. The auto-confirm's lock wait and allocation run on the same deadline; past 22 s none is started, the proposal stays open for the other side and the route answers 200 with `autoConfirmReason: "APPOINTMENT_BUSY"`.
- **The search shares the budget.** Auto mode's search keeps its 10 s ceiling, lowered to what the request has left less 6 s for the validation, the locks and the write (`searchBudgetMs` in `lib/booking/allocation/budget.ts`); a re-search starts only inside that shared ceiling.
- **Grants are sized to the budget where the door owns them.** The allocator's expert key (`auto-allocate:`), learner key (`learner-booking:`) and slot batch live `ALLOCATION_GRANT_TTL_MS` (30 s: the budget plus 8 s), so a cut allocation frees its expert within 30 s. The appointment lock and the event lifecycle lock stay 75 s: unbudgeted holders (the re-time doors, the sweeps, the incident rebook) share those constants and their renewals.
- **The deadline bounds the write, not the answer.** When a transaction's timeout fires, Prisma's rollback waits behind a statement still running, up to the driver's 6 s `query_timeout`. A cancel or reschedule that stops at 16 s therefore still answers by 22 s. An allocation that stops at 22 s can answer after the host's cut; the client then reads an unknown outcome, and nothing was written.
- **Limits.** The ops doors that call the participant routes in-process (staff cancel, staff reschedule, the admin class-series cancel) start the budget when the inner handler starts, not when the outer request did. The trial auto-confirm and the withdraw that follows a taken time are not budgeted. No statement or idle-in-transaction timeout is set for the application role in this repo (`prisma/sql/database-settings.sql` sets only the time zone; the pooler drops the start-up `statement_timeout` in `lib/prisma.ts`), so whether a cut function's open transaction and its advisory locks are reaped depends on the pooler and the server defaults.

The transaction provides two guarantees:

1. **Atomicity** -- All database writes succeed or all roll back. No partial bookings.
2. **Isolation** -- The contended state is re-read inside the transaction. The slot-booking transaction runs at the default Read Committed isolation and relies on the `occurrence_no_confirmed_overlap` exclusion constraint as its commit-time backstop: a racing transaction that would create a confirmed overlap on the same expert is rejected with a Postgres `23P01` exclusion violation (mapped to a 409). The event-checkout transaction additionally runs at Serializable isolation, so two buyers racing for the same last seat cannot both commit -- PostgreSQL aborts the loser with a `P2034` serialization failure.

The pattern in every booking route is to take the cheap Redis lock first, then do the authoritative re-read and write inside the transaction, and always release the lock in `finally`:

```ts
grant = await lockSlotBatch(...)     // Redis atoms, all or nothing
try {
  await prisma.$transaction(             // default Read Committed isolation
    async (tx) => {
      validate(tx, ...)                  // Re-read contended state inside the tx
      create(tx, ...)                    // occurrence_no_confirmed_overlap rejects a confirmed
    },                                   // overlap at commit -> Postgres 23P01 -> 409
    { timeout: 30_000 },
  )
} finally {
  await unlockSlotInterval(grant)        // Always release
}
// Event checkout follows the same shape but adds { isolationLevel: "Serializable" }
// so the last-seat participant recount aborts the loser with P2034.
```

---

## Race Condition Scenarios

| Scenario                                             | Protection Mechanism                                    | Key/Strategy                                                                                                                                                                                                                                                          |
| ---------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two users book overlapping expert intervals          | `lockSlotBatch`                                         | One `slot-booking:{profileId}:{atomStart}` key per 30-minute atom, taken in one atomic batch -- a 10:00-12:00 booking and an 11:00-12:00 booking collide on their shared atoms instead of passing on different instant keys                                           |
| Two admins approve the same consultation             | `lockConsultationApproval`                              | `consultation-approval:{id}` -- only one approval proceeds                                                                                                                                                                                                            |
| Two admins approve the same mentorship               | `lockMentorshipApproval`                                | `mentorship-approval:{id}` -- only one approval proceeds                                                                                                                                                                                                              |
| Multiple webinar checkouts at capacity               | `lockEventCheckout` + Serializable recount              | Per-event mutex, then a tentative-inclusive `countWebinarParticipants` recount inside the Serializable checkout tx; SSI aborts the last-seat loser with P2034                                                                                                         |
| Multiple class checkouts at capacity                 | `lockEventCheckout` + Serializable recount              | Same path with `countUniqueParticipants` (a buyer across N sessions counts once)                                                                                                                                                                                      |
| A trial and any other booking race for the same time | `lockSlotBatch`                                         | Trials take the SAME `slot-booking:` atom keys as every other direct writer; the old `trial-slot-booking:` namespace (which contended with nothing) is retired                                                                                                        |
| Concurrent cancel and reschedule on same appointment | `lockAppointment`                                       | `appointment-lock:{appointmentId}` -- 75s TTL (`APPOINTMENT_LOCK_TTL_MS`, `utils/appointmentlock.ts`)                                                                                                                                                                 |
| Lock expires during slow DB operation                | Writes cut from the request budget; per-attempt renewal | Every budgeted write ends by its request deadline (22 s), under the grant that protects it (75 s for the appointment lock, 30 s for the allocator's grants), and retry loops re-grant per attempt (`renewAppointmentLock`, `renewAllocationBatch`)                    |
| Client crashes while holding lock                    | Redis TTL auto-expiry                                   | Lock expires after TTL, no manual intervention needed                                                                                                                                                                                                                 |
| Lock released by wrong client                        | Safe release Lua script                                 | `GET` + `DEL` atomic with value verification                                                                                                                                                                                                                          |
| Slot passes validation but conflicts at commit       | `occurrence_no_confirmed_overlap` exclusion constraint  | The DB exclusion constraint rejects any confirmed, non-tentative, live overlap for the same host even if application validation was bypassed, raising Postgres `23P01` (mapped to a 409). SSI/P2034 covers the event-checkout last-seat race above, not slot booking. |
| Payment abandoned mid-checkout (events)              | Tentative-slot cleanup cron                             | The tentative slot is released by the 24-hour idempotent cleanup (and the buyer can free it early via `DELETE /api/checkout/pending/[paymentId]`); see [ADR B5](./00-architecture-decisions.md)                                                                       |
| Cancelled/rejected slots blocking new bookings       | `buildOccupiedAppointmentFilter()`                      | Conflict check excludes appointments with terminal statuses (CANCELLED, REJECTED, EXPIRED)                                                                                                                                                                            |

## Postgres arbitrates host time

Redis is the fast refusal before a transaction opens. Inside the transaction the database decides: every writer that makes an expert's time busy calls `lockHostTimeInTx` (`lib/booking/allocation/host-time-locks.ts`) as the first statement of its write transaction, then runs its existing conflict re-check. The helper takes one `pg_try_advisory_xact_lock` per atom and never waits. A held atom throws the door's own slot-taken 409; nothing is retried inside the transaction. The locks end at commit or rollback, so no row or schema carries them, and a Read Committed writer's re-check reads what every earlier writer of those atoms committed (a Serializable writer's does not always: see Limits).

**The atom.** The key is the Redis slot key, `slot-booking:<expertProfileId>:<atomStartISO>`, hashed with `hashtextextended(key, 42)`; `slotBatchKeys` mints both, so the two tiers cannot name an atom differently.

| Case                       | Atoms                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Any window                 | One per half-hour of `[startsAt, endsAt)`, the start floored to the half-hour grid in epoch milliseconds. Keys derive from instants, never wall clocks, so a session that crosses midnight or a zone change maps to the same atoms in every zone.                                                                                                                                                                                                                                                               |
| 45-minute session          | Two atoms. A start off the grid (10:15 to 10:45) takes both half-hours it touches, so it collides with the aligned sessions on either side.                                                                                                                                                                                                                                                                                                                                                                     |
| 90-minute session          | Three atoms.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Co-host or presenter       | The same windows again under each ACCEPTED co-host's profile.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Expert booking as a client | The same window again under the buyer's own profile.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Learner in a 1:1           | The same window under `learner-time:<userId>:<atomStartISO>`, keyed by the learner's user id whoever the expert is. Only 1:1 writers take it: the request and trial doors, trial reschedule confirmation, the allocator for a consultation or plan, a checkout that carries its own window, and the incident rebook. A webinar or class seat takes none, because group seats may clash by design. These keys exist only as Postgres advisory locks; Redis serialises the learner on the `learner-booking:` key. |
| Buffer                     | There is no between-session buffer in the model. A writer that adds one must pad the windows it passes; the helper locks exactly the windows it is given.                                                                                                                                                                                                                                                                                                                                                       |

**Order inside one statement.** The keys are sorted by code unit and walked in that order by a recursive query that stops at the first held atom, so of two writers whose atoms overlap at least one always gets through.

**Lock order across a transaction.** The Redis tiers keep their order (below) and all come before the transaction. Inside it:

1. Host-time advisory try-locks. They never wait, so they can hold but never queue.
2. Waiting advisory locks: the allocator's per-event lock (`guardAllocationInTx`), the per-plan tranche lock (`lockPlanTranches`, taken once and first by every transaction that dates a plan's tranches: the outcome sweep's plan verdict, the ops outcome door, the incident void and the plan completion; the incident worker's plan remedy takes it too), and the expert's request-cap lock (`lockRequestCapInTx` in `lib/booking/request-caps.ts`, `request-cap:<expertProfileId>`). The request and trial doors take the cap lock after their host and learner time try-locks and before the expert's standing read and the open-request count, so two requests to one expert count one after the other even when the Redis lease is lost.
3. Row locks: the plan row (`lockPlanForAllocation`, `lockPlanForMove`), the expert's standing read `FOR SHARE`, then the writer's own rows. A seat release takes the seat row, then the seat's payment row: the learner's leave and exit and the organiser's removal hold both `FOR UPDATE` up front (`lockSeatThenPaymentTx` in `lib/booking/seat-leave.ts`), the dispute verdict locks the seat row before the share locks the payment, and the other release doors update the seat before the released-seat share locks the payment (`lockPaymentsTx` in `lib/payments/operations/event-refunds.ts`). The request and trial doors first take `FOR KEY SHARE` on every row their inserts reference (`lockRequestParentsInTx` in `lib/booking/request-parents.ts`): both participants' `users` rows, the learner's `LearnerProfile`, the `organizations` row when the request or trial is tagged with one, then the `ConsultationPlan` or `MentorshipPlan` row, then the learner's account `FOR SHARE` (`assertAccountTakesBookingsInTx`, which refuses one that is being erased), and only then the standing read. Checkout's commit takes the same account lock right after its host-time locks. That is the order the account delete (the `users` row first), the organisation delete (its row, then its plans' `organizationId` set to null) and the expert delete (plans, then the profile) lock them in, so none can form a cycle with a request. A key share on the organisation waits only for a writer that changes a key column or deletes the row: the settings save when it renames the slug (`PATCH /api/organizations/[orgId]`) and the hard delete, neither of which locks an account, a profile or a plan for update. A materials write's plan `FOR UPDATE` (`lockPlanRowForUpdate` in `app/api/plans/shared/materials-handler.ts`) and a slug save are then waited out here, not at the insert's foreign-key check. Once the standing read returns, a tagged door reads the sponsor and membership facts again on the transaction (the request door: the organisation sponsors and is in good standing, the requester is an ACTIVE learner; the trial door: the ACTIVE learner membership), so a change committed during the waits refuses the request. Those reads take no lock on the membership row: the organisation delete can write it before it locks the organisation's row (a deleted rate card clears the member's override) and deletes it after, so a membership lock in either position could deadlock with it.
4. Compare-and-set writes.

A deadlock needs a cycle of waits. Step 1 never waits, and no writer takes a host-time atom after step 2 or 3, so a writer queued at step 2 or 3 never holds something another writer is waiting for at step 1.

**The lead is decided after the waits.** A request can pass its lead check before the transaction and then wait at steps 2 and 3. So the request and trial doors take one decision time once the standing read returns and run `assertRequestLeadFits` again with it, before the cap count and the hold write; the cap count and the trial's pay deadline use the same time. Nothing after that time waits on another writer's lock: the rows the inserts reference are already locked at step 3, their unique keys are new ids, and the two that are not (the request's `Idempotency-Key`, the learner-and-expert trial pair) belong to requests to the same expert, which the cap lock already serialises. The one exception is a client sending one `Idempotency-Key` to two experts at once. Example: a learner asks at 09:59:59 for a ₹1,500 consultation at 12:00. The early check passes (two hours and one second ahead), the cap lock is granted at 10:00:01, and the request is refused with 409 `REQUEST_TOO_SOON` instead of holding a time that no approval could still open a pay link for. The early check stays, for a fast refusal. The seat leave follows the same rule: it reads its one instant only once the seat and payment rows are held, so a wait on either cannot leave it pricing a refund, passing its start cutoff or telling the waitlist a seat opened from before the wait. The instant is read inside the Serializable retry: an aborted attempt's staged notice rolls back with it, so a retried release stages one notice, keyed by the committed attempt's renotice bucket. Every other door that frees a seat (giving up an unpaid seat, cancelling a checkout, Request again, a conduct removal, a lost dispute, the abandoned-payment sweep and a raised capacity) reads the notice's instant the same way, just before it stages the notice. Example: a learner confirms a ₹500 full refund at 09:59:30 for a webinar that starts at 10:00; another writer holds the seat's payment row until 10:00:30, and the leave is refused with 409 `EVENT_STARTED`, nothing released or refunded.

**Writers.**

| Writer                                                                                                 | Where the locks are taken                                                                              | A held atom answers                                                                                            |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Allocator, auto mode (also reschedule auto-confirm)                                                    | `modes/auto.ts`, `lockAllocationTimesInTx`                                                             | 409 `ALLOCATION_RACE`                                                                                          |
| Allocator, manual mode (also reschedule acceptance, the organisation allocate route, staff allocation) | `modes/manual.ts`                                                                                      | 409 `TIMES_TAKEN` naming the time                                                                              |
| Allocator, requested mode                                                                              | `modes/use-requested.ts`                                                                               | 409 `TIMES_TAKEN`                                                                                              |
| Request for approval                                                                                   | `app/api/scheduling/request-for-approval/route.ts`                                                     | 409 `SLOT_TAKEN`                                                                                               |
| Trial request                                                                                          | `app/api/trials/route.ts`, `lockTrialPickInTx`                                                         | 409 `SLOT_TAKEN`                                                                                               |
| Trial reschedule confirmation                                                                          | `lib/booking/trial-reschedule.ts`                                                                      | `TIMES_TAKEN`                                                                                                  |
| Checkout of a 1:1 (and a webinar or class seat bought by an expert, on the buyer's own atoms)          | `lib/payments/checkout/commit/index.ts`                                                                | `SlotTakenError`, 409                                                                                          |
| Incident rebook                                                                                        | `lib/booking/incident-rebook.ts`                                                                       | `INCIDENT_REBOOK_SLOT_UNAVAILABLE`                                                                             |
| Webinar and class create, publish and edit                                                             | the two `crud-with-plan` routes, `lockHostBatchInTx`                                                   | `HostTimeHeldError`, 409                                                                                       |
| Webinar re-time, class moves, class make-up (host and staff doors)                                     | `event-retime.ts`, `class-move.ts`, `class-sessions.ts`                                                | `HostTimeHeldError`, 409                                                                                       |
| Co-host accept                                                                                         | `lib/collaborators/service.ts`                                                                         | 409 `CALENDAR_BUSY`                                                                                            |
| Meeting extension                                                                                      | `app/api/meetings/[meetingId]/extend/route.ts`; the conflict probe and the claim share the transaction | 409, the next-time-booked answer                                                                               |
| Extra session added or moved                                                                           | `lib/booking/extra-session-doors.ts`, `lockHostBatchInTx`                                              | `HostTimeHeldError`, 409                                                                                       |
| Capture of a held 1:1                                                                                  | `lib/payments/webhooks/handlers.ts`, before the order's capture lock                                   | not decided: `CaptureLockBusyError`, every door answers pending; refunded at once when the session has started |
| Approval of a consultation or mentorship request                                                       | the two request `PATCH` routes                                                                         | 409 `SCHEDULE_CONFLICT`                                                                                        |

Writers that take no host-time lock, and why:

- **A plan checkout with a scheduling period** writes no session; the allocator places its sessions later.
- **A reschedule proposal** releases sessions and stores offered times. Offered times hold nothing, and a released row keeps its original time for every reader.
- **The occurrence reconciler and the orphaned-confirmation sweep** confirm a session already paid for. A paid hold always reads as busy, so nobody new takes its time.
- **A lapsed proposal's restore** puts a released row back on the time it kept.

**Confirming a held 1:1.** A lapsed hold reads as free, so the allocator or a trial may book its learner with a second expert while a late capture or approval confirms it. No constraint is keyed on the learner, and Serializable isolation does not see a Read Committed writer. So both confirmations lock both people's time first (`readHeldTimes`, `lib/booking/held-times.ts`). Example: Priya's hold with Hannah lapses, Ravi places her at the same hour, and her payment lands in the same second. The capture writes nothing while Ravi's placement is open; the next pass finds the clash and refunds her in full.

**Limits.**

- **A Serializable writer can miss a commit that lands inside its lock statement.** Checkout, webinar and class create and edit, co-host accept, the incident rebook, a capture and both approvals run at Serializable; every other host-time writer runs at the database default. A Serializable transaction fixes its snapshot when its first statement starts, and that statement is the lock call. The try-lock is evaluated a moment later in the same statement and never waits, so a writer that held an atom and commits in that gap releases it in time for the lock to succeed, while the snapshot still lacks its rows; the re-check then passes. For the host's atoms two backstops remain: `occurrence_no_confirmed_overlap` refuses a second confirmed row (a capture it refuses is recorded, its hold released and its money refunded in full), and the capture of a paid 1:1 (`confirmExistingAppointment`) re-reads the time against confirmed rows before it confirms the hold, and refunds on a clash. It asks what the host hosts and co-hosts, and the same of a payer who is an expert, so an extra session, webinar or class with no participant row of theirs still counts. The re-read also covers the learner, but not a clash committed inside the capture's own gap. No constraint is keyed on the learner or on a co-host's seat, so a booking that is confirmed in its own commit (a free trial, a co-host accept, a capture, an approval) has no later check, and two such sessions of one learner with two experts can both stand. Closing it needs a per-atom version row that the lock holder bumps, so a stale snapshot fails and the Serializable retry reruns, or every time writer at Serializable.
- **A payment dispute that opens while a session is being placed can miss it.** The freeze cancels the sessions it reads in the dispute's Serializable transaction, and a placing door checks for a live dispute in its own. The incident rebook also runs at Serializable, so the two conflict and the rebook's rerun reads the freeze. The allocator and a reschedule's ending run at the database default: a dispute that commits between their check and their commit leaves the session they placed on a frozen plan. The backstop is that the freeze is applied again whenever the live dispute is met (a redelivered event, an update that leaves it live, the `reconcile-disputes` poll) and returns such a session to the plan; until then, at most a day for a dispute with no response deadline within the week, the session stands and can run. A verdict against the platform returns whatever is still placed itself. Each application of the freeze reads its dispute row inside the freezing transaction and does nothing once it is decided, so the poll's freeze, which starts after an earlier gateway read, cannot pause a plan whose verdict committed first; a verdict racing that read conflicts under Serializable and one side retries.
- **An extended session holds its extra minutes.** The session keeps its booked end and the 15 minutes live on its `Meeting`, so no constraint sees them. The extension takes both people's atoms while it commits. After that every reader that refuses an overlap counts them (`holdsTimeDuring` and `heldUntil`, `utils/scheduling-engine/extendedTime.ts`). The availability grid and the auto-schedule search still read booked ends, so they may offer the time that the write then refuses.

**Adding an extra session** takes the class move's locks in the same order: event checkout, appointment, the slot batch (the host's, and a class's co-hosts' or a mentorship learner's own expert calendar), then `lockHostBatchInTx` and the plan row in the transaction. The allowance is counted after them, so two adds at once can't pass it. A cancel takes the class's appointment lock, the one the class's own cancel takes.

## Lock order and failure posture (ADR B13)

- **Postgres is the authority; Redis only removes contention.** Every status write is a CAS with its allowed-from set in the `WHERE` (`lib/booking/transitions.ts`), and 1:1 overlap is refused at commit by `occurrence_no_confirmed_overlap` (`23P01`). A Redis outage costs a 503, never correctness.
- **One acquisition order: event/expert → learner → slot atoms.** Checkout follows it too: a slot checkout takes the learner lock and then its slot batch; an event checkout takes the event key, then the learner lock, then the buyer's own seat atoms (`lockBuyerSeatAtoms` in `lib/payments/checkout/orchestrate.ts`). Both are the same event → learner → slot batch order every host-time writer uses, so no cycle can form. The allocator joins that order for a webinar or class: `allocate` (`lib/booking/allocation/allocate.ts`) takes the event checkout lock before the appointment lock, so a re-plan waits for seat checkouts in flight and no seat is sold mid-plan. A held checkout key answers 409 `EVENT_CHECKOUT_BUSY` (a retry, not a fault). The full order for an event is event checkout, appointment, auto-allocate, learner, slot batch. The class series move (`retimeClassSeries`) uses the same order, with the host and accepted co-host slot batch last, and re-reads the class and its movable sessions inside the transaction (see [the rescheduling flow](./07-rescheduling-flow.md)).
- **An incident void takes the booking's lock and decides from what it reads under it.** `voidForIncident` (`lib/booking/platform-incidents.ts`) takes the appointment lock, then a plan's tranche lock as the first statement of its transaction, reads the session and its parent again, and chooses the remedy from that read: a plan that has ended or that the learner cancelled after the scan read it gets the session's cash remedy, never an extension. A busy lock leaves the session for the next run. The remedy worker (`applyInTx` in `scripts/appointments/settle-platform-incidents.ts`) takes the same locks in the same order and reads the verdict again before it applies anything, so a session un-voided while it waited gets nothing. It asks the same question as the void (`planIsExtendable`); when the plan can no longer be extended, one transaction stamps the session's share as owed and turns the open remedy into `REFUND_NOW` by compare-and-set on its kind, so a rerun or a crash before the refund never owes it twice.
- **An incident rebook holds the buyer's own calendar too.** `rebookIncidentRemedy` (`lib/booking/incident-rebook.ts`) takes the appointment lock, then the learner lock, then one all-or-nothing `lockSlotBatch` over every profile the new session makes busy: the expert's, and the buyer's own `ExpertProfile` when the buyer is also an expert. Before, it took only the expert's atoms through `lockSlotInterval`, so a learner-expert could be double-booked across the two calendars. Example: Priya Anderson is a learner and also an expert. Her 60-minute session with Hannah Anderson is rebooked to Tue 17 Nov 2026 at 10:00 IST. Both Hannah's and Priya's atoms for 10:00 to 11:00 IST are locked together, so a booking Priya's own clients make at 10:30 IST cannot slip in between.
- **A released seat's share holds its payment row, after the seat row.** `releasedSeatOwedTx` (`lib/payments/operations/event-refunds.ts`), which the ban, the lapsed conduct removal and a lost dispute's verdict each call after their own seat release, and whose batch form `releasedSeatSharesTx` the whole-event doors call for every paid class seat through `stampWholeEventRefundsOwed`, takes `FOR UPDATE` on the `Payment` row before it reads the refunds, the owed marker and the held top-ups. A refund insert on that payment (the refund cap trigger locks the same row) and a marker change by the `retry-auto-refunds` drive wait until the share is recorded, so a session refund sent during the reads is counted once. Every door that releases a seat and then writes its payment takes the two rows in that order, seat first:
  - the ban (`removeAttendee` in `lib/moderation/cancel-user-engagements.ts`) releases the seat, then stamps the share on the payment;
  - the seat leave releases the seat, then stamps its refund owed; a lapsed conduct removal writes only the payment, because the seat was released at the removal;
  - the whole-event doors (the host's cancel through the cancel route, a ban of the host, the admin whole-event refund) are the exception: they size every seat before the seats are released, because a seat is sized only while it is live. They lock every seat's payment row in one statement (`lockPaymentsTx`: `FOR UPDATE` over the ids, in id order), and the cancel and the ban of the host hold the event's appointment lock, which also serialises a learner's ban and seat leave on that event. A lost verdict on one of the seats takes no appointment lock, so it can meet the cancel in the other order; the deadlock victim is replayed (`bookingTransaction` once for the cancel route, `withSerializableRetry` for the verdict);
  - a lost dispute's verdict (`applyDisputeVerdictToBooking` in `lib/booking/dispute-freeze.ts`) locks the learner's seat row `FOR UPDATE` before it takes the bank's return off an owed refund on the payment, then ends the seat and records the share.

  Example: a ban and a lost verdict reach one ₹8,000 class seat together. Whichever takes the seat row first runs to its commit; the other waits on the seat row while holding nothing on the payment, then reads the seat as released (the verdict nets the owed refund and records no second share; the ban finds no live seat and refunds nothing). The ban runs at Read Committed under the appointment lock and is not retried, so a deadlock there would leave the seat live until someone re-runs the ban's bulk cancel; the verdict is retried by `withSerializableRetry`. One writer still takes the payment row first: a refund's settle (`settleRefundSeatTx` in `lib/payments/operations/refund-seat.ts`) moves its `Refund` row, whose cap trigger locks the payment, and then marks the seat `REFUNDED`. It takes no appointment lock, so it can still meet a ban on the same seat in the other order.

- **Fail closed on Redis loss, fail open on contention.** `acquireGuarded` answers `BookingLockUnavailableError` (503) when Redis is unreachable and a typed 409 when a key is genuinely held. The consultation and mentorship approval routes keep that split: a `BookingLockUnavailableError` from `lockConsultationApproval` or `lockMentorshipApproval` answers its typed 503, and any other lock error answers 409.
- **Retries.** `withSerializableRetry` replays P2034 and deadlocks (40P01, read from the raw `DriverAdapterError` by `isDeadlock`), up to 3 retries; business errors propagate on the first attempt. The Read Committed booking transactions (the three allocation modes, the reschedule route and the cancel route) run through `bookingTransaction` (`lib/db/booking-transaction.ts`), which replays a deadlock victim once, so a transient lock cycle no longer surfaces as a 500. It takes a `beforeAttempt` hook that runs ahead of every attempt, outside the transaction; the cancel and reschedule routes renew their locks in it (the event checkout lock and the appointment lock), so a replay never writes under a lapsed grant. The approval and appointment locks are re-granted per attempt (`renewApprovalLock`, `renewAppointmentLock`) because four attempts outlive their TTL. A re-grant that finds the appointment lock taken over throws `LockLostError` (409 `LOCK_LOST`, a typed refusal), so no attempt runs unserialised; the allocator answers it as `LOCK_CONTENTION`.
- **Out of time refuses before the commit.** Cancel, reschedule and the allocator are built to finish or refuse inside the 22 s request budget ([Request budgets](#request-budgets)); a refusal for time always precedes the commit, so "nothing was changed" is true. The budget is sized under the 504 seen at about 26 s; when the host actually stops a function has not been measured, so the margin under it is a design assumption, not a verified bound.
- **An idempotency claim is in flight for a lease, not for a day, where a second run refuses.** `withIdempotency` (`lib/api/idempotency.ts`) stamps `IdempotencyRecord.lockedUntilAt` on every claim. A door that declares `rerunSafe` gets `IN_FLIGHT_LEASE_MS`, 44 s (twice the request budget): a retry inside it answers 409 `IDEMPOTENCY_IN_FLIGHT`; after it one conditional write that repeats the lease it read takes the claim over, so of two retries one runs, and the handler runs again. The plan-session return and drop doors and the incident rebook declare it, because their second run refuses, and so do the move of chosen class sessions and a new extra session, whose second run answers as the first did. The wrapper also gives the handler an operation id that a takeover keeps. A class series move and an extra session's move write it as the id of one history row, so a second run answers from it and leaves any later move alone. The reschedule stores it as `RescheduleRequest.id` and finishes from that request ([Moving a booking](./07-rescheduling-flow.md#3-releasing-a-session)). Every door has the lease now. Settle and free writes repeat the claim's creation instant, so a superseded attempt never overwrites the winner's receipt, and a settled receipt replays for 24 hours. `__tests__/payments/idempotency-wrapper.test.ts` lists every door and its choice.
- **Known gaps.** Host time is arbitrated in Postgres by the advisory try-locks above, for tentative holds, co-host seats and an expert booking as a client as well as confirmed rows, and so is a learner booked twice at one time across two 1:1 writers. What stays application-only: a learner's 1:1 against a webinar or class seat of their own (seats take no learner atom; the in-transaction re-read asks for a confirmation, and the attendee clash notice covers a move), and seat capacity (the Serializable recount).

## Deprecated & Superseded Approaches

1. **A `slot_no_confirmed_overlap` constraint in a `prisma/sql/slot-exclusion.sql` file.** That name and file do not exist; the live constraint is `occurrence_no_confirmed_overlap` in `prisma/sql/check-constraints.sql`.
2. **Treating the exclusion as covering only consultations and mentorships.** It covers the host side of all five offering types, and nothing else.
3. **A separate `trial-slot-booking:` lock namespace.** It contended with nothing; trials take the same `slot-booking:` atoms as every other direct writer.
4. **Releasing a lock with a bare `DEL`.** Release is a value-checked Lua script so one client can never free another's lock.

5. **Sequentially acquired slot atoms and a 120 s booking transaction.** Atoms were once taken one key at a time and re-armed to a shared deadline, under a 120-second transaction; one atomic batch and transaction timeouts under the grant replaced both.
6. **An incident rebook that locked only the expert's slot interval, and an approval route that answered every lock failure with 409.** Both are replaced by the buyer-inclusive slot batch and the typed 503.
7. **A lost verdict that wrote the payment row before it ended the seat.** The verdict now takes the seat row first, as every seat release does.
8. **Fixed lifecycle timeouts and long allocator grants.** The reschedule transaction ran up to 60 s, the cancel 10 s plus 30 s and the allocation 8 s plus 30 s, under a 150 s expert key and a 53 s slot batch, all past the host's cut; the request budget and `ALLOCATION_GRANT_TTL_MS` replaced them.
9. **A 24-hour in-flight lock on every idempotency key.** A handler that died before settling its claim blocked the same key for a day on every door; a `rerunSafe` door now frees it after the 44 s lease.
10. **A capture that created its own booking.** A payment with no appointment was once booked from its order notes, late in the capture and without checking what the learner already had. It is now refunded in full ([capture and webhooks](../finance/10-money-in/02-capture-confirmation-and-webhooks.md)).
