---
title: System events
type: reference
band: 50-operations
audience: engineers who record a platform-side failure or read one
status: live
last-reviewed: 2026-12-24
---

# System events

How do engineering events get recorded and read? `SystemEvent` is the engineering stream: raw messages, stack traces and internal ids, read by platform admins only. What an organisation may see goes to the [organisation audit log](05-organisation-audit-log.md) instead, and one failure often writes to both.

## 1. From an emitter to a reader

Look for which leg is the truth: the database row is written first, and the vendor copy is best effort.

```mermaid
flowchart LR
  accTitle: Recording and reading a system event
  accDescr: A route, job or webhook handler records an event. The row is written to Postgres. A short copy is sent to Better Stack when the flag is on. An admin reads rows through the system events API, and some code reads rows back as state.
  E["Route, job or<br/>webhook handler"] --> R["recordSystemEvent<br/>recordSystemError"]
  R --> D[("SystemEvent")]
  R -.->|flag on| B["Better Stack<br/>Telemetry"]
  R -.->|errors| S["Sentry"]
  D --> A["GET /api/admin/<br/>system-events"]
  D --> C["Code that reads<br/>a row as state"]
  D --> P["prune-system-events<br/>400 days"]
```

## 2. Recording one

The helpers are in `lib/enterprise/system-events.ts`.

| Helper                                         | Use it for                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `recordSystemEvent`                            | A finding. Severity is `INFO` unless you set it                                                  |
| `recordSystemError`                            | A caught error: severity `ERROR`, the message and stack in `context`, and Sentry                 |
| `recordSystemEventSafe`, `…ErrorSafe`          | A call you do not await                                                                          |
| `recordSystemEventsTx`, `insertSystemEventsTx` | Several rows in your transaction. The second sends no vendor copy: you send it, after the commit |

- **Outside a transaction a failed insert is swallowed**, so losing this table cannot stop a worker. `strict: true` makes it throw, for a row that is the only record of who opened something.
- **Inside a transaction pass `db: tx`.** A failed insert then throws, because the transaction is already aborted. A global-client write would wait for a second connection, which a pool of one never gives.
- **In a sweep, pass `skipSentry: true`** and report once per run.

| Field            | Meaning                                                                                        |
| ---------------- | ---------------------------------------------------------------------------------------------- |
| `organizationId` | Empty for a platform-wide event. The row outlives a deleted organisation (`onDelete: SetNull`) |
| `category`       | A free string naming the subsystem                                                             |
| `severity`       | `INFO`, `WARN` or `ERROR`                                                                      |
| `message`        | Engineering text. Never shown to an organisation                                               |
| `context`        | JSON. `jobRunId` is added when the event is raised inside a job run                            |
| `correlationId`  | The caller's own key, such as an export job id, to gather one story with one query             |

**Example.** Samantha Anderson's export fails. The job writes "Data export bundle could not be generated" to Wipro's audit log, and a `DATA_EXPORT` row with the raw error, both carrying the job id. An admin filters `correlationId` by that id.

**Categories** are not a fixed list, so do not copy one into a document. Common ones are `PAYMENT`, `PAYOUT`, `INVOICE`, `BOOKING`, `LEDGER`, `OVERAGE`, `WEBHOOK`, `SSO`, `COMPLIANCE` and `DATA_EXPORT`. To see what is really written, ask the database:

```sql
SELECT category, severity, count(*) FROM "SystemEvent" GROUP BY 1, 2 ORDER BY 1, 2;
```

## 3. Some rows are state

This table is not only a log. Booking, payment and class code reads rows back: a wallet freeze is the latest event under its key, and other rows are once-only guards or open items for a person. Code also updates and deletes some rows.

- **Never rename a category or a `correlationId` prefix** without finding its readers.
- **Pruning respects this.** `prune-system-events` deletes rows older than 400 days, but keeps the newest row for each state-bearing key, every unanswered refund left to a person, and every failure report Sentry has not accepted (`lib/observability/system-event-retention.ts`).

## 4. The Better Stack copy

Each recorded event is also sent to Better Stack Telemetry when `ENABLE_BETTERSTACK_TELEMETRY` is `true` and `BETTERSTACK_SOURCE_TOKEN` and `BETTERSTACK_INGEST_URL` are set ([required secrets](07-required-secrets.md)). Without them the row is still written and nothing is sent.

- **Only fixed fields leave:** level, message (scrubbed, at most 500 characters), category, organisation, correlation, job run and entity ids. The `context` stays in Postgres.
- **An event written with `db: tx` is sent after that transaction commits,** and so is its Sentry report. A rolled-back or retried attempt sends nothing, so a payout reversal that runs twice after a serialization conflict shows once. `lib/prisma.ts` gives each `$transaction` a queue (`lib/db/after-commit.ts`), so a call site does nothing more than pass `tx`. If the answer to the commit is lost, nothing is sent, and the row, if it is there, stays the record.
- **It is not awaited** and gives up after 2 seconds, so a vendor outage never slows a webhook.
- **Who is paged by which level is set in Better Stack,** not in code. The code only maps the severity to a level.

The layers, quotas and alerts are in the [observability design](../../observability/00-system-design.md). `lib/betterstack.ts` is a different thing: the uptime API used for maintenance windows.

## 5. Reading events

`GET /api/admin/system-events` needs `systemJobs.manage`, which only `ADMIN` holds. Filter with `severity`, `category`, `organizationId`, `correlationId` and `since` (ISO 8601); `limit` is 100 by default and 500 at most. It returns the newest first and has no cursor, so narrow with the filters. No organisation route reads this table.

## Where in code

- Writers: `lib/enterprise/system-events.ts`.
- Vendor copy: `lib/observability/betterstack-telemetry.ts`.
- Reader: `app/api/admin/system-events/route.ts`.
- Retention: `lib/observability/system-event-retention.ts`.
- Model: `SystemEvent` in `prisma/schema.prisma`.
- Tests: `__tests__/db/system-event-in-transaction.db.test.ts`, `__tests__/enterprise/system-event-write-failure.test.ts`.

## Deprecated & Superseded Approaches

- A single log once showed raw engineering errors to organisation owners ([why there are two](05-organisation-audit-log.md#why-engineering-detail-is-kept-out-of-this-log)).
- The categories `HRIS_SYNC` and `CRON` were named for workers that were never built.
