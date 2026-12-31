# Stream

Stream provides two products in this application under a single API key. Stream
Chat backs direct messages, event channels, and collaborator threads. Stream
Video backs live meeting rooms and cloud recordings. They share a user store, a
JWT signing secret, and a token-revocation timestamp
(`revoke_tokens_issued_before`), while billing on independent meters — Chat by
monthly active user (MAU), Video by participant-minute.

## Read the code before you trust a document

This subsystem enforces strict server-side invariants across Stream control-plane
settings, Cloudflare R2 object storage, and PostgreSQL (`PG_POOL_MAX=1`) state
transitions. Verify live control-plane settings when diagnosing environment
behavior:

```text
mcp__streamio__video_query_calls    {"filter_conditions": {"ended_at": {"$exists": false}}}
mcp__streamio__chat_query_channels  {"filter_conditions": {"type": {"$eq": "messaging"}}}
mcp__streamio__video_get_call_type  {"name": "default"}
netlify env:list --json
```

## The documents

Start with the system overview in [docs/start-here/06-chat-and-video-system-hld.md](../start-here/06-chat-and-video-system-hld.md): what Postgres owns versus Stream, the state machines, the failure promises and which jobs actually run. The pages below go deeper.

| Page                                                                                 | What it answers                                                    |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| [Setup and configuration](./02-setup-configuration.md)                               | Environment variables, control-plane settings and the call type    |
| [Chat and video architecture](./00-overview/01-architecture.md)                      | The parts, who owns which fact, and the rules that always hold     |
| [Chat, video and recording routes](./00-overview/02-routes.md)                       | Every chat, video and recording route, with who may call it        |
| [Rules at a glance](./00-overview/03-rules-at-a-glance.md)                           | Every rule, its number, and who can change it                      |
| [Channels and membership](./10-chat/01-channels-and-membership.md)                   | Which chats exist, who is in them, and who may open one            |
| [Channel lifecycle](./10-chat/02-channel-lifecycle.md)                               | How a change reaches a chat, and when it freezes or is deleted     |
| [Access revocation](./10-chat/03-access-revocation.md)                               | How chat and call access is taken away                             |
| [Messages](./10-chat/04-messages.md)                                                 | What a person sees and does in Messages                            |
| [Video rooms and calls](./20-video/01-rooms-and-calls.md)                            | How a room is made, and what each role may do                      |
| [Joining a room](./20-video/02-joining-and-access.md)                                | Who may join, when, and what refuses them                          |
| [Ending, reopening and attendance](./20-video/03-ending-reopening-and-attendance.md) | How a room ends, reopens or is extended, and who counts as present |
| [In the room](./20-video/04-in-the-room.md)                                          | What happens inside the room                                       |
| [Recording consent and control](./30-recordings/01-consent-and-control.md)           | Who must agree, and who starts and stops a recording               |
| [Recording storage and retention](./30-recordings/02-storage-and-retention.md)       | Where a recording is kept, how it gets there, and for how long     |
| [Who may watch a recording](./30-recordings/03-who-may-watch.md)                     | Who may play, download, rename or delete one                       |
| [Recording screens and their APIs](./30-recordings/04-library-and-details-page.md)   | The recording screens and what they read                           |
| [Uploaded recordings](./30-recordings/05-uploaded-recordings.md)                     | How a host uploads a recording after the session                   |
| [Recording transfer runbook](./30-recordings/06-transfer-worker-runbook.md)          | What to do when a copy is late or refused                          |
| [Clients and tokens](./40-platform/01-clients-and-tokens.md)                         | How the browser connects, and how tokens work                      |
| [Users at Stream](./40-platform/02-users-at-stream.md)                               | What Stream knows about a person                                   |
| [Stream webhooks and jobs](./40-platform/03-webhooks-and-jobs.md)                    | Which webhooks and jobs exist, and what each writes                |
| [Chat and video troubleshooting](./40-platform/04-troubleshooting.md)                | A symptom, its cause and the check                                 |
| [Costs and limits](./40-platform/05-costs-and-limits.md)                             | What is billed, and which limits apply                             |
| [Architecture decision records](./18-architecture-decision-records.md)               | The older decision texts, each now stated on the page it explains  |

## Core Architectural Rules

Each invariant below is strictly enforced across `lib/stream/`, `lib/meetings/`, `app/api/meetings/`, and `.claude/skills/stream/SKILL.md`:

1. **One `AppointmentOccurrence` = One Active Stream Call (`ADR-01`)**: Every scheduled occurrence maps 1:1 to a `Meeting` row (`appointmentOccurrenceId @unique`) with a canonical bare call ID (`occurrence-<uuid>`, rotating to `occurrence-<uuid>-r<base36>` on pre-start device-test reset or host reopen). Stale links resolve transparently via `parseOccurrenceIdFromCallId`.
2. **Never Derive Identifiers with `localeCompare`**: Always use UTF-16 code-unit ordering (`a < b ? [a, b] : [b, a]`) via `lib/stream-channel-ids.ts` and `lib/stream-utils.ts`, capped at 64 characters.
3. **Tokens Require Both `iat` and `exp`**: Stream invalidates tokens lacking `iat` whenever `revoke_tokens_issued_before` is set on a user.
4. **Never Invoke External Stream RPCs Inside `prisma.$transaction` (`PG_POOL_MAX=1`)**: Execute all Stream SDK network calls outside transactions via `withStreamCircuitBreaker`, and persist Postgres transitions atomically via conditional `updateMany` compare-and-set (CAS) predicates.
5. **Asymmetric Webhook Lookup & Monotonic Convergence (`ADR-02` & `ADR-03`)**: `call.ended` and `call.session_ended` webhooks match strictly on `where: { streamCallId }` and advance monotonically (`supersedesRecordedEnd`) and never overwrite a deliberate end, nor a sealed end with a non-deliberate one (`recordedEndHolds`), while `recording_ready`, `recording_failed`, and `participant_*` webhooks fall back to `appointmentOccurrenceId` so pre-reopen artifacts and attendance intervals are never lost.
6. **Shared Stream Application Across Environments (`app_id: 1366319`)**: Keep `STREAM_MCP_READ_ONLY="true"` in `.mcp.json`.

## Related

- [Session documents and recordings ADR](../decisions/2026-10-12-session-documents-and-recordings.md) and [session documents architecture](../documents/README.md)
- [18. Architecture Decision Records (`ADR-01` through `ADR-12`)](./18-architecture-decision-records.md)
- `.claude/skills/stream/SKILL.md` — Operational engineering skill synchronized with the live codebase.

## Deprecated & Superseded Approaches

- **Header-based webhook deduplication (`X-Webhook-ID`)**: Superseded by `sha256(rawBody)` deduplication in `WebhookEvent` and constant-time multi-secret HMAC signature verification (`lib/stream/webhook-signature.ts`).
- **Browser-side `call.getOrCreate()`, `call.endCall()`, and permissive `user`/`guest` `join-call` grants**: Superseded by server-only `provisionAppointmentMeeting`, `POST /api/meetings/[meetingId]/join`, `POST /api/meetings/[meetingId]/end`, and `POST /api/meetings/[meetingId]/reopen`.
- **Webhook-only `Meeting.endedAt` writes on host end**: Superseded by synchronous CAS dual-write (`recordMeetingEndedSynchronously`) in `POST /api/meetings/[meetingId]/end` paired with monotonic `call.ended` convergence so dashboard states update on the first frame.
