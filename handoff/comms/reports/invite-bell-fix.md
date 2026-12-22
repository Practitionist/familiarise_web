# Invitation bell fix: PR #3647 (into dev, not draft)

Head `2ef9de454` on `claude/comms-invite-bell-fix`, from `origin/dev` `c2d8ca36f`. 5 files changed.

## The defect
`issueInvitation` called `notifyOrgInviteSent(email, invite, { tx })`. The bell policy reads `User.id IN [email]` inside the issuing transaction and rethrows there, so Postgres's uuid refusal rolled back every "Add people" invitation and every import entry on a real database. On dev and prod. Unit tests mock the transaction and never saw it.

## The fix
- `lib/enterprise/invitations.ts`: look up the invitee's account by email on `tx` (`user.findUnique`), ring `account?.id ?? null`. The comment at the call now states the rule.
- `lib/novu/org-workflows.ts`: `notifyOrgInviteSent(inviteeUserId: string | null, …)`. `null` rings nobody. A value that is not an account id (`isId`) is refused with an error before any read. I chose refusing over skipping so the same mistake also fails on a mocked transaction; a skip would hide it.
- `docs/notifications/02-workflows-and-api.md`: who gets `org-invite-sent`.

## Class sweep
I checked every `notify*`, `trigger*` and `stageBell` caller in lib/, app/, jobs/ and scripts/. No other caller passes an email, a profile id or an organisation id:
- `notifyDocumentAdded(party)` resolves `booking.*.userId`.
- `notifyAppointmentRescheduled([recipient…])` uses `initiatedById`.
- The roster notifiers read user ids from memberships.
- `novu-step-failure-probe` uses Novu's own subscriber ids.
- `lib/email/senders/shared.ts` `recipients: [recipient]` is an email list, not a bell.

Nothing here needs a decision.

## Tests (red on dev, then green)
- `__tests__/notifications/org-invite-bell-recipient.test.ts`: red 2 of 3 on dev (the email and the `null` reached the trigger); green 3 of 3. Log: `logs/W1-5d/bell-red-unit.log`.
- `__tests__/db/enterprise/invitation-bell.db.test.ts`: red 2 of 2 on dev, failing with "invalid input syntax for type uuid" (`logs/bell-fix/red-db.log`); green 2 of 2. The test reads the bell from its `NotificationOutbox` row, because without a Novu key the inline result is not returned as staged.

## Checks on 2ef9de454
All under the heavy lock.
- Pre-push copy: generate, cold tsc, eslint, prettier, archaeology and session-links all rc=0. Whole jest: 2186/2186 suites, 23633/23633 tests.
- Database tier `__tests__/db/enterprise`: 7/7 suites, 33/33 tests.
- Targeted jest on enterprise and notifications: 181/181 suites, 1654/1654 tests.
- The Prisma client in /home/user/familiarise_web was regenerated afterwards.

## Not verified
An end-to-end invitation on a preview: the bell reaching the inbox, and the email being held unless the address is allowlisted.

#3641 carries the same fix (`c12385a8c`). I drop that copy when I next merge dev, after #3647 merges.

## Review round 1 (CodeRabbit), head 591ca6e2c
- Thread 4988310241 (`__tests__/notifications/org-invite-bell-recipient.test.ts:28`): the options were an empty object cast twice (`as unknown as`) to pass as the transaction client. Legit (minor).
- Fix: a typed `TriggerOptions` fixture, `{ deferAttempt: true }`, with no cast. The test still asserts that the options reach `triggerWorkflow` unchanged.
- The database test and the other new test lines have no cast (`grep -n " as "`).
- Checks on that file: targeted jest 3/3, eslint, prettier, and tsc on the file all pass. The whole suite was not rerun: the change touches only this test.
- Pushed. The thread was resolved through the ccr endpoint with no reply, and the PR body has a "Review rounds" table.
