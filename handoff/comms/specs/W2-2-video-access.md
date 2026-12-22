# W2-2 Video access: build spec

Status: draft for the owner's review. Written 2026-12-19 against branch `claude/modest-babbage-4yhwd1` at `c26912aae`.
Nothing here has been applied to Stream or the repository. Stream was read only (`video_get_call_type default`, `video_list_call_types`, `app_list_roles`).

Decisions already made (not reopened here): interactive WebRTC on the `default` call type with a 200-seat cap; no HLS and no `livestream` type; every Stream setting goes through `lib/stream/control-plane-contract.ts`; a `viewer` call role; system-owned calls with a host role; recording consent is opt-in and fails closed; the web video SDK upgrade ships with this work; a separate Mumbai production app will exist later; chat membership belongs to the `ChatChannel` ledger work (PR #3604) and is out of scope.

---

## 1. Facts from code

### 1.1 How a call is created and who owns it

- Only the server creates a call. `buildRoomCallPlan` builds one `getOrCreate` payload for both first provisioning and reopen (`lib/meetings/call-provisioning.ts:597-650`).
- The creator is a person: `created_by_id: authorUserId` (`call-provisioning.ts:633`), where `authorUserId = profile?.hostUserIds[0] ?? authorized.userId` (`call-provisioning.ts:607`). `hostUserIds[0]` is the occurrence's assigned host if there is one, else the plan owner (`resolveHostIdentitySets`, `call-provisioning.ts:266-302`). If no host resolves, the caller who triggered provisioning becomes the creator, with only a warning (`call-provisioning.ts:608-613`).
- Every pre-added member gets `call_member`, hosts included (`call-provisioning.ts:405-412`). For a 1:1, the learners are pre-added too (`resolveGuestUserIds`, `call-provisioning.ts:304-322`). For a webinar or class, confirmed buyers are pre-added as `call_member` after payment (`addSeatHoldersToOpenCalls`, `lib/meetings/seat-call-members.ts:17-36`, called from `lib/payments/webhooks/ensure-channels.ts:100`).
- So the creator's extra power comes only from Stream's `-owner` grants. The docs say so: "`created_by_id`: plan owner / assigned consultant (granting creator `-owner` permission variants)" (`docs/stream/05-video-implementation.md:26`) and "the call creator ... holds the `-owner` variant of `mute-users` through the `call_member` role ... nothing for a second host who is neither" (`05-video-implementation.md:277`).
- Every call is `default` (`lib/stream/call-cid.ts:24`). The webhook accepts only that type (`.claude/skills/stream/SKILL.md:59`).

### 1.2 Call roles and grants (live, read on 2026-12-19, app `1366319`)

Live `default` call type (`video_get_call_type default`):

| Role | Live grants |
| --- | --- |
| `user`, `guest` | none |
| `call_member` | `create-call-reaction`, `join-call`, `join-call-any-team`, `mute-users-owner`, `pin-call-track-owner`, `read-call`, `screenshare`, `send-audio`, `send-call-data`, `send-closed-captions`, `send-event`, `send-video`, `transcode` |
| `co_presenter` (custom, scope `video:default`) | `create-call-reaction`, `join-backstage`, `join-call`, `list-recordings`, `mute-users`, `pin-call-track`, `read-call`, `screenshare`, `send-audio`, `send-closed-captions`, `send-event`, `send-video` |
| `admin` (the server) | everything incl. `start-recording`, `end-call`, `kick-user`, `update-call-*` |

- No client role holds `start-recording`, `stop-recording`, `end-call`, `kick-user`, `block-user` or any `update-call*` grant. Recording, ending, kicking and permission changes are server-only today.
- App roles (`app_list_roles`): `host` and `speaker` exist as Stream built-ins with no scopes; there is no `viewer` role. `co_presenter` is the only custom role.
- Other call types (`audio_call`, `audio_room`, `development`, `livestream`, `agent`) exist and are hardened to staff-only by `hardenedUnusedTypeGrants` (`control-plane-contract.ts:201-228`).
- The contract for `call_member` is derived from what Stream holds now, minus a deny list (`intendedDefaultCallTypeGrants`, `control-plane-contract.ts:295-317`). So any grant Stream adds later, or one that is not on the deny list (`send-call-data`, `transcode`, `join-call-any-team`), is kept silently. `co_presenter` is an exact list (`CO_PRESENTER_GRANTS` and `matchesCoPresenterGrants`, `control-plane-contract.ts:326-349`).
- Docs are stale: `docs/stream/05-video-implementation.md:283-289` says `kick-user-owner` and `block-user-owner` are still live on `call_member`; the live read shows they are gone. The comment at `lib/stream/recording-consent.ts:159-171` says `call_member` still holds `start-recording`; it does not.

### 1.3 How tokens are minted

- One user token per person, no role inside it. `tokenProvider` (`actions/stream/chat/stream.action.ts:97-128`) calls `generateVideoToken` (`lib/stream-client.ts:138-151`): `user_id`, `exp` (1 hour, `lib/stream/token-ttl.ts:7`), `iat` 60 s back. No `call_cids`, no role claim. Per-call tokens were removed on purpose (`lib/stream-client.ts:124-129`).
- The gate is `assertCanMintToken` (`stream.action.ts:35-88`): same user as the session, not banned, not erased, and `STREAM_DATA_PROCESSING` consent.
- Every person's Stream app role is `user` (`mapRoleToStream`, `lib/user.ts:58-60`; `toStreamUser`, `lib/stream/user-payload.ts:22-29`).
- So the role a person has in a call is set only by call membership, written by the server.

### 1.4 Role per person kind at join

Access is decided by `resolveMeetingAccess` (`lib/meetings/access.ts:288-524`); the join route writes the call role (`app/api/meetings/[meetingId]/join/route.ts:94-166`).

| Person | Access result | Call role written | Extra per-user write |
| --- | --- | --- | --- |
| Plan owner or occurrence host | `host` (`access.ts:448-457`) | `call_member` (`join/route.ts:94`) | 1:N: grant `send-audio`, `send-video`, `screenshare` (`join/route.ts:151-157`) |
| Accepted presenter collaborator (`CO_HOST`, `CO_INSTRUCTOR`, `lib/collaborators/roles.ts:7-10`) | `host` + `coPresenter` (`access.ts:478-483`) | `co_presenter`; falls back to `call_member` on a 400 (`join/route.ts:126-139`) | publish grant as above |
| Speaking crew (`GUEST_SPEAKER`, `GUEST_LECTURER`, `TEACHING_ASSISTANT`, `roles.ts:23-27`) | `participant` + `speakingCrew` (`access.ts:484-487`) | `call_member` | publish grant |
| Other crew (`MODERATOR`, `TECHNICAL_SUPPORT`, `CONTENT_CREATOR`) | `participant` | `call_member` | 1:N: publish revoked (`join/route.ts:158-165`) |
| Learner, 1:1 (live seat) | `participant` (`access.ts:490-505`) | `call_member` | none: full publish |
| Learner, webinar or class (paid seat, `paidParticipant`) | `participant` | `call_member` | publish revoked |
| Organisation owner, maintainer or other operator with no seat and no expert role on the plan | refused (`access.ts:507-516`) | none | none |
| Organisation-funded learner | same as a learner (seat decides) | `call_member` | as learner |
| Platform staff, support | refused; support joins chat only (`lib/stream/support-intervention.ts:3-4`) | none | none |

A webinar or class room also sets per call: backstage on with `join_ahead_time_seconds: 900`, mic and camera off by default, and `access_request_enabled: true` (`lib/meetings/room-ready.ts:118-142`).

### 1.5 What a learner can do in a call today

- 1:1: publish audio, video and screen share (role grants). Cannot mute others (only the creator's `-owner` grant does). Cannot end, record or kick.
- Webinar or class: the join route revokes publish each time the learner goes through `/join`. The learner can request to speak (`call.requestPermissions`, `app/meetings/[id]/components/StageControls.tsx:131`); a host grants through `POST /api/meetings/[meetingId]/stage` (`stage/route.ts:136-155`), default `send-audio` + `send-video`.
- Gap found: the learner's role, `call_member`, holds publish. The mute is a per-user override written by `/join`. A buyer pre-added by `addSeatHoldersToOpenCalls` already holds `join-call` and publish before any `/join`. A client that calls `call.join()` directly (the call id is `occurrence-<occurrenceId>`, `call-cid.ts:51-63`) skips the revoke, the join window, the dispute freeze (`access.ts:493-505`) and the recording notice. The same holds for a 1:1 learner pre-added at provisioning.

### 1.6 Recording: who starts it, consent, what happens without it

- Start: `POST /api/stream/recordings/start` (`app/api/stream/recordings/start/route.ts:82-294`). Caller must have an expert profile (`:90`) and be the plan owner, the occurrence host or an accepted presenter (`isAppointmentOwner`, `lib/stream/recording-utils.ts:69-87`). The plan must have `recordingEnabled` (default `false` on every plan, `prisma/schema.prisma:3835,3997,4264,4395`). The server starts it as admin (`RecordingService.startRecording`, `recording-service.ts:140-162`).
- Stop: same owner gate (`app/api/stream/recordings/stop/route.ts:34,141-146`).
- Consent storage: `RecordingConsent` row per room and person, `GRANTED` or `DECLINED`, with `decidedAt` and `noticeVersion` (`prisma/schema.prisma:5558-5586`; writer `recordRecordingConsent`, `lib/stream/recording-consent.ts:95-116`). It is keyed to `Meeting.id`, so a reopen keeps it.
- Two regimes (`consentRegimeFor`, `recording-consent.ts:47-52`): 1:1 is `OPT_OUT`; webinar and class are `ACKNOWLEDGE`.
- What the server refuses: start is refused only if some row is `DECLINED`, in a 1:1 only (`getRecordingBlock`, `recording-consent.ts:173-191`; the claim re-checks it in SQL, `start/route.ts:228-249`). A person with no row counts as consenting. A group session is never blocked. A group `DECLINED` answers 409 "cancel your booking for a refund" (`recording-consent/route.ts:233-244`).
- A mid-call decline in a 1:1 stops the recording and the file is discarded (`recording-consent/route.ts:254-260`; `docs/decisions/2026-08-13-mid-session-recording-decline.md`).
- Hosts and presenters are never asked (`recording-consent/route.ts:58-67, 191-203`). Speaking crew are asked like attendees.
- The lobby blocks the Join button until a decision exists (`MeetingSetup.tsx:533`), but if the notice fails to load it fails open: "Never trap someone in the lobby ... failing open here cannot cause an unconsented recording" (`RecordingConsentNotice.tsx:66-79`). That claim is only true for `DECLINED`; with opt-out, no row means recording is allowed.
- The upload path is already opt-in: a 1:1 upload needs every learner seat `GRANTED` and no `DECLINED` (`lib/stream/recording-upload.ts:237-245`). Live and uploaded recordings follow different rules today.

### 1.7 Web video SDK

- Installed: `@stream-io/video-react-sdk` `1.44.1` (`package.json:77`), which pulls `@stream-io/video-client` `1.63.0`. Server: `@stream-io/node-sdk` `0.8.15` (`package.json:76`).
- Latest stable on npm (2026-12-19): `@stream-io/video-react-sdk` `1.48.1` (2026-12-18), client `1.69.0`. A `2.0.0-beta.5` line exists (main-branch changelog, 2026-12-07); it is beta, do not adopt. Node SDK latest is `0.9.10`.
- Changelog 1.44.1 to 1.48.1 (read from the published package's `CHANGELOG.md`): no entry marked breaking. Items that touch this repo:
  - 1.47.0 adds `hls.js` as a dependency (HLS playback for livestream viewers). We do not use HLS, but the meeting chunk may grow. Needs a bundle check in the owner's build.
  - 1.45.0 / client 1.65.0: "apply staff-managed call settings for screen share, mic and noise cancellation". Could change how call settings we send (`room-ready.ts`) are applied on the client. Needs a browser check of mic-off defaults in 1:N.
  - client 1.64.0: "handle tokenProvider rejection during reconnect token refresh". Our provider returns a refusal object, not a throw (`stream.action.ts:103`, `providers/StreamProviderImpl.tsx:449`). Check the adapter still maps a refusal to a rejection.
  - client 1.69.0: "send transcode mode intent on join". `call_member` holds `transcode`; transcoding is `disabled` on the type. Removing the grant must be drilled.
  - client 1.64.0 "deps: bump toolkit packages to the .mjs/.cjs builds". Netlify functions load bundles in plain Node (`__tests__/maintenance/netlify-function-bundles.test.ts`); the video SDK is client-only, but run that test.
  - 1.48.0: `useRequestPermission` shared with React Native. Our `StageControls` uses `call.requestPermissions` directly; no change needed.
- Node SDK 0.9.0 is breaking ("remove date transformer"): API dates may come back as strings, not `Date`. Many server paths read call and session times (`settle-attendance.ts`, `session-handlers.ts`). Keep the node SDK out of this workstream (see question Q7).

---

## 2. Gaps

| # | Severity | Gap | Evidence |
| --- | --- | --- | --- |
| G1 | P1 | A webinar or class learner holds publish through the role; the mute is a per-user override that only `/join` writes. A pre-added buyer can join directly and talk, show camera and screen share to up to 200 people, outside the join window and past a dispute freeze. | `seat-call-members.ts:30-36`, `join/route.ts:158-165`, live `call_member` grants, `access.ts:493-505` |
| G2 | P1 | Recording consent is opt-out. A 1:1 learner with no row is recorded. A group attendee cannot decline at all. The notice fails open on a load error. The owner's rule is opt-in, fail closed. | `recording-consent.ts:173-191`, `recording-consent/route.ts:233-244`, `RecordingConsentNotice.tsx:66-90` |
| G3 | P2 | Calls are owned by a person. The creator holds mute-anyone and pin-anyone through `-owner` grants. A second host (owner when an occurrence host is assigned, or the reverse) has no mute; a host who stops being host keeps creator power in calls made before. I found no code that rewrites call members on host reassignment (searched `lib/booking`, `lib/meetings`); not verified end to end. | `call-provisioning.ts:607,633`, `05-video-implementation.md:277` |
| G4 | P2 | The `call_member` contract is a deny list over live state, so unknown grants survive (`send-call-data`, `transcode`, `join-call-any-team` today). The same contract cannot be stamped onto a fresh Mumbai app: `intendedDefaultCallTypeGrants` only filters what already exists. | `control-plane-contract.ts:295-317` |
| G5 | P2 | Pre-added 1:1 members can join directly without `/join`, skipping the join window and the recording notice. | `call-provisioning.ts:405-412` |
| G6 | P2 | Speaking crew and presenters are publishers but are never asked (presenters) or are asked as attendees (crew); a host's own consent is never stored. Under opt-in, every person whose voice or face is in the file needs a record. | `recording-consent/route.ts:58-67` |
| G7 | P3 | `co_presenter` holds `list-recordings`, so a co-presenter's client can list Stream's raw recording links for the call, outside `viewerPlaybackAccess` and the delete and refund rules. | live grants, `CO_PRESENTER_GRANTS` `control-plane-contract.ts:326-339` |
| G8 | P3 | Docs and comments are stale (kick and block; `start-recording` on `call_member`). | `05-video-implementation.md:283-289`, `recording-consent.ts:159-171` |
| G9 | P3 | SDK is four minor versions behind with recovery fixes for iOS audio, ICE and reconnect token refresh. | §1.7 |

No P0 found: no client role can start a recording, end a call or change permissions (live read).

---

## 3. Design

### 3.1 Roles on `default`

Four call roles a person can hold, all written only by the server:

- `host`: the plan owner and the occurrence host. Stream's built-in `host` role, given grants on `default` for the first time. If the drill shows it carries hidden behaviour, use a custom `session_host` with the same grants (same pattern as `co_presenter`).
- `co_presenter`: accepted `CO_HOST` / `CO_INSTRUCTOR`. Unchanged except `list-recordings` removed (G7).
- `call_member`: a 1:1 learner and speaking crew. Publish, no moderation.
- `viewer` (new custom role, scope `video:default`): webinar and class learners and non-speaking crew. Join and watch, react, ask to speak. No publish.

Calls become system-owned: `created_by_id` is a fixed server user (`system-video`, upserted once, never a member, never given a token). So no person holds `-owner` power, and a host leaving or being removed changes nothing about the call.

### 3.2 Role and grant matrix

| Capability | host | co_presenter | call_member | viewer | Enforced by |
| --- | --- | --- | --- | --- | --- |
| Join | yes | yes | yes | yes | role grant `join-call` + `/join` writes membership |
| Join backstage (before Go live) | yes | yes | no | no | `join-backstage` |
| Publish audio, video | yes | yes | yes | no (stage grant adds audio, video) | role grant; `/stage` per-user grant |
| Screen share | yes | yes | yes | no | role grant |
| Mute others | yes | yes | no | no | `mute-users` |
| Pin | yes | yes | no | no | `pin-call-track` |
| End for everyone | via server route | via server route | no | no | `/end` checks `access.role === "host"` (`end/route.ts:31`) |
| Start or stop recording | via server route | via server route | no | no | `/recordings/start|stop` + consent gate |
| Kick, block, change roles or settings | no (server only, conduct doors) | no | no | no | admin only |
| See participants | yes | yes | yes | yes | `read-call` (the SFU sends participant state to every member; the UI may hide the list from viewers, the server cannot) |
| Reactions | yes | yes | yes | yes | `create-call-reaction` |
| List recordings at Stream | no | no (removed) | no | no | playback goes through our routes only |

### 3.3 Ownership model

- `buildRoomCallPlan` sets `created_by_id: SYSTEM_VIDEO_USER_ID` and members with their real roles: hosts as `host`, learners as `call_member` (1:1) or `viewer` (1:N).
- `/join` writes the role the server decides on every visit (it already does). It stops writing per-user publish revokes for 1:N learners: the `viewer` role is the default. It keeps the per-user grant for speaking crew only if crew stay `call_member`; simpler: speaking crew get `call_member`, other crew get `viewer`.
- `addSeatHoldersToOpenCalls` pre-adds buyers as `viewer`, not `call_member`. That closes G1 even for a direct SDK join.
- Host reassignment: the join route writes `host` for whoever is host now. A former host who is no longer on the booking is removed from the call by the existing revocation drives (collaborators: `collaborator-access.ts:222-245`). Add the same for an occurrence host change (small: one `update_members` to `remove_members` after the reassignment commits, through the outbox kind that fits). Confirm the reassignment writer during build; I did not find it.
- Old calls already created by a person keep that creator until they end. The creator's `-owner` grants vanish when the contract stops granting them (step 3 of rollout), so old calls lose creator mute; their hosts regain mute through the `host` role at their next `/join`.

### 3.4 Consent rule (opt-in, fails closed)

Per person per room (the existing `RecordingConsent` row, keyed by `Meeting.id`; no schema change for the core rule).

- A person's audio or video may be in a recording only if that person has a `GRANTED` row for that room. No row means no.
- 1:1: `/recordings/start` requires `GRANTED` from every live learner seat and no `DECLINED` (the same predicate the upload gate uses, `recording-upload.ts:237-245`; move it to one shared function). The host's own start is their consent; store a `GRANTED` row for the host when they start (see Q3).
- Webinar or class: `/recordings/start` requires `GRANTED` from every person who can publish at that moment: hosts other than the starter, co-presenters, speaking crew and any learner holding a stage grant. Viewers who have not granted stay viewers and are not in the file because they publish nothing (to confirm in drill D6: the composite layout must not draw tiles for non-publishing viewers). `/stage` refuses to grant publish to a person without `GRANTED` while a recording runs (answer `RECORDING_CONSENT_REQUIRED`, the UI asks the person first).
- A group `DECLINED` is now allowed: the person stays in as a viewer; if they held a stage grant it is revoked. No refund message.
- A decline mid-call in a 1:1 keeps today's rule (stop and discard). In a group it revokes that person's publish; the recording continues without them (their earlier part stays in the file; see Q2).
- What the UI shows: lobby notice with two equal buttons, "Allow recording" and "Don't record me"; Join is never blocked by the notice. A failed load shows "We could not load the recording choice; you will not be recorded" and joins with no row. In call: the REC pill, and for anyone without `GRANTED`, a "You are not being recorded" line. Hosts see "Waiting for consent from 1 person" on the record button (never naming who).
- What the server refuses: start with any required `GRANTED` missing (`RECORDING_CONSENT_MISSING`); stage grant to a non-consenting person while recording; any client-side start (no grant exists).
- Bump `RECORDING_NOTICE_VERSION` to 2 (`recording-consent.ts:30`); a v1 `GRANTED` row stays valid only if Q4 says so.

### 3.5 Contract diff (`lib/stream/control-plane-contract.ts`)

Replace the derived deny-list for `default` with an explicit allow-list for every role, so the same contract can be written onto an empty Mumbai app and the drift check catches any extra grant.

```diff
--- a/lib/stream/control-plane-contract.ts
+++ b/lib/stream/control-plane-contract.ts
@@ imports
 import {
   CALL_MEMBER_ROLE,
   CO_PRESENTER_CALL_ROLE,
+  HOST_CALL_ROLE,
+  VIEWER_CALL_ROLE,
 } from "@/lib/stream/call-cid";
@@ The `default` call type
-/** The grants the `default` call type must hold, derived from what it holds now. */
-export function intendedDefaultCallTypeGrants(
-  existing: Record<string, string[]>,
-): Record<string, string[]> {
-  ... (deny-list filter over existing grants)
-}
+/** Roles a person can hold in a call; each holds exactly these grants on `default`. */
+export const HOST_GRANTS = [
+  "create-call-reaction",
+  "join-backstage",
+  "join-call",
+  "mute-users",
+  "pin-call-track",
+  "read-call",
+  "screenshare",
+  "send-audio",
+  "send-event",
+  "send-video",
+];
+export const CALL_MEMBER_GRANTS = [
+  "create-call-reaction",
+  "join-call",
+  "read-call",
+  "screenshare",
+  "send-audio",
+  "send-event",
+  "send-video",
+];
+export const VIEWER_GRANTS = [
+  "create-call-reaction",
+  "join-call",
+  "read-call",
+];
+
+/** Exact grants per role on `default`; staff roles keep what they hold, `user` and `guest` hold none. */
+export function intendedDefaultCallTypeGrants(
+  existing: Record<string, string[]>,
+): Record<string, string[]> {
+  const grants: Record<string, string[]> = {};
+  for (const role of STAFF_ROLES) if (existing[role]) grants[role] = existing[role];
+  for (const role of NON_MEMBER_CALL_ROLES) grants[role] = [];
+  grants[HOST_CALL_ROLE] = HOST_GRANTS;
+  grants[CO_PRESENTER_CALL_ROLE] = CO_PRESENTER_GRANTS;
+  grants[CALL_MEMBER_ROLE] = CALL_MEMBER_GRANTS;
+  grants[VIEWER_CALL_ROLE] = VIEWER_GRANTS;
+  return grants;
+}
@@ co_presenter
 export const CO_PRESENTER_GRANTS = [
   "create-call-reaction",
   "join-backstage",
   "join-call",
-  "list-recordings",
   "mute-users",
   "pin-call-track",
   "read-call",
   "screenshare",
   "send-audio",
-  "send-closed-captions",
   "send-event",
   "send-video",
 ];
+
+/** Custom app roles the `default` call type needs; ensure creates them with scope `video:default`. */
+export const CUSTOM_CALL_ROLES = [CO_PRESENTER_CALL_ROLE, VIEWER_CALL_ROLE] as const;
```

Notes on the diff:
- `STAFF_ROLES` already exists (`control-plane-contract.ts:210-216`); `admin` keeps its live grants because the server acts as admin.
- Removed from `call_member` vs live: `join-call-any-team`, `mute-users-owner`, `pin-call-track-owner`, `send-call-data`, `send-closed-captions`, `transcode`. Closed captions and transcription are `disabled` on the type, so `send-closed-captions` does nothing today. `send-event` is kept for raise-hand and stage events; confirm in drill D4 that viewers do not need it for `requestPermissions`.
- `ADMITTED_ROLE_REVOKED_PERMISSIONS`, `SERVER_ONLY_CALL_STRUCTURE`, `SERVER_ONLY_CALL_MODERATION` stay as test oracles: a test asserts no allow-list contains any of them in any scope.
- `lib/stream/call-cid.ts` gains `HOST_CALL_ROLE = "host"`, `VIEWER_CALL_ROLE = "viewer"`, `SYSTEM_VIDEO_USER_ID = "system-video"`. `STREAM_CALL_MEMBER_ROLES` (`lib/stream/video-contracts.ts:29-35`) gains both roles, or every membership write fails validation.
- `control-plane-drift.ts:109-133` checks every role in `CUSTOM_CALL_ROLES` exists, not just `co_presenter`.
- `scripts/stream/ensure.ts` creates missing custom roles (it already does for `co_presenter`, `ensure.ts:128-139`); `ensure-call-type-grants.ts` writes the new allow-lists, keeps its dry-run default, pre-image backup and re-read.

### 3.6 Rollout order

Stream first for additive changes, code next, Stream again for removals. Reason: a role must exist on Stream before the server writes a member with it (a write with an unknown role fails with 400, which today drops a presenter to `call_member`, `join/route.ts:126-139`). Removals go last so no live call loses a power before the code that replaces it is live.

1. Apply A (owner approves; additive only): create `viewer`; give `host` and `viewer` their grants on `default`; create user `system-video`. Nothing in the live app uses them yet, so no live call changes.
2. Deploy code (PRs 2 and 3): new members get `host` / `viewer`; new calls are system-owned; consent is opt-in. Old calls keep working: their creator still has `-owner` grants, their learners still have per-user revokes, and `/join` writes the new role on the next visit.
3. Wait until no call created before step 2 is open (`video_query_calls` with `created_by_user_id != system-video` and `ended_at` missing; max room is 12 h, `SKILL.md:104`).
4. Apply B (owner approves; removals): `call_member` to its allow-list (drops `-owner` mute and pin, `send-call-data`, `transcode`, `join-call-any-team`), `co_presenter` loses `list-recordings` and `send-closed-captions`. Drift check goes green.
5. Mumbai app: run `ensure.ts` and `ensure-call-type-grants.ts --apply` once against it; the explicit lists make the result identical.

### 3.7 Drills after each apply (throwaway users and calls only, ids prefixed `drill-w22-`)

The owner runs them or approves each write; Stream stays read-only for me.

- D1 (after A): `getCallType default` shows the four role lists exactly; `listRoles` shows `viewer` with scope `video:default`.
- D2: create `drill-w22-<n>` call owned by `system-video` with a `host` member and a `viewer` member. As host user: `join`, publish, `muteAllUsers`, pin works; `endCall` and `startRecording` are refused.
- D3: as viewer: `join` works; `camera.enable()` and `screenShare.enable()` are refused by the SFU; `requestPermissions(send-audio)` reaches the host.
- D4: server `updateUserPermissions` grant to the viewer: viewer can publish audio; revoke: stops. Check whether `send-event` is needed for the request.
- D5: remove the host member, then call `get()`: call still exists, other members still join; `system-video` holds nothing.
- D6: start a server recording with one publishing host and one silent viewer; read the file: no tile or name for the viewer. If the layout draws them, add `layout.options` to hide non-publishers or treat group consent as everyone (Q1).
- D7 (after B): a `call_member` created before B cannot mute others; `transcode` removal does not break join on SDK 1.48.1.
- Clean up: `endCall` and `deleteCall` on every drill call; delete drill users.

---

## 4. Collaborator and organisation scope

| Person | May join | Call role | Can do |
| --- | --- | --- | --- |
| Host expert (plan owner or occurrence host) | yes, from 15 min before | `host` | publish, share, mute, pin, go live, end, start and stop recording (consent rules), stage grants |
| Accepted co-presenter (`CO_HOST`, `CO_INSTRUCTOR`) | yes | `co_presenter` | same as host in the room; end and record through server routes (today's rule, `roles.ts:12`) |
| Speaking crew (`GUEST_SPEAKER`, `GUEST_LECTURER`, `TEACHING_ASSISTANT`) | yes | `call_member` | publish and share; no mute; must grant consent to be on a recorded stage |
| Other crew (`MODERATOR`, `TECHNICAL_SUPPORT`, `CONTENT_CREATOR`) | yes | `viewer` | watch, react, ask to speak |
| Removed or ended collaborator | no (`fenceCollaboratorGrant`, `join/route.ts:226-247`) | removed; kept as `viewer` only if they hold a paid seat | nothing beyond their seat |
| Organisation owner or maintainer (no seat, not the expert) | no | none | nothing in the room (Q5) |
| Organisation-funded learner | yes, on their seat | `call_member` (1:1) or `viewer` (group) | same as an individual learner |
| Individual learner | yes, on a live (1:1) or paid (group) seat | `call_member` (1:1) or `viewer` (group) | 1:1: publish, share; group: watch, react, ask to speak, Q&A |
| Platform staff | no | none | ops through server routes only (Q5) |
| Support | no; chat only | none | chat intervention only |

---

## 5. Research

### Indian market

- DPDP Act 2023, section 6(1): consent must be "free, specific, informed, unconditional and unambiguous with a clear affirmative action", not inferred from inaction ([dpdpa.com s.6](https://dpdpa.com/dpdpa2023/chapter-2/section6.html), [Taxmann](https://www.taxmann.com/post/blog/lawful-processing-and-consent-under-dpdp-act)). The fiduciary carries the burden of proving consent ([Bar and Bench](https://www.barandbench.com/law-firms/view-point/opt-in-consent-digital-personal-data-protection-act-granular-specific-approach)).
- DPDP Rules 2025, Rule 3: itemised notice, specific purpose, and withdrawal as easy as giving consent; withdrawal does not undo earlier lawful processing ([PIB](https://pib.gov.in/PressReleasePage.aspx?PRID=2190655), [DSCI consent management](https://www.dsci.in/files/content/documents/2025/consent-management.pdf), [Khaitan](https://www.khaitanco.com/sites/default/files/2025-11/ERGO%20-%20Digital%20Personal%20%20Data%20Protection%20Rules%20-%2015%20November%202025.pdf)).
- Indian live classes: Unacademy learners are listeners by default; "Raise Hand" gives audio only, the educator accepts, and the educator can turn it off ([Unacademy help](https://unacademy.com/helpcenter/category/81000187743/article/81000394019), [asking doubts](https://unacademy.com/helpcenter/category/81000187579/article/81000382727)). I found no public recording-consent flow for Physics Wallah, Vedantu, Topmate or Scaler; upGrad's policy mentions call recordings for prospects and proctoring video, not live-class consent ([upGrad privacy](https://upgrad.com/privacy)).
- Standard: learners watch and speak only when let in; recording is disclosed but rarely opt-in. DPDP's "clear affirmative action" points to opt-in for a recording of the person.

### Foreign market

- Zoom: host and co-host; only the host ends for all; co-hosts can record; a recording disclaimer asks participants to consent or leave, but the recording runs either way ([Illinois](https://answers.illinois.edu/128359), [Michigan](https://teamdynamix.umich.edu/TDClient/30/Portal/KB/Article/1334/Host-and-Co-Host-Controls-in-a-Zoom-Meeting), [Zoom community](https://community.zoom.com/t5/Meetings/Recording-notification-prompts/m-p/161641)).
- Microsoft Teams explicit recording consent: once recording starts, everyone else is muted with camera and sharing off until they agree; "No" gives a view-only experience; consent is in the attendance report ([Microsoft Learn](https://learn.microsoft.com/en-us/microsoftteams/participant-agreement-recording-transcription)). This is the closest match to this design.
- Google Meet: optional admin setting requires consent before recording; a decliner is removed or stays only if the feature stops; host controls decide who presents and speaks ([Meet admin consent](https://knowledge.workspace.google.com/admin/meet/manage-participant-consent), [Record a meeting](https://support.google.com/meet/answer/9308681)).
- Whereby: a Viewer role has camera and mic disabled; host privileges come from the room key, not from who made the room ([Whereby roles](https://docs.whereby.com/whereby-product-features/user-roles-and-privileges)).
- Daily: per-token `is_owner` and `permissions.canSend` / `canAdmin`; a token can hold `canSend: false` ([Daily permissions](https://docs.daily.co/docs/daily-js/guides/permissions), [meeting tokens](https://docs.daily.co/reference/rest-api/meeting-tokens/config)).
- 100ms: roles set publish and subscribe per role in a server template; a viewer publishes nothing until the server changes their role ([100ms templates and roles](https://www.100ms.live/docs/get-started/v2/get-started/concepts/templates-and-roles), [change role](https://www.100ms.live/docs/javascript/v2/features/change-role)).
- Stream: call roles are defined per call type; custom roles need creating first ([Stream permissions](https://getstream.io/video/docs/api/call-types/permissions.md)).
- Standard: server-set roles with a view-only role; Teams and Meet offer a consent gate that leaves a decliner in as a viewer.

### Better software systems

- Least privilege: "each entity is granted the minimum system authorizations and resources needed to perform its function" ([NIST glossary, SP 800-53 Rev. 5](https://csrc.nist.gov/Glossary/term/least_privilege)).
- Server-authoritative roles: Whereby (room key), Daily (signed token) and 100ms (server template) all set power on the server; none derive it from who created the room.

What this design follows: Teams' model (decliner stays as a viewer; consent recorded per person), 100ms and Whereby's view-only role, server-set roles, explicit allow-lists, and DPDP's affirmative-action consent. It goes beyond Zoom (whose prompt is notice only).

---

## 6. PR plan

All PRs well under 150 files. Each starts with failing tests.

**PR 1: Contract, roles, drift (code only; no Stream write). Size S, about 10 files.**
- `lib/stream/control-plane-contract.ts` (diff §3.5), `lib/stream/call-cid.ts` (role and system user constants), `lib/stream/video-contracts.ts` (`STREAM_CALL_MEMBER_ROLES`), `lib/stream/control-plane-drift.ts`, `scripts/stream/ensure.ts`, `scripts/stream/ensure-call-type-grants.ts` (two modes: `--additive` for Apply A, full for Apply B).
- Tests first: `__tests__/stream/control-plane-contract.test.ts` "every call role holds exactly its allow-list", "no allow-list holds a server-only grant in any scope", "intended grants from an empty app equal intended grants from the live app"; `control-plane-drift.test.ts` "a missing viewer role is a finding", "an extra call_member grant is a finding"; `ensure-call-type-grants.test.ts` "additive mode never removes a grant".
- Owner action after merge: Apply A (dry run, then `--apply --additive`), drills D1 to D5.

**PR 2: System-owned calls and the viewer role in code. Size M, about 15 files.**
- `call-provisioning.ts` (`created_by_id: SYSTEM_VIDEO_USER_ID`, member roles), `join/route.ts` (role per kind; drop the 1:N learner revoke), `seat-call-members.ts` (pre-add as `viewer`), `stage/route.ts` (grant on top of `viewer`), `collaborator-access.ts` (a seated ex-collaborator becomes `viewer`), `reopen/route.ts` (via `buildRoomCallPlan`), the system user upsert, host reassignment removal.
- SDK upgrade in the same PR: `@stream-io/video-react-sdk` to `1.48.1` (lockfile).
- Tests first: `meeting-join-gate.test.ts` "a group learner is written as viewer", "a host is written as host", "a presenter falls back to call_member, never host, on a 400"; `call-provisioning` "created_by is system-video even when no host resolves"; `seat-call-members` "pre-adds as viewer"; `stage-qa.route.test.ts` "grant targets a viewer".
- Cannot verify without a browser: mic and camera defaults after SDK 1.65's settings change; raise hand from a viewer; mute-all from a non-creator host; bundle size of the meeting chunk (`hls.js`), which needs the owner's `next build`.

**PR 3: Opt-in recording consent. Size M, about 15 files.**
- `lib/stream/recording-consent.ts` (one `consentGate` used by start and upload; per-regime publisher set; notice v2), `recordings/start/route.ts`, `recording-consent/route.ts` (group decline allowed, revokes stage), `stage/route.ts` (refuse publish to a non-consenter while recording), lobby notice and in-call copy, `RecordingConsentNotice.tsx` (no fail-open claim), `lib/stream/recording-upload.ts` (shared gate), docs.
- Tests first: `recording-consent.test.ts` "1:1 with no row is blocked", "group start blocked while a speaking crew member has no row", "group start allowed with silent viewers who have no row", "a host start writes the host's GRANTED row"; `recording-crud-and-consent.test.ts` "group DECLINED revokes stage and returns 200"; `stage-qa.route.test.ts` "stage grant refused while recording for a non-consenter".
- Cannot verify without a browser: the lobby and in-call copy; D6 composite layout check needs the live app.

**PR 4: Apply B and cleanup. Size XS, about 5 files.**
- Docs (`05-video-implementation.md`, `18-architecture-decision-records.md` new ADR-12 "Server-owned calls and view-only attendees", `SKILL.md`), stale comments (G8). No code path change.
- Owner action: wait for old calls to end (§3.6 step 3), dry run, Apply B, drill D7, drift check green.

Stream applies needing approval:
- Apply A: create role `viewer` (scope `video:default`); `default.grants.host = HOST_GRANTS`; `default.grants.viewer = VIEWER_GRANTS`; upsert user `system-video`.
- Apply B: `default.grants.call_member = CALL_MEMBER_GRANTS`; `default.grants.co_presenter = CO_PRESENTER_GRANTS` (without `list-recordings`, `send-closed-captions`).

Total size: L (four PRs, two Stream applies, about 45 files).

---

## 7. Open questions for the owner

**Q1 (P1, size S). In a webinar or class, whose consent does a recording need?**
- A. Only people who can be heard or seen at that moment (hosts, presenters, speaking crew, anyone on stage); silent viewers need nothing because they are not in the file. **Recommended.** Example: a 150-person class records the instructor; two learners who did not opt in still watch; when one asks to speak, they are asked to allow recording first.
- B. Every person in the room must grant. One "no" blocks recording for all 150.
- C. Keep today's notice-only for groups.
Reason: A matches Teams (decliners stay view-only) and records nobody without consent. B lets one person veto a product others bought. C fails the opt-in rule.

**Q2 (P2, size XS). A group speaker withdraws consent mid-recording. What happens to the part already recorded?**
- A. Stop their audio and video from that point; keep the earlier part. **Recommended**: DPDP withdrawal does not undo earlier lawful processing, and the class recording survives.
- B. Stop and discard the whole recording (today's 1:1 rule). One speaker could wipe a class.
- C. Keep it, and let staff edit them out on request.

**Q3 (P2, size XS). Hosts and co-presenters: should their consent be stored?**
- A. The person who presses Record has consented; other hosts and co-presenters must grant like anyone else. **Recommended**: a co-presenter's face is in the file too.
- B. Every host and co-presenter consents once in their plan settings.
- C. Hosts are never asked (today).

**Q4 (P2, size XS). Old `GRANTED` answers given under the opt-out notice (version 1): do they count?**
- A. No; ask again under notice version 2. **Recommended**: the v1 text said "you can decline and still join", which is a different promise.
- B. Yes, keep them.

**Q5 (P3, size S). May organisation owners, maintainers or platform staff watch a live session they did not book?**
- A. No one without a seat or a team role joins (today). **Recommended**: 1:1 sessions are career and health conversations; support already works from chat and reports.
- B. Staff may join as a hidden viewer for safety reviews, with a notice in the room and an audit row.
- C. Organisation owners may join their funded learners' group sessions as viewers.

**Q6 (P3, size XS). Should a viewer see the participant list in a 200-seat class?**
- A. Hide it for viewers in the UI; hosts see it. **Recommended**: learners do not need each other's names. Note: the SDK still receives the list, so this is a display choice, not a privacy guarantee.
- B. Show it to everyone (today).

**Q7 (P3, size S). The server SDK `@stream-io/node-sdk` 0.8.15 is behind 0.9.10, and 0.9.0 is breaking (dates no longer converted). Upgrade with this work?**
- A. No; a separate PR with an audit of every date read. **Recommended**: the web SDK upgrade has no breaking entry; the node one touches attendance and webhooks.
- B. Yes, in PR 2.
