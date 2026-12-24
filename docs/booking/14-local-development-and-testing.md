---
title: Running and testing booking code
type: how-to
audience: engineers changing booking code
status: live
last-reviewed: 2026-12-24
---

# Running and testing booking code

How do I run and test booking code locally?

## 1. Set up

1. Use the Node version in `.nvmrc` (22) and run `npm ci`. Work in a worktree made with `scripts/dev/worktree.sh add <branch>`.
2. Copy `.env.sample` to `.env`. Booking needs the database URLs, `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (every lock needs them outside tests), the Better Auth secret and, for a real payment, Razorpay test keys.
3. Know which database you point at. The shared `familiarise-dev` project holds data other people use ([environment split](../start-here/10-environment-split.md)).
4. For a schema change, use a database on your own machine. `npm run db:migrate:dev` refuses any other URL. The constraints and triggers booking relies on live in `prisma/migrations/`, so only a database built from them guards against double booking.
5. `npx prisma generate` after editing the schema. The dev server, builds and seed commands (`npm run db:seed`) are the owner's to run.

## 2. Pay without a gateway

`POST /api/checkout` accepts `isMockPayment: true` and honours it only when `NODE_ENV` is `development`, so a preview or production build ignores it. A mock payment makes no gateway call and writes the payment row `SUCCEEDED` in the booking's own transaction, so no webhook is needed. A preview run therefore tests locks and capacity but not confirmation.

## 3. Tests

| What you changed                                                | Run                                                                   |
| --------------------------------------------------------------- | --------------------------------------------------------------------- |
| A calculation or rule                                           | `npx vitest run __tests__/booking-algorithm/<file>.test.ts`           |
| A stored row, a status move, a constraint or two writes at once | a database test under `__tests__/db/`, on a real Postgres             |
| The whole database tier on a disposable container               | `scripts/dev/db-tier-local.sh <log-file> [files]`                     |
| Types and lint                                                  | `scripts/dev/heavy.sh --mem <MB> -- npx tsc --noEmit`, `npm run lint` |

A seeded or test expert must be `VERIFIED` to take a booking.

A mocked Prisma accepts any query, so it cannot show that a constraint refuses a row or that two writers race: write a database test ([Vitest](../testing/vitest.md)). The rules and their test files are in [the checklist](./15-checklist.md) and [rules after the sale](25-rules-after-the-sale.md). Browser journeys are CI's ([Playwright](../testing/playwright.md)).

## 4. Call a sweep by hand

Each job is a route under `/api/cleanup/<job>` guarded by the cron secret, and `lib/cron/schedule.ts` names the targets.

```bash
curl -X POST http://localhost:3000/api/cleanup/tentative-occurrences \
  -H "Authorization: Bearer $CRON_SECRET"
```

A 409 means another run holds the lease, and a 503 that maintenance is on or the lease could not be taken. What each sweep changes is on [booking sweeps](./13-cron-jobs-and-background-tasks.md).

## 5. Smoke checks after a booking change

On a local server with mock payments:

1. Publish Monday 22:00 to Tuesday 02:00 and book Tuesday 01:00. The grid and checkout agree.
2. Save a window ending at midnight: it stores `endTimeUtc` 0 on the next day, and 23:30 to 00:00 is bookable.
3. Try to publish a second window that overlaps the first: it is refused.
4. Allocate the same expert twice at once: one request answers 409.
5. Let an approved request's pay link expire: the time it held no longer blocks anyone.
6. Approve an already cancelled request: 409, not a silent success.
7. `POST /api/scheduling/availability/weekly/zone` signed out answers 401.

To see which rows hold a time, or why a booking is stuck, use [troubleshooting](./05-troubleshooting-and-changelog.md). Lock keys start `slot-booking:`, `auto-allocate:`, `learner-booking:` and `event-checkout:` ([locking](./12-concurrency-and-locking.md)).

## Where in code

- `scripts/dev/`, `vitest.config.mts`, `vitest.db.config.mts`, `app/api/checkout/route.ts`, `lib/payments/index.ts`

## Deprecated & Superseded Approaches

- Jest, Stripe and NextAuth variables, and Node 18.
- Building a database with a schema push instead of the migrations.
- Sweeps named `stale-pending-consultations`, `invalid-appointments` and `approval-payments`.
