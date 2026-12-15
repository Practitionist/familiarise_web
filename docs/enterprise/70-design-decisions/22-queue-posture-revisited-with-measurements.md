---
title: Queue posture, revisited with measurements
band: 70-design-decisions
audience: sde3
status: superseded
last-reviewed: 2026-12-08
---

# ADR 22 — Queue posture, revisited with measurements (QStash authorisation superseded)

## Decision, as originally taken

On 28 July 2026 a measurement of the money fleet's GitHub Actions schedules found that sub-hourly schedules were delivered roughly once every 100 minutes (an every-minute workflow fired about every 102 minutes), while every job finished in about a minute and nothing overlapped. The defect was missed ticks, not contention. The ADR therefore kept the ADR 14 posture, authorised the QStash migration as the fix, kept Temporal out on cost and fit (a $100 a month floor against fewer than 130,000 actions a month), and recorded Inngest as the right tool only for a money flow that needs durable state across hours.

## What replaced it

- **The missed-tick defect was removed at its source.** Every registered job now runs on the five-minute Netlify scheduled function, which records each delivery as a claim row in `SystemJobExecution`, and no GitHub Actions workflow schedules a job ([ADR 05](05-github-actions-crons.md), [ADR 27](27-state-as-outbox-and-scheduled-ticker.md)). Sub-hourly cadences are real again, so the QStash authorisation has no remaining purpose.
- **QStash is not adopted.** The 31 October 2026 decision rejected QStash and every hosted job service, and the experiments of 31 October measured why ([ticker scale path and queue](../../decisions/2026-10-31-ticker-scale-path-and-queue.md), [job-runtime experiments](../../decisions/2026-10-31-job-runtime-experiments.md)).
- **Inngest and Temporal stay out.** The triggers that would reopen any queue or workflow engine are in [the no-broker decision](../../decisions/2026-12-08-no-message-broker.md).
- **Latency still belongs at the event.** A sweeper's cadence is an upper bound on frequency, so work whose latency matters is driven where the event happens (ADR 21 does this for payment confirmation), with the sweep as the safety net.

## Delete if found

A table of GitHub Actions run gaps offered as current, and a "the QStash migration is authorised" line.
