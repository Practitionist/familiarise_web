# W1-7 — Novu on the Pro plan: a quota refusal waits and alerts, the digest shows the month's runs, bell links open the item

Worktree: `/home/user/worktrees/comms-novu-fixes` · Branch: `claude/comms-novu-fixes` (from `origin/dev`) · Deliver: one DRAFT PR into `dev`.

## Owner decision (15 December 2026)

The in-app bell stays on Novu, on the Pro plan, with three fixes. Replacing Novu with a Postgres inbox is filed separately (issue #3547) and is NOT part of this PR. Email does not go through Novu and must not start to.

## Verified facts (re-read before relying on them)

- `lib/novu/outbox.ts`, `terminalTriggerReason`: any 4xx other than 401, 403, 408, 409 and 429 is terminal and fingerprinted `http_<status>`. Novu answers **402** when the plan's monthly run quota is used up, so every bell staged for the rest of the month is dead-lettered on its first attempt.
- `lib/novu/resolve-href.ts`: a bell's link is a list page (`appointments`, `requests`, `recordings`, `earnings`, `documents`), except `appointmentRecordingsHref`, which already links to one booking through the go resolver. For a booking paid for by an organisation, `notificationHref(organizationId, ...)` sends every recipient, including the host who is not a member of the buying organisation, to that organisation's dashboard. Issue #3466 ("Follow-ups from #3448: hosts' appointment links on organisation bookings…") records the decided direction; read it and its comments.
- `lib/observability/ops-digest.ts` builds the daily ops email (job `ops-digest` in `lib/cron/cleanup-registry.ts`).
- Several comments and docs state the plan allows 20 workflows as a fact about the free plan (`lib/novu/templates/families.ts`, `docs/notifications/02-workflows-and-api.md`, `docs/notifications/05-pre-production-checklist.md`, the notifications skill, the billing-guardrails reference).

## Numbered work

1. **A quota refusal is not terminal.** Treat 402 as a quota refusal with its own named reason. The row is retried on the normal backoff ladder like any transient failure, and if the ladder runs out it is dead-lettered with that named reason (so it is visible and an admin can replay it), never on the first attempt. Read how the relay counts attempts for the other "an operator must fix this" case (401/403) and keep the two consistent; say in the report what each does. Report the refusal to Sentry once per relay run at most, through the existing throttled capture, never per row.
2. **Stale bells.** Check whether a bell that waited a long time is still sent as if it were fresh (for example a "starts in 15 minutes" reminder delivered hours later). If the relay has no staleness rule for time-bound bells, do not invent one here: describe the gap in the report under "Needs decision".
3. **The month's run count in the ops digest.** Add one line: Novu runs so far this calendar month (UTC), counted from the notification outbox's sent rows, labelled an estimate, with the plan allowance and a plain warning sentence at 80 percent or more. Establish from code what one billed run corresponds to (one trigger per recipient, or one per multi-recipient trigger) and count that unit; state the reasoning in the report. The allowance is one named constant with a one-line comment saying which plan it describes; no environment variable. One aggregated read, no per-row work.
4. **Bell links open the item.** For the booking lifecycle bells (request received, approved or declined, booked, rescheduled, cancelled, the three reminders, host live, session complete, recording ready), link to the specific booking or request, through the go resolver so one payload stays right for every recipient, following the existing `appointmentRecordingsHref` pattern. Before adding a route, check which item-level paths the go resolver already supports; extend it only where needed and keep its access checks. Other bells keep their list links; list them in the report.
5. **The right dashboard for each recipient on an organisation-paid booking.** A host who is not a member of the buying organisation must land on their own hosted view of the booking, and the buying organisation's members on the organisation's view. Follow the direction decided in issue #3466. If the decided direction needs an access rule this spec does not name, STOP and report.
6. **Plan limits in comments and docs.** Replace every statement of Novu's free-plan limits with the Pro plan's, stated once in the billing-guardrails reference and linked from the others, with the instruction to confirm the numbers in the Novu dashboard. Do not restate numbers in several places.
7. **Tests**, each failing before its fix: a 402 on the first attempt leaves the row retryable and names the quota reason; the ladder running out dead-letters it with that reason; one Sentry report per run for many 402 rows; the digest line counts this month's sent rows and warns at the threshold; a booked bell links to that booking; a host on an organisation-paid booking gets a link that resolves to the hosted view, and a member of the buying organisation to the organisation view; the template test (`__tests__/notifications/novu-templates.test.ts`) still passes.

## Collaborator and organisation scope (required section in the PR body, answered from code)

For the item links, state where each of these lands and which file decides: the learner; the host; a co-host or co-instructor; a moderator collaborator; an owner or maintainer of the buying organisation; a member who attends on the organisation's booking; a removed collaborator or removed member who still holds an old bell (they must get a refusal page, not someone else's data: cite the access check). One collaborator test and one organisation test.

## Out of scope

Replacing Novu; email; new bell events; the reminder dedupe key (another open pull request changes it in `scripts/appointments/send-appointment-reminders.ts`: if you must edit that file for links, keep the edit to the link lines and say so); announcements.

## Environment

Only `gh api` REST works. Docker is running and `postgres:17` is present; no schema change is expected (if you need one, STOP and report). The `DATABASE_URL` in this container's environment is a shared remote database: never write to it. Do not call the Novu API or run `novu:sync`: the keys in the environment are real. Other builders are running: every `tsc`, `jest` and `eslint` run takes the `/tmp/fw-heavy.lock` mutex (the repo check scripts take it themselves). The CodeRabbit and codex CLIs are not installed; skip the local review and say so. The comment-archaeology step of the pre-push script fails on three files already on `dev`; report it and carry on.

## Delivery

- Commit trailer, exactly: `Co-Authored-By: Claude <noreply@anthropic.com>`. No session link or `claude.ai` URL anywhere.
- Run `scripts/dev/pre-push-checks.sh /tmp/claude-0/s/560398072242/scratchpad/logs/W1-7` on the final head, then push and open a DRAFT PR into `dev` with `gh api repos/Practitionist/familiarise_web/pulls -f title=... -f head=claude/comms-novu-fixes -f base=dev -F draft=true -F body=@file`. Title: `fix(notifications): a Novu quota refusal waits and alerts, the ops digest shows the month's runs, and bell links open the item`. Body: what changes, the scope section, "Needs decision", "Not verified", and `Part of #3234` and `Part of #3466`, each with its title.
- Write your report once, at the end, to `/tmp/claude-0/s/560398072242/scratchpad/reports/W1-7.md`.

Finish the whole brief. Do not stop to list what remains or to offer to continue while doable work is left. Diagnose ordinary obstacles and work through them. Stop only at a deliberate blocker or a decision that is the owner's, and say plainly what you found. If you approach a session limit, commit what is consistent, push, open the draft PR marking unfinished items, and report the branch, the commit and the unfinished items.
