---
title: Retention and alerting jobs
type: reference
band: maintenance
audience: engineers who change what a job deletes, keeps or warns about
status: live
last-reviewed: 2026-12-24
---

# Retention and alerting jobs

Eight jobs delete old rows, end lapsed records or warn about a legal deadline. This page says what each one touches and within which bounds. How long each kind of row is kept, and the legal reason, is in one place: the [retention windows](../compliance/02-dpdp-and-privacy.md#retention-windows). All eight run on the ticker ([dispatch](02-cron-and-reconciliation-reference.md)) and from the admin Run button, through one implementation each.

## The bounds that hold for every job

| Rule                                                              | Enforced by                                                  |
| ----------------------------------------------------------------- | ------------------------------------------------------------ |
| One run takes a bounded slice, and `hasMore` says more is waiting | A row limit in the job itself, so a hand call is bounded too |
| No new database work starts after 16 seconds                      | A start budget passed from the request                       |
| A delete repeats the age and state conditions, not just the ids   | The `WHERE` of each delete                                   |
| Two copies of one job do not run together                         | A Postgres lease (`withCronLock`)                            |

For most of these jobs the default slice is 100 rows and the most is 500. The breach job counts recipients, 5 by default and at most 50. Webhook deletes run in batches of 2,000 until the time is spent, and expired sessions and the access log drain in pages until a page comes back short. The 16 seconds is not a cancellation: a statement already running may still finish, and a row bound does not bound the database's scan. `hasMore` means a backlog remains, and a successful run does not mean the backlog is drained.

A lease with `failMode` `closed` skips the job when the lock table cannot be read; `open` runs it unlocked.

| Job (`/api/cleanup/<key>`)    | When it runs                     | Slice on the ticker | Lease  |
| ----------------------------- | -------------------------------- | ------------------- | ------ |
| `prune-system-job-executions` | Every 30 min, 01:30 to 05:00 IST | 500                 | closed |
| `prune-system-events`         | Hourly, 01:30 to 05:00 IST       | 500                 | closed |
| `prune-audit-logs`            | Daily, 08:40 IST                 | 500                 | open   |
| `archive-webhook-events`      | Weekly, Sunday 05:50 IST         | Batches of 2,000    | open   |
| `expire-onboarding-drafts`    | Weekly, Sunday 06:05 IST         | 100                 | open   |
| `auth-tokens`                 | Daily, 08:30 IST                 | 100 for each arm    | open   |
| `consent-retention-sweeper`   | Weekly, Sunday 05:55 IST         | 500                 | closed |
| `databreach-deadline-alerts`  | Hourly, when there is work       | 50 recipients       | closed |

A new retention prune adds no ticker target: an audit table becomes a page of `prune-audit-logs`, and a telemetry or secondary table a page of `prune-system-job-executions`.

The exact schedule is `lib/cron/schedule.ts`, and the [generated inventory](01-cron-jobs-reference.md) prints it in UTC.

## Job history and messaging (`prune-system-job-executions`)

One run does these in order.

1. **Closes stranded runs.** A `RUNNING` row whose `startedAt` is over 6 hours old is marked `FAILED` with "stranded (no heartbeat)". A live lease renews `startedAt`, so the row's process stopped renewing. Marking it does not stop a process or its vendor calls, so never shorten the six hours to a request timeout or use it to justify two schedulers.
2. **Deletes settled admin run requests.** Open ones (`REQUESTED`, `CLAIMED`) are never candidates.
3. **Scrubs sent mail.** A `SENT` email row loses its HTML, text and stored headers, which can name the person; a sent batch loses its payload. The age is `sentAt`, or `updatedAt` for a row without one. The update touches neither time, so a scrub does not postpone the delete. The tags stay.
4. **Deletes messaging history:** sent and dead-letter email, batch and bell rows, and `EmailEvent` rows. `PENDING` and `RETRY` rows are never candidates.
5. **Deletes other expired rows:** finished organisation data exports, anonymous cookie choices, newsletter sign-ups never confirmed, call presence, and sent Stream revocations that have no erasure request.
6. **Deletes run history,** no-op runs first and then other finished runs.

Each phase commits on its own and takes at most the slice. A crash leaves the rest to the next run. A sent or dead email whose campaign recipient has not yet copied its outcome is kept until it has.

A **no-op run** is `COMPLETED` with no items, no errors, no log, no checkpoint, no idle skips and no target list (the first tick of each release stores one, and it dates new jobs), started by the ticker rather than an admin, and not the newest completed run of its job. Run history is deleted 1,000 rows at a time until a batch comes back short or the budget ends, so one evening removes tens of thousands of rows against about 3,400 new ones a day. The second tier starts only once the first is empty.

The health probe's evidence lives in these rows. Its longest freshness budget, for the quarterly TDS draft at about 92 days, must stay inside the 180-day run retention, and the 14-day tier must keep each job's newest completed run. An expired dead letter is not kept for replay for ever.

Replaying a dead letter and deleting it can race. Look for why the replay is safe either way.

```mermaid
sequenceDiagram
  accTitle: A replay racing a retention delete
  accDescr: Retention reads the ids of old dead letters. An operator replays one of them. The delete repeats the dead letter condition, so a replayed row survives. If the delete ran first, the replay finds no row and is refused.
  participant R as Retention
  participant D as Postgres
  participant O as Operator
  R->>D: read old DEAD_LETTER ids
  O->>D: replay one, CAS to PENDING
  R->>D: delete ids still DEAD_LETTER and old
  D-->>R: replayed row not matched, kept
  opt the delete commits first
    O->>D: replay a deleted row
    D-->>O: refused, nothing queued
  end
```

## Audit and event pruning

`prune-audit-logs` deletes, one bounded page for each kind:

- **Organisation audit rows** past their category's window. The delete and a summary row for that organisation commit together.
- **Back-office action rows,** by their surface: money surfaces keep the money window, and a surface that is not a known key keeps it too. The newest maintenance transition is always kept, because the next transition must follow it. Proposals go first, and an action that a kept proposal executed stays.
- **Booking history,** only for bookings whose every part has ended.
- **Ledger reconciliation reports.**

It takes one slice of each kind a day, so a backlog of expired rows drains at 500 a day. Each organisation's transaction is capped at 8 seconds.

It also clears, and never deletes, the request signals on old referrals and the payer hashes on old payments: those rows are money and referral records.

`prune-system-events` deletes system events over 400 days old, oldest first, with three exceptions. It keeps the newest event of each key whose readers look at any age, such as a wallet freeze or a double-booking finding. It keeps a refund left to a person that nobody has answered, and a row-failure report that Sentry has not accepted.

`SystemEvent` has no index that starts with `createdAt`, which this prune orders by, so review one before traffic grows.

`archive-webhook-events` deletes finished outbound webhook rows first and then inbound events that were processed or failed. An inbound event with no error is still the sweeper's.

## Drafts, tokens and consent

`expire-onboarding-drafts` deletes a draft that nobody has touched for 90 days. The delete repeats the condition, so an autosave after the selection keeps the draft.

`auth-tokens` removes expired verification tokens, sessions, session access-log rows and idempotency records, and expires lapsed invitations. A session is deleted and stamped `EXPIRED` into the CERT-In access log in one transaction, so a failed stamp keeps the session. A session refreshed after the read is not deleted. Until the access-log table exists, expired sessions are kept as the trail. Each expired invitation writes its own audit row.

`consent-retention-sweeper` **counts only.** It samples consent records past `auditRetainedUntil`. It deletes them only when the request carries `?delete=1`; neither the ticker nor the Run button sends it. Keep it off until the hash-only consent-proof archive exists (planned), because deleting the only proof of consent is unsafe.

**Example.** A draft that Priya last saved on Monday 5 October 2026 at 05:00 IST passes 90 days on Sunday 3 January 2027, and that morning's 06:05 IST run deletes it. An autosave that lands between the job's read and its delete makes the delete match nothing.

## Data breach deadline alerts

An unreported breach has a 72-hour reporting deadline. `databreach-deadline-alerts` warns from 12 hours before it, that is once a breach was detected 60 hours ago, and keeps warning after it until `reportedAt` is set.

- One digest is built for each clock hour. Every admin, and the compliance officer's address, gets an email, and a recipient with an account also gets a bell.
- Each recipient's bell and email are staged in one transaction and delivered by the [outbox drainers](05-outboxes-and-owed-work.md). One failure does not stop the others, and the run sends one Sentry message for them.
- A run takes a slice of recipients. An unfinished digest is marked on its email rows and the next run finishes it before a new hour's starts. When everyone has theirs, the run posts to the ops chat. That means the messages are staged, not delivered.
- A failed email stage rolls back the bell and leaves the recipient to be tried again. A digest that keeps failing stays open across later hours, so repair the fault rather than waiting. The count in the subject is a sample of at most 50.

**Example.** A breach is detected on Monday 11 January 2027 at 09:00 IST. Its deadline is Thursday 14 January at 09:00 IST. Sixty hours have passed at 21:00 on Wednesday, so the first digest goes out at the 21:45 IST run. If nobody records the report, the digests from Thursday's 09:45 run say it is overdue.

## When a run fails

A failed statement propagates to the run row and the HTTP answer, and is reported once for the run, never for each row. Whatever was not reached stays eligible and the next run takes it. A row that always fails at the head of a page can hold back the work behind it until someone repairs it. A healthy run is not proof that the oldest eligible row is young: check that with the run row's counts and `hasMore`.

## Where in code

- `scripts/cleanup/prune-system-job-executions.ts`, `prune-audit-logs.ts`, `archive-webhook-events.ts`, `expire-onboarding-drafts.ts`
- `lib/observability/system-event-retention.ts`, `lib/auth/cleanup-auth-tokens.ts`
- `lib/compliance/consent-retention.ts`, `signal-retention.ts`, `databreach-deadline-alerts.ts`
- `lib/cron/cleanup-registry.ts`, `lib/cron/run-deadline.ts`
- `__tests__/db/messaging-retention.db.test.ts` (a real delete racing a replay; it runs only against a disposable local database)

## Deprecated & Superseded Approaches

- **Bounded SQL batches repeated until nothing was left,** so one request could drain any backlog. Each call now takes one slice, except run history and webhooks, which stop at the time budget.
- **Deleting selected ids without repeating eligibility,** which let a replay race a delete.
- **Command-line entry points and GitHub Actions schedules** for the consent and breach workers. Both are ticker targets.
- **The breach job sending every email inline** and swallowing failures. It stages them now.
- **Counting the whole expired consent population** before deleting many batches. The counts are samples.
