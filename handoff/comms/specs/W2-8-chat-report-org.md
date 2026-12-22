# W2-8 — A chat report on an organisation channel is saved under that organisation

Worktree: `/home/user/worktrees/comms-chat-report-org` · Branch: `claude/comms-chat-report-org` (from `origin/dev`) · Deliver: one DRAFT PR into `dev`. Rules: `/tmp/claude-0/s/560398072242/scratchpad/specs/_common-rules.md` (read it first; it is part of this spec).

## The defect (verified by the orchestrator)
`app/api/report/route.ts` (the message-verification helper, around lines 70 to 82) reads the organisation as `channel.data.custom.organization_id`. The app writes it as a top-level custom field: `organization_id` on the channel's data (`lib/stream/event-channel-service.ts:423`, `actions/stream/chat/channel.action.ts:160` and `:849`, `lib/stream/collaborator-access.ts:334`), and `lib/stream/dm-channel-read.ts:38` reads it as `channel.data?.organization_id`. So every chat report is saved with `organizationId: null`, and an organisation's moderators and reports never see reports from their own channels.

## What to do
1. Read the organisation from the channel's top-level field, the same way `lib/stream/dm-channel-read.ts` does. If a small shared reader already exists for "the organisation of a Stream channel", use it; if two places now need the same three lines, extract one function beside the existing reader and use it in both. Parse the value (a non-empty string that is a UUID) instead of casting.
2. Trace what consumes `organizationId` on a saved report (the moderation queue, organisation scoping, notices to organisation staff) and state in the PR body what now changes for whom. Do not change who may see a report; only the stored organisation.
3. Existing rows: read-only count on a local database is not possible, so write the count query for the owner in the PR body (reports whose channel cid is an organisation channel and whose `organizationId` is null). Do not write a backfill unless the organisation can be derived from data already in Postgres without calling Stream; if it can, add it as a migration in this PR with the count query, otherwise list it under "Needs decision".
4. Tests first: a report on a channel whose data has `organization_id` is stored with that organisation; a personal channel stores null; a malformed value stores null. One collaborator case (a co-host reporting in their event channel on an organisation plan) and one organisation case (an organisation member reporting in an organisation channel).
5. Docs: the moderation or Stream doc that describes chat reports states where the organisation comes from.

## Report
`/tmp/claude-0/s/560398072242/scratchpad/reports/W2-8.md`: PR number, head SHA, what changed, consumers traced, checks with numbers, needs-decision, not-verified. Hand back a short summary.
