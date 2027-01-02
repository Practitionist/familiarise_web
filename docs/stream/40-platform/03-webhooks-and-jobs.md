---
title: Stream webhooks and jobs
type: explanation
audience: engineers who change how Stream's events are received or what finishes work that was lost
status: live
last-reviewed: 2026-12-24
---

# Stream webhooks and jobs

How Stream's news reaches us, and what finishes the work when an event is lost or a call to Stream failed.

## The events

Stream posts to one route, `POST /api/stream/webhooks`, through two hooks, because a hook belongs to one product: the `video` hook carries the call events and the `chat` hook carries the unread reminder. Nine events are handled (`HANDLED_EVENT_TYPES`, `lib/stream/webhook-events.ts`).

| Event                                                  | What it changes                                                                                                  |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `call.ended`, `call.session_ended`                     | the room's end and reason ([ending](../20-video/03-ending-reopening-and-attendance.md#how-two-ends-are-settled)) |
| `call.session_participant_joined`                      | reopens a room that had timed out or ended early, and remembers the latest join                                  |
| `call.stats_report_ready`                              | records that Stream's report for a session is final, which attendance waits for                                  |
| `call.recording_started`, `stopped`, `ready`, `failed` | the recording flag and rows ([storage](../30-recordings/02-storage-and-retention.md))                            |
| `user.unread_message_reminder`                         | the unread digest ([messages](../10-chat/04-messages.md))                                                        |

**No event writes attendance.** `call.session_started` is not subscribed and is acknowledged with no database write. Stream subscribes `call.stats_report_ready` under that name but sends the type as `call.report_ready`; both are one event. An event about a call type other than `default` is acknowledged and refused, because its call id could match a real meeting.

The intended hooks, their URL and their event lists are in `lib/stream/control-plane-contract.ts`. `scripts/stream/ensure-webhook-subscription.ts` applies them and the daily drift job compares them.

## Verify, store, answer, then work

Stream gives a delivery about six seconds per attempt and fifteen in all, then drops the event. A database read plus a handler does not fit on a cold instance, so the route does only what must happen first and hands the rest to `after()`. Durability comes from the stored receipt, not from Stream retrying.

```mermaid
sequenceDiagram
  accTitle: A Stream event from delivery to completion
  accDescr: The route verifies the event and stores a receipt before answering, handles it after the answer, and a sweeper later re-drives any receipt left unfinished.
  participant S as Stream
  participant R as Route
  participant D as Postgres
  participant H as Handler
  participant W as Sweeper
  S->>R: signed event
  R->>R: verify headers and signature
  R->>D: insert receipt, unique id
  alt receipt cannot be stored
    R-->>S: 503
  else stored or duplicate
    R-->>S: 200
  end
  R->>H: after the answer, new receipts only
  H->>D: apply, then mark done or failed
  W->>D: pick up unfinished rows
  W->>H: run again
```

| Step                                                    | Failure                                                 |
| ------------------------------------------------------- | ------------------------------------------------------- |
| a signing secret is configured                          | `500`, a fatal alert                                    |
| the signature is 64 hex characters, the API key matches | `401`                                                   |
| the body is at most 512 KiB (2 MiB unzipped)            | `413`                                                   |
| the HMAC matches                                        | `401`, a Sentry error tagged `stream.signature_invalid` |
| the JSON and the basic fields parse                     | `400`                                                   |
| the event is one we handle                              | `200`, not handled                                      |
| it is under 10 minutes old (2 minutes future at most)   | `200`, **not stored**                                   |
| the receipt is written                                  | `503`, so Stream may try again                          |

The signing secret is `STREAM_WEBHOOK_SECRET`, or `STREAM_API_SECRET` without it. `STREAM_WEBHOOK_SECRET_PREVIOUS` is also accepted while a secret is rotated.

### Receipts and the claim

The receipt is a `WebhookEvent` row with a unique id: `stream_<x-webhook-id>`, or a hash of the body when the header is missing. The stored payload keeps only the fields the handlers read, so no names, pictures or custom data stay. Rows are kept for one year (`archive-webhook-events`, weekly).

- **One run at a time.** The row carries a claim time, and completion is written only if the claim is still the writer's.
- **A redelivery** of a row that was never finished and has no error takes it over after 5 minutes, at most 5 times.
- **A handler error** is written on the row. A payload that does not match its schema, and a recording-ready for a meeting that does not exist, are marked `permanent:` and not retried.
- **The sweeper** (`sweep-stuck-webhook-events`, every 15 minutes) takes rows older than 6 minutes that are unfinished, claims each by conditional write, gives a handler 15 seconds, and after 168 hours marks it `gave up:`. It reports one Sentry error for a run's new kinds of failure.

So **every handler must be safe to run twice.** The recording handlers adopt an existing row and announce it once per person ([storage](../30-recordings/02-storage-and-retention.md)).

### If an event never arrives

| Lost event            | What makes up for it                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------ |
| a call or session end | `reconcile-sessions` closes the room after an hour                                               |
| a recording-ready     | `reconcile-orphaned-recordings` lists Stream's recordings and adds the missing row               |
| a stats report ready  | attendance still settles if our room events saw the session, otherwise it is parked for a person |
| a participant joined  | a timed-out room stays marked ended until its next join or provisioning                          |
| an unread reminder    | nothing; the message is still in the channel                                                     |

## Scheduled jobs

The five-minute ticker (`netlify/functions/cron-tick.mts`) runs every scheduled job from one catalogue (`lib/cron/schedule.ts`). Each takes a lease in Postgres, not in Redis, so two copies never run together, and fails closed when it cannot. The ticker and its rules are in [the job references](../../jobs/README.md).

| Job                                                    | When (UTC)          | What it finishes                                                                                                                                   |
| ------------------------------------------------------ | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sweep-stuck-webhook-events`                           | every 15 min        | unfinished events, above                                                                                                                           |
| `reconcile-sessions`                                   | every 30 min        | rooms an hour past their end still open; 5 a run, from a saved position                                                                            |
| `drain-vendor-revocations`                             | every 30 min        | removals and moderation still owed at Stream ([access revocation](../10-chat/03-access-revocation.md))                                             |
| `reconcile-chat-channels`                              | every 90 min        | members, read-only state and deletion of chats ([lifecycle](../10-chat/02-channel-lifecycle.md)); 30 a run; then learners left in open event rooms |
| `auto-complete-appointments`, `detect-expert-no-shows` | every 30 min        | attendance settling ([attendance](../20-video/03-ending-reopening-and-attendance.md#attendance))                                                   |
| `transfer-recordings`                                  | every 15 min        | one recording copied to storage                                                                                                                    |
| `expire-recordings`                                    | 00:05, 01:05, 02:05 | retention, expiry notices, abandoned uploads                                                                                                       |
| `reconcile-orphaned-recordings`                        | 00:25, 01:25, 02:25 | at most 25 meetings whose recording started 2 hours to 14 days ago                                                                                 |
| `wind-down-deactivated-orgs`                           | 03:55, 04:55, 05:55 | calls, chats and recordings of a closed organisation ([revocation](../10-chat/03-access-revocation.md#organisation-wind-down-completion))          |
| `stream-sync`                                          | 08:50, 09:50, 10:50 | Stream users against the database ([users at Stream](02-users-at-stream.md))                                                                       |
| `stream-control-plane-drift`                           | 01:15               | compares the live Stream app with the contract; reads only                                                                                         |

`?dry-run=true` on the `stream-sync` worker reports what it would change and writes nothing. A windowed job is a slice, not a whole run: a saved position (`checkpoint`) lets the next one continue, and a position that does not parse fails the run; restore a reviewed one from the run history rather than guessing.

The transfer and the four daily-window jobs are too long for a request, so the ticker starts them as background functions (`recording-transfer-background`, `stream-maintenance-background`). The ticker records `accepted` for the `202` and reads the result on a later tick; an acceptance is not a finished job. These functions run on the production deploy only, for a `POST` with the cron secret, and they record a failure instead of throwing, because a throw would make Netlify retry. They work only while Netlify is the active cron host; another host needs equivalent workers first.

`/api/health/jobs` wants a completed run of each job within its own freshness budget, so a `202` or another job's success does not count. The budgets and the recovery steps are in [the cron reference](../../jobs/01-cron-jobs-reference.md) and [worker recovery](../../jobs/04-worker-recovery.md). A successful slice does not prove the backlog is drained: watch how old the oldest pending row is.

## Where in code

- `app/api/stream/webhooks/route.ts`
- `lib/stream/webhook-signature.ts`, `webhook-receipt.ts`, `webhook-dispatch.ts`, `webhook-events.ts`, `webhook-payload-scrub.ts`, `session-handlers.ts`, `recording-handlers.ts`
- `schemas/webhooks/stream.ts`, `lib/webhooks/event-log.ts`, `scripts/cleanup/sweep-stuck-webhook-events.ts`
- `lib/cron/schedule.ts`, `cleanup-registry.ts`, `background-worker.ts`, `netlify/functions/stream-maintenance-background.mts`, `recording-transfer-background.mts`

## Deprecated & Superseded Approaches

- Doing the work before answering Stream, and a handler that claims the event itself.
- Attendance from join and leave events, and reminder or moderation flag events.
- Stream jobs scheduled from GitHub Actions, or from their own wrapper scripts.
- Separate jobs that expired event channels and reconciled memberships; `reconcile-chat-channels` replaced both.
