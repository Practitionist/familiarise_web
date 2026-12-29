---
title: Capacity ladder
type: explanation
band: 50-operations
audience: engineers deciding whether, when and what to scale
status: live
last-reviewed: 2026-12-24
---

# Capacity ladder

What breaks first as the number of concurrent users grows, and what do we do before it does? None of the figures below has been load tested. They are estimates from configuration and from single-statement timings, and [the load test plan](10-load-test-plan.md) is how they will be checked.

The stack is Next.js on Netlify functions in Singapore, one Supabase Postgres in Mumbai behind the Supavisor pooler, Upstash Redis for rate limits and locks, and one Netlify ticker that runs the background jobs.

## 1. Why the database path goes first

| Fact                                                                                                | Where it comes from                                                                                           |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| One SQL statement costs about 95 ms of round trip through the app (62 to 64 ms with raw `pg`)       | Measured 31 October 2026, [deployment](../../deployment/README.md#database-connections-and-pooling)           |
| Each Netlify function instance holds exactly one database connection                                | `lib/db/pool-size.ts`, which refuses to start on any other `PG_POOL_MAX`                                      |
| The pooler admits 200 clients on Micro compute and 400 on Small                                     | [Supabase compute and disk](https://supabase.com/docs/guides/platform/compute-and-disk), read 31 October 2026 |
| A connection attempt gives up after 3 s and a query after 6 s                                       | `lib/prisma.ts`                                                                                               |
| A booking request works to a 22 s budget, under the roughly 26 s at which the edge answers 504      | `lib/api/request-budget.ts`                                                                                   |
| A checkout is the costliest request: Redis locks, a Serializable transaction and several row writes | [Checkout and pricing](../../finance/10-money-in/01-checkout-and-pricing.md)                                  |

A function instance runs its statements one after another on its one connection. A request that issues 30 statements therefore spends about 3 s waiting on the network, and holds its pooler client all that time. When every pooler client is busy, new requests wait and then fail.

The background jobs draw on the same pooler. The ticker calls up to 12 targets in a tick (`MAX_TARGETS_PER_TICK` in `lib/cron/schedule.ts`), and each is its own function instance with its own connection. Jobs that start together can use up connections with no users at all, which is why their offsets are spread ([dispatch](../../jobs/02-cron-and-reconciliation-reference.md)).

## 2. The ladder

| Sustained concurrent users | What is expected to give                                          | What to do before it                                                                                                                                                       |
| -------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before any real money      | The Free plan has no backups                                      | Move to Supabase Pro with Micro compute                                                                                                                                    |
| About 150                  | Pooler clients start to run short                                 | Move to Small compute                                                                                                                                                      |
| About 300 to 500           | The first user-facing ceiling: pooler clients and round-trip time | Move the code that talks to the database to Mumbai **(planned)**, see [the planned target design](../../jobs/06-background-job-runtime-options.md#7-target-design-planned) |
| About 10,000               | Netlify's limit on concurrent functions, then the pooler again    | Cache the heavy reads (ISR and edge), raise the Supabase compute tier and ask Netlify for a higher limit                                                                   |
| About 100,000              | The stack does not survive as composed, realtime vendors included | Persistent compute, a larger database with read replicas and a read path served from a CDN                                                                                 |

The owner's recorded choice for the Mumbai step is to launch on Netlify and then pick between Vercel in Mumbai and a Mumbai virtual machine after two tests.

At the 10,000 rung the arithmetic is this. The June 2026 [load report](../../architecture/concurrency-and-load-report.md) puts Netlify at 125 concurrent invocations for a site, a figure not re-read from Netlify since. A checkout that takes one to two seconds then caps the site at roughly 60 to 120 checkouts a second, and browsing shares the same budget.

Two numbers give early warning:

- How often `withSerializableRetry` (`lib/db/serializable-retry.ts`) gives up. It counts this on the Sentry metric `db.serializable_retry` with `exhausted: true`. A conflict that is retried and succeeds is expected under load; a give-up is a booking a buyer did not get.
- The pooler's client count in the Supabase dashboard.

Nothing for the 100,000 rung is built in advance. The move is a few weeks of work when the traffic justifies it, and building it now would cost months. The one cheap preparation is that every background job sits behind one registry (`lib/cron/cleanup-registry.ts`), so what runs the jobs can change without the jobs changing. Spend at each rung: value kept in Notion (Familiarise / Finance and Pricing / Vendors & Spend).

## 3. Queues

No rung adds a message broker. The reasons, and the triggers that would reopen the question, are in [why no message broker](../../jobs/05-outboxes-and-owed-work.md#why-no-message-broker). The queue that would come next is a Postgres `Job` table claimed with `FOR UPDATE SKIP LOCKED` **(planned)**.

## Where in code

- Pool size and connection budgets: `lib/db/pool-size.ts`, `lib/prisma.ts`.
- Request and lock budgets: `lib/api/request-budget.ts`, `utils/appointmentlock.ts`.
- Job dispatch: `netlify/functions/cron-tick.mts`, `lib/cron/schedule.ts`.

## Deprecated & Superseded Approaches

- GitHub Actions ran the job fleet. The Netlify ticker runs every job now.
- `connect_timeout` and `pool_timeout` on the connection string were once the planned fix. The budgets are set in `lib/prisma.ts`.
- QStash as the next step, and BullMQ as the default after leaving serverless, were both dropped.
