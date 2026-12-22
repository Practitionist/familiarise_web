# W1-8a — One admin: no second-admin proposals, no "own remedy" rule, and an appeal the same admin can decide

Worktree: `/home/user/worktrees/comms-one-admin` · Branch: `claude/comms-one-admin` (from `origin/dev`) · Deliver: one DRAFT PR into `dev`.

## The decisions this PR carries out

1. **Issue #2572, "Remove second-admin and maker-checker gates for a one-admin team; add large-action digest"**. Read the issue body and the owner's comment of 2026-11-04 in full (`gh api repos/Practitionist/familiarise_web/issues/2572` and `.../comments`). This PR implements inventory **row 1** (second-admin proposals, on every door that sets `secondApprover`) and **row 2** (`assertNotOwnRemedy`) exactly as the owner decided: remove the code; `countActiveAdmins` goes away; no code path may behave differently because of how many ADMIN rows exist; the `OpsActionProposal` model and its sidecar index stay in the schema, marked deprecated in the schema docs.
2. **Appeals (owner, 15 December 2026).** With one admin, the person who made a decision is also the only person who can decide its appeal. Today `assertIndependentReviewer` and `hasConflictingAppealReviewerTx` (`lib/support/case-actions.ts`, `lib/support/case-service.ts`) refuse every action and every status change on an appeal case when the actor made the original decision or the original moderation action, so such an appeal can never be decided or closed, and its breach alerts go to that same person. The rule becomes: **the same admin may decide the appeal, as a logged self-review.**

The issue's inventory was written against an older commit. Before you delete anything, re-derive the list from the current code (every caller of `secondApprover`, `proposeIfRequired`, `executeApproved`, `requiresSecondApprover`, `countActiveAdmins`, `assertNotOwnRemedy`, the proposal routes and the Approvals tab) and put the current list in your report. Where the code differs from the issue, follow the code and say so.

## Numbered work

1. **Remove second-admin proposals (row 1).** Delete the `secondApprover` option and its handling from every door, `requiresSecondApprover`, `SECOND_APPROVAL_THRESHOLD_PAISE`, `countActiveAdmins`, `proposeIfRequired`/`executeApproved` and the replay path, the `app/api/admin/ops-proposals/*` routes, and `ApprovalsTab` with its navigation entry. What stays on every door, unchanged: step-up re-authentication, the typed confirm at ₹10,000 and above, and the `OpsActionLog` row with a reason. A door must do exactly what it did when exactly one admin existed. Do not change amounts, refund rails, caps or statuses.
2. **Remove `assertNotOwnRemedy` (row 2).** STAFF recommend; an ADMIN may recommend and execute their own recommendation. The STAFF refund caps and the escalation to ADMIN above them stay exactly as they are (the cap value change in the issue is NOT in this PR).
3. **Appeal self-review.**
   - Replace the two independence checks with one rule: an actor who made the original decision or moderation action may act on the appeal only by recording a self-review reason (non-empty, a sensible minimum length, the same validation style the case actions already use, parsed with Zod at the route boundary).
   - The reason is stored with the appeal's decision in the existing immutable decision/ops-log structures, marked so a reader can tell a self-review from an independent one. Prefer an existing column or the ops-log reason. Add a column only if nothing fits, and then as a new migration folder written against a local database.
   - The appeal's decision notice to the appellant states that the appeal was reviewed by the same officer who made the original decision, and names the outside routes: the National Consumer Helpline and the consumer commissions for a consumer complaint, and the Grievance Appellate Committee for a grievance under the intermediary rules. Put this text in the existing case-notice copy module, state it as information only (no promise about outcomes), and list it in the PR body under "Needs counsel confirmation".
   - A different admin deciding an appeal behaves exactly as today, with no reason required.
   - The staff UI for an appeal case shows the reason field when, and only when, the signed-in actor is conflicted; the server is the authority.
4. **Status changes on an appeal.** The same person can now resolve and close an appeal they decided. Check every transition guard the old rule sat behind (`case-transitions.ts`, `case-patch.ts`, the SLA sweep's recipients) and make sure none still refuses the conflicted actor. Transitions keep their compare-and-set form.
5. **Docs and skills**, per `docs/AGENTS.md`: `docs/support/03-decisions-appeals-and-supersede.md`, `docs/support/05-money-remedies.md`, `docs/start-here/05-support-system-design.md`, `docs/finance/70-operations/02-admin-money-doors.md`, the support, finance and billing-guardrails skills and any `AGENTS.md` line that mentions a second admin, a proposal or maker-checker for these doors. Add a decision record under `docs/decisions/` naming the deferred alternative (the multi-admin model in issue #2573) and when to revisit it.
6. **Tests**, each failing before its fix: each door that used `secondApprover` executes directly above the old threshold when two ADMIN rows exist (one representative test per door family is enough if they share one wrapper; say which); an ADMIN executes their own recommendation; a conflicted admin without a reason is refused on an appeal, with a reason succeeds, and the stored decision is marked self-review; the appellant's notice carries the self-review sentence and the outside routes; a non-conflicted admin needs no reason; the conflicted admin can resolve and close the appeal. Delete tests that exist only for removed code.

## Collaborator and organisation scope (required section in the PR body, answered from code)

State, with the deciding file: whether an organisation's own approver is affected (the "platform approver is not the organisation's approver" rule on organisation payouts, row 5 of the issue, must be untouched: prove it with its existing test); who can file and who can decide an appeal on an organisation-scoped case; whether a collaborator can be the appellant on a conduct-removal decision and what they are told. One organisation test and one collaborator test.

## Out of scope (do not touch; other PRs)

Consultant payout maker-checker (row 3), fee-schedule approval wait (row 4), the STAFF cap values, the large-action digest, new banners or typed-confirm dialogs, seed changes, the "Needs you" inbox. If a door cannot be simplified without a money rule or a status transition this spec does not name, STOP and report.

## Environment

Only `gh api` REST works. Docker is running and `postgres:17` is present: use a `localhost` URL for any migration (`npm run db:migrate:dev`) and run `scripts/dev/db-tier-local.sh <log-file>` for the support and payments suites. The `DATABASE_URL`/`DIRECT_URL` already in this container's environment are a shared remote database: never run a migration or a writing script against them. The CodeRabbit and codex CLIs are not installed; skip the local review and say so. The comment-archaeology step of the pre-push script fails on three files already on `dev`; report it and carry on. If you edit `prisma/schema.prisma`, run `prisma generate` behind the heavy lock and regenerate from `/home/user/familiarise_web` behind the lock before you finish.

## Delivery

- Commit trailer, exactly: `Co-Authored-By: Claude <noreply@anthropic.com>`. No session link or `claude.ai` URL anywhere.
- If the diff would pass 150 files, split it: this branch carries rows 1 and 2, and a second branch `claude/comms-appeal-self-review` carries items 3 and 4; open two draft PRs and say so.
- Run `scripts/dev/pre-push-checks.sh /tmp/claude-0/s/560398072242/scratchpad/logs/W1-8a` on the final head, then push and open a DRAFT PR into `dev` with `gh api repos/Practitionist/familiarise_web/pulls -f title=... -f head=claude/comms-one-admin -f base=dev -F draft=true -F body=@file`. Title: `refactor(backoffice): one admin decides: no second-admin proposals or own-remedy rule, and an appeal can be decided by logged self-review`. Body: the current door list, what stays on each door, the scope section, "Needs counsel confirmation", "Not verified", and `Part of #2572` with its title (the issue stays open for rows 3 and 4 and the digest).
- Write your report once, at the end, to `/tmp/claude-0/s/560398072242/scratchpad/reports/W1-8a.md`.

Finish the whole brief. Do not stop to list what remains or to offer to continue while doable work is left. Diagnose ordinary obstacles and work through them. Stop only at a deliberate blocker or a decision that is the owner's, and say plainly what you found. If you approach a session limit, commit what is consistent, push, open the draft PR marking unfinished items, and report the branch, the commit and the unfinished items.
