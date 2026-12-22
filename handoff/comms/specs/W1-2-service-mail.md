# W1-2 — Service mail always sends; one-click unsubscribe turns off only its own category

Worktree: `/home/user/worktrees/comms-service-mail` · Branch: `claude/comms-service-mail` (from `origin/dev`) · Deliver: one DRAFT PR into `dev`.

## Owner decision (15 December 2026)

Booking confirmation, payment link, receipt, refund, cancellation and the 24-hour reminder are service messages: the person whose booking or money it is always receives them, they carry no unsubscribe header, and no preference switch silences them. One-click unsubscribe on any other email turns off only the category of the email it sits on. Mailbox providers require one-click unsubscribe for marketing and bulk mail, not for transactional mail.

## Verified facts (re-read before relying on them)

- `POST /api/notifications/unsubscribe` calls `setEmailEnabled(userId, false)` (`lib/email/unsubscribe.ts`), which switches off ALL optional email for the user. The link token identifies only the user.
- Every optional email carries the List-Unsubscribe headers (`lib/email/send-to-recipients.ts`, `listUnsubscribeHeaders(recipient.unsubscribeUrl)`); a recipient with `category === null` gets none.
- `lib/email/preferences.ts`: an email is gated on `allNotifications && emailEnabled && <category column>`; `category: null` is a required notice that ignores the switches, and `loadEmailRecipients(..., requiredFor)` turns a send into a required one for named recipients. An erased user receives nothing, required or not; that must not change.
- `lib/notifications/required-notices.ts` already defines required notice kinds, their audiences ("the people who did not act") and labels.
- Failing case today: a learner taps Gmail's "Unsubscribe" on a session reminder. Their next approved request's payment link (an optional PAYMENTS email, `lib/email/index.ts`) is suppressed and the request lapses unpaid.
- The newsletter has its own subscribe and unsubscribe flow and consent ledger; it is not part of this PR.

## Numbered work

1. **Inventory first.** List every email type the app sends (the senders under `lib/email/senders/`, `lib/email/index.ts`, and their callers), with: its preference category today, who receives it (buyer or attendee, host, co-host, organisation admin, staff), and whether it is already a required notice. Put the table in the report and the PR body.
2. **Service mail.** Define the service set in ONE place (extend the required-notice module or sit beside it; do not create a second parallel mechanism): booking confirmed, payment link, payment receipt, refund processed, cancellation, and the 24-hour reminder, **for the person whose booking or money it is** (the buyer or attendee; for an organisation-funded booking, the member who attends and whoever the booked notice already tells on the organisation side). For those recipients the send is staged as a required notice (`category: null` / `requiredFor`), so it has no unsubscribe header and ignores the switches. Copies of the same email type that go to a host, co-host or other party keep their category and stay switchable, EXCEPT where an existing required-notice rule already makes them required; do not weaken any existing required notice. The 1-hour and 15-minute reminders stay optional. If an email type on the owner's list does not exist as its own type, or its audience cannot be split this way without a money or access rule this spec does not name, STOP and report rather than guess.
3. **Scoped unsubscribe.** The unsubscribe link carries the email's category, bound into the signed token so it cannot be altered. `POST /api/notifications/unsubscribe` (the RFC 8058 one-click request and the page's form) switches off only that category's column for that user, and never touches `emailEnabled` or `allNotifications`. The GET page stays read-only, names the category in plain words ("Session reminders", using the labels the settings panel uses), offers the undo (`/api/notifications/resubscribe`, scoped the same way), and links to the full notification settings. A link with no category (already sent before this change) changes nothing and shows the settings link; say in the PR body that old links stop unsubscribing, which is accepted before launch.
4. **Settings panel wording** (`NotificationPreferencesPanel.tsx` and its labels): each switch says what it turns off, and the email switch and the payments and bookings switches state that confirmations, payment links, receipts, refunds, cancellations and the day-before reminder are always sent. No new switches.
5. **The bell** is not changed by this PR: bell categories and the in-app switch behave as today. Confirm with the existing policy tests.
6. **Docs.** `docs/email/README.md` and `docs/notifications/` (preferences and required notices) describe the state after this PR, per `docs/AGENTS.md`.
7. **Tests**, each failing before its fix: a learner who one-click unsubscribes from a 1-hour reminder still receives the payment link, the booking confirmation and the 24-hour reminder, and no longer receives the 1-hour reminder; the service emails for the buyer carry no List-Unsubscribe header; a host's copy of a booked notice still carries one and obeys its category; a token for one category cannot switch off another; a link without a category changes nothing; an erased user still receives nothing; the resubscribe restores only that category; an existing required notice is still required.

## Collaborator and organisation scope (required section in the PR body, answered from code)

For each service email, state who receives it non-switchably and who receives a switchable copy when the booking is: a learner's own 1:1; an organisation-funded booking; a webinar or class with co-hosts (a host already receives one booked notice per seat sold; that defect is tracked separately, do not make those copies required); a booking on an organisation-hosted plan. One collaborator test (a co-host's copy stays switchable) and one organisation-funded test.

## Out of scope

The newsletter and marketing consent; bell behaviour; moving sends into transactions; reminder dedupe keys (another PR edits `lib/email/senders/booking.ts` for that: keep your edits there minimal and say which lines you touched); new email types.

## Environment

Only `gh api` REST works. Docker is running and `postgres:17` is present; no schema change is expected here (if you find you need one, STOP and report). The `DATABASE_URL` in this container's environment is a shared remote database: never write to it. Other builders are running: every `tsc`, `jest` and `eslint` run takes the `/tmp/fw-heavy.lock` mutex (the repo check scripts take it themselves). The CodeRabbit and codex CLIs are not installed; skip the local review and say so. The comment-archaeology step of the pre-push script fails on three files already on `dev`; report it and carry on.

## Delivery

- Commit trailer, exactly: `Co-Authored-By: Claude <noreply@anthropic.com>`. No session link or `claude.ai` URL anywhere.
- Run `scripts/dev/pre-push-checks.sh /tmp/claude-0/s/560398072242/scratchpad/logs/W1-2` on the final head, then push and open a DRAFT PR into `dev` with `gh api repos/Practitionist/familiarise_web/pulls -f title=... -f head=claude/comms-service-mail -f base=dev -F draft=true -F body=@file`. Title: `fix(email): service mail always sends, and one-click unsubscribe turns off only its own category`. Body: what changes, the inventory table, the scope section, the note on old links, "Not verified", and `Part of #2767` with its title.
- Write your report once, at the end, to `/tmp/claude-0/s/560398072242/scratchpad/reports/W1-2.md`.

Finish the whole brief. Do not stop to list what remains or to offer to continue while doable work is left. Diagnose ordinary obstacles and work through them. Stop only at a deliberate blocker or a decision that is the owner's, and say plainly what you found. If you approach a session limit, commit what is consistent, push, open the draft PR marking unfinished items, and report the branch, the commit and the unfinished items.
