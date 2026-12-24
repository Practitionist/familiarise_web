---
title: Chat and video troubleshooting
type: how-to
audience: engineers and operators with a failing join, chat or recording
status: live
last-reviewed: 2026-12-24
---

# Chat and video troubleshooting

A symptom: how to confirm it, fix it and check the fix. Read before you write anything: never create a call, a channel or a member by hand, because the server and the reconciler own them and undo other writes.

```mermaid
flowchart TB
  accTitle: From a symptom to a section
  accDescr: A join problem, a chat problem, a recording or missing event problem, and a browser error each lead to their own section.
  S["What fails?"]
  J["Joining a call"]
  C["Chat or connection"]
  E["Rooms stay open or<br/>recordings missing"]
  B["Errors only in the<br/>browser"]
  S --> J
  S --> C
  S --> E
  S --> B
  J --> J1["Read the code on<br/>the card, or health"]
  C --> C1["Read the failure<br/>title, then the row"]
  E --> E1["Check receipts<br/>and jobs"]
  B --> B1["Check the security<br/>policy and remounts"]
```

## Joining a call

| Symptom                                    | Confirm                                                                              | Fix                                                                                                                                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Access Denied" or "Session Has Ended"     | the message and `code` on the card ([joining](../20-video/02-joining-and-access.md)) | check the seat, the booking status, consent and the room's `endedReason`; a host may reopen if the reason allows                                                  |
| "Couldn't join" again and again            | logs for `ROOM_NOT_PROVISIONED`                                                      | the browser heals once; if it repeats, the call was not created: check maintenance, the booking status and Stream keys, then join again                           |
| "Video provider unavailable"               | `/api/health` for Stream, logs for `circuit_breaker_opened`, Stream's status page    | wait; the card retries, and the breaker tries again after 30 seconds                                                                                              |
| "This session is full"                     | the person is in it on another device, or the room is at its cap                     | close the other tab; see [caps](../20-video/01-rooms-and-calls.md#caps-on-time-and-people)                                                                        |
| A host cannot mute, or a learner can speak | the drift job's findings                                                             | the grants on the `default` call type differ from the contract; the owner runs `scripts/stream/ensure.ts`, a dry run unless given `--apply` (flags in its header) |

**The fix worked** when the person is in the call. A `200` from the join route only means they are a member; it does not show their browser reached the media server.

## Chat or connection

| Symptom                            | Confirm                                                                                                               | Fix                                                                                                                                                                 |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Messaging is turned off"          | the account is banned, deactivated or deleted                                                                         | lift a ban only through `POST /api/staff/moderation/reports/[reportId]/unban`, which also restores Stream; editing `users.banned` by hand leaves Stream deactivated |
| "Enable live chat & video"         | `STREAM_DATA_PROCESSING` consent is missing                                                                           | the person grants it on that screen                                                                                                                                 |
| "Please sign in again"             | the session expired                                                                                                   | sign in; nothing is broken                                                                                                                                          |
| "Chat is unavailable" or a spinner | the browser's network tab for `wss` and `https` calls to `*.stream-io-api.com`, and the raw error in the debug dialog | check the two keys (`NEXT_PUBLIC_STREAM_API_KEY`, `STREAM_API_SECRET`), then the status page                                                                        |
| A chat is missing or read-only     | the ledger row, below                                                                                                 | do not add members by hand; wait for the next run or open the chat                                                                                                  |

```sql
SELECT "kind", "dirtyAt", "dueAt", "attempts", "lastError", "frozenReason",
       "purgedAt", "purgeStartedAt", "purgeTaskId"
FROM "ChatChannel" WHERE "streamChannelId" = '<id>';
```

| What you see          | What it means                                                                                |
| --------------------- | -------------------------------------------------------------------------------------------- |
| no row                | no booking, seat or collaboration has made the chat yet                                      |
| `attempts` above 0    | `lastError` says why Stream refused                                                          |
| `dirtyAt` in the past | waiting for the next `reconcile-chat-channels` run (every 90 minutes)                        |
| `frozenReason`        | why it is read-only ([lifecycle](../10-chat/02-channel-lifecycle.md#read-only-and-deletion)) |
| `purgeStartedAt`      | a delete Stream has not confirmed; a new booking's chat waits for it                         |
| `purgedAt`            | deleted at Stream after 180 days; a new booking recreates it                                 |

Opening the chat (`POST /api/stream/channels/open`) reconciles the row at once. It answers `403` when the person is not entitled, `404` when the chat cannot exist, `423` for a read-only team chat and `503` when Stream could not be brought up to date. Under `next dev`, staff can call `GET /api/stream/debug?userId=…` to see a person's channels.

## Rooms stay open or recordings missing

1. **Are events arriving?** Look at all of Stream's receipts, finished or not:

```sql
SELECT "eventType", "receivedAt", "isProcessed", "error" FROM "WebhookEvent"
WHERE "provider" = 'STREAM'
ORDER BY "receivedAt" DESC LIMIT 20;
```

2. **Nothing recent at all** means delivery: a Sentry error tagged `stream.signature_invalid` means the secret differs from the app's; otherwise check the hooks with `npx tsx scripts/stream/ensure-webhook-subscription.ts --check`.
3. **Unfinished rows** (add `AND NOT "isProcessed"`; an empty result is healthy) are re-driven every 15 minutes, except those marked `permanent:` or `gave up:`.
4. **The jobs** that make up for lost events are on [webhooks and jobs](03-webhooks-and-jobs.md#if-an-event-never-arrives). Check `/api/health/jobs` for a stale one.
5. **A recording copy** that fails or a refused page is on [the worker runbook](../30-recordings/06-transfer-worker-runbook.md).

**The fix worked** when new events are `isProcessed`. A `200` to Stream does not mean the event was stored: unhandled types and deliveries older than 10 minutes are answered `200` and dropped.

## Errors only in the browser

**The console shows "Refused to connect" to a Stream host**, and calls work locally but not when deployed. Stream does not run on `getstream.io` (that is its marketing site). The security policy in `next.config.mjs` must allow `*.stream-io-api.com` (REST and websockets), `*.stream-io-video.com` (the latency hint) and `*.stream-io-cdn.com` (recordings and attachments), as well as `*.getstream.io` for some static files. Check in a real network log; Stream's docs do not list these in one place. See [security headers](../../enterprise/20-iam-and-security/04-security-headers.md).

**The dashboard flickers as it settles and the first Join click does nothing.** Something has made the tree above the page change shape again when a socket connects. Keep both clients in one value and keep the provider beside the page, not around it ([clients](01-clients-and-tokens.md#the-two-clients)).

## Where in code

- `next.config.mjs`, `app/api/stream/debug/route.ts`, `app/api/health/route.ts`
- `scripts/stream/ensure.ts`, `ensure-webhook-subscription.ts`
- `lib/stream/chat-channel/reconcile.ts`, `lib/stream/control-plane-drift.ts`

## Deprecated & Superseded Approaches

- Creating a call or channel from the browser when it is missing.
- Changing grants by clicking in the Stream dashboard instead of running the contract scripts.
- A daily sync that hard-deleted anyone missing from the database. Absent users are soft-deleted and only erased users hard-deleted.
