# W0-2b — Stream lock-down, review round 2 (PR #3554)

Worktree: `/home/user/worktrees/comms-stream-lockdown` · Branch: `claude/comms-stream-lockdown` (pushed head `db069ef8a`, PR #3554 into `dev`, open for review). Add commits to this branch and push it. Do not open a new PR.

Read first: `/tmp/claude-0/s/560398072242/scratchpad/specs/W0-2-stream-lockdown.md`, `/tmp/claude-0/s/560398072242/scratchpad/reports/W0-2.md`, `lib/stream/control-plane-contract.ts`, `lib/stream/control-plane-drift.ts`, `scripts/stream/ensure*.ts`, `scripts/stream/harden-unused-types.ts`, `.claude/skills/stream/SKILL.md`, and the worktree's `AGENTS.md`.

## Why

An outside review of this PR found five gaps. The orchestrator read the live Stream app's grants on 16 December 2026 and confirmed the first four are real today (they predate this PR; the PR must now close them). The owner decided: fix all five in this PR, then the orchestrator re-applies the contract to the live app and drills it.

Live facts (read-only MCP, 16 Dec 2026):
- Call type `default`, role `user`: `create-call-reaction, list-transcriptions, mute-users-owner, pin-call-track-owner, read-call, screenshare, send-audio, send-call-data, send-closed-captions, send-event, send-video`. Role `guest`: `read-call, send-audio, send-call-data, send-event, send-video`. Roles `call_member` and `co_presenter` also hold `read-call` and `list-transcriptions`. Transcription is disabled in the type's settings.
- Channel type `messaging` (and `team`), role `user`: a list of `*-owner` grants including `read-channel-owner`, `read-channel-members-owner`, `create-message-owner`, `create-reply-owner`, `create-reaction-owner`, `upload-attachment-owner`, `update-message-owner`, `delete-message-owner`, and more. Role `channel_member` holds no `update-message` or `delete-message` of its own.
- Role `channel_moderator` on both types: `ban-channel-member`, `update-channel-cooldown` (plus message moderation).
- Call type `audio_call` (unused), roles `user` and `call_member`: `update-call-member, remove-call-member, end-call, update-call-owner, update-call-settings-owner, update-call-permissions-owner, block-user-owner, kick-user-owner, list-recordings, list-transcriptions, read-call`, and the media grants.

## Items

### 1. A user who is not in a call cannot read it (P0)
- On `default`, the non-member roles (`user`, `guest`) lose `read-call` and `list-transcriptions` in every scope. Decide from code whether `user` and `guest` need ANY grant on `default`: admitted people act as `call_member` or `co_presenter`, which the server assigns. If nothing in the app relies on a `user`-role grant on a call the person is not a member of, the contract's intended `user` and `guest` grant sets for `default` are exactly what the code needs and no more; say what you kept and why.
- BEFORE removing anything, prove from code the order of operations for every client path that touches a call: lobby and pre-join screens, `call.get()`, `call.getOrCreate()`, `queryCalls`, recordings and transcript lists, the participant list, the host's Mute all (`mute-users-owner` is owner-scoped: say which role carries it for the call's creator and that the creator is a member when they use it), co-host controls, rejoin after a drop, and the waiting-room case where a learner opens the page before the server has added them as a member. If any path reads the call as a plain `user` before membership exists, fix the path (server adds the member first, or the read moves behind the join route) rather than keeping the grant. List each path and its verdict in the report.
- `list-transcriptions` for admitted roles: keep it only if a client path calls it; otherwise remove it from `call_member` and `co_presenter` too (transcript links are signed URLs).
- Custom data on the call (`lib/meetings/call-provisioning.ts` near line 546) carries names, ids, the session time, the offering and the organisation id: it stays readable to members only. Do not strip it; closing the grant is the fix.

### 2. A removed channel creator keeps no access (P0)
- On `messaging` and `team`, the `user` role loses every grant that lets a channel's CREATOR read or act in the channel without being a member. Be exact about Stream's `-owner` suffix: for channel-level actions it means "owner of the channel"; for message, reaction, attachment and thread actions it means "owner of that message/reaction/attachment". Read Stream's permission reference (https://getstream.io/chat/docs/javascript/permissions-reference/ and the "channel members: removal and channel access" page) and classify each `*-owner` grant on `user` as channel-owner-scoped (remove) or own-object-scoped (keep: a member must still edit and delete their OWN message, reaction and attachment). If the docs are ambiguous for a grant, do not guess: list it in the report as "needs the live drill to decide" and write the drill case for it (see Drills).
- A member's ability to read, post, reply, react, upload, flag, mute the channel and leave must come from `channel_member` / `channel_moderator`, not from being the creator. Check the current `channel_member` list covers each action the UI offers; where the `user` role's owner grant was the only source of an action members need (edit or delete own message is the likely one), keep that grant and say so.
- `CHANNEL_CREATOR_REVOKED_GRANTS` and `intendedChatTypeGrants` are the place; extend them rather than adding a parallel list.

### 3. A moderator collaborator cannot silence a member or change channel-wide settings (P1)
- `channel_moderator` on `messaging` and `team` loses `ban-channel-member` and `update-channel-cooldown` in every scope. Message moderation (delete, flag review, pin, unblock) stays.
- Search the app for any client use of ban, shadow-ban, slow mode or cooldown (`banUser`, `shadowBan`, `enableSlowMode`, `cooldown`). If a control exists in the UI, remove it and its code; removing a member or muting someone goes through the app's own server routes.

### 4. Unused call types hold no end-user grants; `default` cannot have member roles changed from a client (P1)
- For every type in `UNUSED_CALL_TYPES`, the end-user roles (`user`, `call_member`, `guest`, and any other non-admin role present) hold NO grants. Replace the "reach and billable actions" predicate with "no end-user grant at all" in the contract, the hardener and the drift check.
- `SERVER_ONLY_CALL_STRUCTURE` gains `update-call-member-role` in every scope, so a drifted `update-call-member-role-owner` on `default` is caught and removed.

### 5. The apply and restore checks compare whole grant sets (P2)
- `verifyGrantsAfterWrite` in `scripts/stream/ensure-call-type-grants.ts` (and the chat twin) passes only when, for every role in the desired map, the set Stream reads back EQUALS the desired set: nothing missing, nothing extra, including a role that was absent from the pre-write map and a retained grant that Stream dropped. The same rule holds for a restore from a backup.
- Both post-write checks (grants and settings) always run, and the recovery snapshot is always written, before the script returns; a grant failure does not skip the settings check. The run's exit code is non-zero if either fails.

### 6. Drift detector, tests, docs
- The drift detector flags every new rule (items 1 to 4) and reports to Sentry once per run.
- Tests, each failing on `db069ef8a` before its fix: a `user` or `guest` holding `read-call` on `default` is drift and is removed by the apply; a channel-owner-scoped grant on `user` is drift while an own-message grant is kept; `channel_moderator` holding ban or cooldown is drift; an unused call type with any end-user grant is drift; `update-call-member-role-owner` on `default` is drift; the verifier fails on a dropped retained grant, on an extra grant for a role missing from the pre-write map, and on a partial restore; a grant failure still runs the settings check. Scope cases: a removed collaborator who created a channel holds nothing that reads it; an accepted moderator collaborator keeps message moderation and loses ban and cooldown; an organisation host removed from the organisation holds nothing that reads the event channel they created.
- Docs in the same PR: the Stream doc and skill that list the contract's rules gain the new ones (current architecture only). Update the PR body: a "Review rounds" entry for this round with each finding, verdict and outcome; keep the existing content.
- SonarCloud fails a PR whose new lines are more than 3% duplicated, tests included: reuse the existing grant-map fixtures and helpers rather than copying blocks.

## Dry-run and drills (you prepare; the orchestrator runs anything that writes to Stream)
- The Stream app behind the env keys and the Stream MCP is the LIVE shared app. You may run ONLY read-only commands against it: the `ensure` CLIs in their default dry-run mode and read-only MCP tools. NEVER pass `--apply`, never create, update or delete anything at Stream.
- After the code is done, run the dry-run (`tsx scripts/stream/ensure.ts`, default mode) from the worktree and save its full output to `/tmp/claude-0/s/560398072242/scratchpad/w02/ensure-dry-run-round2.txt`. It must show exactly the changes this spec describes and nothing else; if it shows more, find out why before finishing.
- Extend the existing drill script (`/tmp/claude-0/s/560398072242/scratchpad/drills/stream-drill.mjs`; read it first, keep its `before`/`after` argument and its clean-up of every throwaway object) with these cases, WITHOUT running it: (a) a throwaway `user` who is not a member reads a throwaway server-created `default` call by id (`GET /call/default/{id}`) and lists its transcriptions; expected 200 before, 403 after; (b) a member of that call still reads it; expected 200 both; (c) a throwaway user is made creator and member of a server-created `messaging` channel, is then removed as a member, and tries to read the channel and post; expected allowed before, 403 after; (d) a current member edits and deletes their own message; expected allowed both (this is the case that decides any ambiguous `-owner` grant); (e) a member with `channel_moderator` tries to ban another member and to set a cooldown; expected allowed before, 403 after; that moderator deletes another member's message; expected allowed both; (f) on `audio_call`, a throwaway user tries `update-call-member` on a server-created call; expected allowed before, 403 after. Save the script in place and describe the cases in the report.

## Rules
- No inline eslint/ts escapes, no feature flags, no env knobs. Comments state the current rule in one or two lines with no ticket or issue numbers.
- LOCK: `/tmp/fw-heavy.lock` is a regular file used with `flock`. Run every heavy command as `flock /tmp/fw-heavy.lock <command>` (many agents share it; wait). `scripts/dev/pre-push-checks.sh` and `scripts/dev/db-tier-local.sh` `mkdir` that path and would hang as they are: run pre-push as a scratchpad copy with its `LOCK=` line pointed at `/tmp/fw-heavy.lockdir` under the same flock (see `/tmp/claude-0/s/560398072242/scratchpad/W1-2-prepush.sh`; read before reusing). Do not edit the repo's scripts or delete the lock file.
- Never run `next dev`/`next build`, migrations, seeds or any script that writes to the remote database; never send mail.
- Before pushing: whole jest suite, `tsc --noEmit`, eslint, prettier on the final head (the comment guard fails on three files already on `dev`; that is not yours). Then push the branch.
- Commit trailer exactly `Co-Authored-By: Claude <noreply@anthropic.com>`; no session link, no model name. Only `gh api` REST works; update the PR body with `gh api -X PATCH repos/practitionist/familiarise_web/pulls/3554 -F body=@file`.
- Finish-and-limit: these six items. If a client path needs a non-member grant you cannot move behind the server, or a Stream doc contradicts this spec, STOP that item and report it.

## Report
Append "Review round 2" to `/tmp/claude-0/s/560398072242/scratchpad/reports/W0-2.md`: head SHA, per-item what changed, the call-path table from item 1, the `-owner` classification table from item 2 with the doc source for each, the dry-run summary, the drill cases, checks with numbers, needs-decision, not-verified. Hand back a short summary.
