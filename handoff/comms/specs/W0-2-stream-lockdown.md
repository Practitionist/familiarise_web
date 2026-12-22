# W0-2 — Stream lock-down through the control-plane contract

Worktree: `/home/user/worktrees/comms-stream-lockdown` · Branch: `claude/comms-stream-lockdown` (from `origin/dev`) · Deliver: one DRAFT PR into `dev`.

## Goal (the rule the code must state)

On the Stream app, being signed in, being a channel's creator, or being a call's creator confers no power to create a conversation, change who is in it, change its settings, or start billable work. Those happen only through server routes that authorise against Postgres. `lib/stream/control-plane-contract.ts` is the one place that says so, the drift detector reports any difference, and the `scripts/stream/ensure*.ts` CLIs are the only writers.

## What was verified on the live app (2026-12-15) — the facts this spec rests on

- `messaging`: role `user` holds `create-channel`. The `user` role does NOT hold the five creator-scoped grants in `MESSAGING_USER_REVOKED_GRANTS` (already applied). `channel_moderator` holds `update-channel`, `update-channel-frozen`, `update-channel-members`.
- `team`: has no entry in the contract at all; it still carries Stream's defaults.
- Call type `audio_call`: role `user` holds `create-call`, `join-call`, `start-recording`, `start-transcription`, `start-broadcasting`, `update-call-owner`, `update-call-settings-owner`. It is not in `UNUSED_CALL_TYPES`. Call type `agent` is in the same state.
- Chat channel types `agent`, `commerce`, `gaming`, `livestream` exist with Stream's default grants and are not used by the app.
- Event (webinar/class) channels are `team` channels created with `created_by_id: consultantId`, and the host is assigned `channel_moderator` (`lib/stream/event-channel-service.ts`).
- Calls are created with `created_by_id` = the first host (`lib/meetings/call-provisioning.ts`), and on `default` the roles `user` and `call_member` hold creator-scoped update grants.

Re-read these in code before you rely on them. If the code contradicts a fact above, say so in the report and follow the code.

## Numbered work

1. **Chat channel types in use (`messaging`, `team`).** In the contract, name the two types in one exported list and give one function that returns the intended grants for a type in use, derived from the grants it holds now (same style as `intendedMessagingGrants`). Intended state:
   - role `user`: loses `create-channel`, and on BOTH types loses the five grants in `MESSAGING_USER_REVOKED_GRANTS` (rename that constant so it no longer says "messaging").
   - role `channel_moderator`: loses `update-channel`, `update-channel-frozen`, `update-channel-members`. It keeps message moderation (`delete-message`, `ban-channel-member`, `pin-message`, `read-message-flags` and the rest).
   - every other role and grant is kept as it is.
   Before removing each grant, sweep client code (`components/`, `hooks/`, `providers/`, client files under `app/`) for a call that needs it: `client.channel(...).create()`, `channel.update(`, `updatePartial(`, `addMembers(`, `removeMembers(` of anyone but self, `addModerators(`, `freeze`, `truncate(`, `.delete()` on a channel. List every hit in the report with the grant it needs and whether a server route already does the same thing. If a live client feature depends on a grant you are removing, STOP and report it; do not keep the grant to make the feature work. `components/chat/ChannelInfoAndManageDialog.tsx` calls `channel.truncate()` ("Clear chat"): determine whether that button can still succeed for anyone under the intended grants; if it cannot, remove the dead control in this PR.
2. **Unused chat channel types (`agent`, `commerce`, `gaming`, `livestream`).** Add an exported list and a hardening function: on each, the end-user roles (`user`, `guest`, `anonymous`, `channel_member`, `channel_moderator`) hold no grants. First confirm by grep that the app never creates or reads a channel of these types; report the evidence.
3. **Unused call types.** Add `audio_call` and `agent` to `UNUSED_CALL_TYPES`. Confirm by grep that the app only uses the `default` type (`lib/stream/call-cid.ts`).
4. **The `default` call type.** Roles `user` and `call_member` lose, in every scope (base, `-owner`, `-any-team`): `update-call`, `update-call-settings`, `update-call-permissions`, `update-call-member`, `remove-call-member`. This replaces the current behaviour that keeps the creator-scoped member variants (`ownerScoped`), because member management is already done by the server as admin. They KEEP `mute-users-owner` and `pin-call-track-owner` (the host's client calls `call.muteAllUsers`). `co_presenter` is unchanged. Sweep client code for `call.update(`, `updateCallMembers(`, `updateUserPermissions(`, `grantPermissions(`, `revokePermissions(`, `call.getOrCreate(`, `call.create(`, `goLive(`, `stopLive(`, `call.endCall(` and report where each runs; every structural one must be server-side. If one runs in the browser, STOP and report.
   Do NOT change who creates the call in this PR; call ownership and the host/viewer roles are a later PR.
5. **Drift detector** (`lib/stream/control-plane-drift.ts`): cover both chat types in use, the unused chat types, the two added call types and the new `default` rule. Generalise the reader's `getMessagingGrants` to read any channel type's grants. Keep the single `reportSentryMessage` per run.
6. **Ensure CLIs** (`scripts/stream/`): the chat-grant CLI handles both types in use (rename `ensure-messaging-grants.ts` to `ensure-chat-type-grants.ts` and update `ensure.ts` and every reference); the unused-type hardening covers the unused chat types too. Default mode stays read-only and prints the planned diff; only `--apply` writes. `components/chat/utils/channelUtils.ts` (around lines 46–55) cites `ensure-chat-type-grants.ts` and `purge-memberless-dms.ts`; make that comment state what is true after this PR in one or two lines.
7. **Tests.** Update the contract, drift and deploy-gate suites under `__tests__/stream/` (read `grants-deploy-gate.test.ts` first and keep its intent). Pin, at minimum: a `user` cannot create a channel on either type in use; a channel creator holds none of the five structural grants on `team`; `channel_moderator` keeps message moderation and loses the three structural grants; end users hold nothing on an unused chat type; `audio_call` and `agent` lose reach and billable grants; `user` and `call_member` hold no `update-call*` or member grant in any scope on `default` and still hold `mute-users-owner`. Drift reports a difference for each of those when the live snapshot is wrong.
8. **Docs.** Update the permission description in `docs/stream/` (the setup/configuration page and the channel-management page, wherever grants are described) and the Stream skill line that describes grants, to the state after this PR. Follow `docs/AGENTS.md`. Keep it short.

## Collaborator and organisation scope (required section in the PR body, answered from code)

State, for each of these, what they can and cannot do in chat and in a call after this change, with the file that decides it: host; co-host or co-instructor (PRESENTER collaborator); moderator collaborator; a removed collaborator; an organisation owner or maintainer in an organisation-scoped chat (`dmo-` DMs and organisation event chats); an organisation member; an individual buyer. Add at least one test for a collaborator case and one that shows the intended grants do not differ for an organisation-scoped channel (or state the code reason they cannot).

## Out of scope

Channel or call creator identity; a `viewer` role; the `ChatChannel` table; app-level `moderator`/`admin` roles (report whether the app assigns the app-level `moderator` role to anyone, change nothing); running any CLI with `--apply`.

## What you may run without asking

`tsc`, `jest`, `eslint`, `prettier` (each heavy run behind the `/tmp/fw-heavy.lock` mutex as the workflow skill shows), `git` inside the worktree, and the ensure CLIs in their default READ-ONLY mode against the configured Stream app (the keys are in the environment) to capture the planned diff for the PR body. Never pass `--apply`. Docker is not available in this container, so the database tier cannot run; this change has no database part.

## Delivery

- Commit trailer, exactly: `Co-Authored-By: Claude <noreply@anthropic.com>`. No session link or `claude.ai` URL anywhere.
- Run `scripts/dev/pre-push-checks.sh /tmp/claude-0/s/560398072242/scratchpad/logs/W0-2` on the final head, then push and open a DRAFT PR into `dev`. PR body (written with the Write tool, passed with `--body-file`; `gh pr create` porcelain is refused here, so create it with `gh api repos/Practitionist/familiarise_web/pulls -f title=... -f head=claude/comms-stream-lockdown -f base=dev -F draft=true -F body=@file`): what changes, the scope section, the planned diff printed by the read-only CLIs, "Owner apply steps", "Not verified" (the live drills: a plain user creating a channel with a stranger; a host changing call settings), and `Part of #3438`, `Part of #2364`, `Part of #3143` each with the issue title.
- Write your report once, at the end, to `/tmp/claude-0/s/560398072242/scratchpad/reports/W0-2.md`: PR number, changed files, each check with its numbers, the client-call sweeps, and the "Not verified" list.

Finish the whole brief. Do not stop to list what remains or to offer to continue while doable work is left. Diagnose ordinary obstacles (a failed command, a timeout, a busy lock, an empty result) and work through them. Stop only at a deliberate blocker or a decision that is the owner's (the STOP conditions above), and say plainly what you found. If you approach a session limit, commit what is consistent, push, open the draft PR marking unfinished items, and report the branch, the commit and the unfinished items.
