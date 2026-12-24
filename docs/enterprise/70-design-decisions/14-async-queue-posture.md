---
title: Async and queue posture — no broker for launch, QStash as the named next step
band: 70-design-decisions
audience: sde3
status: superseded
last-reviewed: 2026-12-08
---

# ADR 14 — Async work stays queue-less for launch (queue escalation superseded)

## Decision, as originally taken

On 11 June 2026 the platform launched with no message queue. Kafka, BullMQ and SQS were rejected because each needs a long-lived consumer process and a Netlify function cannot host one. Scheduled work ran as GitHub Actions crons (ADR 05), post-response work ran inside `after()`, crash recovery came from idempotent sweeper re-drives over durable rows, and Upstash QStash was named the pre-approved escalation when either of two triggers fired: a notification fan-out too large for the synchronous budget, or a webhook-processing SLO breach.

## What replaced it

- **No broker stays the rule.** The reasoning was rechecked on 8 December 2026 and is kept in [the no-broker decision](../../jobs/05-outboxes-and-owed-work.md#why-no-message-broker), together with the triggers that would reopen it.
- **QStash is not the escalation.** The owner decided against it on 31 October 2026: it calls back into our own Singapore functions, so it leaves the per-statement cost unchanged, it would be a second scheduler, and it would put money state with a vendor ([ticker scale path and queue](../../decisions/2026-10-31-ticker-scale-path-and-queue.md)). The raw measurements are in [the job-runtime experiments](../../jobs/experiments/2026-10-31-job-runtime/README.md).
- **The phase 2 queue is a Postgres table.** If timed sweeps ever give way to enqueue-on-change, the decided queue is a hand-written Prisma `Job` table claimed with `SELECT … FOR UPDATE SKIP LOCKED` (decision 4 of the 31 October record). The first live case is the owed-refund backoff ([ADR 37](37-owed-refund-backoff-and-the-job-queue.md)).
- **Background work is the ticker plus outboxes.** Every registered job runs on the five-minute Netlify ticker with a Postgres lease, and side effects are staged in outbox rows inside the business transaction ([ADR 27](27-state-as-outbox-and-scheduled-ticker.md)).

## Delete if found

A "pre-approved QStash" or "QStash migration is authorised" claim, a GitHub Actions cron described as the way scheduled work runs, and a queue adoption that cites this ADR instead of the no-broker record's triggers.
