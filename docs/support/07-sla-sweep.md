---
title: The SLA sweep and its arms
type: reference
band: domain
audience: sde2
status: live
last-reviewed: 2026-12-29
---

# The SLA sweep and its arms

This page answers one question: what does support's background job finish, and what stops each part of it?

Support has one job, `support-sla-sweep`, run by `runSupportSlaSweep()` in `lib/support/sla-sweep.ts`. Every 30 minutes it works through nine **arms**, one after another. Each arm takes a small slice of its work, and each row commits in its own short transaction. So one bad row never blocks the others, and a crash leaves at most one row half-considered, for the next run.

## When it runs

| Fact        | Value                                                                                                                                                                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trigger     | The ticker posts `/api/cleanup/support-sla-sweep?limit=20` at :10 and :40 UTC (`lib/cron/schedule.ts`), and skips the call when `hasSupportSlaSweepWork()` finds nothing to do ([idle jobs](../jobs/02-cron-and-reconciliation-reference.md#why-an-idle-job-is-not-dispatched)) |
| Lock        | A `RUNNING` row in `SystemJobExecution`, one per job name (`SystemJobExecution_running_jobName_key`). The lease is 90 seconds, renewed every 30 ([the lease](../jobs/03-job-machinery-catalog.md#3-the-lease)). If the database cannot be reached the run stops with 503        |
| Maintenance | `OFFLINE` stops it. `DEGRADED` does not, and the arms that release payout holds first ask whether the money doors (the admin money actions) are open                                                                                                                            |
| Answer      | 200 when every row succeeded, 500 when any row failed (the body lists `errors`), 409 while another run is going                                                                                                                                                                 |
| By hand     | An admin runs it from System health with a reason and the word REFUND, because a lapsed removal sends money ([runbook](12-runbooks.md#re-running-the-support-sweep))                                                                                                            |

Row failures are collected and reach Sentry as one report per run.

## The nine arms

Look for the caps: each arm has its own, so a backlog in one never takes another's share.

```mermaid
flowchart TD
  accTitle: The nine arms of the support sweep
  accDescr: One run takes the lease, then warns about deadlines, closes old cases, resolves incidents of solved problems, purges old evidence, finishes chat access, warns about chargebacks, moderation reports and evidence, and lapses undecided removals.
  T["Ticker, limit 20"] --> L{"Lease free?"}
  L -->|no| R["409"]
  L -->|yes| A1["1. Deadline notices: 20"]
  A1 --> A2["2. Auto-close: 20"]
  A2 --> A3["3. Problem to incident: 10"]
  A3 --> A4["4. Evidence purge: 5"]
  A4 --> A5["5. Chat access: 10 a step"]
  A5 --> A6["6. Chargeback alerts: 20"]
  A6 --> A7["7. Moderation deadlines: 20"]
  A7 --> A8["8. Overdue evidence: 20"]
  A8 --> A9["9. Removal review: 5"]
  A9 --> F["Send the staged bells<br/>and emails"]
```

A notice is staged in the outbox with a key that names what it is about, so a later run finds the key and does not send it again ([notifications](10-notifications.md)).

## 1. Deadline notices

An open case gets a notice when a deadline is near or was missed in the last 30 days: 2 hours before the first-reply deadline, and 24 hours before the resolution or statutory one (`slaNoticeCaseWhere()`). While a case waits for the customer its resolution clock is paused, so only its statutory date can fire.

- **Who hears.** A bell and a `support-sla-alert` email go to the assignee, or to every operator when nobody is assigned. On a breach of an organisation's case, its escalation contact also gets `support-sla-alert-org`. A personal case never emails an organisation.
- **Once per deadline.** The key is `sla:<caseId>:<ack or res>:<warn or breach>:<deadline in milliseconds>` (`slaNoticeKey()`), where the deadline is the first-reply one, or the resolution target, or the statutory date when there is no target. An unchanged deadline is noticed once. A reopen, or a raised priority, makes a new deadline and so a new notice.

**Example.** Priya's `HIGH` case is resolved on Thursday 12 November 2026, and she reopens it at 09:00 IST on Friday 20 November. A `HIGH` case has 3 days, so its new resolution deadline is 09:00 IST on Monday 23 November. The warning can fire from 09:00 on Sunday and the breach after 09:00 on Monday, even if the case was noticed before, because both keys name the new time. The first-reply notices do not fire again: the receipt sent at intake already counts as the acknowledgement ([clocks](01-intake-and-flows.md#references-and-clocks)).

### Why the sweep pages by id

**Decided** 12 November 2026. **Enforced by** `stageSlaNotices()`.

The run reads candidates in id order, 200 at a time, and skips in memory those whose notice is already in the outbox (the last 35 days, newest 5,000 rows). It stops when it has staged its 20 notices, runs out of candidates, has used 16 seconds, or has read 10 pages. A noticed case therefore no longer blocks those behind it.

So one run reads up to 2,000 candidates, in id order from the lowest id. A noticed case stays a candidate until it is resolved or leaves the window, so a larger backlog is reached as earlier cases leave. Order is by id and not by urgency, so in a backlog a statutory deadline can be noticed a run or more after it is due.

| Considered                                    | Why not                                                               |
| --------------------------------------------- | --------------------------------------------------------------------- |
| Store on each case the last notice it got     | It needs a new column on the case                                     |
| Exclude noticed cases with an `id notIn` list | This was the earlier way. The list was cut at 500 cases for each kind |

## 2. Auto-close

A `RESOLVED` case closes 28 days after `resolvedAt`. Look for the three things that keep it resolved instead.

```mermaid
flowchart TD
  accTitle: Whether the sweep closes a resolved case
  accDescr: A case resolved for twenty-eight days stays resolved while it is an undecided appeal, while a customer follow-up waits for staff, or while its payout holds may not be released. Otherwise it closes.
  A["RESOLVED for 28 days"] --> B{"Appeal with<br/>no decision?"}
  B -->|yes| K1["Stays: staff reopen<br/>it and decide"]
  B -->|no| C{"Customer wrote since,<br/>no staff answer?"}
  C -->|yes| K2["Stays in Needs reply"]
  C -->|no| S["Attempt time stamped"]
  S --> D{"Holds payouts?"}
  D -->|no| X["CLOSED"]
  D -->|yes| E{"Open refund<br/>recommendation?"}
  E -->|yes| K3["Stays, counted as held"]
  E -->|no| M{"Money doors open?"}
  M -->|no| K3
  M -->|yes| X
```

Closing writes `AUTO_CLOSED`, releases the case's payout holds and ends its live chat grants in one transaction (`releaseSystemClosedCaseTx()`). The customer is not told. `closedAt` starts the [purge clocks](08-privacy-and-retention.md#the-evidence-purge). The write checks again that the case is still resolved, is not an undecided appeal and has no new follow-up.

- **Rotation.** The arm looks at up to 40 cases to close 20, never-tried first, then the one tried longest ago (`autoCloseLastAttemptAt`). The stamp is a compare-and-set that commits before the attempt and leaves `updatedAt` alone. So a held case moves to the back even after a crash, and no business clock moves.
- **Time.** It starts no new attempt once the run is 16 seconds old. That bounds this arm, not the whole sweep.
- **What the run says.** `autoClosedCount` is the number closed. `autoCloseHeldOpen` counts cases kept back by a recommendation or planned maintenance, which are not errors, with up to ten named in `autoCloseHolds`. Any other refusal, such as a maintenance state nobody can read, is an error. `autoCloseHasMore` is careful: it is true whenever something was held, failed, not reached or possibly not read, so a successful run does not prove the backlog is empty.

## 3. Problem-to-incident cascade

A **problem** case groups many customers' **incident** cases about one platform fault. Resolving it changes only the problem. This arm (`cascadeResolvedProblems()` in `lib/support/problem-cascade.ts`) then resolves up to 10 incidents a run, least recently updated first.

```mermaid
sequenceDiagram
  accTitle: A resolved problem reaching its incidents
  accDescr: Staff resolve the problem with a message. The sweep takes each open incident in its own transaction, leaves it open if its payout holds may not be released, and otherwise resolves it with the message and its notices.
  autonumber
  participant O as Operator
  participant D as Postgres
  participant W as SLA sweep
  participant C as Each customer
  O->>D: resolve the problem, with a closing message
  Note over D: incidents unchanged
  W->>D: read up to 20 open incidents of resolved problems
  loop each incident, own transaction
    alt its payout holds may not be released
      W-->>D: nothing written, incident stays open
    else
      W->>D: resolve it if the problem is still RESOLVED
      W->>D: message, event, holds released, chat grants ended, notices staged
    end
  end
  W-->>C: bell, email, and a rating prompt a day later
```

An incident that holds payouts stays open when a hold was placed after the problem was resolved (its resolver never saw it), when a recommendation is open, or when the money doors are closed. These are counted in `incidentsHeldOpen` and are not errors. An undecided appeal linked to the problem is skipped, because only its decision ends an appeal. A problem reopened in the middle of a run stops its own cascade, since every write checks the problem's status.

Problems cannot be decided, incidents cannot be linked to a resolved one ([case lifecycle](02-case-lifecycle.md)), and refunds stay per customer.

### Why the cascade is bounded

**Enforced by** `PROBLEM_CASCADE_CAP` and one transaction per incident.

Resolving a problem used to resolve every incident in one long transaction and stage the notices after the commit, where they were easily lost. Deciding a problem also sent its explanation to other people's customers. Now each customer's case changes together with its own notices, and a slow or failing one delays nobody else.

## 4. Evidence purge

A closed case loses its files 1 year after its latest close and its free text 3 years after, at most 5 cases a run. The rules, holds and failure are in [privacy and retention](08-privacy-and-retention.md#the-evidence-purge).

## 5. Chat-access backstop

`sweepSupportChatAccess()` in `lib/support/chat-sweep.ts` finishes what the [chat doors](06-chat-access-and-intervention.md#ending-the-sweep-and-the-review-notice) could not. Up to 10 rows a step, in this order:

1. End grants that expired, or whose case is resolved, closed or deleted.
2. Remove Familiarise Support from chats whose intervention has ended.
3. Set or clear the chat lock for interventions that started or ended in the last hour.
4. Retry joins older than 2 minutes, and end the grant as `CHANNEL_GONE` if the chat was deleted.
5. Send the review notice, once per case.

The lock comes before the joins, so that Support is seated in a chat that is already locked.

## 6. Chargeback deadline alerts

Chargebacks waiting for our answer, due between 24 hours ago and 72 hours ahead, get one admin bell and `dispute-deadline-alert` email at 72 hours and one at 24. Up to 500 are read, and only unsent alerts count against the limit. One due within 12 hours or already late also raises the standing finding `dispute-deadline:critical`, and each such chargeback reaches Sentry once ([chargebacks](../finance/30-refunds-disputes/02-chargebacks.md)).

## 7. Moderation deadlines

An open moderation report whose `resolutionDueAt` is within 24 hours, or was missed in the last 30 days, gets one bell for the warning and one for the breach. It goes to the assignee, or to every operator.

## 8. Overdue evidence

An evidence request that is unanswered, not cancelled and past its deadline (within the last 30 days), on an unresolved case, gets one bell to the operator who asked. It also becomes a verified reason for a [chat intervention](06-chat-access-and-intervention.md#which-cases-qualify-and-on-what-basis).

## 9. Conduct removal review deadline

When a host removes someone from a webinar or class for conduct, a `CONDUCT_REMOVAL` case opens and support has 72 hours to decide it. The deadline is the case's `statutoryDueAt`, so arm 1 warns staff before it. A second removal that joins the same case restarts it.

`sweepConductRemovalDeadlines()` in `lib/support/conduct-removal-case.ts` takes up to 5 cases past that deadline. A case qualifies when it has no lapse and no decision made between its latest removal and the deadline. A decision made later does not cancel the refund.

1. One transaction locks the case row, checks again, and writes `REMOVAL_REVIEW_LAPSED`. It also changes the case's version, so a decision made from the old page is refused as stale.
2. When something is owed, the same transaction marks the refund under the key `conduct-removal:<caseId>:pay:<paymentId>` and tells the attendee in the case. If an older refund is already owed on the payment, this one is recorded as a [held top-up](12-runbooks.md#a-refund-held-by-another-refund) for a person.
3. After the commit the refund is sent the way the seat was paid. If that fails, the run reports it and `retry-auto-refunds` tries again.

The row lock and the event make this fire once for each removal, even when two runs overlap. The lapse does not unblock the learner: only an overturn, or lifting the block, does.

**What is refunded** is every session that had not ended when the learner was removed, measured at the removal and not at the lapse, because the class carries on without them. A session under way counts as not delivered. A class session that ended before the removal and still waits for its verdict is left out, and refunded on its own if it is confirmed as not held ([a learner who left](../booking/30-pay-for-a-session-not-held.md#a-learner-who-left)). A free seat, or one whose sessions were all delivered, gets nothing. A seat paid by credits is restored whole if nothing was delivered; otherwise a person decides (`partial-credit:<paymentId>`), because credits cannot be split. For example, a late joiner who paid ₹6,000.00 for sessions 3 to 8 and is removed after session 4 is refunded ₹4,000.00. More examples, and what an overturned removal owes, are in [removal for conduct](../booking/27-leaving-removal-and-freezes.md#4-removal-for-conduct).

## Failure modes

| Symptom                                                   | Likely cause                                                                                                         | Where to look                                                                                  |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| No notices and no auto-close                              | The ticker does not run on the active platform, or every run fails                                                   | `SystemJobExecution` rows for the job ([runbook](12-runbooks.md#re-running-the-support-sweep)) |
| 500 on every run with the same error                      | One row keeps failing, such as a purge whose files are not confirmed gone                                            | The error list in Sentry ([runbook](12-runbooks.md#failed-evidence-purge))                     |
| Incidents stay open after the problem is resolved         | A newer hold, an open recommendation or maintenance. Twenty held incidents fill the read and keep newer ones waiting | `incidentsHeldOpen` in the run log, then the incident's holds                                  |
| Chat arm errors `chat-access join`, `leave` or `boundary` | Stream refused or did not answer                                                                                     | [Intervention seat stuck](12-runbooks.md#intervention-seat-stuck)                              |
| The purge does nothing                                    | 2,000 or more live chargebacks, or every candidate is on hold                                                        | The run's errors (`evidence-purge: 2000+ live disputes`)                                       |

The counters are in the HTTP answer and the log of that run. The stored `SystemJobExecution` row says only how the run ended.

## Where in code

- `lib/support/sla-sweep.ts`: `runSupportSlaSweep()`, `stageSlaNotices()`, `slaNoticeKey()`, `autoCloseResolvedRows()`, `processDisputeDeadlineAlerts()`, `hasSupportSlaSweepWork()`.
- `lib/support/`: `problem-cascade.ts`, `evidence-retention.ts`, `chat-sweep.ts`, `conduct-removal-case.ts`, `system-case-close.ts`.
- `lib/cron/`: `cleanup-registry.ts`, `schedule.ts`, `with-cron-lock.ts`.
- Tests: `__tests__/support/sla-sweep-auto-close.test.ts`, `sla-sweep-lifecycle-arms.test.ts`, `sla-sweep-chat-arm.test.ts`, `dispute-deadline-alerts.test.ts`; `__tests__/db/support/problem-cascade.db.test.ts`; `__tests__/db/booking/conduct-removal.db.test.ts`; `__tests__/maintenance/with-cron-lock.test.ts`.

## Deprecated & Superseded Approaches

- The auto-close once took the oldest resolved cases every time, so held ones came back forever. The stored attempt time rotates them.
- The sweep once read separate ticket and thread tables, and failed on every run when those were dropped.
- Old overdue rows once qualified again on every run and used up the batch. Notice keys stop that.
