---
title: Dates and times
type: reference
audience: engineers storing, comparing or showing a moment or a calendar day
status: live
last-reviewed: 2026-12-29
---

# Dates and times

How is a moment or a day stored, compared and shown, so that it is right in every time zone? The names of time columns are in [columns, ids and names](04-columns-ids-and-names.md#5-names), and changing a column is in [writing a schema change](01-migrations-guide.md).

## 1. A moment or a day

A moment is `timestamptz(3)`. A calendar day is `date`, and there are nine: `User.dateOfBirth`, `WorkExperience.startDate` and `endDate`, `Certification.issueDate` and `expiryDate`, `PurchaseOrder.poDate` and `validUntil`, `TDSRecord.form26QFilingDate` and `OrganizationInvoiceReceipt.receivedOn`.

Look for the one case that sounds like a day and is stored as a moment.

```mermaid
flowchart TD
  accTitle: Choosing the column for a time
  accDescr: A point in time is timestamptz(3). A day written on a document or given by a person is a date. The first or last day of a contract is a moment, at midnight in India, because checkout compares it with the present moment.
  A{"What is the value?"} -->|"something happened<br/>or falls due"| B["timestamptz(3)"]
  A -->|"a day on a document<br/>or a birthday"| C["date"]
  A -->|"the first or last day<br/>of a contract"| D["timestamptz(3),<br/>00:00 IST of that day"]
```

## 2. The rule for each task

| Task                                | Rule                                                                                                                                                                                                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Compare moments in raw SQL          | `epochOf(col)` with `epochParam(at)` (`lib/db/sql-instants.ts`). A bound `Date` loses its offset, and `col AT TIME ZONE 'UTC'` yields a plain time                                                                                                                                         |
| Group by day in raw SQL             | `istDayOf(col)`, right for any column type and any session zone                                                                                                                                                                                                                            |
| Store a day                         | UTC midnight of that day. A body goes through `CalendarDaySchema` (`schemas/calendar-day.ts`), which refuses 30 February; seeds use `calendarDay()`                                                                                                                                        |
| Store the day of a moment           | `istCalendarDay(at)` (`lib/compliance/ist-period.ts`). A `date` column given the moment keeps the UTC day, so 02:00 IST on 8 December becomes 7 December                                                                                                                                   |
| Show a day                          | `utils/calendar-day.ts`, which reads it in UTC; read in their own zone, a viewer west of UTC sees the day before                                                                                                                                                                           |
| Decide whether a day has passed     | `isPastCalendarDay()` or `istCalendarDay(now)`, never `now`. A last day counts until its end in India                                                                                                                                                                                      |
| "Today" for a person or a form      | `istDateKey()`. Someone turns 18 at 00:00 IST on their birthday (`ageInYears()`)                                                                                                                                                                                                           |
| A month in a report                 | `istMonthKey()`, `istMonthStart()`: months begin at 00:00 IST                                                                                                                                                                                                                              |
| Weeks in a plan                     | The plan's `schedulingTimezone`, IST by default (`countWeeks`)                                                                                                                                                                                                                             |
| The first or last day of a contract | A moment, 00:00 IST of that day (`istDayStartOfKey()`), read back in `Asia/Kolkata`. Checkout compares it with now, so UTC midnight would leave a contract that starts today without cover until 05:30 IST ([contracts](../enterprise/30-programs-and-lifecycle/07-contract-lifecycle.md)) |
| Page through a list                 | `(timestamp, id)` compared directly, because the column holds no more than a `Date` does                                                                                                                                                                                                   |

**Example.** Wipro's purchase order is valid until 31 December 2026 (`2026-12-31`). At 17:30 IST that day `istCalendarDay(now)` is 31 December, so the order still pays for bookings. At 01:30 IST on 1 January, still 31 December in UTC, it is 1 January and the order has lapsed.

## 3. Every session is in UTC

The driver (`@prisma/adapter-pg`) reads and writes a time without its offset. In a session set to `Asia/Kolkata`, a webinar at 10:00 UTC is read as 15:30 UTC, and a time we write is stored 5 hours 30 minutes early. Three things prevent that:

1. **The database setting.** The database owner runs `ALTER DATABASE postgres SET timezone TO 'UTC'` once per project, before any traffic. It is not a folder, because it needs the owner's rights.
2. **The start-up option.** `utcPoolConfig()` (`lib/db/utc-session.ts`) asks for UTC on each connection. A direct connection honours it; the transaction pooler drops it, so production relies on the setting. It takes only known fields from `DATABASE_URL`, and throws when the URL names another zone or a field holds a NUL byte.
3. **The check.** `npm run db:check` fails unless the session and the database setting are UTC and the connecting role sets no other zone, and names the fix.

Never run `SET TIME ZONE` in code: through the pooler it stays on the shared connection, and the next client gets it.

**The setting reaches new connections only.** The pooler keeps old ones open and hands them on, so restarting the application changes nothing: restart the pooler, or the project, in the Supabase dashboard. A passing check reads one connection, so confirm that no older one is left:

```sql
-- 1. on a new connection, once the ALTER DATABASE has returned
SELECT now();
-- 2. with that time as the cutoff: 0 means every connection has the setting
SELECT count(*) FROM pg_stat_activity
WHERE datname = current_database() AND backend_type = 'client backend'
  AND backend_start < '<cutoff>';
```

Take the cutoff after the statement has committed: a connection opened while it ran lacks the setting. Run the count as a superuser, a member of `pg_read_all_stats`, or the role those connections use. Any other role, even the owner of the database, cannot see their start times and always reads 0.

## 4. Changing the type of a time column

First find the objects that name it. Postgres refuses while the `demand` view reads `createdAt`, `notifiedAt` or `bookedAt` of `AppointmentWaitlist` or `WindowBackupInterest`, or while the trigger `booking_status_history_immutable` lists `BookingStatusHistory.createdAt`. It is a contract, in this order and in one transaction with a `lock_timeout`:

1. Drop the view and the trigger, if the column is one they name.
2. Convert with `USING`: `col AT TIME ZONE 'UTC'` from a plain timestamp to `timestamptz(3)`, and `col::date` from a plain timestamp to a day. Without `USING`, a session that is not in UTC moves every value: 5 hours 30 minutes early in `Asia/Kolkata`.
3. Recreate the trigger and the view exactly as the history last defined them, with the view's `REVOKE` and `security_invoker`.

Constraints, indexes and defaults on the column are rebuilt by Postgres itself. The table is rewritten under an exclusive lock, so nobody reads or writes it meanwhile. Compare a schema with a database, not with another schema: only the first shows a change from `@db.Timestamptz` to `@db.Timestamptz(3)`.

## 5. Decision

### Why timestamptz(3) and date

**Decided** 8 December 2026 by the owner. **Enforced by** `__tests__/schema/datetime-columns.test.ts`.

A JavaScript `Date` holds milliseconds. The default, six digits, stores microseconds that a page cursor cannot carry, so a page could skip a row. A plain `timestamp` has no zone, and compares wrongly with `now()` unless the session is UTC. A day kept as a moment moves in another zone. Postgres rounds its own `now()` to the millisecond when it stores it.

## Where in code

- `lib/db/sql-instants.ts`, `lib/db/utc-session.ts`, `lib/compliance/ist-period.ts`, `utils/calendar-day.ts`, `schemas/calendar-day.ts`.
- `scripts/db/session-time-zone.ts`, `scripts/ci/check-db-sidecars.ts`.
- Tests: `__tests__/schema/datetime-columns.test.ts`, `__tests__/db/session-time-zone.db.test.ts`, `__tests__/db/keyset-shared-millisecond.db.test.ts`.

## Deprecated & Superseded Approaches

- **Plain `timestamp(3)`, `@db.Timestamptz` without `(3)`,** and a cursor that asked SQL to compare microseconds.
- **`(col AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata'`.** On a `timestamptz` it is 11 hours early; use `istDayOf`.
- **A filing date as 00:00 IST, and `validUntil >= now`.**
