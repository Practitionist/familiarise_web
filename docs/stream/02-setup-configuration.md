# 02. Setup & Configuration

> Complete guide for setting up Stream SDK integration in Familiarise

## Table of Contents

- [Environment Variables](#environment-variables)
- [Environment Isolation: Production App vs Development App](#environment-isolation-production-app-vs-development-app)
- [Production Operator Cutover & Verification Runbook](#production-operator-cutover--verification-runbook)
- [Package Installation](#package-installation)
- [Pinned SDK Version Holds](#pinned-sdk-version-holds)
- [Stream Dashboard Setup](#stream-dashboard-setup)
- [Code Integration](#code-integration)
- [Minimal Working Example](#minimal-working-example)
- [Environment Validation](#environment-validation)
- [Common Setup Errors](#common-setup-errors)
- [Next.js Specific Configuration](#nextjs-specific-configuration)

---

## Environment Variables

### Required Variables

Stream SDK requires **3 critical environment variables** for operation, plus dual-secret webhook rotation and Cloudflare R2 storage credentials in production:

```env
# Stream API Credentials (Required)
NEXT_PUBLIC_STREAM_API_KEY=your_stream_api_key_here
STREAM_API_SECRET=your_stream_api_secret_here

# Webhook Verification & Zero-Downtime Secret Rotation
STREAM_WEBHOOK_SECRET=your_stream_webhook_secret_here
STREAM_WEBHOOK_SECRET_PREVIOUS=your_previous_webhook_secret_here

# Database Connection (Required for user sync)
DATABASE_URL=postgresql://user:password@host:5432/database

# Optional: Background Sync Job Protection
STREAM_SYNC_SECRET=your_secret_for_sync_endpoint

# Cloudflare R2 recording storage (our copy of every recording)
R2_S3_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com
R2_BUCKET=familiarise-recordings
R2_ACCESS_KEY_ID=your_r2_access_key_id
R2_SECRET_ACCESS_KEY=your_r2_secret_access_key
```

### Variable Breakdown

| Variable                         | Scope            | Purpose                                            | Security   |
| -------------------------------- | ---------------- | -------------------------------------------------- | ---------- |
| `NEXT_PUBLIC_STREAM_API_KEY`     | Public (Client)  | Identifies your Stream app                         | Public     |
| `STREAM_API_SECRET`              | Private (Server) | Authenticates server operations                    | **SECRET** |
| `STREAM_WEBHOOK_SECRET`          | Private (Server) | Primary HMAC secret for `/api/stream/webhooks`     | **SECRET** |
| `STREAM_WEBHOOK_SECRET_PREVIOUS` | Private (Server) | Fallback HMAC secret during zero-downtime rotation | **SECRET** |
| `DATABASE_URL`                   | Private (Server) | User data for token generation                     | **SECRET** |
| `STREAM_SYNC_SECRET`             | Private (Server) | Protects sync API endpoint                         | **SECRET** |
| `R2_*`                           | Private (Server) | Cloudflare R2 S3-compatible multipart storage      | **SECRET** |

⚠️ **Security Warning:**

- `NEXT_PUBLIC_` prefix makes variables accessible to the browser
- **NEVER** prefix `STREAM_API_SECRET` with `NEXT_PUBLIC_`
- Keep secrets in server-side code only

### Getting Stream Credentials

#### Step 1: Create Stream Account

1. Visit [getstream.io](https://getstream.io)
2. Sign up for a free account
3. Verify your email address

#### Step 2: Create Application

1. Navigate to **Dashboard** → **Create New App**
2. Choose app name (e.g., "Familiarise Dev")
3. Select region closest to your users
   - 🇺🇸 US East (Virginia; the production app runs in region `gcp-us-east4`, placement `gcp-us-east4.vega`)
   - 🇪🇺 EU West (Ireland)
   - 🇸🇬 Singapore
   - 🇦🇺 Australia

#### Step 3: Retrieve Credentials

1. Navigate to **Dashboard** → **Your App** → **App Settings**
2. Copy **API Key** (format: `xxxxxxxxxxxxx`)
3. Copy **API Secret** (format: `xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`)

#### Step 4: Add to Environment File

**For Development:**

```bash
# .env.local (never commit this file!)
NEXT_PUBLIC_STREAM_API_KEY=your_key_here
STREAM_API_SECRET=your_secret_here
DATABASE_URL=postgresql://...
```

**For Production:**

```bash
# Set in Vercel/Netlify/hosting platform
NEXT_PUBLIC_STREAM_API_KEY=prod_key
STREAM_API_SECRET=prod_secret
STREAM_WEBHOOK_SECRET=prod_webhook_secret
DATABASE_URL=postgresql://...
STREAM_SYNC_SECRET=random_secure_string
```

### Environment File Template

Create `.env.example` in your project root:

```env
# Stream API Credentials
NEXT_PUBLIC_STREAM_API_KEY=""
STREAM_API_KEY=""
STREAM_API_SECRET=""
STREAM_WEBHOOK_SECRET=""
STREAM_WEBHOOK_SECRET_PREVIOUS=""
STREAM_SYNC_SECRET=""

# Database
DATABASE_URL=""
DIRECT_URL=""

# Better Auth
BETTER_AUTH_SECRET=""
BETTER_AUTH_URL=""

# Other services...
```

---

## Environment Isolation: Production App vs Development App

Until go-live one Stream app (API key `k4n5crxtstrx`, app id 1366319) serves every environment, because its data is mock. At go-live production moves to a new Stream app, and the current app becomes the development app for local development, Netlify deploy previews and the `dev` branch deploy ([decision of 12 December 2026](../decisions/2026-12-12-dev-and-production-use-separate-vendor-accounts.md), [go-live checklist Part 9, item 5](../finance/70-operations/07-go-live-checklist.md#part-9-dev-and-production-use-separate-vendor-accounts)). The production key is public (it ships to browsers as `NEXT_PUBLIC_STREAM_API_KEY`), so the boundary is enforced in code, not by hiding the key: a preview or a laptop holding it must never mint a token for a real user or open a billable call.

`PRODUCTION_STREAM_API_KEY` in `lib/stream/environment-guard.ts` names the production app's public key. It must hold the new production app's key before this guard ships; with the current app's key in it, every preview and the `dev` branch deploy would read Stream as unconfigured.

### The Environment Matrix

| Where the code runs                                                     | Stream app      | How the code knows                                                                                     |
| ----------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------ |
| Netlify production context                                              | Production app  | `NEXT_PUBLIC_SENTRY_ENVIRONMENT === "production"` and the build-inlined `CONTEXT` is `production`      |
| Netlify deploy-preview and branch-deploy context                        | Development app | The build-inlined `CONTEXT` is anything else, whatever the marker says                                 |
| Netlify background functions (`netlify/functions/*`, not Next-compiled) | Context's own   | No `CONTEXT` or `NETLIFY` at runtime, so the marker alone: `production` only on the production context |
| Vercel production                                                       | Production app  | `VERCEL === "1"`, `VERCEL_ENV === "production"` and the marker is `production`                         |
| Vercel preview and development                                          | Development app | `VERCEL === "1"` and `VERCEL_ENV` is anything else                                                     |
| Container host, local                                                   | see below       | Production only when the marker is `production`                                                        |

The marker is `NEXT_PUBLIC_SENTRY_ENVIRONMENT`, the same value that decides whether a deploy may run jobs (`jobsMayRunHere()`) and which Novu key it reads, so every production host already sets it. Netlify sets `CONTEXT` and `NETLIFY` on the build machine only; `next.config.mjs` inlines both, and the guard reads each host variable as a literal `process.env.X`, because an aliased read is never replaced. An explicit non-production context always wins over the marker, so a preview that inherited `production` is still refused. A laptop does not set the marker to `production`, so a laptop holding the production key is refused.

### What the Guard Does

`lib/stream/environment-guard.ts` exports `PRODUCTION_STREAM_API_KEY`, `isProductionDeployment()` and `assertStreamKeyAllowedHere(apiKey, options)`. The check is lazy: it runs the first time a server Stream client is built or `isStreamConfigured()` is asked, never at import or at build time, so a build or prerender never fails because of it. When the production key appears outside production:

- `isStreamConfigured()` returns `false`, so every caller takes its existing "Stream not configured" path (the token actions throw "Stream API is not configured", `mintInitialStreamTokens` returns `null`, and the rest degrade as they do when Stream is unset).
- Owed access revocations stay owed: the drives and the `drain-vendor-revocations` sweep return `STREAM_UNCONFIGURED` and settle nothing, and `revokeMemberStreamAccess` returns `complete: false`, so its `ORG_REVOKE` row is queued (`__tests__/stream/environment-guard-revocations.test.ts`).
- `getStreamChatClient()` and `getStreamVideoClient()` throw a `StreamEnvironmentError` before the SDK client is constructed.
- The maintenance drain (`actions/maintenance/drain-sessions.ts`) builds its own `StreamClient`, so it calls `assertStreamKeyAllowedHere()` itself and refuses the production key in the same way.
- One log line and one Sentry event (`captureThrottled`, once per minute per instance) say which rule fired.

The browser gets no separate guard: tokens come from the server, which has already refused.

### Owner Scripts Against Production

The `scripts/stream/*` CLIs build their clients through the same functions, so a laptop holding the production key is refused unless the command line says `--target=production` (`scripts/stream/target.ts`). There is deliberately no environment variable that does the same. The daily `stream-control-plane-drift` ticker job runs inside the production deployment, so it needs no flag.

```bash
# Production app from a laptop (dry run first; --apply writes)
npx tsx scripts/stream/ensure.ts --target=production
```

### Activation Runbook (Owner, at Go-Live)

The full sequence is [Part 9, item 5 of the go-live checklist](../finance/70-operations/07-go-live-checklist.md#part-9-dev-and-production-use-separate-vendor-accounts). The steps this guard depends on:

1. In the Stream dashboard create the new production app in production mode.
2. Split `STREAM_API_KEY`, `STREAM_API_SECRET` and `NEXT_PUBLIC_STREAM_API_KEY` off the `all` context: production gets the new app's values; deploy-preview, branch-deploy and `dev` keep the current app's values, so no laptop's `.env` and no preview changes. Rebuild production, because the public key is inlined at build.
3. With the new keys in the shell, provision the new app with `ensure.ts --apply --routes-are-deployed` (add `--target=production` once this guard is merged).
4. Put the new app's public key in `PRODUCTION_STREAM_API_KEY`, merge the guard, and rebuild previews.
5. Confirm a call created from a preview does not reach the production app, and that production's `/api/health` reports Stream healthy.

## Production Operator Cutover & Verification Runbook

Stream application settings, call-type permission grants, chat channel-type uploads, webhook subscriptions, and external storage are managed via idempotent scripts under `scripts/stream/` rather than manual dashboard edits. Pre-image backups are written automatically to `.stream-backups/` (and `os.tmpdir()` for call-type settings drift) before any write.

### 1. App Settings, Call-Type Hardening & Webhook Subscription (`scripts/stream/ensure.ts`)

Run the unified provisioning orchestrator to inspect and apply the Stream control-plane invariants it owns in one pass:

```bash
# Step 1a: Dry run (inspects live Stream state and prints pending diffs without mutating)
npx tsx scripts/stream/ensure.ts

# Step 1b: Apply changes once /api/meetings/[meetingId]/join and /end are deployed
npx tsx scripts/stream/ensure.ts --apply --routes-are-deployed
# (Also accepts --confirm-join-route-deployed on ensure.ts / ensure-call-type-grants.ts)

# Step 1c: Verify and reconcile the webhook hooks (one per product: enabled, URL, event list).
# With NEXT_PUBLIC_APP_URL set, --apply also creates a missing product hook (the `chat` hook).
npx tsx scripts/stream/ensure-webhook-subscription.ts --check
NEXT_PUBLIC_APP_URL=https://familiarisenow.com npx tsx scripts/stream/ensure-webhook-subscription.ts --apply
# Only from the production environment, and only when an existing hook really points at the wrong origin:
npx tsx scripts/stream/ensure-webhook-subscription.ts --apply --rewrite-url
```

`--apply` reconciles each hook's event list and enabled flag, and creates the `chat` hook if it is missing, using `NEXT_PUBLIC_APP_URL` only when that URL is public https and already used by an existing hook, so a preview origin can never receive a new hook. It leaves an existing hook's URL alone. One Stream app serves every environment, so a run from a laptop or a preview with its own `NEXT_PUBLIC_APP_URL` would otherwise redirect production webhooks. An existing URL is rewritten only when `--rewrite-url` is passed as well.

Apply the chat hook and the reminder settings only after the build that handles `user.unread_message_reminder` is live in production. An earlier delivery is harmless, because the route acknowledges an unhandled type with `handled: false`, but those reminders are lost.

The intended state lives in one module, `lib/stream/control-plane-contract.ts`. The ensure scripts write it and the daily drift detector (below) reads it, so the two cannot disagree about what "correct" means.

What the orchestrator enforces:

- **App-Level Settings (`ensure-app-settings.ts`)**: Configures `webhook_url` (`https://<origin>/api/stream/webhooks`), `AsyncModerationConfiguration`, `guest_user_creation_disabled: true`, and `enable_hook_payload_compression: false` after running a no-op fingerprint probe (`lib/stream/config-fingerprint.ts`) to guarantee `updateApp` merges rather than replaces unrelated app fields.
- **Billable Permissions + Scope Suffix Stripping (`ensure-call-type-grants.ts` & `harden-unused-call-types.ts`)**: Strips all billable permissions (`BILLABLE_PERMISSIONS`: `start-recording`, `stop-recording`, `start-frame-recording`, `stop-frame-recording`, `start-raw-recording`, `stop-raw-recording`, `start-individual-recording`, `stop-individual-recording`, `start-transcription`, `stop-transcription`, `start-closed-captions`, `stop-closed-captions`, `start-broadcasting`, `stop-broadcasting`, `start-rtmp-broadcasts`, `stop-rtmp-broadcast`, `stop-all-rtmp-broadcasts`, `use-noise-cancellation`, `enable-noise-cancellation`) **including their `-owner` and `-any-team` scoped suffixes** (`matchesPermissionWithScope`) across all four built-in call types (`default`, `livestream`, `audio_room`, and `development`).
- **Least-Privilege Call Admission on `default`**: Revokes `create-call`, `join-call`, `join-ended-call`, and `update-call-permissions` from `user` and `guest`, and revokes `create-call` and `end-call` from `user`, `guest`, and `call_member`. Only `call_member` and `co_presenter` (both assigned server-side after `resolveMeetingAccess`) and `admin` can join an active room. The `call_member` role holds only the `-owner` variants of `update-call-permissions`, `mute-users` and `pin-call-track`. Both `user` and `call_member` also hold only `remove-call-member-owner` and `update-call-member-owner`: every member add, update and removal runs server-side as admin (`app/api/meetings/[meetingId]/join/route.ts`, `lib/collaborators/service.ts`), and no client code calls `updateCallMembers`, so the unscoped variants grant nothing the app uses. Neither `call_member` nor `co_presenter` holds `join-ended-call`. A room Stream has ended is therefore sealed at Stream as well as at `/join`: no client can rejoin it with a token it already holds, and reopening always rotates to a fresh call id. The custom `co_presenter` role adds `mute-users`, `pin-call-track` and `join-backstage` for accepted presenter collaborators.
- **Unused Call-Type Reach Lockdown**: Strips `REACH_PERMISSIONS` (`create-call`, `join-call`, `join-backstage`, `join-ended-call` and `-any-team` variants) from `livestream`, `audio_room`, and `development` across all end-user roles (`user`, `guest`, `anonymous`, `speaker`, `host`, `call_member`).
- **Empty Room Auto-Close**: Enforces `session.inactivity_timeout_seconds = 300` (5 minutes) on the `default` call type.
- **Chat Channel Ownership (`ensure-messaging-grants.ts`)**: Removes `truncate-channel-owner`, `delete-channel-owner`, `update-channel-members-owner`, `recreate-channel-owner` and `update-channel-owner` from the `user` role of the `messaging` chat channel type, so a channel owner cannot mutate membership or history from the client and every such change goes through a server action. Stream replaces grants per role, so the script derives the new `user` list from the live one, writes only that role and keeps every other grant. Run it alone with `npx tsx scripts/stream/ensure-messaging-grants.ts --apply` (a dry run without `--apply`); `ensure.ts` runs it as step 6.
- **Chat Unread Reminders (`ensureChatReminders`, step 7)**: Turns on `reminders` and `read_events` on the `messaging` channel type and sets the app's `reminders_interval` to 1800 seconds (`TARGET_CHAT_REMINDERS`), so Stream emits `user.unread_message_reminder` for the chat unread digest. Thirty minutes matches the digest window, gives a correspondent time to read a message in the app before an email goes out, and keeps a busy thread to at most two digests an hour.

### 1a. Daily Control-Plane Drift Detector (`stream-control-plane-drift`)

Because the Stream app is configured outside this repository, narrowing a grant or disabling the hook leaves no commit and no failing test. The cleanup job `stream-control-plane-drift` (`lib/stream/control-plane-drift.ts`, registered in `lib/cron/cleanup-registry.ts` and reachable at `/api/cleanup/stream-control-plane-drift`) reads the live app once a day and compares it with the contract. The Netlify ticker fires it in a single slot at 01:15 UTC; there is no GitHub Actions workflow for it. The run takes a fail-open `withCronLock` lease and so writes a run row like every other target. That row is what lets `/api/health/jobs` notice a detector that has silently stopped (a missed day turns the probe to 503); drift itself is still reported by the one Sentry message, and the run is recorded as `attention`.

It checks, and never writes:

- the webhook hooks: one `video` hook and one `chat` hook, each enabled, with `webhook_url` equal to `<NEXT_PUBLIC_APP_URL>/api/stream/webhooks`, that product's exact event list and no wildcard, plus no active legacy V1 wildcard;
- the chat unread reminders: `reminders` and `read_events` on the `messaging` channel type and `reminders_interval` of 1800 seconds (`channel_type:messaging:reminders`, `channel_type:messaging:read_events`, `app:reminders_interval`);
- the `default` call type: the least-privilege grants above, the owner-scoped member grants, the `co_presenter` role and its exact grant set, and the 300 second inactivity timeout;
- the `messaging` channel type: no owner-scoped truncate, delete, recreate, update or member-update grant on `user` (finding keys look like `channel_type:messaging:grant:user:update-channel-members-owner`);
- `livestream`, `audio_room` and `development`: no reach or billable permission on any end-user role, so `user` holds neither `create-call` nor `join-call`;
- `guest_user_creation_disabled: true`. `enable_hook_payload_compression` is write-only on Stream and is reported as unverified.

On drift the run sends one Sentry message listing finding keys (for example `webhook:<hookId>:disabled` or `call_type:livestream:grant:user:create-call`), never URLs or secrets, and answers 207. Fix drift by running the ensure scripts above; the detector stays quiet again on the next run.

Chat text-only is a separate script: run `npx tsx scripts/stream/ensure-chat-text-only.ts --apply` after any control-plane restore (see the channel-type section below).

### 2. Cloudflare R2 Recording Storage

Every READY recording is copied server-side from Stream's signed recording URL into Cloudflare R2 by the `transfer-recordings` job (S3-compatible multipart streaming via `lib/storage/r2-client.ts` and `lib/stream/recording-transfer-service.ts`, HEAD-verified after upload). R2 is the only destination.

Set `R2_S3_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` on the active application host and on the standby Netlify site (playback presigning, deletes, and the `transfer-recordings` and `expire-recordings` jobs, which run on the Netlify ticker). No GitHub Actions secret is needed.

### 3. Live Stream Rate-Limit Ceilings & Batch Pacing Invariant

Stream enforces strict per-minute rate limits per endpoint at the application level:

| Stream API Endpoint  | Live App Ceiling | Primary Call Sites                                                            |
| -------------------- | ---------------- | ----------------------------------------------------------------------------- |
| `DeleteUser`         | **60 / min**     | `scripts/stream/stream-sync.ts` (`hardDeleteEligibleUsers`), `scrubUser`      |
| `DeleteChannels`     | **60 / min**     | `jobs/stream/expire-event-channels.ts` (retention purge)                      |
| `ExportUsers`        | **60 / min**     | Compliance / DSAR export workflows                                            |
| `UpdateUsers`        | **300 / min**    | `actions/stream/chat/user.action.ts` (`upsertUsersToStream`, 100-user chunks) |
| `UpdateUsersPartial` | **300 / min**    | User profile and role synchronization                                         |
| `SendMessage`        | **1,000 / min**  | `lib/stream/support-intervention.ts`, `lib/stream/system-message.ts`          |
| `QueryChannels`      | **10,000 / min** | `lib/stream/batch.ts` (`queryChannelsPaged`, 30-channel page ceiling)         |

> [!IMPORTANT]
> **Why Batch Jobs Enforce `10_000ms` Pacing Between 100-Item Chunks:**
> Stream's batch deletion endpoints (`deleteUsers` and `deleteChannels`) accept up to 100 IDs per request, but their rate limit is **60 requests per minute** (1 request/second sustained, with tight burst buckets on shared cluster placements). Both `jobs/stream/expire-event-channels.ts` and `scripts/stream/stream-sync.ts` enforce a **`10_000ms` (10-second) delay between 100-item chunks** (`RATE_LIMIT_DELAY_MS = 10_000`, capped at 6 chunks/minute = 600 items/minute) so background cleanup jobs never trip `429 Too Many Requests` or starve interactive user traffic.

---

## Package Installation

Stream SDK consists of **4 separate packages**, pinned to exact versions in `package.json` (no caret ranges).

### Required Packages

```json
{
  "dependencies": {
    "@stream-io/node-sdk": "0.8.10",
    "@stream-io/video-react-sdk": "1.43.3",
    "stream-chat": "9.53.0",
    "stream-chat-react": "14.12.1"
  }
}
```

### Package Purposes

| Package                      | Purpose                      | Used In                                                       |
| ---------------------------- | ---------------------------- | ------------------------------------------------------------- |
| `@stream-io/node-sdk`        | Server-side Video & App SDK  | `lib/stream-client.ts`, `actions/stream/**`, `scripts/stream` |
| `@stream-io/video-react-sdk` | Video client & WebRTC UI     | `providers/StreamProviderImpl.tsx`, `app/meetings/[id]/**`    |
| `stream-chat`                | Chat client core (Node & UI) | `lib/stream-client.ts`, `providers/StreamProviderImpl.tsx`    |
| `stream-chat-react`          | Chat React UI components     | `components/chat/**`                                          |

---

## Pinned SDK Version Governance

All four Stream packages use exact version pins in `package.json` and are grouped under `stream-communication` in `.github/dependabot.yml` (with `version-update:semver-major` ignored globally):

| Package                          | Pinned Version | Upstream Latest Series | Governance & Upgrade Verification Criteria                                                                                                                                                                                                                          |
| -------------------------------- | -------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`@stream-io/node-sdk`**        | `0.8.10`       | `0.8.x`                | Verify `npx tsc --noEmit` passes without casts on `call.updateCallMembers` in `app/api/meetings/[meetingId]/join/route.ts` and `scripts/stream/backfill-call-member-role.ts`, and run `npx jest __tests__/stream/`.                                                 |
| **`@stream-io/video-react-sdk`** | `1.43.3`       | `1.43.x`               | Verify WebRTC call join, `<StageControls />`, and incoming video resolution caps (`setPreferredIncomingVideoResolution`) in `app/meetings/[id]/components/MeetingRoom.tsx`.                                                                                         |
| **`stream-chat-react`**          | `14.12.1`      | `14.x`                 | Uses CSS v2 theming tokens (`stream-chat-react/dist/css/index.css`). Before upgrading minor/major versions, audit custom components under `components/chat/` (`CustomMessage.tsx`, `ChatContainer.tsx`, `ChatSidebar.tsx`) across light and dark modes.             |
| **`stream-chat`**                | `9.53.0`       | `10.x-rc`              | **Pre-Release Hold**: `stream-chat` `v10` remains in release-candidate status with breaking API removals (`Channel.getConfig()` removed, `client.configs` renamed to `client.channelServerConfigs`). Hold on `9.x` stable until `v10` reaches general availability. |

### Import Stream CSS

Stream CSS is imported inside `providers/StreamProviderImpl.tsx`, co-located with the lazy-loaded provider implementation that renders Stream UI components:

```typescript
// providers/StreamProviderImpl.tsx
import "stream-chat-react/dist/css/index.css";
import "@stream-io/video-react-sdk/dist/css/styles.css";
```

⚠️ **Important:** Import CSS **before** your custom styles to allow overrides. Do not import in `app/layout.tsx` or `providers/StreamProvider.tsx` — the CSS is scoped to the lazy `StreamProviderImpl` chunk so non-Stream routes never pay the CSS bundle cost.

---

## Stream Dashboard Setup

### 1. Configure Channel Types

**Navigation:** Dashboard → Chat → Channel Types

Stream provides default channel types. For Familiarise, configure:

#### messaging (1-on-1 Chats)

| Setting           | Value       | Purpose                          |
| ----------------- | ----------- | -------------------------------- |
| Type Name         | `messaging` | Built-in type                    |
| Max Members       | 10          | Small group chats                |
| Read Events       | ✅ Enabled  | Show read receipts               |
| Reactions         | ✅ Enabled  | Message reactions                |
| Replies           | ✅ Enabled  | Threaded replies                 |
| Typing Indicators | ✅ Enabled  | "User is typing..."              |
| File Uploads      | ❌ Disabled | Text-only chat (script-enforced) |

**Use Cases:**

- Direct consultations
- 1-on-1 subscription chats
- Private conversations

#### team (Group Channels)

| Setting            | Value       | Purpose                          |
| ------------------ | ----------- | -------------------------------- |
| Type Name          | `team`      | Built-in type                    |
| Max Members        | Unlimited   | Large events                     |
| Read Events        | ✅ Enabled  | Track attendance                 |
| Reactions          | ✅ Enabled  | Engagement                       |
| Replies            | ✅ Enabled  | Discussions                      |
| Push Notifications | ✅ Enabled  | Event updates                    |
| File Uploads       | ❌ Disabled | Text-only chat (script-enforced) |

**Use Cases:**

- Webinars (broadcast + Q&A)
- Online classes (instructor + students)
- Group events

Chat is text-only: `scripts/stream/ensure-chat-text-only.ts` pins `uploads: false` on both channel types and strips `upload-file`, `upload-attachment`, and `create-attachment` from every role. The `-owner` and `-any-team` attachment grants and the giphy command stay, because GIFs are attachments and `uploads: false` is what blocks files. It is dry-run by default; run it with `--apply` after any control-plane restore. In the app, the composer overrides `AttachmentSelector` to remove the remaining paperclip, and appointment-linked chats show a Documents hint.

### 2. Set Up Roles & Permissions

**Navigation:** Dashboard → Chat → Roles & Permissions

Every account, platform `ADMIN` and `STAFF` included, receives the standard Stream `user` role (`mapRoleToStream` in `lib/user.ts`); no account holds Stream's global `admin`, while event hosts receive channel-scoped `channel_moderator` grants on their own `team` channels (`assignRoles` in `actions/stream/chat/channel.action.ts` and `lib/stream/event-channel-service.ts`).

#### Role Mapping (`lib/user.ts`)

| App Role     | Global Stream Role | Channel-Scoped Role (Owned Group Events) | Effective Permissions                    |
| ------------ | ------------------ | ---------------------------------------- | ---------------------------------------- |
| `ADMIN`      | `user`             | —                                        | Read and send messages in joined threads |
| `STAFF`      | `user`             | —                                        | Read and send messages in joined threads |
| `CONSULTANT` | `user`             | `channel_moderator`                      | Moderate own group channels; standard DM |
| `LEARNER`    | `user`             | —                                        | Read and send messages in joined threads |
| `USER`       | `user`             | —                                        | Standard permissions                     |

Operators (`ADMIN`, `STAFF`) hold no extra Stream permission in the browser. Their moderation and support powers (report actions, bans, message removal) run in server routes that use the API-secret clients in `lib/stream-client.ts`, which bypass Stream's permission checks and are audited on our side. See `docs/stream/07-user-management.md` for the rollout step that downgrades operators who still hold `admin`.

### 3. Configure Chat Features

**Navigation:** Dashboard → Chat → Settings

Configure these features:

| Feature            | Status      | Purpose                          |
| ------------------ | ----------- | -------------------------------- |
| Message Search     | ✅ Enable   | Search chat history              |
| Push Notifications | ✅ Enable   | Mobile/browser notifications     |
| Typing Indicators  | ✅ Enable   | Real-time typing status          |
| Read Receipts      | ✅ Enable   | Message read status              |
| Reactions          | ✅ Enable   | Emoji reactions                  |
| Threads            | ✅ Enable   | Reply threading                  |
| URL Enrichment     | ✅ Enable   | Link previews                    |
| File Uploads       | ❌ Disabled | Text-only chat (script-enforced) |

### 4. Configure Video Settings

**Navigation:** Dashboard → Video → Settings

| Setting            | Recommended Value | Notes                   |
| ------------------ | ----------------- | ----------------------- |
| Default Call Type  | `default`         | Basic video calls       |
| Max Participants   | 100               | Adjust per needs        |
| Recording          | Optional          | Enable if needed        |
| Screen Sharing     | ✅ Enable         | For presentations       |
| Picture-in-Picture | ✅ Enable         | Multitasking            |
| Video Quality      | Auto              | Adapts to bandwidth     |
| Backstage Mode     | ✅ Enable         | Pre-call prep for hosts |

### 5. Security Settings

**Navigation:** Dashboard → Security

| Setting            | Value     | Purpose                     |
| ------------------ | --------- | --------------------------- |
| Token Validity     | 1 hour    | Automatic token expiry      |
| API Rate Limits    | Default   | Prevent abuse               |
| Webhook Signatures | ✅ Enable | Verify webhook authenticity |
| IP Allowlist       | Optional  | Restrict server IPs         |

---

## Code Integration

### Integration Checklist

Follow these steps to integrate Stream SDK into your Next.js application:

- [ ] **Step 1:** Environment variables added to `.env.local`
- [ ] **Step 2:** All 4 Stream packages installed
- [ ] **Step 3:** CSS styles imported in `providers/StreamProvider.tsx`
- [ ] **Step 4:** Token providers created (server actions)
- [ ] **Step 5:** StreamProvider component created
- [ ] **Step 6:** App wrapped with StreamProvider
- [ ] **Step 7:** Error boundary integrated
- [ ] **Step 8:** Connection verified in browser

### Step 1: Create Token Providers

**File:** `actions/stream/chat/stream.action.ts`

```typescript
"use server";

import { fetchUserDetails, mapRoleToStream } from "@/lib/user";
import { StreamClient } from "@stream-io/node-sdk";
import { StreamChat } from "stream-chat";

const apiKey = process.env.NEXT_PUBLIC_STREAM_API_KEY;
const apiSecret = process.env.STREAM_API_SECRET;

// Video token provider (Stream Video)
export const tokenProvider = async (userId: string) => {
  try {
    const userDetails = await fetchUserDetails(userId);

    if (!userDetails) throw new Error("User not found");
    if (!apiKey) throw new Error("Stream API key not configured");
    if (!apiSecret) throw new Error("Stream API secret not configured");

    const client = new StreamClient(apiKey, apiSecret);

    const exp = Math.round(Date.now() / 1000) + 60 * 60; // 1 hour
    const issued = Math.round(Date.now() / 1000) - 60; // 1 minute ago

    const streamRole = mapRoleToStream(userDetails.role);

    console.log(
      `Generating token for user ${userDetails.id} with role ${streamRole}`,
    );

    // Generate user token with the correct payload structure
    const token = client.generateUserToken({
      user_id: userDetails.id,
      exp,
      iat: issued,
    });

    return token;
  } catch (error) {
    console.error("Error generating token:", error);
    throw error;
  }
};

// Chat token provider (Stream Chat)
export const chatTokenProvider = async (userId: string) => {
  try {
    if (!apiKey) throw new Error("Stream API key not configured");
    if (!apiSecret) throw new Error("Stream API secret not configured");

    const userDetails = await fetchUserDetails(userId);
    if (!userDetails) throw new Error("User not found");

    const serverClient = StreamChat.getInstance(apiKey, apiSecret);
    const token = serverClient.createToken(userDetails.id);
    return token;
  } catch (error) {
    console.error("Error generating chat token:", error);
    throw error;
  }
};
```

**Key Points:**

- Server actions (must have `"use server"` directive)
- Tokens valid for 1 hour
- Separate providers for chat and video
- User validation before token generation

### Step 2: Create StreamProvider

**File:** `providers/StreamProvider.tsx` (already exists in codebase)

This provider manages both chat and video client connections. See the actual implementation in the file for complete details.

**Key Features:**

- Dual-client pattern (chat + video)
- Token caching (50-minute cache for 1-hour tokens)
- Connection state management
- Exponential backoff retry logic
- Error boundary integration

### Step 3: Wrap Application

**File:** `app/layout.tsx`

```typescript
import StreamProvider from "@/providers/StreamProvider";
import { headers } from "next/headers";

import { auth } from "@/lib/auth";

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await auth.api.getSession({ headers: await headers() });

  return (
    <html lang="en">
      <body>
        {session?.user?.id ? (
          <StreamProvider
            userId={session.user.id}
            enableChat={true}
            enableVideo={true}
          >
            {children}
          </StreamProvider>
        ) : (
          // Unauthenticated users don't need Stream
          children
        )}
      </body>
    </html>
  );
}
```

**Props:**

- `userId` - Authenticated user ID (required)
- `enableChat` - Enable chat client (default: true)
- `enableVideo` - Enable video client (default: true)

---

## Minimal Working Example

Complete minimal setup to verify Stream integration:

### 1. Environment Setup

```bash
# .env.local
NEXT_PUBLIC_STREAM_API_KEY=your_key
STREAM_API_SECRET=your_secret
DATABASE_URL=postgresql://...
```

### 2. Install Packages

```bash
npm install @stream-io/node-sdk @stream-io/video-react-sdk stream-chat stream-chat-react
```

### 3. Create Test Page

**File:** `app/stream-test/page.tsx`

```typescript
"use client";

import { useStreamConnection } from "@/providers/StreamProvider";

export default function StreamTestPage() {
  const { chatConnected, videoConnected, isConnecting, error } = useStreamConnection();

  return (
    <div className="p-8">
      <h1 className="text-2xl font-bold mb-4">Stream Connection Test</h1>

      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <span>Chat:</span>
          {isConnecting ? (
            <span className="text-yellow-600">Connecting...</span>
          ) : chatConnected ? (
            <span className="text-green-600">✅ Connected</span>
          ) : (
            <span className="text-red-600">❌ Disconnected</span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <span>Video:</span>
          {isConnecting ? (
            <span className="text-yellow-600">Connecting...</span>
          ) : videoConnected ? (
            <span className="text-green-600">✅ Connected</span>
          ) : (
            <span className="text-red-600">❌ Disconnected</span>
          )}
        </div>

        {error && (
          <div className="mt-4 p-4 bg-red-50 border border-red-200 rounded">
            <p className="text-red-700 font-medium">Error:</p>
            <p className="text-red-600 text-sm">{error}</p>
          </div>
        )}
      </div>
    </div>
  );
}
```

### 4. Test the Connection

1. Start dev server: `npm run dev`
2. Navigate to `/stream-test`
3. Check for green checkmarks
4. Open browser console for debug logs

**Expected Console Output:**

```
Connecting user user_123 to Stream Chat
Chat connection successful for user user_123
Video connection successful for user user_123
```

---

## Environment Validation

### Validation Function

Create a helper to validate environment variables at runtime:

**File:** `lib/env-validation.ts`

```typescript
export function validateStreamEnv() {
  const errors: string[] = [];

  // Check public API key
  const apiKey = process.env.NEXT_PUBLIC_STREAM_API_KEY;
  if (!apiKey) {
    errors.push("NEXT_PUBLIC_STREAM_API_KEY is not set");
  } else if (apiKey.length < 10) {
    errors.push("NEXT_PUBLIC_STREAM_API_KEY appears invalid (too short)");
  }

  // Check secret (server-side only)
  if (typeof window === "undefined") {
    const apiSecret = process.env.STREAM_API_SECRET;
    if (!apiSecret) {
      errors.push("STREAM_API_SECRET is not set");
    } else if (apiSecret.length < 20) {
      errors.push("STREAM_API_SECRET appears invalid (too short)");
    }

    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) {
      errors.push("DATABASE_URL is not set (required for user sync)");
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `Stream environment validation failed:\n${errors.join("\n")}`,
    );
  }

  return {
    apiKey,
    apiSecret: process.env.STREAM_API_SECRET,
    databaseUrl: process.env.DATABASE_URL,
  };
}
```

### Usage in Provider

```typescript
// providers/StreamProvider.tsx
import { validateStreamEnv } from "@/lib/env-validation";

export default function StreamProvider({ children, userId }: Props) {
  useEffect(() => {
    try {
      validateStreamEnv();
    } catch (error) {
      console.error("Environment validation failed:", error);
      setError(error.message);
    }
  }, []);

  // Rest of provider code...
}
```

### Startup Check Script

**File:** `scripts/check-stream-env.ts`

```typescript
import { validateStreamEnv } from "../lib/env-validation";

try {
  console.log("Checking Stream environment variables...");
  const env = validateStreamEnv();
  console.log("✅ All Stream environment variables are valid");
  console.log(`   API Key: ${env.apiKey.substring(0, 10)}...`);
} catch (error) {
  console.error("❌ Environment validation failed:");
  console.error(error.message);
  process.exit(1);
}
```

Run before deployment:

```bash
npx tsx scripts/check-stream-env.ts
```

---

## Common Setup Errors

### Error 1: "API Key Not Defined"

**Full Error:**

```
Error: NEXT_PUBLIC_STREAM_API_KEY is not set
```

**Cause:** Environment variable not loaded

**Solutions:**

1. **Check file exists:**

   ```bash
   ls -la .env.local
   ```

2. **Verify variable name:**

   ```env
   # ✅ Correct (with NEXT_PUBLIC_ prefix)
   NEXT_PUBLIC_STREAM_API_KEY=abc123

   # ❌ Wrong (missing prefix)
   STREAM_API_KEY=abc123
   ```

3. **Restart dev server:**

   ```bash
   # Kill existing process
   # Restart
   npm run dev
   ```

4. **Check Next.js environment:**
   ```typescript
   // In a client component
   console.log(process.env.NEXT_PUBLIC_STREAM_API_KEY); // Should not be undefined
   ```

### Error 2: "Invalid API Secret"

**Full Error:**

```
StreamChat error: Invalid API secret
```

**Cause:** Wrong secret or extra characters

**Solutions:**

1. **Verify secret from dashboard:**
   - Login to Stream dashboard
   - Navigate to App Settings
   - Copy secret exactly (no spaces)

2. **Check for quotes/spaces:**

   ```env
   # ❌ Wrong (has quotes)
   STREAM_API_SECRET="abc123"

   # ✅ Correct (no quotes)
   STREAM_API_SECRET=abc123
   ```

3. **Ensure using correct app:**
   - Dev environment → Dev app
   - Production environment → Production app

### Error 3: "Module Not Found"

**Full Error:**

```
Cannot find module 'stream-chat'
```

**Cause:** Package not installed or corrupted

**Solutions:**

1. **Reinstall packages:**

   ```bash
   rm -rf node_modules package-lock.json
   npm install
   ```

2. **Verify installation:**

   ```bash
   npm list stream-chat
   ```

3. **Check package.json:**

   ```json
   {
     "dependencies": {
       "stream-chat": "^8.57.6"
     }
   }
   ```

4. **Clear Next.js cache:**
   ```bash
   rm -rf .next
   npm run dev
   ```

### Error 4: "User Not Found"

**Full Error:**

```
Error: User not found
```

**Cause:** Database query failed or user doesn't exist

**Solutions:**

1. **Check DATABASE_URL is set:**

   ```bash
   echo $DATABASE_URL
   ```

2. **Verify user exists in database:**

   ```sql
   SELECT id, name FROM "User" WHERE id = '<user-uuid>';
   ```

3. **Check Prisma connection:**
   ```bash
   npx prisma db pull
   ```

### Error 5: CORS Errors

**Full Error:**

```
Access to fetch at 'https://stream-io-api.com' from origin 'http://localhost:3000'
has been blocked by CORS policy
```

**Cause:** Server-side code running on client

**Solutions:**

1. **Ensure server actions have directive:**

   ```typescript
   "use server"; // Must be at top of file

   export async function tokenProvider(userId: string) {
     // Server-only code
   }
   ```

2. **Don't call server actions from client imports:**

   ```typescript
   // ❌ Wrong (importing server code in client)
   import { tokenProvider } from "@/actions/stream.action";

   // ✅ Correct (use as callback)
   tokenProvider: () => tokenProvider(userId);
   ```

### Error 6: "Token Expired"

**Full Error:**

```
StreamChat error: Token expired
```

**Cause:** System time mismatch or token generation bug

**Solutions:**

1. **Check system time:**

   ```bash
   date
   # Should match current time
   ```

2. **Synchronize time (Linux):**

   ```bash
   sudo ntpdate pool.ntp.org
   ```

3. **Verify token expiry:**
   ```typescript
   const exp = Math.round(Date.now() / 1000) + 60 * 60; // 1 hour from now
   console.log("Token expires at:", new Date(exp * 1000));
   ```

---

## Next.js Specific Configuration

### App Router Setup

Stream SDK works with Next.js 13+ App Router.

**File Structure:**

```
app/
├── layout.tsx          # Wrap with StreamProvider
├── (authenticated)/    # Protected routes
│   └── chat/
│       └── page.tsx    # Chat UI
└── api/
    └── stream/
        └── sync/
            └── route.ts # Background sync endpoint
```

### Server Actions

Stream token generation **must** use server actions:

```typescript
// actions/stream/chat/stream.action.ts
"use server"; // Required!

export async function tokenProvider(userId: string) {
  // Server-only code
  const secret = process.env.STREAM_API_SECRET; // Safe here
  return client.createToken(userId);
}
```

**Why Server Actions?**

- Keeps API secret secure
- No CORS issues
- Better performance
- Type-safe

### Client Components

Components using Stream hooks must be client components:

```typescript
"use client"; // Required for hooks

import { useStreamConnection } from "@/providers/StreamProvider";

export function ChatComponent() {
  const { chatConnected } = useStreamConnection();
  // ...
}
```

### Environment Variables in Next.js

| Prefix         | Access          | Example                      |
| -------------- | --------------- | ---------------------------- |
| `NEXT_PUBLIC_` | Client + Server | `NEXT_PUBLIC_STREAM_API_KEY` |
| _(none)_       | Server only     | `STREAM_API_SECRET`          |

**Loading Order:**

1. `.env.local` (local development, gitignored)
2. `.env.development` (development defaults)
3. `.env.production` (production defaults)
4. `.env` (all environments)

### Middleware Considerations

If using Next.js middleware for auth:

```typescript
// middleware.ts
export function middleware(request: NextRequest) {
  // Don't block Stream API calls
  if (request.nextUrl.pathname.startsWith("/api/stream")) {
    return NextResponse.next();
  }

  // Your auth logic
}
```

### Edge Runtime Compatibility

⚠️ Stream SDK is **not compatible** with Edge Runtime.

```typescript
// app/api/stream/token/route.ts
// ❌ Don't use edge runtime
// export const runtime = "edge";

// ✅ Use Node.js runtime (default)
export async function GET(request: Request) {
  const token = await tokenProvider(userId);
  return Response.json({ token });
}
```

---

## Development vs Production

### Development Setup

```env
# .env.local (never commit!)
NEXT_PUBLIC_STREAM_API_KEY=dev_key_123
STREAM_API_SECRET=dev_secret_456
DATABASE_URL=postgresql://localhost:5432/familiarise_dev
```

**Best Practices:**

- Use separate Stream app for development
- Shorter token expiry for testing (e.g., 10 minutes)
- Enable debug logging
- Test token refresh logic

### Production Setup

```env
# Set in deployment platform (Vercel, Railway, etc.)
NEXT_PUBLIC_STREAM_API_KEY=prod_key_789
STREAM_API_SECRET=prod_secret_012
DATABASE_URL=postgresql://prod-host:5432/familiarise
STREAM_SYNC_SECRET=random_secure_64_char_string
```

**Security Checklist:**

- [ ] Different API keys for dev/prod
- [ ] API secret never exposed to client
- [ ] HTTPS enforced
- [ ] Sync endpoint protected with secret
- [ ] Rate limiting enabled
- [ ] Error monitoring configured (Sentry)
- [ ] Token expiry appropriate (1 hour)
- [ ] Database connection pooling enabled

### Deployment Platforms

#### Vercel

```bash
# Set environment variables
vercel env add NEXT_PUBLIC_STREAM_API_KEY production
vercel env add STREAM_API_SECRET production
vercel env add DATABASE_URL production
```

#### Railway

```bash
# Set via dashboard or CLI
railway variables set NEXT_PUBLIC_STREAM_API_KEY=xxx
railway variables set STREAM_API_SECRET=xxx
```

---

## Next Steps

**Setup complete? Move to:**

1. **Understand the architecture:** [01. Architecture Overview](./01-architecture.md)
2. **Learn provider internals:** [03. Provider & Authentication](./03-provider-authentication.md)
3. **Implement chat:** [04. Chat Implementation](./04-chat-implementation.md)
4. **Add video calls:** [05. Video Implementation](./05-video-implementation.md)
5. **Recording & Webhooks:** [13. Recording & Webhooks](./13-recording-webhooks.md)

**Troubleshooting:** [Troubleshooting Guide](./troubleshooting.md)

---

## Deprecated & Superseded Approaches

- **`NEXTAUTH_SECRET` / `NEXTAUTH_URL`**: Replaced by `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`.
- **`.github/workflows/stream-webhook-drift.yml`**: it compared only the event list, never the hook's enabled flag or URL, and ran on budget-blocked GitHub Actions. Superseded by the ticker job `stream-control-plane-drift`, which covers the whole contract.
- **Manual dashboard clicks for call-type grants and app settings**: Superseded by `scripts/stream/ensure.ts` (`ensure-app-settings.ts` and `harden-unused-call-types.ts` write pre-image backups to `.stream-backups/`, while `ensure-call-type-grants.ts` writes a drift snapshot to `os.tmpdir()` when settings drift is detected and verifies post-write state).
- **Dashboard-toggled chat file uploads**: Superseded by `scripts/stream/ensure-chat-text-only.ts`, which pins `uploads: false` and strips the base attachment grants on `messaging` and `team` (with `.stream-backups/channel-type-<name>-<timestamp>.json` pre-images); re-run it with `--apply` after any control-plane restore.

---

← [01. Architecture](./01-architecture.md) | [Next: Provider & Authentication](./03-provider-authentication.md) →
