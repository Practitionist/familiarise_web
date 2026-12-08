# ADR: Live bugs from the schema design audit are fixed in code now; their schema halves wait for the cutover

- **Status**: Accepted. The owner accepted every recommendation of the schema design audit on 8 December 2026 (issue #2077). This record covers the code-only fixes.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: issue #3265 (the infrastructure tracker); issue #3292 (the unparsed plan POST handlers); issue #3293 (the fleet-switch "before" value); `docs/prisma/02-schema-freeze-and-migration-cutover.md` (where the schema items land); `docs/decisions/2026-12-07-readiness-redis-fallback-fleet-switch.md`

## Context

The schema design audit found four places where today's code writes or reads a column wrongly, independent of the schema changes it also recommends, and two follow-up issues from the infrastructure work were small enough to fix beside them. None of them needs a schema change, so they ship before the cutover baseline instead of waiting for it.

## Decisions

| Area                                      | Before                                                                                                                                 | After                                                                                                                          | Enforced by                                                    |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| `Payment.paymentMethod` casing            | The approval pay link wrote `"card"`; every other writer wrote upper case                                                              | Every writer stores upper case; the approval pay link writes `CARD`, and the seeds write the values the capture webhook stores | `__tests__/payments/approval-payment-appointment-link.test.ts` |
| Wallet top-up lookup on capture           | `notes contains "razorpay_order=<id>"`                                                                                                 | Unchanged in this change (see below)                                                                                           | Cutover item C3 / I1                                           |
| `OrganizationInvoiceReceipt.receivedOn`   | A gateway capture wrote the capture instant into a `DATE` column, which kept its UTC day                                               | The capture writes its IST day as UTC midnight                                                                                 | `__tests__/payments/org-invoice-w4b.test.ts`                   |
| Run metrics daily bucket                  | `("startedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata'`: right on today's plain column, 11 hours early once it is `timestamptz` | `istDayOf` reads the IST day through the epoch, the same on either column type and any session zone                            | `__tests__/db/backoffice/job-run-metrics-ist-day.db.test.ts`   |
| `POST /api/plans/classes` and `/webinars` | Read an untyped body; nothing called them                                                                                              | Deleted; both paths keep `GET`                                                                                                 | `__tests__/plans/plan-list-routes-read-only.test.ts`           |
| Fleet-switch audit `before`               | Read before the write, so two overlapping changes recorded the same `before`                                                           | The write uses `SET … GET`, and a `SUCCEEDED` settle records the value that write replaced                                     | `__tests__/maintenance/fleet-switch-route.test.ts`             |

### 1. The payment method is upper case everywhere

The approval mint was the only writer of a lower-case method. No reader in the application compares the method with `"CARD"` today, because the payer's rail is read from the payment legs, so the visible effect was small: a raw `"card"` in reports and in the dispute page's method field. It matters at the cutover, where `paymentMethod` becomes an instrument enum and a lower-case row would not cast. The test fixtures under `__tests__/db/` that still build rows with `"card"` are inputs, not writers, and move with the enum.

### 2. The wallet top-up lookup waits for its column

The capture webhook finds a top-up by searching `notes` for `razorpay_order=<id>`. No indexed column holds the gateway order id: `WalletTopUp.providerOrderId` holds our own idempotency key (`we_…`), and `providerPaymentId` holds the gateway payment id, set on confirm. The audit's fix adds `gatewayOrderId String? @unique` (item C3), which is a schema change, so the lookup stays until the cutover. Reading the top-up through the order's `notes.walletEntryOrderId` would be indexed, but `resolveCaptureRail` deliberately never lets the gateway's notes choose a row.

### 3. A `DATE` column is written with the IST day

Postgres keeps only the UTC day of an instant written into a `DATE` column. A capture at 02:00 IST on 8 December (20:30 UTC on the 7th) was therefore received on 7 December. `applyOrgInvoiceCapture` now writes `new Date(istDateKey(paidAt))`, which is UTC midnight of the IST day, and Prisma stores that day exactly. The bank-transfer receipt stores the day the operator typed, which was already right, but its "not in the future" check compared that day's UTC midnight with the current instant, so between 00:00 and 05:30 IST it refused today's date. The owner decided on 8 December to compare the typed day with today's IST date instead (`receivedOnSchema` in `schemas/backoffice/invoice-receipt.ts`, pinned by `__tests__/backoffice/invoice-receipt-received-on.test.ts`). Which instant a gateway receipt's day comes from, capture or processing, is a separate follow-up issue.

### 4. A day bucket must not depend on the column's type

The timestamp audit found that the Run metrics query would turn 11 hours early when `SystemJobExecution.startedAt` becomes `timestamptz`. Its suggested replacement, `"startedAt" AT TIME ZONE 'Asia/Kolkata'`, is wrong on today's plain column, so it could not ship before the cutover. `istDayOf` takes the epoch of the column (for a plain timestamp, the epoch of its UTC wall time, which is how this repository stores it), turns it into an instant with `to_timestamp`, and formats that instant's Asia/Kolkata wall time. Both column types give the same day, and the session zone never enters. `lib/cron/pending-ages.ts`, which the same audit names, is left for the cutover itself: its comparison is correct on today's plain columns.

### 5. Dead write handlers are deleted

The planner creates classes and webinars through `/api/bookings/{classes,webinars}/crud-with-plan`, which parse their body with Zod. The web app calls `/api/plans/classes` and `/api/plans/webinars` only with `GET` (and `PATCH` on a plan id). The mobile app does not call either `POST`: its client has no such endpoint, and its own Dart backend serves `/api/plans/*` from the database directly. Both handlers are deleted rather than given a schema, as AGENTS.md section 1.2 asks.

### 6. The fleet switch records what it replaced

Of the three options in issue #3293, `SET … GET` was chosen. Upstash returns the previous value atomically with the write, so each `SUCCEEDED` row's `before` is the value that write replaced, and two overlapping changes chain correctly. The write goes through `redisSingleAttempt`, a client built with `retry: { retries: 0 }`, which sends each command once (the pinned `@upstash/redis` 1.39.0 treats `retry: false` as one retry, so it would still resend): the shared client resends a command whose reply was lost, and a resent `SET … GET` would answer with the value the first attempt wrote. A lost reply therefore settles the row `FAILED`, and the operator reads the key back, as before. A compare-and-set that refuses the second change was not chosen: the audit only has to be true, and two operators changing the switch at once is rare.

## Consequences

- A request that still sends `POST /api/plans/classes` or `/api/plans/webinars` gets 405.
- The Run metrics query needs no change at the `timestamptz` cutover.
- The wallet top-up capture still scans `notes` until `gatewayOrderId` exists.

## Deprecated & Superseded Approaches

- **Reading the fleet switch's `before` separately from the write.** Replaced by `SET … GET`.
- **The class and webinar plan `POST` handlers.** Replaced long ago by the crud-with-plan routes; now deleted.
