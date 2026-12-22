# W1-10 — Review integrity: only paid, not fully refunded engagements count; no copying onto co-presenters

Worktree: `/home/user/worktrees/comms-reviews-integrity` · Branch: `claude/comms-reviews-integrity` (from `origin/dev`) · Deliver: one DRAFT PR into `dev`.

## Owner decisions this PR carries out (15 December 2026)

1. **What counts toward a score.** Only an engagement that was paid above zero and has not been fully refunded counts toward an expert's score. A review of a free or a refunded engagement stays published and visible, carries a tag ("Free session" or "Refunded"), and does not count. Nothing is hidden: hiding a refunded learner's review would be review suppression.
2. **Co-presenters.** The copying of a group review from the host's profile onto each co-presenter's profile is deleted. A group review rates the event and its host only.

Who may WRITE a review does not change in this PR. The score model (one person score plus a score per plan) is a later PR; here the two existing tracks and their gates stay.

## Verified facts (re-read before relying on them)

- `lib/reviews.ts`, `loadReviewableAppointments`: the 1:1 arms (consultation, mentorship, trial) require ownership and a held occurrence and have no payment predicate. The group arms require a live participant row and `payments: { some: { userId, paymentStatus: "SUCCEEDED" } }`.
- `PaymentStatus` is `PENDING | SUCCEEDED | FAILED | EXPIRED`; a refund is a `Refund` row (`RefundStatus` has `SUCCEEDED`), so a fully refunded payment is still `SUCCEEDED`.
- `lib/reviews.ts`, `fanOutGroupSessionReviews` (called from the recompute path): for each GROUP review on a host's profile it creates or updates a copy on every ACCEPTED PRESENTER collaborator's profile, and recomputes their score. Copies are never removed when a collaborator leaves. It is not documented under `docs/reviews/`.
- `AppointmentFeedback.coPresenterProfileId` is written in `app/api/appointments/[appointmentId]/feedback/route.ts` and read nowhere.
- `PUT /api/user/reviews/[id]` has no UI caller.
- A staff exclusion already exists as a separate axis (`excludedFromAggregateAt`); do not reuse it for this rule, because that one is a recorded staff decision with its own notices.

## Numbered work

1. **Define "counts" once**, in one function with a doc line stating the rule, and enumerate the funding shapes from code before you implement it. For each shape say whether it counts, and put the table in the PR body: a gateway payment above zero; an organisation-funded booking; a booking covered by session credits; a mentorship session paid by a subscription cycle; a 100 percent promo or a zero-priced plan; a free trial; a partly refunded payment; a fully refunded payment; a seat refunded while the event's other seats are not. The rule to implement: value above zero was charged to someone for this reviewer's engagement (the learner, their organisation, or credits they held), and the refunds that have SUCCEEDED for it do not cover all of it. Reuse the existing net-paid logic (`lib/payments/refundable-balance.ts`, `lib/payments/refundable-balance-sql.ts`); do not write a second definition of "fully refunded". If a shape does not fit the rule cleanly, treat it as counting (today's behaviour), and list it under "Needs decision" in the report. Do not change any money code's behaviour.
2. **The score uses it.** `recomputeConsultantRating` (and `lib/reviews-recompute.ts`) count and average only reviews that count under item 1 and are not staff-excluded. The distinct-client and response gates count the same set.
3. **A refund reaching SUCCEEDED recomputes the affected expert.** Find where a refund is settled to SUCCEEDED. If there is one settle function that already runs in a transaction, call the recompute there with that `tx`, only when the refunded engagement has a live review. If there are several writers, do NOT edit each: STOP, list them in the report, and leave the score to be refreshed by the next review mutation (say so under "Not verified"). Either way add nothing that reads the global `prisma` inside a transaction.
4. **The tag is derived, not stored.** Public and inbox reads return, per review, whether it is a free or a refunded engagement, computed in the same statement as the list (one joined read; follow the join-loading rule in root `AGENTS.md` section 2.6, and run `__tests__/schema/join-loading-ratchet.test.ts`). Add the field to the allowlisted public projection (`publicReviewSelect` and its sanitiser) as a small enum, never as payment data. Render the tag in the review card (`Review.tsx` and the expert inbox) with the exact words "Free session" and "Refunded". Do not reorder, page or otherwise change the list in this PR.
5. **Delete the copying.** Remove `fanOutGroupSessionReviews`, its helpers and its call, and any test that exists only for it. Remove the write of `coPresenterProfileId` and the dead `PUT /api/user/reviews/[id]` route with its tests. Then follow `prisma/AGENTS.md` for the column: read it and do exactly what it says for dropping a column that code no longer uses (it may require a separately named contract migration folder; do that, or leave the column and say why).
6. **Remove the copies that already exist**, in a data migration in this PR. A copy is a GROUP review whose `expertProfileId` is not the host of the plan its appointment belongs to. Write the DELETE so it can only match that, show the SELECT that counts what it would delete in the PR body, and remember `ReviewRevision` rows are protected by an immutability trigger: read the trigger in `prisma/migrations/` and handle it the way an existing migration or the erasure code does, never by disabling it globally. After the delete the affected experts' aggregates must be recomputed; if a migration cannot call the recompute, state the owner step (`npm run db:recompute-ratings`) in the PR body.
7. **Docs.** `docs/reviews/` says "one per relationship" and other things that are no longer true; update the eligibility and scoring pages to the state after this PR (what counts, the two tags, no co-presenter copies), following `docs/AGENTS.md`. Do not touch the public policy page; that is another PR.
8. **Tests**, each failing before its fix: a free 1:1 review is visible, tagged, and absent from the average and from the distinct-client gate; five free reviews publish no score; a paid review counts; a fully refunded review is tagged and stops counting; a partly refunded one still counts; an organisation-funded review counts; a host's group review creates nothing on a co-presenter's profile; the data migration's predicate matches a copy and does not match a host's own review (run against the local database).

## Collaborator and organisation scope (required section in the PR body, answered from code)

State: whether an ACCEPTED collaborator can review an event they present (already blocked; cite the predicate and the test); what a co-presenter's profile shows for group events after this PR (nothing copied); whether an organisation member's review of an expert hosted by their own organisation is allowed, and whether an organisation-funded booking counts; what an organisation admin sees. Add one collaborator test and one organisation-funded test (items in 8 may serve).

## Out of scope

The score model; list order, paging or identity display; the policy page; the erasure of review text; reporting. If the work needs a money rule, a status transition or an access rule this spec does not name, STOP and report.

## Environment

Docker is running and `postgres:17` is present. Write the migration against a local database with `npm run db:migrate:dev` (see `scripts/dev/migrate-dev.ts` for the URL it accepts and `scripts/dev/schema-pr-local-db.ts`), and run `scripts/dev/db-tier-local.sh <log-file>` for the review and booking suites. Never point a command at the `DATABASE_URL` in this container's environment: it is a shared remote database. Only `gh api` REST works. The CodeRabbit and codex CLIs are not installed; skip the local review and say so.

## Delivery

- Commit trailer, exactly: `Co-Authored-By: Claude <noreply@anthropic.com>`. No session link or `claude.ai` URL anywhere.
- Run `scripts/dev/pre-push-checks.sh /tmp/claude-0/s/560398072242/scratchpad/logs/W1-10` on the final head, then push and open a DRAFT PR into `dev` with `gh api repos/Practitionist/familiarise_web/pulls -f title=... -f head=claude/comms-reviews-integrity -f base=dev -F draft=true -F body=@file`. Title: `fix(reviews): only paid, not fully refunded engagements count toward a score, and group reviews are no longer copied onto co-presenters`. Body: what changes, the funding-shape table, the scope section, the migration's count query and the owner steps, "Needs decision", "Not verified", and `Part of #3486` and `Part of #1558` with their titles.
- Write your report once, at the end, to `/tmp/claude-0/s/560398072242/scratchpad/reports/W1-10.md`.

Finish the whole brief. Do not stop to list what remains or to offer to continue while doable work is left. Diagnose ordinary obstacles and work through them. Stop only at a deliberate blocker or a decision that is the owner's, and say plainly what you found. If you approach a session limit, commit what is consistent, push, open the draft PR marking unfinished items, and report the branch, the commit and the unfinished items.
