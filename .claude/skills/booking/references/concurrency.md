---
name: booking-concurrency
description: How this repo serializes concurrent booking writes — the Redis lock atoms and their exact key shapes, the global lock order, fail-closed acquisition, retry budgets against the function ceiling, the per-request budget every lock wait and write is cut from, TTL versus transaction timeout, CAS-in-WHERE as the optimistic lock, the SQL sidecar constraints, Serializable retries, and the idempotency lease. Load when touching utils/appointmentlock.ts, lib/api/request-budget.ts, lib/api/idempotency.ts, lib/db/booking-transaction.ts, lib/db/serializable-retry.ts, lib/db/pg-errors.ts, prisma/sql/, or any booking write that races another writer — checkout, allocation, approval, reschedule, cancel, or a capture webhook.
---

# Booking Concurrency

Correctness under concurrency here is a hybrid: **Redis serializes, Postgres
decides.** The lock removes contention cheaply and gives the loser a fast,
structured answer; Postgres then refuses the illegal write when a lock is
missed, expired or never taken. Which Postgres mechanism does the refusing
depends on the invariant: the `occurrence_no_confirmed_overlap` exclusion constraint
(§7) blocks an expert double-book, the CAS WHERE clause (§6) blocks an
illegal status change, and the `Serializable` transaction with its retries (§8)
is what holds webinar and class seat capacity, counting `AppointmentParticipant`
rows tentative-inclusive. That last one is not interchangeable with the other
two — an attendee slot carries a null `expertProfileId` and so falls
outside the constraint's predicate, and CAS knows nothing about a seat count.
Neither half is optional. The payment webhook adds a fourth, narrower check on
top of the exclusion constraint: the confirm-time recheck inside its own
Serializable transaction re-scans for a conflict before stamping a captured
payment's occurrence CONFIRMED, so two concurrent capture webhooks for
overlapping intervals resolve to one confirmation and one
`doubleBookingBlocked` result rather than both landing (`lib/payments/webhooks/handlers.ts`).
The recheck counts only rows that still hold their time
(`OCCUPYING_OCCURRENCE_WHERE`), so a cancelled, returned or tombstoned row never
blocks a capture on the time it freed.

## 1. One key shape per atom, minted in one file

Every distributed lock key in this subsystem is minted in
`utils/appointmentlock.ts` and nowhere else, because two names for one atom is
no lock at all.

| Atom                                 | Key shape                                            | Minted by                                 |
| ------------------------------------ | ---------------------------------------------------- | ----------------------------------------- |
| 30 minutes of one expert's calendar  | `slot-booking:<expertProfileId>:<atomStartISO>`      | `tryLockSlotBatch` / `lockSlotBatch`      |
| One learner's booking activity       | `learner-booking:<learnerUserId>`                    | `lockLearnerBooking`                      |
| One sellable event or plan           | `event-checkout:<appointmentType>:<eventOrPlanId>`   | `lockEventCheckout`                       |
| One expert's allocation pool         | `auto-allocate:<expertProfileId>`                    | `lockAutoAllocate`                        |
| One expert's requests and plan sales | `request-cap:<expertProfileId>`                      | `lockRequestCap`, `lockExpertPlanSales`   |
| One consultation approval            | `consultation-approval:<consultationId>`             | `lockConsultationApproval`                |
| One mentorship approval              | `mentorship-approval:<mentorshipId>`                 | `lockMentorshipApproval`                  |
| One pay-link mint                    | `approval-payment-mint:<kind>:<id>`, kind lowercased | `lockApprovalPaymentMint`                 |
| One appointment's lifecycle          | `appointment-lock:<appointmentId>`                   | `lockAppointment` / `withAppointmentLock` |

Every path acquires in one global order, coarse to fine, so the families form
a total order that cannot cycle. The locks are Redis try-locks with bounded
retries, so a path that breaks the order times out; it never hangs.

1. The cron lease (sweeps only).
2. `event-checkout:` — seat checkout's commit, offering delete, whole-event
   cancel, webinar re-time and class make-up.
3. `appointment-lock:` — every lifecycle door, seat leave, the allocator on
   an appointment that already exists, and the outcome sweep's write of a void
   or of any verdict on a plan session (`decideSlotOutcome`), which settles the
   plan's tranches the cancel, ban and ops doors also stamp.
4. `consultation-approval:` / `mentorship-approval:`, then
   `approval-payment-mint:` as a leaf under the approval key.
5. One expert tier, never two at once: `auto-allocate:` (allocation) or
   `request-cap:` (request-for-approval, trial requests, and every plan
   checkout, which holds it across the sold-plan counts and the new hold's
   commit).
6. `learner-booking:`, exactly one.
7. **One atomic slot batch**: every `slot-booking:` atom of every profile the
   write makes busy — the host, each ACCEPTED co-host, and the buyer's own
   profile when the buyer is an expert too.
8. Leaves that never nest a booking key: payout and support families.

The whole-event cancel takes `event-checkout:` before `appointment-lock:`, and
the re-time door documents the same order at its head (`lib/booking/event-retime.ts`).
A webinar or class allocation (`lib/booking/allocation/allocate.ts`) takes the
same `event-checkout:` key first, so a re-plan waits for seat checkouts; a held
key answers 409 `EVENT_CHECKOUT_BUSY`. The class series move (`retimeClassSeries`)
takes event checkout, then the appointment, then the host and co-host slot batch.
Every allocation mode takes the learner key only after its search or its
reads and validation, just before the slot batch (auto in `modes/auto.ts`,
manual in `modes/manual.ts`, requested in `modes/use-requested.ts`), so a
buyer's own checkout never reads "another booking in progress on your account"
because an expert is picking times for them. The in-transaction
`revalidateConflicts` reads the learner's calendar under the key, so holding
it from the batch to the commit is enough to stop a cross-expert double
booking.

Every writer that moves one booking's lifecycle takes the `appointment-lock:`
atom before it opens its transaction. That includes the reschedule withdraw
(#1583) and, as of #1846, the abandon door, the reschedule expiry sweep (which
expires and restores in one transaction under it), trial DELETE (which moves
the status and tombstones the session in one transaction on its own client),
and moderation's bulk cancel, which takes the lock per engagement. Auto-complete takes it around each booking's completing transaction, waiting at most about 0.9 s (`SWEEP_LOCK_RETRY_CONFIG`) and leaving a busy booking for the next run, so a park through the ops outcome door is seen by its CAS (`docs/booking/18-state-machines.md`). A request or trial with no appointment yet has no atom, so its CAS
alone decides. Offering DELETE takes the `event-checkout:` key checkout takes
for the same webinar, class or mentorship plan, with an explicit 75-second
TTL and one retry so the lock outlives every attempt; a consultation plan has
no checkout key, so the Serializable transaction and the in-WHERE guard carry
that race alone.

## 2. Slot locks are one atomic batch per write

`slotAtomStarts` floors the start to the half-hour grid (`SLOT_ATOM_MS` is
`30 * 60 * 1000`) and returns one atom per 30 minutes of `[startsAt, endsAt)`,
so an unaligned booking still collides with every aligned booking it overlaps.
`slotBatchKeys` turns every interval of every profile a write makes busy into
one de-duplicated key list, sorted by code unit so the order never depends on
the runtime's locale.

`tryLockSlotBatch` (`utils/appointmentlock.ts`) sets every key in one Lua call
with NX semantics, or sets none and returns the keys that were held. It never
waits. All keys share one value, so `extendSlotInterval` re-arms the whole batch
and `unlockSlotInterval` releases it in one compare-value call each; a failed
re-arm means ownership was lost, so the caller aborts before writing. Every
Redis call a lock makes (health probe, `SET`, release, renewal, batch script)
is cut at `REDIS_CALL_TIMEOUT_MS`, 1.5 seconds: a slow Redis is an unavailable
Redis, an acquire fails closed with `BookingLockUnavailableError` (503), and a
renewal that got no answer reads as a lost grant. An acquire that timed out
gives back whatever it may still have set under its value.

Who waits and who does not:

- **Buyer doors wait.** Checkout, request-for-approval and trials call
  `lockSlotBatch`, which retries the atomic batch inside the request-path budget
  and then throws `SlotLockError` naming the first held time.
- **The allocator never waits** (`lib/booking/allocation/slot-batch.ts`). Manual
  and requested modes call `lockPickedSlots`: a held atom is 409 `TIMES_TAKEN`
  carrying the taken times (never who holds them), and the other picks are kept.
  Auto mode adds each held time to its exclusions and re-searches, at most
  `MAX_ALLOCATION_RESEARCHES` (2) times inside one shared search budget, then
  answers 409 `ALLOCATION_RACE` (retryable after 5 seconds). The batch is taken
  after the search and before the write, and renewed with the learner key
  ahead of every write attempt in `bookingTransaction`'s `beforeAttempt`, never
  inside the transaction.
- **Host-time writers never wait.** Webinar and class create, publish and
  re-time, class make-up, co-host accept and meeting extension run inside
  `withHostSlotBatch` (`lib/booking/host-slot-batch.ts`) over the host and every
  ACCEPTED co-host; a held atom is `HostTimeHeldError`, a schedule conflict. A
  meeting extension holds its extra minutes before it is saved and refuses when
  it cannot. Afterwards only the `Meeting` carries them: a new overlap read uses
  `holdsTimeDuring` (`utils/scheduling-engine/extendedTime.ts`), never the booked
  end alone.

**Postgres arbitrates the same atoms.** Redis is the fast refusal; the database
decides. Every writer above calls `lockHostTimeInTx`
(`lib/booking/allocation/host-time-locks.ts`), or its door's wrapper
(`lockAllocationTimesInTx`, `lockHostBatchInTx`, `lockTrialPickInTx`), as the
**first statement of its write transaction**, before the event's advisory lock
and every row lock, then runs its conflict re-check. No Redis call runs inside
that transaction: renew a grant ahead of each attempt, outside it
(`beforeAttempt`, or the body of the Serializable retry loop). It takes one
`pg_try_advisory_xact_lock` per slot key (`hashtextextended(key, 42)`), walks
the sorted keys and stops at the first held one, never waits, and throws the
door's existing slot-taken 409. The locks end with the transaction. A new
writer that makes an expert's time busy must take the Redis batch and this call
with the same entries; `__tests__/booking/host-time-writers.test.ts` lists every
writer, fails on one that takes the batch without the call, and fails on a file
that creates or confirms a session and is neither listed nor exempted there with
its reason. A 1:1 writer
passes the learner too (`learnerTimes`, keys `learner-time:<userId>:<atom>`,
Postgres only), so one learner cannot be booked twice at one time by two 1:1
writers; a webinar or class seat passes none, because seats may clash by
design. The one exception to "first statement" is the legacy capture fallback
(`createAppointmentFromWebhook`): it locks inside the capture transaction,
before it writes the 1:1, and a held atom is captured, not booked, refunded. Order inside a
transaction: host-time try-locks, then waiting advisory locks (the per-event
allocation lock, the per-plan tranche lock, the request and trial doors'
per-expert `lockRequestCapInTx`), then row locks, then
compare-and-set writes. Every transaction that dates a plan's tranches takes
the per-plan tranche lock (`lockPlanTranches`) once, before any row lock or
write: the outcome sweep's verdict on a plan session, the ops outcome door on a
plan session, the incident void of a plan session and auto-complete's plan
completion. The tranche writers (`settleMentorshipCycle`,
`redateTranchesAfterVoid`) take none themselves; their caller holds it. The incident void takes the booking's appointment lock
first, like every other door, and reads the session and its plan again under
both locks before it chooses a remedy; the incident worker does the same
before it applies one. Writer table, atom rules and
limits: `docs/booking/12-concurrency-and-locking.md`, "Postgres arbitrates host
time".

## 3. Acquisition fails closed

`acquireGuarded` is the single acquisition path. It calls `checkRedisHealth()`
first and wraps the attempt in `withCircuitBreaker`; an unreachable Redis or an
open circuit throws `BookingLockUnavailableError` (503,
`BOOKING_LOCK_UNAVAILABLE`), never a benign "try again", because without a lock
two concurrent buyers can both clear the same finite capacity. Genuine
contention is a `LockContentionError`, mapped by each caller to a typed
retryable answer: `EventCheckoutBusyError` (409, `EVENT_CHECKOUT_BUSY`),
`LearnerBookingBusyError` (409, `LEARNER_BOOKING_BUSY`),
`AppointmentBusyError` (423, `APPOINTMENT_BUSY`), or `SlotLockError` on the
interval path. Sold-out is separate and terminal: `EventFullError` (409,
`EVENT_SOLD_OUT`) offers no retry, because no waiting creates a seat.

## 4. Retry budgets are sized against the function ceiling

`DEFAULT_RETRY_CONFIG` is eleven exponential attempts and waits up to about 204
seconds, roughly eight times the serverless function ceiling, so a request path
using it dies as a 504 before it can return the 409 it computed. As of wave 5
(#1319), `REQUEST_PATH_RETRY_CONFIG` (`retryCount: 5`, so six attempts and about
seven seconds) is the **default parameter of `acquireGuarded`**, so every
request-path acquisition is bounded unless a caller opts out.
`CHECKOUT_WAIT_RETRY_CONFIG` and the private `INTERVAL_RETRY_CONFIG` share that
budget; `DEFAULT` remains only for callers
that run outside a request.

A door that takes several tiers does not get that budget per tier. Checkout,
the request door, the trial door and the incident rebook mint one
`requestLockBudget()` (`REQUEST_LOCK_BUDGET_MS`, 8 seconds) and pass it to every
tier (`lockRequestCap`, `lockExpertPlanSales`, `lockLearnerBooking`,
`lockSlotBatch`, `lockEventCheckout`, `withAppointmentLock`). Past the deadline a
tier makes no Redis call and starts no wait, and answers its own busy 409. A
call the deadline cuts short, the health probe and the slot batch's acquire
included, is out of time too: the tier's busy answer, never the 503 of an
unavailable Redis. A
lifecycle door that takes the event key and then the appointment key (cancel,
webinar re-time, class series re-time) or the appointment key alone
(reschedule) takes them from `requestLockTiers()`, which mints the deadline
when the door starts acquiring. A new multi-tier door must do the same.

Treat the ceiling as an observed figure, not a configured one: there is no
`26000` constant and no `[functions]` timeout block in `netlify.toml`, only
comments, and `lib/prisma.ts` explicitly disowns the old arithmetic around it.

**One request budget per door.** Lock waits are only part of a request. Every
door that writes under these locks finishes or refuses inside
`REQUEST_DEADLINE_MS` (22 s) from the instant the request started
(`requestDeadline()` in `lib/api/request-budget.ts`; checkout's
`checkoutDeadline` is cut from the same module), because a function the host
cuts never runs its `finally` and its grants stay until their TTL.

- **Sizing.** `writeTxOptions(deadline, stage, attempt)` gives a write what is
  left: refused under 2 s (3 s for a replay), a connection wait between 500 ms
  and 2 s, the run the rest. `bookingTransaction` takes
  `budget: { deadline, stage }`, cuts the limits per attempt after
  `beforeAttempt`, and refuses as its first statement when the connection
  arrived past the deadline. Never pass a fixed `maxWait` or `timeout` to a
  request-path booking write.
- **Lock waits.** `lockWaitUntil(deadline, stage)` ends a wait 2 s before the
  deadline. Cancel and reschedule pass it to `requestLockTiers(until)`; the
  allocator builds each tier's config with `allocatorLockWait` and
  `eventTierLockWait` (`lib/booking/allocation/budget.ts`).
- **Commit deadlines.** Cancel and the reschedule release commit by 16 s
  (`endingEarlier(deadline, 6 s)`), keeping 6 s for what follows the commit;
  the allocator's write may use the whole 22 s. Auto mode's search keeps its
  10 s ceiling, lowered to what is left less 6 s (`searchBudgetMs`).
- **The answer.** `ranOutOfTime(error)` is true for `RequestBudgetSpentError`
  and for Prisma's P2028 when the transaction never started or was rolled back
  at its timeout: nothing committed. Cancel and reschedule convert it with
  `asOutOfTime(error, door)` (`lib/booking/out-of-time.ts`) into the
  appointment lock's own 423 `APPOINTMENT_BUSY`, saying nothing was changed;
  the allocator's `classifyError` answers 409 `LOCK_CONTENTION`. Convert only
  around the pre-commit phase, never in a route's outer catch, so a failure
  after the commit is never told "nothing was changed": `allocate()` catches
  around the mode's run alone, and its notice steps run after that catch,
  each reporting its own failure as a warning and returning the committed
  result.
- **The report.** Each out-of-time refusal reaches Sentry once, as a warning
  with the original error and one fingerprint per door: `asOutOfTime` reports
  `[door, "OUT_OF_TIME"]` where it mints the refusal (`"cancel"`,
  `"reschedule"`), and the allocator's catch reports
  `["allocator", "OUT_OF_TIME"]`. A pool-exhaustion cause is regrouped by
  `sentry.shared.config.ts` into the shared `prisma-pool-exhaustion` issue,
  with the door in its `op` tag. A new lifecycle door adds its name to
  `LifecycleDoor`; it never reports at its own call site.
- **After the commit.** Nothing is rolled back or failed for time. Bound every
  post-commit loop by the request deadline (`deadline()` or `deadline.until`)
  and skip a durable step once it has passed: the cancel's gateway cancels,
  its refund drive (answers `PENDING`; the owed marker is the sweep's), its
  whole-event refund bite (`until`) and its seat revocation (`until`). The
  cancel's notices are staged after the commit and are not durable before
  that, so they always run. The reschedule route starts no auto-confirm past
  the deadline.

## 5. TTL must outlive the transaction, and be renewed per attempt

A lock TTL is sized above the transaction it protects, then reduced by the drift
factor (`effectiveTTL = floor(ttl * (1 - driftFactor))`). `APPROVAL_LOCK_TTL_MS`
is 45 s against a 30 s Serializable transaction; `APPOINTMENT_LOCK_TTL_MS` is
75 s, shared by the budgeted doors (which finish inside 22 s) and by unbudgeted
holders such as the re-time doors, the sweeps and the incident rebook, so it is
not shortened. The learner key lives one attempt plus slack
(`LEARNER_LOCK_TTL_MS`, 60 s) and is re-armed ahead of each write attempt
with `renewLearnerBooking`, so a crashed request blocks its user for at most
a minute. Per checkout type,
`CHECKOUT_LOCK_TTL_MS` is `CONSULTATION` 60 s and `MENTORSHIP`, `WEBINAR` and
`CLASS` 45 s each: one checkout attempt plus slack, renewed per attempt, because
seat checkout holds the event key only around its commit (§11). Lifecycle doors
under the event key (`withEventCheckoutLock`) use `EVENT_LIFECYCLE_LOCK_TTL_MS`,
75 s. Every grant the allocator takes itself (the `auto-allocate:` key, the
`learner-booking:` key and its renewals, the slot batch) lives `ALLOCATION_GRANT_TTL_MS`
(`lib/booking/allocation/budget.ts`): the 22 s request budget plus 8 s, so a
grant outlives any write it protects and a cut allocation frees its expert
within 30 s. A host-time batch lives 60 s (`HOST_SLOT_BATCH_TTL_MS`), and
`request-cap:` 60 s.

Retries multiply the exposure: four Serializable attempts of up to 40 s each
outlive a fixed 45 s grant. As of wave 5 (#1319) the approval path therefore
calls `renewApprovalLock` at the top of every attempt, throwing
`ApprovalLockLostError` (409, `APPROVAL_LOCK_LOST`) if the grant is gone, and
checkout renews its slot grant the same way, aborting when `extendSlotInterval`
returns false.

## 6. The CAS WHERE clause is the optimistic lock

Redis serializes the common case; the status transition is what rejects the
illegal write. The allowed-from set is baked into the UPDATE's WHERE clause, so
a losing writer matches zero rows and throws `IllegalTransitionError` (409,
`ILLEGAL_TRANSITION`). Never swallow a zero-row result. See the booking doctrine in `../SKILL.md`
rule 1 for the helpers and the maps.

### Mail rows have one lock order

Booking writes commit mail rows, and a refused send or an erasure then updates
many of them at once. Every transaction that writes more than one mail row takes
them in this order: the account row (`EmailSendingStop`), then `EmailOutbox` rows
in id order, then `EmailBatchOutbox` rows in id order. `lib/email/queue-lock.ts`
holds the locking statements. A refusal's own transaction takes only the account
row and the refused row; the hold behind it and the release of held mail pass
over a row another writer holds (`SKIP LOCKED`); the erasure's mail scrub waits
for the person's rows.

## 7. Constraints Prisma cannot express live in SQL sidecars

The final backstops are not in `schema.prisma`. They live in `prisma/sql/`
(`check-constraints.sql`, `ledger-triggers.sql`, `payment-legs-triggers.sql`),
applied after a schema push. The one that matters most here is
`occurrence_no_confirmed_overlap` on `AppointmentOccurrence`: `EXCLUDE USING gist
("expertProfileId" WITH =, tstzrange("startsAt", "endsAt") WITH &&) WHERE
("expertProfileId" IS NOT NULL AND NOT "isTentative" AND "deletedAt" IS NULL
AND "completionStatus" NOT IN ('CANCELLED', 'RESCHEDULED'))`.
That predicate has four consequences — tentative rows and rows with a null
`expertProfileId` (webinar and class attendee slots) are deliberately
outside its reach, a tombstoned row (a cancel or a hold release keeps the row
as CANCELLED with `deletedAt` set) no longer blocks the time it used to hold
(#1694), a CANCELLED or RESCHEDULED row never blocks even when `deletedAt` is
null, and half-open `tstzrange` means back-to-back slots do not conflict.
It guards one host's own calendar and nothing else: **tentative holds, co-host
seats, an expert booking as a client, and attendee seats are not covered** and
stay app-enforced (slot locks, `assertCollaboratorsFree`, the Serializable seat
count) until the busy-time ledger lands **(planned)**. The app-level occupancy
predicate is deliberately not the same as the constraint's: a RESCHEDULED row
still occupies for readers (`OCCUPYING_OCCURRENCE_WHERE`), because a pending
reschedule holds the original time until it resolves.
The predicate lives in `prisma/migrations/0_baseline_04_booking_guards`. A
change is a new migration that drops and re-adds the constraint inside one
transaction, so no session sees the table without it; never add a standalone
swap script.
Never assume the sidecars are present on a database you did not push to with
the full chain.
The neighbouring sidecar `appointment_occurrence_live_ordinal_key` is a
partial unique index, not an exclusion constraint — it guards
`("appointmentId", "ordinal")` only over live rows
(`completionStatus NOT IN ('RESCHEDULED', 'CANCELLED', 'VOIDED') AND deletedAt IS NULL`),
because a reschedule's replacement occurrence inherits its predecessor's
`ordinal` and the superseded row must be free to keep it for history, and a
VOIDED session is a miss whose make-up reuses the ordinal.

## 8. Serializable retries, and what may not run inside one

`withSerializableRetry` (`lib/db/serializable-retry.ts`) retries **only** the two
transient rollbacks Postgres reports — a serialization failure (SQLSTATE 40001)
and a deadlock victim (40P01, detected by `isDeadlock` in `lib/db/pg-errors.ts`
because the pinned adapter rethrows it unmapped) — up to
`SERIALIZABLE_MAX_RETRIES` (3), four attempts
total, with 50/100/200 ms backoff plus jitter. A serialization failure has
two shapes and both are retried through `isWriteConflict`: raised by a statement
it arrives as Prisma `P2034`, and raised at COMMIT it escapes as the raw
`DriverAdapterError` of kind `TransactionWriteConflict`, which Prisma does not
map. Classify these by class and SQLSTATE, never by message text. Each retry and each exhaustion
emits a `db.serializable_retry` metric tagged with the reason. Anything else (an `IllegalTransitionError`, a
validation error, a 409) propagates immediately, by design: a business rejection
must never be retried into accidental success. Because the callback runs up to
four times, nothing inside it may be non-idempotent; gateway calls,
notifications, emails and pay-link mints belong after the commit, and a lock
grant taken before the loop must be renewed inside it (see §5). A Read Committed
booking transaction runs through `bookingTransaction`
(`lib/db/booking-transaction.ts`), which replays a deadlock victim once: pass
the lock renewals as its `beforeAttempt` hook (it runs ahead of every attempt,
outside the transaction), as the cancel and reschedule routes do, so a replay
never writes under a lapsed grant.

Exhausted retries surface as a 409 — checkout answers `errorType:
"SERIALIZATION_CONFLICT"` with `yourCardWasNotCharged: true` — never a 500. A
database timeout before the booking commits (an expired transaction, P2028, or
the driver's `Query read timeout`; `isTransactionExpired` and
`isQueryReadTimeout`) answers a 503 `DATABASE_BUSY` with the same body. A read
timeout at the booking transaction stays a 500 without that claim, because the
COMMIT it cut off may have landed, and so does a failed idempotency-key replay
lookup, because the key may name a checkout that was already paid. An
exclusion-constraint violation is the backstop working, so it is a 409 too:
detect it with `isExclusionViolation` from `lib/db/pg-errors.ts` (SQLSTATE
`23P01` structurally, with a narrow text fallback only because Prisma does not
model such constraints — prisma/prisma#25562, #26366), and `isUniqueViolation`
there for `P2002`/`23505`. Never sniff error messages in business logic; that
heuristic is quarantined in `pg-errors.ts` deliberately.

## 9. Who may allocate, and what an update may not touch

Allocation is a host-side act. The one handler behind the four `PATCH
/api/bookings/{consultations|mentorships|webinars|classes}/[id]/allocate`
routes (`lib/scheduling/allocate-route.ts`) resolves the caller with
`resolveEventHostActor` (`lib/auth-helpers.ts`) after `authorizeEventAccess`. Only
ADMIN or STAFF (`staff`), the plan's own expert (`expert`) or an operator of
the plan's host organisation (`host-org`) pass; the learner, who is a
participant, gets 403 `ALLOCATE_FORBIDDEN` and answers a time through reschedule.
On an organisation's plan of any kind the named expert is `expert` only
while an ACTIVE member with the EXPERT persona (`isNamedExpertOfPlan` over
`orgPlanEditRefusal`, the test `authorizeEventAccess` applies); otherwise they
resolve as `host-org` if they are an operator of that organisation, and `null`
if not. A removed or suspended expert is therefore refused by
`authorizeEventAccess` with its 403 in every allocation mode. The webinar
re-time, the class series move, the per-session class cancel and make-up and
the expert side of a 1:1 or mentorship reschedule read the same answer. A
personal plan reads no membership.
The check lives in the route, never in `allocate`, because reschedule
accept and auto-confirm call the service legitimately. A `host-org` operator
allocates only inside the expert's published availability: the route ANDs
`override`, `allowPartial` and `topUp` with `canOverride` (`hostActor !==
"host-org"`) before dispatch.

A sponsor organisation reaches the same service through `POST
/api/organizations/[orgId]/appointments/[appointmentId]/allocate`. It must hold
`appointments.allocate`, the booking must be funded by that org's own
rail (`isOrgFundedByOrg`, else 403 `NOT_ORG_FUNDED`), and the request must already
be APPROVED (else 409 `EXPERT_APPROVAL_REQUIRED`). The service call passes
`approvableFrom: [APPROVED]`, so even a stale read cannot approve a PENDING request
on the expert's behalf. Its `APPOINTMENT_ALLOCATED_FOR_ORG` audit row is written by
the `inTx` hook on the allocation's transaction, as the host-org operator's is in
`allocate-route.ts`, so no allocation commits without it and a replayed
idempotent request writes none.

A webinar or class `PUT` never changes `status`. The Zod body probes the field
and the routes answer 409 `USE_CANCEL_ROUTE` when it is present; the editor's
status intent is limited to DRAFT and SCHEDULED (`EventEditorStatusSchema` in
`schemas/event-instance.ts`, `editorStatusOrRefusal` in
`lib/api/plans/event-status.ts`). The cancel route is the only door because it
owns refunds and history.

A sold webinar or class is never re-planned. Once any buyer seat is live (a
`LEARNER` participant that is HELD, CONFIRMED or ATTENDED; the host's own
participant row never counts), a manual or auto allocation that would replace its
sessions answers 409 `USE_RETIME`: `assertGroupEventUnsoldInTx`
(`lib/booking/allocation/guards.ts`) counts the live seats with `tx` right after
`guardAllocationInTx` takes the event's advisory lock, so a seat checkout that
commits first is always seen. Only a request that itself carries `topUp` skips the
check and appends sessions; the add the allocator derives for a partly scheduled
class is refused like a re-plan, also when auto-schedule finds no room for it.
The move for a sold event is the webinar re-time (`retimeWebinar` in
`lib/booking/event-retime.ts`, the "Move" button) or, for a class,
the series move (`retimeClassSeries`, "Move"), which carry the
24-hour notice and the `retimeDeadlineAt` free leave. The series move reads a snapshot
before its locks and re-reads the class status and its movable sessions inside
the transaction, refusing with 409 `RETIME_NOT_ALLOWED` when they differ. The host's menu and the timings page apply the same rule
through `allowsManageTimings`, but they are conveniences; the transaction is the
control.

## 10. Sweeps are scoped to the lapsed buyer and bounded in time

The abandoned-payments sweep (`scripts/payments/cleanup-abandoned-payments.ts`)
builds its include from `lapsedPendingPayment`, so the gateway cancel, the
expiry, the credit restore and the seat release all see only the payment whose
own hold has lapsed, never a sibling buyer's live checkout on the same group
event. Credits and seats are gated on the per-row PENDING to EXPIRED win, the
seat release moves HELD to CANCELLED only, on that payment's own appointment, and
a skipped or failed unit rotates behind fresh ones by touching `updatedAt`.
Each of its three passes (holds, lapsed pay-links, pay-link reminders) loops its
bite until a bite is short or its share of the start budget is spent
(`HOLDS_BUDGET_SHARE`, `LAPSED_LINK_BUDGET_SHARE`, then the whole
`startDeadline`), and excludes by id every unit an earlier bite of the run read.

`auto-complete-appointments` and `detect-expert-no-shows` keep their
30-minute cadence and bite size but loop bites inside one cron lock until a bite
reads a short cohort or `startDeadline` (`lib/cron/run-deadline.ts`,
`SWEEP_START_DEADLINE_MS`) says the sweep must stop **starting** rows; a row in
flight still finishes. Rows a bite read but left in the cohort are excluded by id
from later bites. Trial expiry isolates each row, rotates a failed row by
`updatedAt` and runs its arms in separate `try` blocks so the refund arm always
runs. Per-row failures go through `createRunFailureReporter`
(`lib/observability/run-failures.ts`), one Sentry event per failing op per run,
and a standing condition goes through `reportStandingFinding`
(`lib/observability/standing-finding.ts`), one event per distinct id per day;
never capture inside a row loop.

## 11. Seat checkout holds the event key only around its commit

A webinar or class seat checkout writes the PENDING `Payment` (a `premint_`
intent) and the HELD seat under `event-checkout:` with the Serializable recount,
releases the key, mints the gateway order, then fills the order id into the row
by CAS (`lib/payments/checkout/seat-pre-mint.ts`). One buyer's gateway round
trip therefore never holds the next buyer behind the event mutex. A seat that
lapses before its order can be filled answers 409 `SEAT_HOLD_LAPSED`.

The seat holds for `SEAT_CHECKOUT_HOLD_MS`: the 12-minute gateway window
(`SEAT_GATEWAY_TIMEOUT_MS`, the order's capture window and the payment sheet's
timeout) plus a 3-minute capture grace (`SEAT_CAPTURE_GRACE_MS`) for a late UPI
or netbanking capture (`lib/payments/constants.ts`). `buildDeadSeatFilter`
(`utils/scheduling-engine/occupancyPolicy.ts`) is the seat twin of
`buildDeadHoldFilter`: a HELD seat whose own payment is EXPIRED, FAILED or
PENDING past its window stops counting for capacity and for the buyer's own
calendar at once, before any sweep releases it. A seat leave or removal stamps
its refund owed in the commit that releases the seat, so the
`retry-auto-refunds` sweep re-drives a crash.

A free seat rejoin is a seat checkout like any other: it takes the same key and
the same Serializable recount, so two rejoins, or a rejoin and a new buyer, for
the last seat seat exactly one and refuse the other `EVENT_FULL`. The handler
reads the buyer's prior payment before `recordParticipants` revives the row and
revives only `CANCELLED`; a removed seat never revives
(`removedByUserId: null` in the revive's WHERE), and the handler's
`stampRecordedSeat` refuses the commit when the seat write did not reach an
unmarked row in the checkout's status. Lifting a removal clears the mark by
compare-and-set (staff on `removedByUserId: { not: null }`, the organiser on
`removedByUserId` equal to themselves), so a second lift and an overturn that
lands after a lift change nothing. A leave's Stream removal is driven only by
its durable revoker, which re-reads the seats after its vendor calls and
re-syncs anyone a rejoin re-admitted meanwhile, inside its budget; deferred
work leaves the intent owed for the sweep's re-drive to re-grant. A removal the
drive could not confirm (it timed out or failed) may still land after that
re-grant, so its user's intent stays owed through it, and a removal that lands
after its budget (`withinBudget`'s `onLate`) re-reads the join gate and re-arms
the intent of anyone it admits (`rearmReadmittedSeats`), the seat twin of the
conduct block's `repairIfStale`. Every event
seat move writes its SEAT history row on the same `tx` as the move
(`lib/booking/seat-history.ts`); a caller whose CAS pins one from-status skips
the pre-read.

## 12. An idempotency claim is in flight for a lease

`withIdempotency` (`lib/api/idempotency.ts`) claims a key with one insert and
stamps `IdempotencyRecord.lockedUntilAt`. A settled claim (2xx) replays its
receipt for 24 hours; a non-2xx or a throw frees the key; settle and free
writes repeat the claim's creation instant, so an attempt that lost its claim
never overwrites or deletes the winner's receipt.

A claim its holder never settled (the process died) is in flight until
`lockedUntilAt`. For a door that passes `rerunSafe: true` that is
`IN_FLIGHT_LEASE_MS`, 44 s: twice the request budget, so longer than a budgeted
handler runs. After it a retry with the same key and body takes the claim over
with one conditional write that repeats the lease it read (of two retries one
runs) and the handler runs again. For any other door the lease is the key's
24-hour expiry, and a claim with no lease reads the same way.

Declare `rerunSafe` only when a second run after the first one committed
refuses or replays through the door's own state check. Today: the plan-session
return and drop doors (the session is no longer SCHEDULED), the incident
rebook (the remedy is claimed by compare-and-set), the move of chosen class
sessions and a new extra session (both answer as the first run did), and the
doors that store the handler's `operationId`, which a takeover keeps: the class
series move and an extra session's move write it as the id of one
`BookingStatusHistory` row (`readCommittedMove`), so a second run answers from
it and never undoes a later move; the reschedule stores it as
`RescheduleRequest.id` and finishes from that request. Not a
platform operator's reschedule, which opens no request. A new caller must be
added to the door list in `__tests__/payments/idempotency-wrapper.test.ts`,
which fails on an unlisted one.

## Deprecated & Superseded Approaches

- **Per-atom sequential slot locks.** `lockSlotInterval` used to take atoms one
  by one and unwind on a held atom, which eroded the earliest atoms' TTL and let
  two writers each hold half a window. It is now a thin wrapper over the atomic
  batch; write new code against `tryLockSlotBatch` or `lockSlotBatch`.
- **An allocator with no slot atoms, and day-sharded `auto-allocate:` keys.**
  Allocation once relied on the expert key and the exclusion constraint
  alone, so it could place over a live checkout hold. The day shards are
  collapsed into one key per expert.
- **The event key held across the gateway call.** Seat checkout once held
  `event-checkout:` through the order mint with TTLs up to 600 s for classes, so
  a slow gateway queued every other buyer.
- **The `trial-slot-booking:` namespace.** Nothing else read it, so a trial and
  a checkout for the same expert-minute never contended. Trials take the
  shared `slot-booking:` atoms; the namespace must not come back.
- **Fixed lifecycle timeouts.** The reschedule transaction ran up to 60 s, the
  cancel 10 s plus 30 s and the allocation 8 s plus 30 s, under a 150 s
  `auto-allocate:` key and a 53 s slot batch; the request budget replaced them.
- **A 24-hour in-flight lock on every idempotency key.** A crashed handler
  blocked its key for a day on every door; `rerunSafe` doors now free it after
  the 44 s lease.
- **A 1:1 or mentorship plan's expert judged by the plan alone.**
  `authorizeEventAccess` and `resolveEventHostActor` once took the expert named
  on an organisation's consultation or mentorship plan without reading their
  membership. Every plan kind now asks `isNamedExpertOfPlan`.
