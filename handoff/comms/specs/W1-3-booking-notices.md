# W1-3 — Booking notices: reminders survive a reschedule; a declined or freely approved request tells the learner

Worktree: `/home/user/worktrees/comms-booking-notices` · Branch: `claude/comms-booking-notices` (from `origin/dev`) · Deliver: one DRAFT PR into `dev`.

## Part A — a moved session keeps its reminders

### Verified facts (re-read before relying on them)

- The reminder email's dedupe key is `occurrence:<occurrenceId>:<window>` (`appointmentReminderEntityRef`, `lib/email/senders/booking.ts`). The job preloads already-staged rows by that key with no time bound (`scripts/appointments/send-appointment-reminders.ts`, around the `alreadyStaged` set). The bell's key is `<slotId>:<window>` in the same file.
- A reschedule or a class retime updates the occurrence row in place (`lib/appointments/occurrences.ts`, `lib/booking/class-retime.ts`), so the occurrence id does not change.
- Failing case: a 1:1 at 10:00 gets its 1-hour reminder at 9:00, then moves to 14:00. No 1-hour or 15-minute reminder is sent for 14:00. The same happens to the 24-hour reminder after a move to another day.

### Work

1. Put the session's start instant into both keys, so a key identifies one reminder window of one start time: for example `occurrence:<id>:<startsAt epoch seconds>:<window>` for the email and the equivalent for the bell. Use one helper for both so they cannot drift.
2. There is no fallback read of the old key format. The platform has no real users yet; a session inside a reminder window at deploy time may get one repeat reminder, and that is accepted. Say so in the PR body.
3. `legacyAppointmentReminderEntityRef` (appointment-scoped) and its readers: find every caller. If nothing live needs it after this change, delete it and its lookups in this PR. If something still needs it, leave it and report why.
4. Tests, each failing before the fix: (a) a session that already received a window's reminder, then moves, gets that window's reminder again for the new time; (b) the same session at an unchanged time is still deduplicated across two job runs; (c) email and bell use the same start instant.

## Part B — the learner is told about a decline, and about a free approval

### Verified facts

- `refundRejectedRequest` (`lib/booking/rejection-refund.ts`) notifies the payer only when a gateway refund actually ran (`outcome.refund.rail === "GATEWAY"`). When a request is declined with nothing to refund by gateway (unpaid, covered by credits, or free), the learner receives nothing and waits until the request expires.
- When an expert approves a request that needs no payment, the learner is not told.
- This is already decided: `.claude/skills/notifications/SKILL.md`, section "Decided, not yet built", and `docs/decisions/2026-11-12-booking-follow-up-train.md`. Read both and follow them; where this spec and that decision differ, follow the decision and report the difference.

### Work

5. Every decline of a request tells the buyer by bell and email, whatever the payment state. One notice per decline, not two: when a gateway refund ran, the existing refund notice must not be sent in addition to a separate decline notice. Decide the wording with the existing helpers in `lib/notifications/refund-wording.ts` so that the money sentence is true for each rail (gateway refund with the confirmed amount; credits returned; nothing was charged). Do not write new money wording outside that module.
6. A free approval tells the buyer the booking is confirmed, through the existing booked notice (`lib/payments/checkout/booked-notice.ts`); do not build a second "confirmed" notice.
7. Stage both inside the transaction that records the decision (`stage(..., { tx })` / the staging helpers the booking code already uses), with rendering done before the transaction opens. Do not add a send after the commit or after the response.
8. New bell events follow the skill's "Add an event" steps (`NOVU_WORKFLOWS`, `lib/novu/service.ts`, the template family map) and the template test.
9. Tests, each failing first: a declined unpaid request stages one bell and one email for the buyer; a declined credit-covered request says credits were returned and never quotes a gateway amount; a declined gateway-paid request still sends exactly one notice with the confirmed amount; a free approval stages the booked notice.

## Collaborator and organisation scope (required section in the PR body, answered from code)

For reminders and for each new notice, state who receives it when the booking is: a learner's own 1:1; an organisation-funded booking (the member, and whether organisation admins are told, following what the booked notice already does); a webinar or class with co-hosts (do co-hosts get the reminder; do they get anything on a decline). The reminder link for a host on an organisation booking is a known separate defect; do not fix it here, name it under "Not verified". Add one collaborator test and one organisation-funded test.

## Out of scope

The unsubscribe and service-mail classification (another PR); the reminder cap per window; bell deep links; any change to refund amounts, rails or statuses. If the work needs a money rule or a status transition this spec does not name, STOP and report.

## Environment

Docker is running in this container and the `postgres:17` image is present, so `scripts/dev/db-tier-local.sh <log-file>` works; run it for the booking suites this change touches. Only `gh api` REST works (no `gh pr` porcelain). The CodeRabbit and codex CLIs are not installed; skip the local review and say so.

## Delivery

- Commit trailer, exactly: `Co-Authored-By: Claude <noreply@anthropic.com>`. No session link or `claude.ai` URL anywhere.
- Run `scripts/dev/pre-push-checks.sh /tmp/claude-0/s/560398072242/scratchpad/logs/W1-3` on the final head, then push and open a DRAFT PR into `dev` with `gh api repos/Practitionist/familiarise_web/pulls -f title=... -f head=claude/comms-booking-notices -f base=dev -F draft=true -F body=@file`. Title: `fix(notifications): reminders follow a moved session, and a declined or freely approved request tells the learner`. Body: what changes, the scope section, the accepted one-time repeat reminder, "Not verified", and `Part of #2767` with its title.
- Write your report once, at the end, to `/tmp/claude-0/s/560398072242/scratchpad/reports/W1-3.md`.

Finish the whole brief. Do not stop to list what remains or to offer to continue while doable work is left. Diagnose ordinary obstacles and work through them. Stop only at a deliberate blocker or a decision that is the owner's, and say plainly what you found. If you approach a session limit, commit what is consistent, push, open the draft PR marking unfinished items, and report the branch, the commit and the unfinished items.
