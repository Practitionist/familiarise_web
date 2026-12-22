# W1-8b — Rest of one admin: payout maker-checker, fee-schedule wait, staff cap, large-action digest, seed hygiene

Worktree: `/home/user/worktrees/comms-one-admin-rest` · Branch: `claude/comms-one-admin-rest` (from `origin/dev` at `e4dc5c351`) · Deliver: one DRAFT PR into `dev`.

Read first: `/tmp/claude-0/s/560398072242/scratchpad/specs/_common-rules.md` (binding), then issue #2572 in full with every comment (`gh api repos/practitionist/familiarise_web/issues/2572` and `.../comments?per_page=100`). The owner's comment of 2026-11-04 decides each row. Rows 1 and 2 are already merged (PR #3560: second-admin proposals and `assertNotOwnRemedy` are gone; `countActiveAdmins` lives in `lib/backoffice/active-admins.ts`). This PR does every remaining row the owner decided to change and closes the issue.

The issue's inventory was written against an older commit. Before you change anything, re-derive the current list from code (every caller of `countActiveAdmins`, `PayoutMakerCheckerError`, `PAYOUT_SOLO_ADMIN_SELF_APPROVAL`, `SELF_APPROVAL_WAIT_MS`, the STAFF refund caps, and whatever rows 6 onward of the issue name) and put it in your report. Where code and issue differ, follow the code and say so. Where the owner's comment and the issue's recommendation differ, the owner's comment wins. A row the owner decided to KEEP stays untouched and is proven by its existing test (row 5, the platform approver is not the organisation's own approver, is one).

## Numbered work

1. **Consultant payout maker-checker (row 3).** Remove the creator-cannot-approve rule, `PayoutMakerCheckerError`, the skip of self-approved payouts in `app/api/admin/payouts/process`, and the solo-admin WARN event. The approval keeps its compare-and-set transition, its step-up re-authentication and typed confirm if it has them today, and one plain ops-log entry. Do not change amounts, rails, payout statuses or the RazorpayX calls.
2. **Fee-schedule approval (row 4).** Approve at once with the typed confirm the owner chose; remove `SELF_APPROVAL_WAIT_MS` and its wait unless the owner's comment kept a cooling-off, in which case implement exactly what the comment says.
3. **STAFF cap** as the owner decided in the comment (value and where it applies). If the comment names no value, STOP this item and report under "Needs decision"; do not pick one.
4. **Nothing may depend on how many ADMIN rows exist.** After items 1 to 3, if `countActiveAdmins` has no caller left, delete it and its file. If a caller remains, list it and explain why it is legitimate.
5. **Daily large-action digest.** One registry job (read `lib/cron/AGENTS.md`; one implementation function registered in `lib/cron/cleanup-registry.ts`, no wrappers) that once a day emails the admins a digest of the previous day's large money actions from `OpsActionLog`, as the issue describes (threshold, contents and recipients from the issue and the owner's comment). Sent through `deliver()` as a React Email template in the existing template folder; nothing is sent on a day with no qualifying action; the job is idempotent for a day (a re-run does not send twice: use the job's existing execution record or an outbox row, not a new table unless nothing fits); one Sentry report per run at most. Add it to the job docs and tables per `lib/cron/AGENTS.md`.
6. **Seed hygiene** as the issue describes (the seed should not leave a non-production environment looking like a two-admin team unless the issue or comment says otherwise). Edit seed files only; never run the seed.
7. **Docs and skills** per `docs/AGENTS.md`: `docs/finance/70-operations/02-admin-money-doors.md`, the payout and fee-schedule docs, the finance, support and billing-guardrails skills, and the decision record added by #3560 under `docs/decisions/` (extend it; do not add a second one for the same decision).
8. **Tests**, each failing before its fix: the creator of a payout approves it when two ADMIN rows exist; the process route no longer skips it; a fee schedule is approved at once by its author; the STAFF cap at, below and above its value; the digest lists yesterday's large actions, sends nothing on an empty day and does not send twice for one day; no behaviour differs between one and two ADMIN rows on any door this PR touches. Delete tests that exist only for removed code.

## Collaborator and organisation scope (required in the PR body, answered from code)

State with the deciding file: that organisation payouts keep the organisation-versus-platform separation (row 5) and the platform-approval threshold if the owner kept it; whether an organisation owner or maintainer can approve anything on these doors (expected: no, these are platform doors); whether a consultant who is also a collaborator on another expert's event is affected by the payout change (expected: not on this path). One organisation test (row 5 still refuses) and, if no collaborator path exists, say so and why.

## Out of scope

The "Needs you" inbox (#3549), the multi-admin model (#2573), new banners or dialogs beyond the typed confirm named above, any change to refund rails, payout rails, amounts or statuses. If a rule cannot be removed without a money or status change this spec does not name, STOP that item and report.

## Delivery

- Title: `refactor(backoffice): one admin: a payout's creator can approve it, a fee schedule is approved at once, and large actions are digested daily`. Body per the common rules, plus the current gate list with keep or remove per row, and `Closes #2572` with the issue's title (only if every row the owner decided is done; otherwise `Part of #2572` and list what is left).
- Report once, at the end, to `/tmp/claude-0/s/560398072242/scratchpad/reports/W1-8b.md`: branch, head, PR number, the gate list, checks with numbers, needs-decision items, not-verified items.

Finish the whole brief. Do not stop to list what remains or to offer to continue while doable work is left. Diagnose ordinary obstacles and work through them. Stop only at a deliberate blocker or a decision that is the owner's, and say plainly what you found. If you approach a session limit, commit what is consistent, push, open the draft PR marking unfinished items, and report the branch, the commit and the unfinished items.
