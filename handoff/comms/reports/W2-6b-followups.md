# W2-6b: received time for recorded complaints; refund-on-its-way line

PR #3650 is open as a draft, titled "feat(support): received time for recorded complaints; refund-on-its-way line". It is stacked: base `claude/comms-case-copresenter` (#3649), head `claude/comms-support-followups` at `3b63d502d`.

It is cut from PR A's head `2a25aba8b`, not from `48372b91f`, because both PRs change `lib/support/own-case-read.ts` and `SupportRequestView.tsx`. The PR body says this and starts with "Part of #3583" and "Part of #2766".

## Commits

- `4fcdc18a8`: the tests.
- `f569c8725`: the feature, docs and skills. The refund lines gained a refund `id`, used as the React key, and the tests were adjusted to match.
- `3b63d502d`: a fix to the database test's seed. The consultation status is now `APPROVED`. The first red run had failed on the seed itself, not on the missing feature, so I fixed the seed and ran red again.

## B1. Received time

- **Shape.** `schemas/staff-complaint.ts`:
  - `StaffComplaintShape.receivedAt`: optional, `z.string().datetime({ offset: true })`.
  - `STAFF_COMPLAINT_RECEIVED_MAX_DAYS = 30`.
  - `staffComplaintRefusal(complaint, now)` refuses a time in the future or more than 30 days back.
  - `staffComplaintBody()` converts the dialog's India-time wall clock with `fromOperatorWallTime()` and leaves the field out when it is empty, which means now.
- **Dialog.** `RecordComplaintDialog` has a "When it was received (India time)" datetime field. Empty means now, `max` is now, the hint states the 30-day limit, and editing it resets the intake key.
- **Precheck.** `prepareStaffComplaint()` answers a refusal as 400 `VALIDATION_FAILED`. `sameComplaint()` also compares `receivedAt` when one is given, so the same key with a different time answers 409 `INTAKE_KEY_REUSED`.
- **Clocks.** `createGrievanceCaseTx()` takes `recordedBy.receivedAt`. These count from it: `receivedAt`, `slaDeadlinesFor("HIGH")` and `supportDeadline("GRIEVANCE")`. The reference number, `lastMessageAt` and the receipt's acknowledgement stay at the time of recording. The CREATED event (actor: the staff member) gets the note "Received <date, time IST>, as entered by the staff member who recorded it".
- **Schema.** No schema change.
- **An entered time already past a target.** No special case:
  - The receipt acknowledges the case when staff record it, after `ackDueAt`. Reports count it as acknowledged late. It is not an open acknowledgement breach.
  - A time more than 3 days back makes `resolutionBreached` true at once. The database test asserts this.
  - An outside complainant whose receipt was capped has no acknowledgement, so the acknowledgement shows as overdue at once.
  - The customer's reply-by line already says "taking longer than usual" for a past target.

## B2. Refund on its way

- **Reader.** `readOwnSupportCase()` gains `refunds` through `readCaseRefunds()`. It lists approved, unvoided recommendations whose refund is PENDING or SUCCEEDED and not deleted. Each line is `{ id, amountPaise, state: ON_ITS_WAY | REFUNDED, settledAt }`.
  - The read is skipped for a redacted (summary-only) viewer, who gets `[]`.
  - It is a two-level select with no `_count`, run inside the existing `Promise.all`, so it needs no join loading and adds no round trip.
- **Date.** `Refund` has no settled-at column. The date is `cascadedAt`, the settle cascade's one-time claim made right after SUCCEEDED, or `updatedAt` while that claim is still owed. I did not add a column.
- **View.** `SupportRequestView` shows a `<section aria-label="Refunds">`:
  - "Refund on its way · ₹X · usually 5 to 7 working days to reach your account";
  - "Refunded on <date in the viewer's zone> · ₹X".
- **Shows nothing:** a remedy not yet sent, a FAILED or CANCELLED refund, a voided remedy, or a credit restoration (no gateway refund).
- **Types.** `OwnCaseRefund` in `types/support-case.ts`, plus the client schema `own-case-schema.ts`.

## Callers swept

- **`readOwnSupportCase()`.** Two callers, each with the same shape: `GET /api/support/requests/[caseKey]`, and the server page `app/support/_components/SupportRequestCasePage.tsx`, which hydrates the same query key. Both feed `SupportRequestView`, which the consultee, consultant and organisation trees mount.
- **`createGrievanceCaseTx()`.** Three callers: the public form (`app/api/contact`), the privacy complaint (`app/api/compliance/grievances`) and the staff door. Only the staff door passes `recordedBy.receivedAt`; the other two still count from now.
- **`staffComplaintBody()` and `staffComplaintRefusal()`.** Only the dialog and the precheck use them.

## Tests

| What | Test | Red on the parent's code |
| --- | --- | --- |
| Body carries the entered time as India time, and leaves it out when empty | `__tests__/support/staff-complaint-body.test.ts` "sends the received time staff entered…" | failed |
| Future or more than 30 days back is refused | same file, "refuses a received time in the future or more than 30 days back" | failed |
| Dialog contract: what it sends, parsed by the door's zod shape | `__tests__/support/record-complaint-dialog.test.tsx` "sends the time a complaint was received, as the door parses it" | failed |
| Summary viewer gets no refunds and no query | `__tests__/support/own-case-read.test.ts` (summary test) | failed |
| View shows on its way and refunded on, with amounts | `__tests__/support/support-request-view-log.test.tsx` "shows a refund on its way…" | failed |
| Clocks from the entered time, the 31-day refusal, the late acknowledgement, the breach at once, and the CREATED note naming the staff actor | `__tests__/db/support/operating-fixes.db.test.ts` "counts every clock from the time staff say a complaint arrived, and records who entered it" | failed (31 days back accepted with 201) |
| Real reader output: PENDING, then SUCCEEDED with its date, FAILED empty, another account gets null | same file, "says a sent refund is on its way, then the day it settled, and nothing for a failed one" | failed (`refunds` undefined) |

## Checks on `3b63d502d`

**Red runs.**
- Unit, on `4fcdc18a8`: `jest` over the 4 unit files gave 5 failed, 16 passed out of 21 (`logs/W2-6b-red-unit.log`).
- Database: `operating-fixes.db.test.ts` on `4fcdc18a8` plus the fixed test file gave 2 failed, 17 passed out of 19 (`logs/W2-6b/red-db2.log`).

**Pre-push** (`W2-6-prepush.sh logs/W2-6b/prepush`, under `flock /tmp/fw-heavy.lock`):
- generate, cold tsc (199 s), eslint, prettier, archaeology and session-links: all rc=0.
- Whole jest: 2,187 of 2,187 suites, 23,635 of 23,635 tests.

**Database tier.** `FW_HEAVY_LOCK=/tmp/fw-heavy.lockdir flock /tmp/fw-heavy.lock scripts/dev/db-tier-local.sh logs/W2-6b/db26.log <the 26 suites in logs/W2-6/db-files.txt>` gave 26 of 26 suites, 258 of 258 tests.

**`dev`.** It moved to `44dcf9453` (one commit, #3647) after this stack merged `c2d8ca36f`. `git merge-tree` shows no conflict with this head. It is not merged here: in a stacked PR, `dev` comes in at the bottom of the stack (#3629), then flows to #3649 and #3650.

**Shared Prisma client.** The pre-push and database-tier runs regenerated the client in the shared `node_modules` from this worktree. Its schema is the same as dev's. I regenerate it from the main checkout at the end.

## Docs, skills, agents, comments

- **`docs/support/01-intake-and-flows.md`.** The staff door paragraph covers the received time, the limits, the clocks, the late acknowledgement with no special case, and the retry rule. Superseded: "Clocks from the moment staff typed".
- **`docs/support/05-money-remedies.md`.** New "What the customer sees" paragraph. Superseded: "A refund the customer could not see".
- **`.claude/skills/support/SKILL.md`.** The complaint line now covers the received time. A new bullet covers the customer's refund line.
- **`.claude/skills/support/references/invariants.md`.** Two rows: the received-time limits and clocks, and refunds only for a viewer who can reply.
- **`.claude/skills/support/references/verification.md`.** The list of database test files names the new cases.
- **`.claude/agents/*.md`.** None needed. A grep for "Record a complaint", "staff-recorded" and "refund on its way" found nothing.
- **Nested AGENTS.md.** None exists under `lib/support`, `schemas` or `components/dashboard`.
- **Code comments.**
  - the `receivedAt` field;
  - the `staffComplaintRefusal()` docblock;
  - the `createGrievanceCaseTx()` clock line;
  - the `readCaseRefunds()` docblock;
  - `OwnCaseRefund`;
  - the `CaseRefunds` component.

## Needs decision

None. One reading of the brief to confirm: I took "nothing extra for a failed refund" to mean no line at all for FAILED or CANCELLED, and the same for a remedy not yet sent. The decision card still states the outcome.

## Not verified

- Browser checks on a preview:
  - the datetime field (India time, empty means now, the refusal message);
  - the CREATED event note on the staff timeline;
  - the Refunds section with a real pending and a real settled Razorpay refund.
- A real gateway refund moving from PENDING to SUCCEEDED. The database test sets the status and `cascadedAt` directly.
- No email was sent.
