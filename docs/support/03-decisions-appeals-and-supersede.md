---
title: Decisions, appeals and supersede
type: reference
band: domain
audience: sde2
status: live
last-reviewed: 2026-12-15
---

# Decisions, appeals and supersede

A **decision** is the platform's formal answer to a support case: an outcome, an explanation the customer reads, and an optional private rationale only staff read. Recording the first decision resolves the case and opens a seven-day **appeal window**. A decision row can never be edited or deleted. If staff got it wrong, an admin records a new decision that **supersedes** the old one, and the customer can still appeal. An **appeal** is a separate case, reviewed by a different operator, and its own decision is final.

This page is the reference for those rules. The case states themselves are in [the case lifecycle](02-case-lifecycle.md), and the refunds that a decision may describe are in [money remedies](05-money-remedies.md).

## The rules and who enforces them

| Rule                                                                                                                                                                                                                                                                                                                                 | Enforcer                                                                                                                                                  | Test                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| A decision row is never updated or deleted.                                                                                                                                                                                                                                                                                          | The database: trigger `support_case_decision_immutable` (function `assert_support_decision_immutable`) in `prisma/sql/check-constraints.sql`.             | `__tests__/db/support/decision-race.db.test.ts`                                  |
| A case has exactly one original decision; every later decision supersedes exactly one other.                                                                                                                                                                                                                                         | The database: partial unique index `support_decision_one_original_per_case` plus the unique `supersedesDecisionId` column.                                | `__tests__/db/support/decision-race.db.test.ts`                                  |
| A second plain DECIDE on a decided case is refused with 409 `CASE_ALREADY_DECIDED`, including the loser of a race.                                                                                                                                                                                                                   | App check in `recordCaseDecisionTx()`, and the unique-violation handler in `performCaseAction()` (both `lib/support/case-actions.ts`).                    | `__tests__/support/lifecycle-decisions.test.ts`                                  |
| A PROBLEM case is resolved, never decided (400 `DECISION_NOT_ALLOWED`); a CLOSED case cannot be decided (409 `CASE_CLOSED`).                                                                                                                                                                                                         | App check `assertDecisionFitsCase()`.                                                                                                                     | `__tests__/support/lifecycle-decisions.test.ts`                                  |
| Appeals are decided only `UPHELD` or `OVERTURNED`; ordinary cases never are (400 `OUTCOME_NOT_ALLOWED`).                                                                                                                                                                                                                             | App check `assertDecisionFitsCase()`.                                                                                                                     | `__tests__/support/lifecycle-decisions.test.ts`                                  |
| `REFUND_APPROVED` needs an approved recommendation whose refund is PENDING or SUCCEEDED; `REFUND_DECLINED` is refused while any approval stands.                                                                                                                                                                                     | App check `assertDecisionMatchesMoney()`.                                                                                                                 | `__tests__/support/case-money-hardening.test.ts`                                 |
| No decision while a refund recommendation awaits review (409 `RECOMMENDATION_OPEN`).                                                                                                                                                                                                                                                 | App check `assertNoOpenRecommendation()`.                                                                                                                 | `__tests__/support/case-money-hardening.test.ts`                                 |
| Only an admin supersedes, only the decision in force, only before its `appealUntil`, and never once an appeal exists on the chain.                                                                                                                                                                                                   | App checks in `supersedeDecisionTx()`.                                                                                                                    | `__tests__/support/lifecycle-decisions.test.ts`                                  |
| The operator who made the appealed decision or moderation action may decide the appeal only with a self-review reason of at least 20 characters (403 `SELF_REVIEW_REASON_REQUIRED`); an ops-log row `support.appeal.self-review` on the decision records it, and the appellant's notice says so. Anyone else decides with no reason. | `selfReviewReasonTx()` and `recordSelfReviewTx()` in `lib/support/case-actions.ts`; `SelfReviewReasonSchema` in `schemas/support-case-decision.ts`.       | `__tests__/support/lifecycle-decisions.test.ts`                                  |
| One appeal per decision per person.                                                                                                                                                                                                                                                                                                  | The database: `@@unique([appealOfDecisionId, submitterUserId])` and `@@unique([appealOfModerationActionId, submitterUserId])` on `SupportCase`.           | No dedicated test; the route replays the prior appeal before the index can fire. |
| An appeal names exactly one thing it appeals.                                                                                                                                                                                                                                                                                        | The database: `support_case_ownership_and_appeal_shape` (`num_nonnulls(appealOfDecisionId, appealOfModerationActionId) <= 1`) and the route's Zod refine. | No dedicated test.                                                               |
| A retried DECIDE with the same `clientActionId` replays the stored decision; the same key with other details is refused (409 `IDEMPOTENCY_KEY_REUSED`).                                                                                                                                                                              | App check `replayCaseActionTx()` plus `@@unique([caseId, clientActionId])` on `SupportCaseDecision`.                                                      | `__tests__/support/lifecycle-decisions.test.ts`                                  |

## Outcomes

`DECIDE` accepts six outcomes (`CaseActionSchema` in `lib/support/case-actions.ts`). The column is a `VarChar(32)`, not a Postgres enum, so the Zod schema is the only list.

| Outcome           | Allowed on           | Meaning                                                                                   |
| ----------------- | -------------------- | ----------------------------------------------------------------------------------------- |
| `NO_REMEDY`       | An ordinary incident | The complaint was reviewed and nothing is owed.                                           |
| `SERVICE_REMEDY`  | An ordinary incident | A non-money fix was given (for example a reschedule done through the booking tools).      |
| `REFUND_APPROVED` | An ordinary incident | Money is going back; a live refund must already exist under an approved recommendation.   |
| `REFUND_DECLINED` | An ordinary incident | A refund was asked for and declined; no approval may stand.                               |
| `UPHELD`          | An appeal case only  | The original decision or moderation action stands.                                        |
| `OVERTURNED`      | An appeal case only  | The original is reversed. For a moderation appeal this runs the reversal described below. |

Who may record each outcome follows the back-office surface the action needs (`caseActionSurface()`): the two refund outcomes need `supportRefunds.executeBounded`, every other outcome needs `tickets.manage`.

## What recording a decision does

`recordCaseDecisionTx()` runs inside the Serializable transaction that `performCaseAction()` opens (retried by `withSerializableRetry()`). In order, it:

1. checks the case and outcome fit (`assertDecisionFitsCase()`), on an appeal of the actor's own decision that a self-review reason was given (`selfReviewReasonTx()`), that no decision exists yet, that the money matches the outcome, and that no recommendation is open;
2. for an `OVERTURNED` moderation appeal, runs `reverseAppealedModeration()` (see below) and fails the whole decision if the reversal cannot be done;
3. moves the case to RESOLVED through `executePatchLifecycleTx()` (in `lib/support/case-service.ts`), which applies the [transition table](02-case-lifecycle.md), the case's `expectedUpdatedAt` compare-and-set, the release of the case's payout holds and the delayed CSAT prompt;
4. inserts the `SupportCaseDecision` row with `appealUntil = now + 7 days`;
5. writes a `DECISION_RECORDED` case event whose `toValue` is the decision id and whose note is the outcome, and for a self-review an `OpsActionLog` row (`support.appeal.self-review`, target the decision, reason the self-review reason);
6. stages notifications (`stageDecisionNotificationsTx()`): a bell to every case correspondent (or an email to an anonymous grievance requester), and a separate bell to each evidence recipient that links only to their own evidence page. A self-reviewed appeal's notice adds `SELF_REVIEW_APPEAL_NOTICE` (`lib/support/case-notice.ts`).

Because resolving releases the case's payout holds, a DECIDE on a case that still holds a payment needs a fresh session (403 `REAUTH_REQUIRED` otherwise) and open money doors (`holdReleaseRefusalTx()` in `lib/support/case-service.ts`). The actions route also demands a fresh session for every `OVERTURNED` decision, because it may reverse a moderation action. See [money remedies](05-money-remedies.md#payout-holds).

## Decision, appeal and supersede states

```mermaid
stateDiagram-v2
    [*] --> Undecided: case received
    Undecided --> InForce: DECIDE (case becomes RESOLVED, appealUntil = now + 7 days)
    InForce --> InForce: admin supersede before appealUntil and before any appeal (new row, same appealUntil)
    InForce --> Appealed: party files an appeal before appealUntil
    InForce --> Final: appealUntil passes with no appeal
    Appealed --> Upheld: an operator decides UPHELD (the original decider with a self-review reason)
    Appealed --> Overturned: an operator decides OVERTURNED (the original decider with a self-review reason)
    Upheld --> [*]
    Overturned --> [*]
    Final --> [*]
```

A superseded row stays in the table with a successor pointing at it. The **decision in force** is the one no later decision supersedes (`latestCaseDecisionTx()` in `lib/support/case-service.ts`).

## Supersede

Supersede is an admin correction, not a second opinion. `supersedeDecisionTx()` accepts it only when all of these hold:

- the actor's role is ADMIN (otherwise 403 `FORBIDDEN`);
- `supersedesDecisionId` names the decision in force (otherwise 409 `DECISION_SUPERSEDED`, with the id and `appealUntil` of the decision in force);
- the current time is not past that decision's `appealUntil` (otherwise 409 `SUPERSEDE_WINDOW_CLOSED`);
- no appeal case has been filed on any decision of the case (otherwise 409 `DECISION_APPEALED`);
- the correction does not orphan an effect the decision in force already had. Moving away from `OVERTURNED` on a moderation appeal is refused, because reinstating a reversed moderation action is not automated (409 `COMPENSATING_ACTION_REQUIRED`). Moving away from `REFUND_APPROVED` is refused while a refund under it is PENDING or SUCCEEDED (409 `REFUND_APPROVED_EXISTS`).

The new row inherits the original `appealUntil`, so a correction never extends the appeal deadline. The case is only touched (its `updatedAt` compare-and-set via `touchCase()`); `resolvedAt`, the 28-day auto-close clock and the CSAT prompt are left alone. The event is `DECISION_RECORDED` with `fromValue` set to the replaced decision.

## Appeals

A party files an appeal with `POST /api/support/appeals` (`app/api/support/appeals/route.ts`). The body names exactly one of `decisionId` or `moderationActionId`, a reason, and a `clientIntakeId` for retries. The route is rate-limited (`spamLimiter`, key `support-appeal:<userId>`) and runs Serializable.

**Who may appeal a case decision.** Anyone who can correspond on the original case, and any evidence recipient on it (`decisionAppealScope()`). The appeal inherits the original case's organization and ownership scope only for a correspondent; an evidence recipient's appeal is always PERSONAL, so it never lands in an organization's queue.

**Who may appeal a moderation action.** The reporter, the reported user, the review's author or subject, or the rated feedback's author (`moderationAppealScope()`). The window is six months from the moderation action.

**What is refused.** A decision that already follows an appeal (409 `FINAL_DECISION`), a superseded decision (409 `DECISION_SUPERSEDED` with `latestDecisionId`), and an expired window (400 `APPEAL_EXPIRED`).

**What is created.** A new `SupportCase` with category `SERVICE_APPEAL` or `MODERATION_APPEAL`, `appealOfDecisionId` or `appealOfModerationActionId` set, scope key `CASE_DECISION:<id>` or `MODERATION_ACTION:<id>`, channel HUMAN, priority HIGH, the HIGH internal targets from `slaDeadlinesFor()`, and the `GRIEVANCE` statutory deadline from `supportDeadline()` (seven days, policy `IN-2026-02:GRIEVANCE`). Every non-banned STAFF and ADMIN user except the original decider gets an "Independent appeal review needed" bell keyed `appeal:<caseId>`. A retry with the same appeal target returns the existing appeal case.

**Self-review.** With one admin, the person who made a decision is often the only one who can decide its appeal. The decider of the appealed decision, or the moderator who took the appealed action, may work the appeal case like anyone else (evidence, refunds, holds, assignment) and may decide it, but a DECIDE from them needs `selfReviewReason` (20 to 2,000 characters, `SelfReviewReasonSchema`); without it the action answers 403 `SELF_REVIEW_REASON_REQUIRED` and records nothing. `reviewsOwnDecisionTx()` decides who is conflicted. A retry of a self-reviewed DECIDE under the same `clientActionId` replays only with the same reason; another reason, or none, answers 409 `IDEMPOTENCY_KEY_REUSED` (`replayCaseActionTx()`). An undecided appeal cannot be resolved or closed by a status move (409 `APPEAL_DECISION_REQUIRED`): it ends with its decision. The reason is stored as an `OpsActionLog` row (`action` `support.appeal.self-review`, `targetKind` `SupportCaseDecision`, `targetId` the decision, `after` naming the case, what it appeals and the outcome) in the decision's transaction, so a reader tells a self-review from an independent decision by that row; the staff resolution panel shows it on the decision. The appellant's decision notice adds `SELF_REVIEW_APPEAL_NOTICE`: the appeal was reviewed by the same officer who made the original decision, and the National Consumer Helpline, a consumer commission and the Grievance Appellate Committee are named as outside routes, as information only. The staff decision form shows the reason field only when `readCaseResolution()` reports `selfReviewRequired`; the server decides. A different operator decides as before, with no reason. The decision record is [one admin decides](../decisions/2026-12-15-one-admin-decides.md).

```mermaid
sequenceDiagram
    autonumber
    participant P as Priya (customer)
    participant API as POST /api/support/appeals
    participant DB as Postgres (Serializable)
    participant S as Other operators
    P->>API: decisionId, reason, clientIntakeId
    API->>DB: existing appeal by Priya for this decision?
    alt already filed
        DB-->>API: prior appeal case
        API-->>P: 200, same case
    else new
        API->>DB: check access, not superseded, not final, now <= appealUntil
        API->>DB: allocate FAM reference, create appeal case (HIGH, GRIEVANCE deadline)
        API->>DB: stage bell for every STAFF/ADMIN, the original decider included
        API-->>P: 201, appeal case key
    end
    S->>DB: DECIDE UPHELD or OVERTURNED (a self-review reason from the original decider)
```

## Overturning a moderation action

When an appeal of a moderation action is decided `OVERTURNED`, `reverseAppealedModeration()` (`lib/support/appeal-reversal.ts`) restores what can be restored and keeps the original enforcement row:

- it needs the `users.moderate` surface; otherwise the decision fails with 409 `COMPENSATING_ACTION_REQUIRED` and the message that an administrator must execute the reversal;
- a removed review, removed reply or review excluded from the aggregate is restored, and a matching `REVIEW_RESTORED`, `REVIEW_REPLY_RESTORED` or `RATING_REINSTATED` moderation action is written;
- a private rating excluded from the aggregate is reinstated with `RATING_REINSTATED`;
- an account enforcement counts as reversed only if a later `USER_REINSTATED` action already exists on the same report. Otherwise the decision is refused until the moderator reverses it in the moderation workspace.

After the transaction commits, `performCaseAction()` purges the public review caches for the restored consultant (`purgeReviewSurfaces()`).

## Worked example

Priya Anderson paid ₹1,180 (118,000 paise) for a consultation with Hannah Anderson and reported that Hannah did not join.

1. **Mon 10:40 IST.** Staff member Asha asks Hannah for evidence, then recommends a full refund. An admin, Vikram, approves it; the refund of 118,000 paise is PENDING on the gateway.
2. **Mon 12:05 IST.** Asha records `REFUND_APPROVED`. The checks pass because an approved recommendation has a PENDING refund. The case moves to RESOLVED, the decision gets `appealUntil = Mon 12:05 IST + 7 days`, and Priya and Hannah get bells.
3. **Tue 09:00 IST.** Vikram notices the explanation cites the wrong session date. He supersedes with `REFUND_APPROVED` and a corrected explanation. That is allowed even though the refund is live, because the outcome is unchanged. The new decision keeps the original Monday-plus-seven-days deadline.
4. **Wed 18:30 IST.** Hannah, an evidence recipient, appeals the decision in force (Vikram's row). Her appeal case is PERSONAL, HIGH priority, with a seven-day statutory deadline. Every operator, Vikram included, gets the "Appeal review needed" bell. If she had appealed the superseded Monday row, the route would answer 409 `DECISION_SUPERSEDED` with the id of Vikram's row.
5. **Thu 11:00 IST.** Another operator, Neha, decides `UPHELD` with no extra reason. Had Vikram decided it himself, his DECIDE without a self-review reason would answer 403 `SELF_REVIEW_REASON_REQUIRED`; with one, his decision stands, an ops-log row marks it a self-review, and Hannah's notice says the same officer reviewed it and names the outside routes. The check looks only at the decider of the appealed row, so Asha, who decided the superseded row, needs no reason. The appeal decision is final, and a further appeal returns 409 `FINAL_DECISION`.

What if Asha had tried to record `REFUND_APPROVED` before Vikram approved? The decision would fail with 409 `RECOMMENDATION_OPEN`, and after a decline it would fail with 409 `REFUND_NOT_LIVE`.

## Failure modes

| Symptom                                               | Cause                                                                                   | What to do                                                                                                                                                                                        |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 409 `CASE_ALREADY_DECIDED` on DECIDE                  | The case already has a decision in force, or another operator won the race.             | Refresh. Before `appealUntil`, ask an admin to supersede or tell the customer to appeal; after it, neither is open (the appeal returns 400 `APPEAL_EXPIRED`).                                     |
| 409 `COMPENSATING_ACTION_REQUIRED` on an `OVERTURNED` | The account enforcement was not reversed first, or the operator lacks `users.moderate`. | If the operator lacks `users.moderate`, an operator who holds it decides instead. Otherwise reverse the enforcement in the moderation workspace (it writes `USER_REINSTATED`), then decide again. |
| 409 `REFUND_APPROVED_EXISTS` on supersede or decline  | A refund under the decision is live, or an approval stands.                             | Void the approval if its refund failed ([runbook](12-runbooks.md#stuck-or-failed-support-refund)), then retry.                                                                                    |
| 409 `SUPERSEDE_WINDOW_CLOSED`                         | `appealUntil` passed.                                                                   | No correction path exists after the window. Record the error in an internal note.                                                                                                                 |
| Database error "Case decisions are immutable"         | Code tried to update or delete a decision row.                                          | Append a superseding decision instead; never edit the row.                                                                                                                                        |

## Where in code

- `lib/support/case-actions.ts`: `recordCaseDecisionTx()`, `supersedeDecisionTx()`, `assertDecisionFitsCase()`, `assertDecisionMatchesMoney()`, `assertNoOpenRecommendation()`, `assertSupersedeKeepsEffects()`, `reviewsOwnDecisionTx()`, `selfReviewReasonTx()`, `recordSelfReviewTx()`, `replayCaseActionTx()`, `stageDecisionNotificationsTx()`.
- `lib/support/case-service.ts`: `latestCaseDecisionTx()`, `caseDecidedDetail()`, `executePatchLifecycleTx()`.
- `lib/support/appeal-reversal.ts`: `reverseAppealedModeration()`.
- `app/api/support/appeals/route.ts`, `app/api/support/cases/[caseId]/actions/route.ts`, `schemas/support-case-decision.ts`, `lib/support/case-notice.ts` (`SELF_REVIEW_APPEAL_NOTICE`).
- `prisma/sql/check-constraints.sql`: `support_case_decision_immutable`, `support_decision_one_original_per_case`, `support_case_ownership_and_appeal_shape`.

## Deprecated & Superseded Approaches

- **Repeatable DECIDE.** A second DECIDE used to append a new decision and reset the seven-day appeal clock. It now needs an explicit admin supersede that keeps the original deadline, and the database refuses a second original decision.
- **Reopening a decided case by replying.** A reply or a matching intake used to reopen a decided case, which bypassed the appeal. Decided cases now refuse reopening with 409 `CASE_DECIDED`; the only path is an appeal ([case lifecycle](02-case-lifecycle.md)).
- **Decisions not tied to money.** `REFUND_APPROVED` could once be recorded with no refund behind it. `assertDecisionMatchesMoney()` now requires a live refund.
- **Problem-case decisions broadcast to incidents.** Deciding a PROBLEM case used to copy its explanation onto other customers' incidents. Problems are now resolved, never decided, and the [bounded cascade](07-sla-sweep.md#3-problem-to-incident-cascade) carries the closing note.
- **Outcomes not checked against the case.** Any outcome could be recorded on any case, including UPHELD on an ordinary complaint or a refund outcome on an appeal. `assertDecisionFitsCase()` now ties appeal outcomes to appeal cases and refuses decisions on problems and closed cases.
- **One-click immutable decisions.** The first staff panel recorded an immutable decision, a close or a "mark duplicate" on a single click, with one reason box shared across appeal, hold, refund and handover forms. The staff resolution panel (`components/support/resolution/StaffCaseResolution.tsx`) now asks for confirmation before a decision, and each action keeps its own reason.
- **Independent appeal review only.** Every action and status change on an appeal case once refused the decider of the appealed decision or the moderator of the appealed action (403 `INDEPENDENT_REVIEW_REQUIRED`, `assertIndependentReviewer()` and `hasConflictingAppealReviewerTx()`), and the intake bell skipped them. With one admin such an appeal could never be decided or closed. The same operator now decides by logged self-review.
