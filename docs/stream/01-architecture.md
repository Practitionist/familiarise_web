# 01. High-Level Architecture (HLD) & Low-Level Data Model Design (LLD)

> End-to-end distributed systems architecture connecting Next.js App Router, Stream Video SFU, Stream Chat, PostgreSQL CAS state machines, Upstash Redis, Cloudflare R2 storage, and background reconciliation jobs.

## Table of Contents

- [High-Level Architecture (HLD) Topology](#high-level-architecture-hld-topology)
- [Stream Control-Plane Roles & Call Type Matrix](#stream-control-plane-roles--call-type-matrix)
- [Low-Level Design (LLD) & Relational Data Models](#low-level-design-lld--relational-data-models)
- [Call Identifier Isolation & Stale-Link Alias Resolution](#call-identifier-isolation--stale-link-alias-resolution)
- [Compare-and-Set (CAS) Concurrency Invariants (`PG_POOL_MAX=1`)](#compare-and-set-cas-concurrency-invariants-pg_pool_max1)
- [Storage, Caching & Background Reconciliation Crons](#storage-caching--background-reconciliation-crons)
- [Client Provider Split & Bundle Architecture](#client-provider-split--bundle-architecture)
- [Architectural Non-Goals & Deferred Capabilities](#architectural-non-goals--deferred-capabilities)
- [Deprecated & Superseded Approaches](#deprecated--superseded-approaches)

---

## High-Level Architecture (HLD) Topology

The real-time collaboration platform integrates six core subsystems across synchronous HTTP/WebRTC request paths and asynchronous webhook/cron pipelines:

1. **Client Tier (Next.js App Router Browser Bundle)**:
   - SDK-free outer shell (`providers/StreamProvider.tsx`) + lazy `next/dynamic(..., { ssr: false })` bundle (`providers/StreamProviderImpl.tsx`) backed by external singleton refs (`lib/stream/disconnect.ts` and `lib/stream/connection-store.ts`).
   - Meeting lobby gate (`MeetingLobbyGateCard.tsx`), pre-call setup (`MeetingSetup.tsx`), live call stage (`MeetingRoom.tsx`, `CallExitButton`, `OverrunBanner`, `StageControls`, `StageQaDrawer`, `StagePinnedBannerOverlay`), and recording playback drawer (`RecordingPlayerModal.tsx`).
2. **Next.js Server Tier (Server Actions & Route Handlers)**:
   - Server-only room provisioning (`provisionAppointmentMeeting` in `actions/stream/meetings/meeting.action.ts`).
   - Hardened meeting REST endpoints (`POST /api/meetings/[meetingId]/{join,end,reopen,live,extend,qa,recording-consent,stage}`).
   - Chat channel opening (`POST /api/stream/channels/open`), recording controls (`POST /api/stream/recordings/{start,stop,sync}`), and signed webhook ingress (`POST /api/stream/webhooks`).
3. **Stream Video SFU (`default` Call Type)**:
   - Multi-region WebRTC SFU carrying live audio, video, screen shares, emoji reactions, custom Q&A WebSocket events (`sendCallEvent`), backstage waiting rooms (`join_ahead_time_seconds: 900`), and composite MP4 egress into Stream S3 (14-day primary TTL).
4. **Stream Chat (`messaging` & `team` Channels)**:
   - Persistent 1:1 human-pair DMs (`dm-<a>-<b>` for personal scope, `dmo-<orgHash>-<pairHash>` for enterprise org scope), cohort `team` channels (`webinar-<id>`, `class-<id>`), and collaborator threads (`collab-webinar-<planId>`, `collab-class-<planId>`).
5. **PostgreSQL Relational Core & Upstash Redis**:
   - PostgreSQL (`PG_POOL_MAX=1`) stores authoritative appointment schedules (`AppointmentOccurrence`), room metadata (`Meeting`), Stream's settled device-stay record (`MeetingPresence`, stored once with `Meeting.attendanceSettledAt`), recording lifecycles (`Recording`), webhook deduplication receipts (`WebhookEvent`), and DPDP revocation queues (`StreamRevocationOutbox`).
   - Upstash Redis (`lib/redis.ts`) holds rate-limit windows and the short-lived state of a live meeting room: questions and room chat (`stage-qa:<callId>:<questionId>`, `stage-chat:<callId>:<messageId>`) and the people a host brought on stage (`stage-holders:<callId>`, which only drives the **Take off stage** control). Room state expires by itself after 24 hours and never decides a right: seats and roles are read from Postgres, and Stream enforces who may publish.
6. **Cloudflare R2 Durable Storage & Background Cron Fleet**:
   - Scheduled sweeps. Stream recovery and lifecycle jobs run through the active Netlify ticker. Session recovery runs every 30 minutes; recording transfer queues a background worker every 15 minutes; the five daily lifecycle jobs queue bounded background slices in staggered daily UTC windows. Their Actions steps are removed. PostgreSQL leases and row ownership fences protect execution; deployment and completed-work evidence remain separate. See the [scheduling map](../start-here/06-chat-and-video-system-hld.md#10-scheduling-truth) and [background sync architecture](./09-background-sync.md).

```mermaid
flowchart TB
    subgraph Client["Browser Client (Next.js App Router)"]
        Shell["StreamProvider Shell (SDK-free)"]
        LazyImpl["StreamProviderImpl (Lazy Chunk)"]
        Lobby["MeetingLobbyGateCard + MeetingSetup"]
        Room["MeetingRoom + CallExitButton + OverrunBanner + StageQaDrawer"]
    end

    subgraph Server["Next.js Server Layer (Server Actions + Route Handlers)"]
        Provision["provisionAppointmentMeeting"]
        JoinRoute["POST /api/meetings/[id]/{join,end,reopen,extend,live,qa}"]
        WebhookRoute["POST /api/stream/webhooks"]
        ChatOpen["POST /api/stream/channels/open"]
    end

    subgraph Vendors["Real-Time & Object Storage Vendors"]
        SFU["Stream Video SFU (default call type)"]
        ChatAPI["Stream Chat (messaging + team)"]
        StreamS3["Stream S3 Egress (14-day copy)"]
        R2["Cloudflare R2 (Durable MP4 Copy)"]
    end

    subgraph State["Persistence & Ephemeral State"]
        PG["PostgreSQL (Meeting, Occurrence, Presence, Recording, WebhookEvent)"]
        Redis["Upstash Redis (Q&A TTL & Rate Limits)"]
        Crons["Background Crons (withCronLock)"]
    end

    Shell --> LazyImpl
    Lobby --> JoinRoute
    Room --> JoinRoute
    Room <-->|"WebRTC + Custom Events"| SFU
    LazyImpl <-->|"WebSocket"| ChatAPI
    Provision --> SFU
    Provision --> PG
    JoinRoute --> SFU
    JoinRoute --> PG
    JoinRoute --> Redis
    ChatOpen --> ChatAPI
    SFU -->|"Composite MP4"| StreamS3
    SFU -->|"HMAC Webhooks"| WebhookRoute
    WebhookRoute --> PG
    Crons -->|"SigV4 Multipart Copy"| R2
    StreamS3 --> Crons
    Crons --> PG
```

---

## Stream Control-Plane Roles & Call Type Matrix

All sessions execute on Stream Video's built-in `default` call type (`STREAM_CALL_TYPE = "default"`), hardened idempotently by `scripts/stream/ensure.ts` (`ensure-call-type-grants.ts`, `ensure-app-settings.ts`, `harden-unused-types.ts`):

| Role Name                 | Assigned To                                                                       | Grants on `default`                                                                                       | Never Holds                                                                                    |
| ------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **`user` / `guest`**      | Unassociated users with a valid app JWT                                           | None: not `read-call`, `list-transcriptions` or any other grant (`guest_user_creation_disabled: true`)    | Every grant; the join route admits a person under a call role before the client reads the call |
| **`call_member`**         | A 1:1 learner; speaking crew of a webinar or class                                | `join-call`, `read-call`, `create-call-reaction`, `send-audio`, `send-video`, `screenshare`, `send-event` | Mute, pin, backstage, and the server-only actions below                                        |
| **`co_presenter`**        | `ACCEPTED` presenter collaborators (`CO_HOST` / `CO_INSTRUCTOR` on webinar/class) | What `call_member` holds, plus `join-backstage`, `mute-users`, `pin-call-track`                           | The server-only actions below                                                                  |
| **`host`**                | The plan owner and the occurrence host                                            | The same list as `co_presenter`                                                                           | The server-only actions below                                                                  |
| **`viewer`**              | Webinar and class learners; support crew                                          | `join-call`, `read-call`, `create-call-reaction`                                                          | Publishing of any kind, and the server-only actions below                                      |
| **Server SDK (`secret`)** | Next.js API routes (`end`, `reopen`, `extend`, `live`, `qa`, `recordings/start`)  | Full administrative control-plane authority after `guardMeetingRoute` / `resolveMeetingAccess` passes     | Never exposed to browsers (`STREAM_API_SECRET` server-only)                                    |

The four call roles hold exactly these lists (`CALL_ROLE_GRANTS` in `lib/stream/control-plane-contract.ts`), so the same contract gives the same grants on a new Stream app. Server-only actions, which no role a person can hold may do in any scope: end or rejoin an ended call, start or stop a recording, transcription, captions or broadcast, list recordings or transcripts, kick, block, and change a call, its settings, permissions or members.

`callRoleFor` (`lib/meetings/call-roles.ts`) is the one place that turns a person's access into a call role; provisioning, the join route and the payment pre-add all use it or write `viewer` for an attendee. Every call is owned by the fixed Stream user `system-video` (`SYSTEM_VIDEO_USER_ID`), which is never a member and never given a token, so creating a call gives nobody a power over it ([ADR-12](./18-architecture-decision-records.md#adr-12-server-owned-calls-and-view-only-attendees)).

The live app still holds eight more grants, listed by role in `PLANNED_GRANT_REMOVALS` in the same file. The one that matters is `mute-users-owner` on `call_member`: in a call created before calls were system-owned, it is how its creator mutes others until they rejoin as `host`. They go in one owner-approved run once every person-created call has ended (a room lives at most 12 hours); see [setup, section 1](./02-setup-configuration.md#1-app-settings-call-type-hardening--webhook-subscription-scriptsstreamensurets).

- **Chat Channel Topology**:
  - `dm-<a>-<b>` (`dmh-<sha256>` when exceeding 64 bytes): Canonical 1:1 personal thread between a consultant and consultee across consultations, subscriptions, webinars, and classes.
  - `dmo-<orgHash>-<pairHash>`: Enterprise tenant-isolated 1:1 thread carrying `custom.organization_id = orgId`.
  - `webinar-<id>` / `class-<id>`: Moderated `team` cohort channels with host, `ACCEPTED` collaborators, and enrolled participants.
  - `collab-webinar-<planId>` / `collab-class-<planId>`: Private back-channel thread between plan owner and `ACCEPTED` co-hosts.
  - `TRIAL`: Free trials completely disable Stream Chat channels, 1:1 DMs, and in-call Q&A/chat (`isInCallChatAllowed("TRIAL") === false`).

---

## Low-Level Design (LLD) & Relational Data Models

PostgreSQL acts as the single system of record for scheduling, access authorization, attendance settlement, and recording retention.

```mermaid
erDiagram
    Appointment ||--o{ AppointmentOccurrence : "schedules"
    AppointmentOccurrence ||--|| Meeting : "isolates 1 active room"
    Meeting ||--o{ MeetingPresence : "stores Stream's settled device stays"
    Meeting ||--o{ Recording : "owns captured segments"
    Meeting ||--o{ RecordingConsent : "stores each person's answer"
    Recording ||--o{ RecordingTransfer : "tracks R2 multipart copies"
    Recording ||--o| RecordingListing : "publishes replay"

    AppointmentOccurrence {
        string id PK
        string appointmentId FK
        string expertProfileId FK
        datetime startsAt
        datetime endsAt
        boolean isTentative
        string completionStatus
        datetime deletedAt
    }

    Meeting {
        string id PK
        string streamCallId UK
        string appointmentOccurrenceId UK
        int scheduledMaxDurationS
        datetime endedAt
        string endedReason
        int extendedSeconds
        int extensionsUsed
        boolean isRecording
        datetime recordingStartedAt
        string recordingStartedBy
        datetime attendanceSettledAt
        string[] attendanceCorroboratedSessionIds
    }

    MeetingPresence {
        string id PK
        string meetingId FK
        string appointmentOccurrenceId FK
        string userId FK
        string userSessionId
        string streamCallId
        datetime joinedAt
        datetime leftAt
    }

    Recording {
        string id PK
        string meetingId FK
        string streamCallId
        string streamRecordingId
        string status
        string storageType
        string recordingUrl
        string storagePath
        datetime streamUrlExpiresAt
        int transferAttempts
    }
```

### Core Schema Tables, Unique Indices & Invariants

| Model                       | Key Unique Constraints & Indices                                              | Critical Runtime Invariants                                                                                                                                                                                                                                                                                                                             |
| --------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`Meeting`**               | `streamCallId @unique`, `appointmentOccurrenceId @unique`                     | Stores bare `streamCallId` (`occurrence-<uuid>` or `occurrence-<uuid>-r<base36>`), never prefixed with `default:`. `endedAt` advances monotonically via CAS.                                                                                                                                                                                            |
| **`AppointmentOccurrence`** | Indexed on `(appointmentId, startsAt)`, `(expertProfileId, startsAt, endsAt)` | `endsAt` is the immutable booked end; the host extension lives in `Meeting.extendedSeconds`, and the room end is `endsAt + extendedSeconds`. Excluded when `deletedAt != null` or `completionStatus in [CANCELLED, RESCHEDULED]`.                                                                                                                       |
| **`MeetingPresence`**       | `@@unique([meetingId, userSessionId])`, indexed on `appointmentOccurrenceId`  | Written only by `settleOccurrenceAttendance`, in the transaction that moves `Meeting.attendanceSettledAt` from null (the same compare-and-set stores `Meeting.attendanceCorroboratedSessionIds`); keyed by Stream's `user_session_id` (or `sessionId:userId` when absent), and `streamCallId` names the call each stay came from. No webhook writes it. |
| **`Recording`**             | Indexed on `(meetingId, streamRecordingId)`, `(status, streamUrlExpiresAt)`   | `READY` rows live on `STREAM_S3` (`streamUrlExpiresAt = end + 14d`) until `transfer-recordings` copies MP4 to R2 (`status = AVAILABLE`, `storageType = PLATFORM`).                                                                                                                                                                                      |
| **`WebhookEvent`**          | `eventId @unique`                                                             | Written before dispatch with a `claimedAt` lease stamp. A redelivery re-claims a row whose earlier attempt was abandoned (no error, claim older than 5 minutes, fewer than 5 reclaims) through `reclaimAbandonedWebhookReceipt`; the sweeper re-claims through the fenced `reclaimStaleProcessingWebhookEvent`.                                         |

---

## Call Identifier Isolation & Stale-Link Alias Resolution

As codified in [ADR-01](./18-architecture-decision-records.md#adr-01-strict-per-occurrence-stream-call-isolation-1-occurrence--1-active-call-id-vs-permanent-link-reuse) and [ADR-02](./18-architecture-decision-records.md#adr-02-call-id-rotation-occurrence-id-rbase36--asymmetric-webhook-lookup-for-reopened-rooms), every occurrence is isolated under its own bare Stream call identifier (`lib/stream/call-cid.ts`):

1. **Initial Canonical Format**: `occurrence-<occurrenceUuid>` (e.g., `occurrence-550e8400-e29b-41d4-a716-446655440000`).
2. **Rotated Segment Format**: `occurrence-<occurrenceUuid>-r<base36Timestamp>` minted whenever a host ends a pre-start device test (`endedAt < startsAt`) or explicitly reopens a closed room via `POST /api/meetings/[meetingId]/reopen`.
3. **Transparent Alias Resolution (`parseOccurrenceIdFromCallId` & `loadMeeting`)**:
   ```typescript
   const OCCURRENCE_CALL_ID_PATTERN =
     /^occurrence-([0-9a-f-]{36})(?:-r[a-z0-9]+)?$/i;
   ```
   When a user navigates to `/meetings/occurrence-<uuid>` from an older invite link after the room has rotated to `occurrence-<uuid>-r<base36>`, `loadMeeting(callId)` in `lib/meetings/access.ts` falls back from `where: { streamCallId: callId }` to `where: { appointmentOccurrenceId: occurrenceId }`, resolving the live `Meeting` record seamlessly and admitting the user into the active `occurrence-<uuid>-r<base36>` room.

---

## Compare-and-Set (CAS) Concurrency Invariants (`PG_POOL_MAX=1`)

Serverless invocations run with a strict 1-connection pool (`PG_POOL_MAX=1`). Every state-mutating route and webhook obeys two strict engineering laws:

1. **Zero Network I/O Inside `prisma.$transaction`**:
   - External calls to Stream (`call.get()`, `call.update()`, `call.end()`, `call.getOrCreate()`, `upsertUsersToStream`) always run **outside** `prisma.$transaction` inside `withStreamCircuitBreaker`.
   - Inside `prisma.$transaction(async (tx) => ...)`, every read or write passes `tx`, never the global `prisma` client.
2. **Optimistic Compare-and-Set (`updateMany`) on Every Lifecycle Edge**:
   - **Room Termination (`stampEnd`)**: `tx.meeting.updateMany({ where: { id: meeting.id, endedAt: meeting.endedAt }, data: { endedAt, endedReason, isRecording: false } })`. If `count === 0`, a racing webhook or route already transitioned `endedAt` and the caller aborts cleanly.
   - **Room Reopen (`POST /api/meetings/[id]/reopen`)**: the fresh Stream call is created first; then `prisma.meeting.updateMany({ where: { id: meeting.id, streamCallId: meeting.streamCallId, endedAt: meeting.endedAt }, data: { streamCallId: nextCallId, endedAt: null, endedReason: null, isRecording: false } })`. Two concurrent clicks never double-rotate `streamCallId`, and a lost CAS leaves the new call unused.
   - **Duration Extension (`POST /api/meetings/[id]/extend`)**: `prisma.meeting.updateMany({ where: { id, endedAt: null, extensionsUsed: { equals: <read>, lt: MAX_MEETING_EXTENSIONS }, occurrence: { completionStatus: "SCHEDULED", outcome: null, deletedAt: null } }, data: { extendedSeconds: { increment: 900 }, extensionsUsed: { increment: 1 } } })`. The booked `AppointmentOccurrence.endsAt` is never written; Stream is mirrored afterwards from Postgres values.
   - **Recording Transfer (`transfer-recordings`)**: Claims READY work with an atomic attempt increment and finalizes only with the exact TRANSFERRING attempt and claim timestamp. A stale reclaim preserves the consumed attempt, so the next claim uses a distinct R2 object key.

---

## Storage, Caching & Background Reconciliation Crons

All periodic background jobs acquire an exclusive PostgreSQL lease via `withCronLock` (`SystemJobExecution` table) rather than Redis locks:

Every job below has a `lib/cron/cleanup-registry.ts` entry. Cleanup and staff
recovery dispatch the same background adapters used by the ticker. HTTP 202 means
admission only. The shared catalog owns the following UTC schedule; the adapters
have no independent schedules and currently require Netlify as active cron host.

| Job                             | Cadence             | Responsibility                                                                                                  |
| ------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------- |
| `reconcile-orphaned-sessions`   | :10/:40 every hour  | Rotate across at most five overdue rooms; CAS the end and close presence in the same transaction.               |
| `transfer-recordings`           | :00/:15/:30/:45     | One attempt-fenced copy under a fail-closed lease (90 s, renewed every 30 s) and 12-minute copy deadline.       |
| `reconcile-orphaned-recordings` | 00:25, 01:25, 02:25 | Up to 25 recent recorded sessions per slice, including partial delivery; persist ID progress.                   |
| `expire-recordings`             | 00:05, 01:05, 02:05 | Bounded lapsed-source recovery, retention, asset cleanup and transferred-source deletion with separate cursors. |
| `stream-sync`                   | 08:50, 09:50, 10:50 | Up to five principal pages; request soft deletion for absent users and hard deletion for erased users.          |
| `wind-down-deactivated-orgs`    | 03:55, 04:55, 05:55 | End tenant calls, freeze channels and claim recordings before deletion; withhold incomplete markers.            |

All these cores use fail-closed PostgreSQL leases. Completion health requires
successful owned executions, with 60-minute transfer, 90-minute session and
28.5-hour daily budgets derived from the schedule. See [background sync](./09-background-sync.md) for capacity,
replay and cross-job limits. The recording alarm excludes expired sources and
conditionally throttles each recording to once per six hours without changing its
retry timestamp.

---

## Client Provider Split & Bundle Architecture

To prevent pulling Stream's heavy WebRTC and Chat bundles into initial server-rendered routes:

- **`providers/StreamProvider.tsx`**: Lightweight SDK-free shell rendering `children` immediately and loading `StreamProviderImpl` via `next/dynamic(..., { ssr: false })`.
- **`providers/StreamProviderImpl.tsx`**: Defers initial connection via `requestIdleCallback` gated on `!isSessionPending && !!sessionUserId`, seeding initial JWTs minted server-side (`mintInitialStreamTokens`) when present.
- **`lib/stream/disconnect.ts`**: SDK-free module holding global client pointers so navbar sign-out handlers can cleanly disconnect active WebSockets without importing the SDK chunk.

---

## Architectural Non-Goals & Deferred Capabilities

| Capability / Pattern                                         | Current Architectural Rule & Guardrail                                                                                                                                    |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Guest or Magic-Link Call Entry**                           | `guest_user_creation_disabled: true` enforced; every attendee must hold an authenticated session and grant DPDP `STREAM_DATA_PROCESSING` consent.                         |
| **Consultee-to-Consultee Peer DMs**                          | `canDirectMessage` (`lib/stream/dm-eligibility.ts`) enforces strict consultant ↔ consultee eligibility (`APPROVED`, `SCHEDULED`, `COMPLETED`).                            |
| **Per-Call Scoped JWTs on `StreamVideoClient`**              | Video tokens are user-scoped (`generateUserToken` with `iat` + `exp`) for the tab-wide singleton client; admission is gated server-side by `/join` + `call_member` role.  |
| **`livestream` Call Type + HLS Egress for Webinars/Classes** | All sessions up to ~100 seats run on `default` with Backstage + muted defaults; Stream Dynascale bills view-only WebRTC peers at viewer rates without 10–15s HLS latency. |

---

## Deprecated & Superseded Approaches

- **NextAuth Session Hooks (`getServerSession`, `authOptions`)**: Replaced across all client and server boundaries by Better Auth (`auth.api.getSession` on the server and `useSession` from `@/lib/auth-client` on the client).
- **Synchronous `StreamProvider` Blocking Dashboard SSR**: Superseded by `providers/StreamProvider.tsx` (SDK-free shell) + `next/dynamic(..., { ssr: false })` `StreamProviderImpl` publishing into `lib/stream/connection-store.ts`.
- **Browser-Initiated `call.getOrCreate()` and Direct `call.endCall()`**: Superseded by server-authoritative `provisionAppointmentMeeting`, `POST /api/meetings/[meetingId]/join`, `POST /api/meetings/[meetingId]/end`, and `POST /api/meetings/[meetingId]/reopen`.
- **Legacy Per-Booking Chat Channels (`consultation-*`, `subscription-*`)**: Superseded by canonical human-pair threads (`dm-` / `dmo-`) with a server-verified booking tag on the message that refers to a booking.
- **Supabase Storage Fallback for Full Recordings**: Superseded by streaming SigV4 multipart transfers directly into Cloudflare R2 (`lib/storage/r2-client.ts`), keeping Supabase solely for public 60-second marketplace preview clips and thumbnails.
