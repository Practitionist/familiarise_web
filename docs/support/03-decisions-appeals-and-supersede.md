---
title: Decisions, appeals and supersede
type: reference
band: domain
audience: sde2
status: live
last-reviewed: 2026-12-26
---

# Decisions, appeals and supersede

This page answers one question: what does a decision on a support case do, and how is it corrected or appealed?

A **decision** is the platform's formal answer: an outcome, an explanation the customer reads, and an optional private rationale only staff read. The first decision resolves the case and opens a seven-day **appeal window**. A decision row is never edited. An admin corrects one by recording a new decision that **supersedes** it, and the customer can still appeal. An **appeal** is a separate case, and nobody can appeal its decision again.

Case status moves are in [the lifecycle](02-case-lifecycle.md), and the refunds a decision describes in [money remedies](05-money-remedies.md).

## The life of a decision

Look for the three ways a decision in force ends.

```mermaid
stateDiagram-v2
  accTitle: States of a case decision
  accDescr: An undecided case gets a decision in force. An admin may supersede it with a new row, a party may appeal it, or seven days pass and it is final. An appealed decision becomes final when the appeal is decided.
  state "In force" as InForce
  [*] --> Undecided: case received
  Undecided --> InForce: DECIDE, case RESOLVED
  InForce --> Superseded: admin records a new row
  InForce --> Appealed: a party appeals in time
  InForce --> Final: appealUntil passes
  Appealed --> Final: appeal UPHELD or OVERTURNED
  Superseded --> [*]: the new row is in force
  Final --> [*]
```

The decision in force is the one no later decision supersedes (`latestCaseDecisionTx()`). A case never reopens once it is decided.

## Outcomes

`CaseDecisionSchema` in `schemas/support-case-decision.ts` is the only list; the column is text, not a database enum.

| Outcome           | Allowed on                     | Meaning                                                                                 |
| ----------------- | ------------------------------ | --------------------------------------------------------------------------------------- |
| `NO_REMEDY`       | An ordinary incident           | The complaint was reviewed and nothing is owed                                          |
| `SERVICE_REMEDY`  | An ordinary incident           | Something other than money was given, such as a reschedule                              |
| `REFUND_APPROVED` | An ordinary incident           | Money is going back: an approved recommendation has a `PENDING` or `SUCCEEDED` refund   |
| `REFUND_DECLINED` | An ordinary incident           | A refund was asked for and declined: no approval may stand                              |
| `UPHELD`          | An appeal or a conduct removal | The appealed decision or moderation action, or the host's removal, stands               |
| `OVERTURNED`      | An appeal or a conduct removal | It is reversed. On an appeal of an ordinary case decision this moves no money by itself |

The two refund outcomes need the permission `supportRefunds.executeBounded`, every other outcome `tickets.manage` (`caseActionSurface()`). Both belong to `STAFF` and `ADMIN`.

## Recording a decision

Look for how many checks stand between the button and the row. Each one that fails refuses the whole decision and writes nothing.

```mermaid
flowchart TD
  accTitle: The checks a first decision passes
  accDescr: A decision is checked for permission, for fit with the case, for self-review, for an earlier decision, for matching money, for a removal refund, for an open recommendation, for a moderation reversal and for releasing holds, and is then recorded.
  A["DECIDE"] --> P{"Permission, and for<br/>OVERTURNED a fresh sign-in?"}
  P -->|yes| F{"Outcome fits<br/>the case?"}
  F -->|yes| S{"Appeal of the actor's own<br/>decision: reason given?"}
  S -->|"yes, or not theirs"| D{"No decision yet?"}
  D -->|yes| M{"Money matches<br/>the outcome?"}
  M -->|yes| R{"Removal OVERTURNED:<br/>seat refunded?"}
  R -->|"yes, or not a removal"| O{"No recommendation<br/>awaits review?"}
  O -->|yes| V{"Moderation appeal<br/>OVERTURNED: reversed?"}
  V -->|"yes, or not one"| H{"Holds may be<br/>released?"}
  H -->|yes| K["Decision stored,<br/>case RESOLVED"]
  P & F & S & D & M -->|no| X["Refused"]
  R & O & V & H -->|no| X
```

| Check                                 | Refusal                                                                                                                          | What to do                                                                                                    |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Permission                            | 403 `FORBIDDEN`; for `OVERTURNED`, 403 `REAUTH_REQUIRED` without a fresh sign-in                                                 | Confirm it is you                                                                                             |
| Maintenance, on an overturned removal | 503 while maintenance is on or its phase cannot be read, because the overturn may send a refund                                  | Wait                                                                                                          |
| Case and outcome                      | 400 `DECISION_NOT_ALLOWED` on a problem; 409 `CASE_CLOSED`; 400 `OUTCOME_NOT_ALLOWED`                                            | A problem is resolved, never decided: decide its incidents                                                    |
| Self-review                           | 403 `SELF_REVIEW_REASON_REQUIRED`                                                                                                | Give a reason, or let another operator decide                                                                 |
| Already decided                       | 409 `CASE_ALREADY_DECIDED`, also for the loser of a race                                                                         | Before `appealUntil`, an admin supersedes or the customer appeals                                             |
| Money                                 | 409 `REFUND_NOT_LIVE` for an approval with no live refund; 409 `REFUND_APPROVED_EXISTS` for a decline while an approval stands   | Send the refund first, or void the failed approval ([runbook](12-runbooks.md#stuck-or-failed-support-refund)) |
| Removal                               | 409 `REFUND_FIRST`, naming the payment and what is left                                                                          | Refund the seat, then decide ([below](#conduct-removals))                                                     |
| Open recommendation                   | 409 `RECOMMENDATION_OPEN`                                                                                                        | Review it: deciding releases the case's payout holds                                                          |
| Moderation reversal                   | 409 `COMPENSATING_ACTION_REQUIRED`                                                                                               | See [overturning a moderation action](#overturning-a-moderation-action)                                       |
| Resolving the case                    | 403 `REAUTH_REQUIRED` or 503 `MAINTENANCE` when the case holds a payment; 409 `CONFLICT` when the case changed since it was read | Confirm it is you, wait, or refresh ([payout holds](05-money-remedies.md#payout-holds))                       |

One Serializable transaction (`performCaseAction()`, retried by `withSerializableRetry()`) then:

1. inserts the decision with `appealUntil` seven days ahead;
2. moves the case to `RESOLVED` through the same patch staff use, which releases its payout holds, ends its chat grants and stages the delayed rating prompt;
3. writes a `DECISION_RECORDED` event with the decision's id and outcome, and for a self-review its audit row;
4. stages the notices: a bell to everyone who corresponds on the case (an email with the explanation to an outside complainant), and a bell to each person asked for evidence that links only to their own evidence page.

After the commit, an overturn sends whatever a removal still owes and clears the public review caches of a restored expert.

### Conduct removals

A host removing an attendee for conduct opens a `CONDUCT_REMOVAL` case ([the removal itself](../booking/27-leaving-removal-and-freezes.md#4-removal-for-conduct)). Support upholds or overturns it, and the removed learner may appeal like anyone else. Four rules apply only here, and to an appeal of such a decision:

- **Refund first.** An overturn is refused while money or credit on the seat is still unrefunded. A first decision refunds through a recommendation and its [bounded review](05-money-remedies.md#recommendation-to-refund). An admin correcting an upheld removal uses **Issue refund** on the payment page, because a decided case takes no new approval.
- **Only the removal's own order.** The case never refunds an order the learner bought after the removal (409 `PAYMENT_AFTER_REMOVAL`); a later removal's case does.
- **An overturn cannot be taken back.** The seat was refunded and the call block lifted, so superseding it with `UPHELD` is refused (409 `COMPENSATING_ACTION_REQUIRED`).
- **The learner is always told,** whatever their notification settings. After an overturn, a free seat on an event that is still free can register again; for any other seat the notice says support will help. The seat itself is not given back.

A decision made after the 72-hour deadline does not cancel the refund that deadline owes ([the sweep](07-sla-sweep.md#9-conduct-removal-review-deadline)).

## Supersede

Superseding is an admin's correction, not a second opinion. `supersedeDecisionTx()` accepts it only when all of these hold:

| Condition                                                                               | Otherwise                                                                             |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| The actor is an `ADMIN`                                                                 | 403 `FORBIDDEN`                                                                       |
| `supersedesDecisionId` names the decision in force                                      | 409 `DECISION_SUPERSEDED`, with the id and `appealUntil` of the one in force          |
| Its `appealUntil` has not passed                                                        | 409 `SUPERSEDE_WINDOW_CLOSED`. No correction exists after it: record an internal note |
| Nobody has appealed any decision of the case                                            | 409 `DECISION_APPEALED`                                                               |
| It does not move away from an `OVERTURNED` moderation appeal or removal                 | 409 `COMPENSATING_ACTION_REQUIRED`                                                    |
| It does not move away from `REFUND_APPROVED` while a refund under it is pending or sent | 409 `REFUND_APPROVED_EXISTS`                                                          |

The fit, self-review, money and refund-first checks apply again. The new row keeps the first `appealUntil`, so a correction never extends the appeal. It leaves `resolvedAt`, the 28-day auto-close and the rating prompt alone, and its `DECISION_RECORDED` event names the replaced decision in `fromValue`.

## Appeals

A party appeals with `POST /api/support/appeals`, naming one `decisionId` or one `moderationActionId` and a reason, at most 5 requests an hour.

| Appeal of           | Who may file it                                                                                        | Until                       |
| ------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------- |
| A case decision     | Anyone who can correspond on the case, and anyone who was asked for evidence on it                     | `appealUntil`               |
| A moderation action | The reporter, the reported person, the review's author or subject, or the author of the private rating | Six months after the action |

Anyone else gets 404. A decision on an appeal answers 409 `FINAL_DECISION`, a replaced one 409 `DECISION_SUPERSEDED` with `latestDecisionId`, and a late one 400 `APPEAL_EXPIRED`.

The appeal is a new `SupportCase`: category `SERVICE_APPEAL` or `MODERATION_APPEAL`, channel `HUMAN`, priority `HIGH`, and the seven-day statutory deadline of a grievance. It inherits the first case's organisation only for someone who corresponds on that case. An evidence recipient's appeal is always `PERSONAL`, so it never lands in an organisation's queue. Every `STAFF` and `ADMIN` user who is not banned, the first decider included, gets the bell "Appeal review needed". Filing again returns the same appeal: one per person and decision.

An undecided appeal cannot be resolved or closed by a status move (409 `APPEAL_DECISION_REQUIRED`). It ends with its decision, which an admin may still correct inside its own seven days.

**Self-review.** Whoever made the appealed decision, or took the appealed moderation action, may work the appeal like anyone else. To decide it they must give a `selfReviewReason` of 20 to 2,000 characters. It is stored as an ops-log row `support.appeal.self-review` on the decision, in the same transaction, and the staff panel shows it. The appellant's notice says the same officer reviewed it and names routes outside the platform (`SELF_REVIEW_APPEAL_NOTICE`). Only the decider of the appealed row is asked, not of a row it replaced.

### Overturning a moderation action

`reverseAppealedModeration()` needs the admin permission `users.moderate`. It keeps the enforcement row and appends a reversing one:

| The appealed action                                       | What an overturn does                                                                                                           |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Review or reply removed, review excluded from the average | Restores it, writes `REVIEW_RESTORED`, `REVIEW_REPLY_RESTORED` or `RATING_REINSTATED`, and recomputes the expert's rating       |
| Private rating excluded from the average                  | Reinstates it with `RATING_REINSTATED`                                                                                          |
| Anything else, such as a suspension                       | Accepted only if a later `USER_REINSTATED` exists on the same report. Reverse it in the moderation workspace first, then decide |

It is refused when a newer moderation action exists on the same content, or when the author has changed or withdrawn the review.

## Worked example

Priya Anderson paid ₹1,180.00 (118,000 paise) for a consultation with Hannah Anderson and reports that Hannah did not join. Maria Brown is staff and Olivia Brown the admin.

1. **Monday 11 January 2027, 10:40 IST.** Maria asks Hannah for her side, then recommends and approves a full refund. It is `PENDING` at the gateway.
2. **Monday 12:05 IST.** Maria records `REFUND_APPROVED`. The case is `RESOLVED`, Priya and Hannah get bells, and `appealUntil` is Monday 18 January, 12:05 IST.
3. **Tuesday 09:00 IST.** The explanation names the wrong session date. Olivia supersedes it with the same outcome and corrected words. That is allowed although the refund is live, because the outcome does not change. The deadline stays 18 January.
4. **Wednesday 18:30 IST.** Hannah appeals Olivia's row. The appeal is `PERSONAL` and `HIGH`. An appeal of Maria's row would answer 409 `DECISION_SUPERSEDED` with the id of Olivia's.
5. **Thursday 11:00 IST.** Maria decides `UPHELD` with no extra reason, because the appealed row is Olivia's. Had Olivia decided it, she would need a self-review reason and Hannah would be told. A further appeal answers 409 `FINAL_DECISION`.

**What if** Maria had recorded `REFUND_APPROVED` before the recommendation was reviewed? No refund is live yet, so she gets 409 `REFUND_NOT_LIVE`.

## Rules and what enforces them

| Rule                                                                         | Enforcer                                                                                                                    | Test                                              |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| A decision row is never updated or deleted                                   | Database: trigger `support_case_decision_immutable`                                                                         | `__tests__/db/support/decision-race.db.test.ts`   |
| One original decision a case; a decision is superseded at most once          | Database: `support_decision_one_original_per_case`, unique `supersedesDecisionId`                                           | the same                                          |
| One appeal per person and decision; an appeal names one target               | Database: unique `(appealOfDecisionId, submitterUserId)` and its moderation twin; `support_case_ownership_and_appeal_shape` |                                                   |
| Outcome fits the case; supersede is admin-only, in time and before an appeal | App: `assertDecisionFitsCase()`, `supersedeDecisionTx()`                                                                    | `__tests__/support/lifecycle-decisions.test.ts`   |
| Money matches the outcome; no decision over an open recommendation           | App: `assertDecisionMatchesMoney()`, `assertNoOpenRecommendation()`                                                         | `__tests__/support/case-money-hardening.test.ts`  |
| An overturned removal is refunded first, and never a later order             | App: `assertRemovalRefundedFirst()`, `removalCaseRefundsPaymentTx()`                                                        | `__tests__/db/booking/conduct-removal.db.test.ts` |
| Self-review needs a logged reason                                            | App: `selfReviewReasonTx()`, `recordSelfReviewTx()`                                                                         | `__tests__/support/lifecycle-decisions.test.ts`   |

The database guards are declared in `prisma/migrations/0_baseline_10_support_trust_guards`; the whole list is in [schema and invariants](11-schema-and-invariants.md#rules-and-what-enforces-them).

## Why it works this way

### Why a decision is superseded, never edited

**Decided** 22 October 2026 by the owner. **Enforced by** the trigger `support_case_decision_immutable`, `support_decision_one_original_per_case` and `supersedeDecisionTx()`.

The customer acts on what they were told, so what they were told must stay readable. If a decision could be repeated, each repeat would restart the seven-day appeal; if a decided case could be reopened by a reply, it would go round the appeal. So there is one original, a correction keeps its deadline, and after the window only an internal note is left.

### Why an operator may decide the appeal of their own decision

**Decided** 15 December 2026 by the owner. **Enforced by** `selfReviewReasonTx()`.

With one admin, the person who decided is often the only one who can decide the appeal, and refusing them left such an appeal open for good. The logged reason and the notice to the appellant take the place of a second person. The wider rule is [one admin decides](../finance/70-operations/02-admin-money-doors.md#one-admin-decides).

### Why a retry replays only when the details match

**Enforced by** `replayCaseActionTx()` and the unique index `(caseId, clientActionId)` on evidence requests, recommendations and decisions.

The same `clientActionId` returns the stored row only when the stored columns, the actor and, for a self-review, the reason are the same. Otherwise it answers 409 `IDEMPOTENCY_KEY_REUSED`, so a changed form is never mistaken for a repeated click. The stored columns are compared directly; no separate fingerprint is kept.

## Where in code

- `lib/support/case-actions.ts`: `performCaseAction()`, `recordCaseDecisionTx()`, `supersedeDecisionTx()`, `assertSupersedeKeepsEffects()`, `reviewsOwnDecisionTx()`, `stageDecisionNotificationsTx()`.
- `lib/support/appeal-reversal.ts`, `case-notice.ts`, `conduct-removal-case.ts`, `conduct-removal-state.ts`.
- `app/api/support/appeals/route.ts`, `app/api/support/cases/[caseId]/actions/route.ts`, `schemas/support-case-decision.ts`, `components/support/resolution/StaffCaseResolution.tsx`.

## Deprecated & Superseded Approaches

- A second `DECIDE` appended a decision and restarted the appeal window.
- A reply reopened a decided case.
- `REFUND_APPROVED` could be recorded with no refund behind it, and any outcome on any case.
- Deciding a problem copied its explanation onto other customers' incidents; the [cascade](07-sla-sweep.md#3-problem-to-incident-cascade) carries a closing note instead.
- One click recorded a decision, and one reason box served every action; the staff panel now asks for confirmation and keeps each action's own reason.
- The first decider could not act on the appeal (403 `INDEPENDENT_REVIEW_REQUIRED`) and was not told of it.
