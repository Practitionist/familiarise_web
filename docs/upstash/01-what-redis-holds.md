---
title: What Redis holds
type: explanation
audience: engineers adding a key, a limiter or a lock, or reading a Redis incident
status: live
last-reviewed: 2026-12-27
---

# What Redis holds

This page answers one question: what lives in Redis, and what happens when Redis fails? Redis here is Upstash, reached over HTTPS, with [one database for production and another for everything else](../deployment/vendor-environment-separation.md#32-upstash-redis-one-database-per-environment).

Nothing in Redis is the record of money or of a booking: Postgres is. Redis holds counters for rate limits, short locks, maintenance and fleet state, the state of a live meeting room, and a few operational markers. Everything in the room expires by itself and never decides a right. A job does not use Redis to lock itself: cron mutual exclusion is a Postgres lease (`withCronLock` in `lib/cron/with-cron-lock.ts`).

## 1. When Redis fails

Two words are used below. A thing that **fails open** lets the work go ahead when Redis errors or is slow. One that **fails closed** refuses it.

```mermaid
flowchart TB
  accTitle: What a caller does when Redis fails
  accDescr: A rate limit lets the request through. A lock on a booking or money step refuses. Maintenance state follows its last confirmed value and then closes money and booking writes. A meeting room action returns an error while the call itself continues.
  R["Redis errors or<br/>is too slow"]
  Q{"What is the caller<br/>doing?"}
  L["Counting a<br/>rate limit"]
  K["Taking a lock on a<br/>booking or money step"]
  M["Reading maintenance<br/>state"]
  S["Meeting room<br/>state"]
  O["Allow the request,<br/>report it"]
  C["Refuse and ask<br/>to try again"]
  P["Follow the last state,<br/>then close money writes"]
  E["The action errors,<br/>the call goes on"]
  R --> Q
  Q --> L --> O
  Q --> K --> C
  Q --> M --> P
  Q --> S --> E
```

| Caller                        | Posture | Why                                                                                               |
| ----------------------------- | ------- | ------------------------------------------------------------------------------------------------- |
| A rate limit or mail cap      | Open    | A Redis hiccup must not stop people signing in or working                                         |
| A booking or money lock       | Closed  | Going ahead would let two writers race; a refusal only asks the person to try again               |
| Maintenance state at the edge | Mixed   | It cannot read Postgres, so it keeps its last answer for a while, then refuses money and bookings |
| The fleet switch              | Mixed   | The ticker runs when it cannot read it; the console refuses to show or change it                  |
| Meeting room state            | Closed  | A grant or a question that cannot be saved must not look saved                                    |

## 2. The main key families

Open and closed describe what the caller does on a Redis error. Read the owner file before relying on a detail, and before adding a family.

| Key                                                                                                                                                                          | Owner                                               | Lives                                        | On a Redis error                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | -------------------------------------------- | ------------------------------------- |
| `rl:ba:<digest of IP and path>`                                                                                                                                              | `lib/auth/rate-limit.ts`                            | The rule's window                            | Open                                  |
| `rl:acct:signin:…`                                                                                                                                                           | `lib/auth/account-throttle.ts`                      | 15 minutes; a wait lasts as long as the wait | Open                                  |
| `rl:mobile-password:…`, `rl:mobile-wrong-code:…`                                                                                                                             | `lib/mobile/v1/limits.ts`                           | 15 minutes and 24 hours                      | Open                                  |
| `rl:<action>:…`                                                                                                                                                              | `lib/rate-limit.ts`                                 | Two of the limiter's windows                 | Open                                  |
| `rl:mail-recipient:…`                                                                                                                                                        | `lib/email/recipient-cap.ts`                        | About twice its 24-hour window               | Open                                  |
| `slot-booking:…`, `event-checkout:…`, `learner-booking:…`, `appointment-lock:…`, `request-cap:…`, `auto-allocate:…` and the approval, payment-mint and digital-product locks | `utils/appointmentlock.ts`                          | 30 to 75 seconds                             | Closed: a typed 503                   |
| `lock:payout_batch_creation`                                                                                                                                                 | `lib/payments/payouts/payout-service.ts`            | 15 minutes                                   | Closed                                |
| `lock:payout_processing`                                                                                                                                                     | `lib/payments/payouts/payout-service.ts`            | 35 minutes                                   | Closed                                |
| `org:<orgId>:payout-batch`                                                                                                                                                   | `lib/payments/payouts/org-payout-service.ts`        | 60 seconds                                   | Closed                                |
| `rpd:settle:<validationId>`                                                                                                                                                  | `lib/payments/payouts/reverse-penny-drop.ts`        | 30 seconds                                   | Closed: the poll stays pending        |
| `staff-refund:…`, `staff-refund-booking:…`                                                                                                                                   | `lib/support/money-policy.ts`                       | 2 minutes                                    | Closed: the refund is refused         |
| `maintenance:phase`, `:config`, `:revision`, `:intent`                                                                                                                       | `lib/maintenance.ts`, `lib/maintenance-edge.ts`     | Until replaced                               | Section 5                             |
| `maintenance:discount_snapshot`                                                                                                                                              | `actions/maintenance/pause-discount-codes.ts`       | Until the restore deletes it                 | Closed: the maintenance step errors   |
| `ops:active_cron_platform`                                                                                                                                                   | The fleet switch, `netlify/functions/cron-tick.mts` | Until changed                                | Ticker open, console closed           |
| `cron:heartbeat:last`                                                                                                                                                        | `lib/cron/with-cron-lock.ts`                        | Until replaced                               | Open: the job still succeeds          |
| `observability:sentry-quota:…`                                                                                                                                               | `lib/observability/quota-alert.ts`                  | 35 days                                      | Closed: no alert email is sent        |
| `stage-qa:<callId>:…`, `stage-chat:<callId>:…`                                                                                                                               | `app/api/meetings/[meetingId]/qa/route.ts`          | 24 hours                                     | Closed: the action errors             |
| `stage-holders:<callId>`                                                                                                                                                     | `lib/meetings/stage-holders.ts`                     | 24 hours                                     | Closed for grants and recording start |

## 3. Rate limits

A limiter counts in Redis, because every warm function has its own memory and a counter kept there would be a separate counter per function. Better Auth limits its own `/api/auth/*` paths with a fixed window; a Lua script increments and sets the expiry in one step. Other routes use sliding windows built by `makeLimiter` in `lib/rate-limit.ts`, at the edge in `middleware.ts` or inside the handler. Both give a Redis call 500 milliseconds, and report a throttled Sentry event when it errors. A plain email address is never put in a key: it is hashed first.

The budgets and keys are on [rate limiting and abuse](../authentication/rate-limiting-and-abuse.md) and [organisation rate limits](../enterprise/20-iam-and-security/03-rate-limiting.md). How to add a limit is on the first of them.

The sign-in throttle and the mail cap sit beside the limiters and use the same posture.

## 4. Locks

A lock is `SET key value NX PX ttl`: the key is set only if absent, with a random token as the value. Release deletes the key only if the value is still the holder's token (a Lua compare-and-delete), so one holder can never free another's lock. The expiry frees a holder that crashed, and must outlast the write it protects: the allocator derives its lifetime from the request budget (`ALLOCATION_GRANT_TTL_MS`).

- **`acquireLock`** (`lib/redis.ts`) answers no token on any error, so every caller of it refuses: the payout services, the bank-account check and the staff refund limits.
- **The payout batch and processing runs** also ping Redis first, within 1.5 seconds, and refuse a mock or an unreachable store (`CronLockUnavailableError`).
- **Booking locks**, the slot batch included, take a health probe and then the circuit breaker (`utils/appointmentlock.ts`). Single keys use `acquireGuarded` and slots `tryLockSlotBatch`. An unreachable Redis is a typed 503, while a key that is really held is a retryable conflict. Their order, keys and lifetimes are on [concurrency and locking](../booking/12-concurrency-and-locking.md#distributed-locking). Postgres stays the authority, so an outage costs a 503 and never a double booking ([failure posture](../booking/12-concurrency-and-locking.md#lock-order-and-failure-posture-adr-b13)).

**In the logs**, look for `lock_acquired`, `lock_released` (with `held_duration_ms`), `lock_already_released` and `lock_contention_exhausted`. Sentry counts `booking.lock_already_released` and `booking.lock_ownership_lost`, which mean a lock expired under its holder.

**The circuit breaker** is per running instance and in memory. Once an instance has counted 20 calls, 5 consecutive failures open it for 30 seconds, and three successes then close it. One function's open breaker says nothing about another's. The Razorpay and Stream clients build their own breakers from the same code and keep nothing in Redis.

## 5. Maintenance and fleet state

The maintenance window is a Postgres row. Redis holds a mirror of it for the edge, which cannot read Postgres.

- A transition records its intent in Redis before it commits. If Redis cannot record it, the transition rolls back.
- The edge holds a read for 15 seconds. When a refresh fails, it follows its last confirmed state for one minute, then keeps it for up to 15 minutes marked unreadable. Unreadable closes the money and booking writes that the degraded phase blocks; other writes follow the last state. A missing phase key is unreadable at once, never "off".
- A job reads the Postgres window and refuses only when neither it nor the mirror can be read.

The full rules are on [publishing and convergence](../maintenance/01-architecture.md#publishing-and-convergence). The fleet switch, and why the ticker runs when it cannot read it, is on [deployment](../deployment/README.md#3-the-ticker-and-the-fleet-switch).

## 6. Meeting rooms

Questions, room chat and who is on stage live for 24 hours. Stream holds and enforces the permission to speak; the stage list only decides who is offered "Take off stage" and whose consent a recording waits for. So someone is listed before they are granted the stage, and a list that cannot be written stops the grant. A recording does not start if the list cannot be read.

## 7. Quota and health

Every command counts against the database's quota, and a database at its cap rejects commands, which the app treats like an outage. `/api/health` reads the job heartbeat, so it needs no extra command to probe Redis, and reports `redis.status: degraded` with a reason: `QUOTA_EXCEEDED`, `UNAVAILABLE`, `CIRCUIT_OPEN` or `MOCK_IN_PRODUCTION`. Only an unreachable database makes the route answer 503; a Redis fault leaves it at 200, because jobs and the edge fall back.

Production writes to shared state (heartbeat, fleet switch, discount snapshot, maintenance mirror) are skipped off production (`mayWriteProductionState`). Tests use an in-memory mock (`lib/redis-mock.ts`), and the client refuses to load without its URL and token.

## Decisions

### Why limits live in Redis, one per surface

**Enforced by** `makeLimiter()` in `lib/rate-limit.ts` and the Upstash store in `lib/auth/rate-limit.ts`.

A limit that holds across a fleet of functions has to live in shared state.

| Considered                        | Why not                                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Better Auth's in-memory limiter   | Each warm function would count alone, so the limit would never be one number                                             |
| One global limiter for everything | Surfaces have different threats and keys; one shared bucket lets one busy office starve everyone behind the same address |
| Two limiters on the same path     | The same request could be refused by either, and an operator could not tell which one fired or why the counts disagree   |

**Look again when** the app moves to a long-lived process model, where an in-process counter would be coherent, or Redis availability becomes a liability worth trading the open posture against.

### Why limits fail open and locks fail closed

A limiter that refused on error would turn a Redis hiccup into a site outage. A lock is different: going ahead without it lets two writers race, while a refusal only asks the person to try again, and Postgres constraints still arbitrate host time.

**Example.** Redis stops answering. Hannah Anderson can still sign in and search. When Hannah presses pay on a session in the first minute, the slot lock cannot be taken, so checkout answers 503 and asks to try again; after that the edge refuses it first. No charge or booking is made.

### Why a managed Redis over HTTPS

Edge runtimes cannot open TCP connections, so both locks and limits use Upstash's HTTPS client. The cost is one HTTP round trip per command.

| Considered                     | Why not                                                        |
| ------------------------------ | -------------------------------------------------------------- |
| Redlock on a TCP client        | A quorum of Redis instances is ours to run, and no edge access |
| Redis Cloud or AWS ElastiCache | No HTTPS API for edge and serverless code                      |
| Vercel KV                      | It ties the store to one host                                  |

Upstash's queue and workflow products are not used: scheduled work runs on the ticker ([why no message broker](../jobs/05-outboxes-and-owed-work.md#why-no-message-broker)).

## Where in code

- `lib/redis.ts`: the clients, the circuit breaker, `acquireLock` and release.
- `lib/redis-edge.ts`, `lib/rate-limit.ts`, `lib/auth/rate-limit.ts`, `lib/auth/account-throttle.ts`, `lib/mobile/v1/limits.ts`: limits.
- `utils/appointmentlock.ts`: booking locks.
- `lib/maintenance-keys.ts`, `lib/maintenance.ts`, `lib/maintenance-edge.ts`, `lib/maintenance-cron.ts`: the mirror.
- `lib/meetings/stage-holders.ts`, `lib/meetings/stage-qa.ts`: room state.
- `app/api/health/route.ts`: the health report.

## Deprecated & Superseded Approaches

- **Better Auth's limiter switched off, with sliding windows for its paths.** It is on now, with its counters in Upstash.
- **Redlock on a TCP Redis client.** Upstash replaced it.
- **Locks in Redis for cron jobs.** A Postgres lease replaced them.
