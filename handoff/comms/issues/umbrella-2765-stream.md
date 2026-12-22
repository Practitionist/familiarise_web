# Stream chat, video and recordings: production backlog, in priority order

Audit of 15 December 2026 against `dev` at `16319870b`, the live Stream app (id 1366319, read-only) and every open issue in this area with its comments. It replaces the 13 November list. Issue text was treated as a claim and checked in code; the priorities below are the audit's, not the issue labels.

## Verdict

Neither chat nor video needs a full rewrite.

- **Chat: partial rewrite of the membership layer.** Keep Postgres as the source of truth, token minting and revocation, the webhook receipt and sweep, and the revocation retry queue. Rewrite the layer that keeps members correct: five code paths add members, a different one removes them, Postgres has no table of channels, and the direct-message retention scan stops working past 5,000 bookings.
- **Video and recordings: cleanup plus permission fixes.** Keep server-side membership as the join gate, attendance read once from Stream's settled record, and the pull-to-R2 recording pipeline. Fix who owns a call, the audience role and the consent default.
- **The worst problems were in the live Stream configuration, not the code.** They are P1 below.

## Owner decisions (15 December 2026)

1. A new production Stream app in the Mumbai region; today's app becomes the development app. The parked guard, "fix(stream): refuse the production Stream key outside production", is kept and merges once it names the new key.
2. Server-only control of permissions, stated in `lib/stream/control-plane-contract.ts` and checked by the drift job. No separate permission matrix.
3. One `ChatChannel` table and one reconciler that adds and removes members.
4. Recording consent is opt-in and fails closed.
5. Webinar and class attendees join with a `viewer` call role that cannot publish; coming on stage is a role change.
6. Nothing plays until our own copy of a recording is ready; one hold column is checked by every job that deletes a recording; an organisation's retention limit follows the meeting's organisation.
7. A direct message goes read-only 30 days after the last session and reopens on a new booking; all chat history is kept 180 days.
8. Chat safety (flag contact details, giphy off, class-chat digest, lock reported messages) is one issue, done last.

Every pull request states what a host, a co-host or co-instructor, a moderator collaborator, a removed collaborator, an organisation owner or maintainer, an organisation member and an individual buyer can do after the change, and tests one collaborator case and one organisation case.

## Work, in order

| Order | Pull request | What it does | Issues |
|---|---|---|---|
| P1, now | Stream lock-down | Users cannot create channels; channel and call creators hold no structural grants; hosts lose freeze and member control of event chats; `audio_call`, `agent` and the four unused chat types are closed; the drift job covers all of it | Part of #3438, #2364, #3143 |
| P1 | New production app | Owner creates it in Mumbai; provisioned from the contract; the guard merges | Part of #2364; closes #2754 |
| P1 | Checkout honesty | The certificate promise at webinar checkout is hidden | Part of #2072 |
| P2 | `ChatChannel` and one reconciler (two parts) | Replaces the per-session sync, the 5,000-row scan, the four `chatFrozenAt` ledgers and the per-instance caches; 30-day and 180-day rules in one place | Closes #2774, #2649; part of #2366, #2773, #2884, #3042 |
| P2 | Video access | The `viewer` role; system-owned calls with a host role; consent opt-in, fail closed, answered before admission | Part of #3143, #2136 |
| P2 | Recording access and holds | Playback held until our copy is ready; one hold column; organisation retention; the notice names batch sharing | Closes #3086, #3110; part of #2725, #3105 |
| P2 | Erasure completeness | Presence intervals erased; erasure done only when Stream's delete task finishes | Part of #2988 |
| P2 | Organisation on chat reports | A message reported in an organisation's chat is saved with its organisation | Part of #3143 |
| Go-live | Proof on production | One consultation and one webinar on the new app with a recording that reaches R2; jobs on the ticker | Part of #2364, #3143 |

## Findings no issue covered

| P | Finding | Where |
|---|---|---|
| P1 | Any signed-in user holds `create-channel` on `messaging` and `team` (confirmed in the live grants) | `lib/stream/control-plane-contract.ts` |
| P1 | An event host is the chat's creator and `channel_moderator`: can unfreeze, add members, change the channel | `lib/stream/event-channel-service.ts` |
| P1 | `audio_call` lets any user create, join, record and transcribe calls (confirmed in the live grants) | call type grants |
| P1 | The host is the Stream call owner and holds creator-scoped update grants | `lib/meetings/call-provisioning.ts` |
| P2 | The recording notice is treated as "not required" when it fails to load, and admission comes before the answer | `RecordingConsentNotice.tsx`, `app/api/stream/recordings/start/route.ts` |
| P2 | A webinar attendee whose permission revoke fails can publish | `app/api/meetings/[meetingId]/join/route.ts` |
| P2 | Two dormant external storages at Stream hold credentials for R2 and an old Supabase project | owner console |
| P2 | Chat reports never carry the organisation (the id is read from the wrong field) | `app/api/report/route.ts` |
| P2 | Direct-message retention stops deleting once 5,000 bookings exist | `jobs/stream/expire-event-channels.ts` |
| P2 | Erasure is marked done when Stream accepts the delete, not when it finishes | `scrub-user.ts` |
| P2 | Webinar and class chat messages reach nobody who is offline | `team` has reminders off |
| P2 | Blocking is one-way, permanent, stored only at Stream and files a report per click | `app/api/stream/users/block/route.ts` |
| P2 | Individual buyers' event chat history is deleted at 90 days, before a chargeback can arrive | `lib/stream/channel-lifecycle.ts` |
| P3 | Recording statuses RECORDING and PROCESSING are unreachable; eleven end reasons; safety comments that contradict the code | `lib/stream/recording-handlers.ts`, `lib/stream/recording-consent.ts` |
| P3 | "Leave" on a managed channel is undone by the next sync; the read-only notice is wrong for four kinds of freeze | `ChannelInfoAndManageDialog.tsx`, `FrozenChannelNotice.tsx` |

## Triage of open issues

Problem: legit, partly, fixed (already in code), stale, or rejected. Solution: correct, partial, redesign (needs a different design), or n/a.

| Issue | Claim | Problem | Solution | P | Goes to |
|---|---|---|---|---|---|
| #2364 | Prove chat, video and recordings in production; split the apps | legit | correct | P0 gate | new production app; go-live proof |
| #3143 | December subsystem audit | legit; its drift-coverage finding was understated | correct | P1 | this list |
| #3438 | Orphaned mock data; unhardened call types | legit, confirmed live | correct | P1 | lock-down; data is moot once production is a new app |
| #2072 | Certificates promised and never issued | legit | correct (hide) | P1 | checkout honesty |
| #2754 | Keep Stream; settle the India region | legit; media already routes through Mumbai edges, API and storage are in the US | correct | P1 | new production app |
| #2649 | Pool timeout after payment leaves the buyer out of the chat | legit | partial | P2 | `ChatChannel` reconciler |
| #2774 | An empty host DM is never repaired | partly fixed | correct | P2 | `ChatChannel` reconciler |
| #2366 | Channel ledger, breaker split, polish | legit; the ledger is pulled forward | correct | P2 | `ChatChannel` reconciler; rest P3 |
| #2339 | Next session and Join in the DM header | legit | partial | P2 | after the retention rule lands |
| #2725 | Replay dedupe; who ended the call; recordings under dispute | legit | dedupe on the body hash; map a Stream-side end to its own reason; one hold column | P2 | recording holds |
| #3086 | Stream's link plays before our copy | legit | hold until ready | P2 | recording holds |
| #3110 | Recording ignores the organisation's retention limit | legit | follow the meeting's organisation | P2 | recording holds |
| #3105 | Batch sharing is not in the notice | legit | correct | P2 | recording holds |
| #2988 | Presence rows not erased; Stream read budget | legit; the schema clean-up is fixed | correct | P2 | erasure completeness |
| #2451 | Attendance fault-attribution policy | legit policy gap | over-designed | P2 | decision needed |
| #2482 | A sender can edit or delete a reported message | partly: the report already snapshots the text | redesign: lock on report | P3 | chat safety issue |
| #2638 | Paid-seat admission never tested against real rows | legit | correct | P3 | with the reconciler |
| #2773 | Reconciler should also cover event calls | legit | partial | P3 | with the reconciler |
| #2884 | Collaborator removal ignores another rule that still grants access | legit | correct | P3 | with the reconciler |
| #3042 | A no-show claim queues no access removal | legit | correct | P3 | with the reconciler |
| #3404 | A hung chat removal holds up file deletion | legit | correct | P3 | open |
| #3434 | A chat re-frozen after erasure gets the dormancy notice | legit | correct | P4 | open |
| #3445 | Collaborator rechecks and DM reads in chat sync | legit | correct | P3 | removed by the reconciler |
| #2492 | Recording transfer moves one file per 15 minutes | legit, not urgent | correct | P3 | open |
| #2622 | Lobby mic hint; viewer zone helper | partly fixed | partial | P3 | open |
| #2452 | Capability-scoped incident remedies | partly | over-designed; take only the breaker split | P3 | open |
| #2136 | Stage roles, seat caps, HLS | partly; HLS not needed at 200 seats | redesign: the `viewer` role | P3 | video access |
| #2871 | Collaborator QA residue | items 2 and 3 fixed | stale | P3 | trim |
| #3081 | Captions, DRM, watermark | captions legit; the rest speculative | partial | P3 to P4 | deferred |
| #2878 | Join does not enable when the window opens | likely fixed, no test pins it | add the test | P4 | close with the test |
| #3024 | Attendance settlement uses today's host roster | fixed: collaborator periods are used | n/a | — | close after re-check |
| #3113 | Credits returned in steps leave recording access | fixed; a residual expired-credit question | n/a | P4 | close after re-check |
| #2768 | People re-added before an earlier fix stay members | stale once production is a new app | n/a | — | close |
| #1135 | Paid priority DM | rejected by the owner | n/a | — | close |
| #2365, #1158, #2014, #1849, #2817, #2883, #2412, #2716, #3084 | Messenger features, blur, live studio, callbacks, moderator controls, replays | legit as backlog | n/a | P4 | deferred |
| "fix(stream): refuse the production Stream key outside production" (draft) | Guard on the production key | legit | correct | P1 | merges with the new app |

## Not verified

The two exploits were confirmed from the grants, not by running them; the lock-down pull request drills both on the development app. Mumbai availability on the current Stream plan is a question for Stream support. Mobile Safari audio routing was not checked.
