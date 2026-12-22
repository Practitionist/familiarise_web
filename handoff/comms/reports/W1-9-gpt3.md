# W1-9 (#3564): outside review round 3

- Head reviewed: `a1f61d6a1`.
- Working head: `24558b632`, which is `dev` `c26912aae` merged in. No conflicts; the only schema change dev brought is in other models.

## Verdicts (written before any code change)

### P1: a queued receipt can send the full complaint to a former account address. **Real.**

`stageSupportCaseIntakeTx()` (`lib/support/case-service.ts:752-782` on the working head) stages the `SUPPORT_TICKET_RECEIVED` email to `recipient.email`, which it read inside the intake transaction, with no `deliveryPolicy`. The body is `Reference: <ref>\n\n<description>\n\n<link>`, and for a personal case the description is the complaint text.

The mechanism to recheck the address already exists:
- `stage()` stores `deliveryColumns(message.deliveryPolicy)` (`lib/email/deliver.ts:183/287`);
- the inline `attempt()` rereads it (`lib/email/deliver.ts:437`, `emailPolicyRefusal`);
- so does the relay (`jobs/email/retry-failed-emails.ts:215`, `emailPolicyRefusal(deliveryPolicyOf(row), …)`);
- the check refuses `recipient_changed` when the account's email no longer matches (`lib/email/delivery-policy.ts:83-96`).

This receipt simply never passes a policy. So if the filer changes their account email before the relay runs, the old mailbox gets the complaint text.

The privacy route reaches this function through `createGrievanceCaseTx()` and only stages, so delivery is always the relay. Every other intake that calls `stageSupportCaseIntakeTx()` has the same hole.

### P1: open complaints filed on the old build stay outside the support queue. **Partly real (HOLD).**

- **Writers.** After this PR nothing writes `DpdpGrievance`. The only writer was `app/api/compliance/grievances/route.ts`, which now calls `createGrievanceCaseTx()`. A grep of `app lib jobs scripts actions utils prisma/sql` finds no `create`, `createMany` or `INSERT`.
- **Readers.**
  - `app/api/user/privacy/export/route.ts:221` (`dpdpGrievances` in the export);
  - `lib/compliance/erasure/account-removal.ts:21` (`othersRecordCounts`, which keeps the pseudonymous account row);
  - `lib/auth/purge-unverified-users.ts:39` (`dpdpGrievances: { none: {} }` guard).

  The staff queue and the monthly report read `SupportCase` only (`lib/support/case-service.ts:2274`). So the claim is right: a row would sit outside the queue.
- **Live data.** Both projects hold 0 rows (orchestrator's 18 December read), so there is nothing to convert today.
- **What remains.** A row written after this PR deploys:
  - a rollback or promotion of a pre-PR deploy;
  - the hot-standby serving an older SHA;
  - an in-flight request on the old function during the atomic swap.

  Such a row would be invisible to staff until the table is dropped.

## Options for the HOLD finding

| Option | Size | What it costs | Hole left |
| --- | --- | --- | --- |
| (a) No conversion. State the zero counts in the PR body. The later `_contract` migration that drops the table starts with a guard that raises if any row exists. | S, the guard is written in that later migration. | Nothing now. | A row written by a rollback or an old-SHA standby between this deploy and the drop is unanswered until the drop's guard fails, which could be weeks later and past the 7-day deadline. The atomic-swap window is seconds. |
| (a+) As (a), plus surface any `DpdpGrievance` row to staff: the compliance grievance summary shows "N complaints from the old form, not in the queue", read with one `count()`. | S/M: one count in the report function, one line in `GrievanceSummary`, one test. | One extra query on the compliance tab. | Staff see it, but must answer by hand. |
| (b) A conversion in this PR, as an idempotent function that turns each row into a `PRIVACY_COMPLAINT` case through `createGrievanceCaseTx()`: `receivedAt` and the statutory deadline from the row's `createdAt`, the row marked converted or deleted in the same transaction. It runs once: registered as a job in `lib/cron/cleanup-registry.ts`, or called from the existing admin system-jobs door. | M: the function, a registry entry (or one door), a DB test for idempotency and the backdated deadline, and a decision on whether to send a receipt for a past filing. | It converts 0 rows today and remains code to delete later. The ticker runs it on every pass unless it is made one-shot. | None for rows that exist when it runs. A rollback after it ran writes new rows again, which only a repeating job would catch. |

**Recommendation: (a).** The platform is pre-launch with 0 rows on both projects. A rollback to a pre-PR SHA also brings back the old route, so the rollback itself is the moment to look at the table. Make the drop migration's guard the hard stop, and add (a+) only if the owner wants rollback cover before the drop.

## FIX NOW: the receipt (commit `387567e13`)

**Test first.** A new case in `__tests__/db/support/privacy-complaint.db.test.ts`, "binds the receipt to the filer's account and leaves the complaint text out of it". It checks three things on the receipt row:
- the row carries `deliveryUserId` = the filer and `deliveryCategory` null;
- the body has the reference and not the description;
- after the account email changes, the relay's own check, `emailPolicyRefusal(deliveryPolicyOf(row), row.recipient, prisma)`, returns `recipient_changed`.

It failed on `24558b632` (`deliveryUserId` was null; log `logs/W1-9/gpt3-red-db.log`, 1 failed and 4 passed) and passes after the fix.

**Fix.** In `stageSupportCaseIntakeTx()` (`lib/support/case-service.ts`), the receipt now passes `deliveryPolicy: { userId: recipient.id, category: null }`. This is the existing account-bound mechanism from `lib/email/delivery-policy.ts`; nothing new was added. `stage()` stores the policy, and the inline `attempt()` and the relay both reread the account before sending. The body is now the reference, one line ("Your support case is open. Sign in to read it and our replies.", or the organisation line), and the case link. The complaint description is no longer in it. The receipt never had deadline wording on this branch, so none was added.

**Scope.** `stageSupportCaseIntakeTx()` serves every intake, so every case receipt is now short and bound to the account, not only privacy complaints. Docs updated: `docs/support/01` (notices) and `docs/support/10` (the notifications table).

**Cross-PR.** #3555 (grievance officer, open) rewrites this same block to put a copy of the complaint in every receipt. Whoever merges second must keep this account binding, and the owner's "short receipt" choice decides whether the copy comes back.

## HOLD decision applied: (a+) (commit `0c459286f`)

**Test first.** A new case in `__tests__/compliance/grievance-summary-tab.test.tsx` shows "2 complaints from the old form, not in the queue." The existing empty-month case now also asserts that the line is absent at 0. The new case failed before the change and passes after.

**Change.**
- `GET /api/admin/support/compliance-report` adds `legacyGrievances` from one `prisma.dpdpGrievance.count()`, run in parallel with the report.
- `GrievanceSummary.tsx` shows the line only when the count is above 0, as "1 complaint" or "N complaints".
- `docs/support/01` and `docs/compliance/02` say so, and that the migration dropping the table must refuse to run while a row exists.
- Nothing is converted. Live counts are 0 in production (2 users) and 0 in dev (82 users).

## Takeover outcome (second builder, 18 December)

- Pushed head `1c89c334b` (`dev` `74b78c9ad` merged in; it brought #3607, no schema change, no overlap with this PR's files). PR #3564 changes 31 files.
- **Receipt P1: closed.** Confirmed in code: `stageSupportCaseIntakeTx()` (`lib/support/case-service.ts`) is the one stager; `createGrievanceCaseTx()` (`lib/support/create-ticket.ts:154`, the inline thread) calls it, so the fix covers both paths. Receipts are staged only (no inline attempt after commit on these paths); the relay rechecks via `deliveryPolicyOf(row)`. Added a second DB case through `createSupportTicket()` (general intake) and folded both into one helper (`receiptTerms`). Red on the pre-fix `case-service.ts`: 2 failed, 4 passed (`logs/W1-9/gpt3-takeover-red-db.log`, `deliveryUserId` null on both paths). Inline thread 4974812681 resolved after the push; 0 open threads.
- **Old-form P1 (owner: no import, count to staff): closed.** `0c459286f` confirmed (one `count()` in the compliance-report route, the line only when N > 0, one test). PR body item 3 now states 0 rows on both projects and that the drop migration must refuse to run while a row exists; the old "Existing rows" Needs-decision item is removed.
- Docs and skills: `.claude/skills/support/SKILL.md` (receipt rule), `.claude/skills/compliance/SKILL.md` (privacy complaints are cases; old-form rows and the drop guard), `docs/compliance/02-dpdp-and-privacy.md` (receipt terms, the staff count in the current section), `docs/support/01-intake-and-flows.md` (the staff count in the current section).
- Checks on `1c89c334b`: pre-push all rc=0, jest 2177/2177 suites, 23542/23542 tests; DB tier (support, erasure, deletion, consent) 23/23 suites, 210/210 tests.
- Would-be conflicts: #3588 on `docs/compliance/02-dpdp-and-privacy.md`; #3555 on `lib/support/case-service.ts` (the receipt block) and `docs/support/10-notifications.md` (it also conflicts with dev on `app/(pages)/constants.ts`). #3602, #3603, #3604, #3610 merge clean.
