---
title: Case lifecycle and the transition table
type: reference
band: domain
audience: sde2
status: live
last-reviewed: 2026-12-27
---

# Case lifecycle and the transition table

This page answers one question: which status moves happen to a support case, who makes them, and how are writes kept safe when two people act at once?

Every support request is one `SupportCase` row with its numbered messages, audit events, clocks and CSAT score (the customer's rating). Creating a case is in [intake and flows](01-intake-and-flows.md), and deciding one in [decisions and appeals](03-decisions-appeals-and-supersede.md).

## Statuses and the moves between them

A case is `OPEN`, `IN_PROGRESS`, `ESCALATED`, `RESOLVED` or `CLOSED`. Look for who may make each move, and which moves a recorded decision blocks.

```mermaid
stateDiagram-v2
  accTitle: Support case status moves
  accDescr: A case is open or in progress while being worked. The customer may escalate it, staff and the system may resolve it, staff may close it, and a resolved or closed case returns to work only while it has no decision.
  state "OPEN or IN_PROGRESS" as Working {
    OPEN --> IN_PROGRESS: customer or staff
    IN_PROGRESS --> OPEN: customer or staff
  }
  [*] --> Working: intake
  Working --> ESCALATED: customer
  Working --> RESOLVED: customer, staff or system
  Working --> CLOSED: staff
  ESCALATED --> Working: staff, to IN_PROGRESS only
  ESCALATED --> RESOLVED: staff or system
  ESCALATED --> CLOSED: staff
  RESOLVED --> Working: customer or staff, undecided only
  RESOLVED --> ESCALATED: customer, undecided only
  RESOLVED --> CLOSED: staff or system
  CLOSED --> Working: staff, undecided only
```

A case starts `OPEN`, or `IN_PROGRESS` when staff file it. `CASE_TRANSITIONS` in `lib/support/case-transitions.ts` is the whole list: a pair that is not in it is refused. A write that keeps the same status is not a move and is never refused.

`caseTransitionRefusal()` returns `409 CASE_DECIDED` for an "undecided only" move on a case that has a decision, and `409 INVALID_TRANSITION` for any other move the table does not allow. The staff path and the reopen path add the decision id and `appealUntil`.

The table only says whether a move is legal. Each writer still makes its own compare-and-set, an update that applies only while the row still holds what the writer read.

| Actor    | Writers                                                                                                                                                  |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Customer | The intake hand-off (`appendOpenScopeTurn()`), the reopen check (`reopenRefusalTx()`), guided turns and the guided escalation (`lib/support/service.ts`) |
| Staff    | A `PATCH` on the case, including each case of an inbox batch, and a decision, which resolves through the same patch                                      |
| System   | The 28-day auto-close, the problem cascade, and the close of an old conduct-removal case when the same learner is removed again                          |

The auto-close and the problem cascade write their own guarded updates ([the SLA sweep](07-sla-sweep.md)). The removal close (`closeDecidedRemovalCaseTx()` in `lib/support/conduct-removal-case.ts`) checks the table and moves a decided `RESOLVED` case to `CLOSED`.

No person acts on a system close, so both closes release the case's payout holds and chat grants themselves, after asking `systemCloseHoldRefusalTx()`. While payouts are held and a refund recommendation awaits review, or the money doors (the admin money actions) are closed, the auto-close leaves the case `RESOLVED`, and the removal close closes it but keeps the holds and records that in an internal note.

## Messages and concurrency

`appendSupportCaseTurn()` in `lib/support/case-service.ts` writes one turn, its bell and its emails in one transaction.

- A message already stored under the same `(caseId, clientTurnId)` is returned with the ones after it, as `replayed: true`. Two tabs sending one draft end the same way.
- A deleted case answers 404. A public message on a `CLOSED` case gets `400 CASE_CLOSED`; internal notes are still allowed.
- A compare-and-set on the case increments `messageSeq`, and the message takes that number. Unique indexes on `(caseId, seq)` and `(caseId, clientTurnId)` back this.
- A public turn that lost a race, such as one read while the case was `OPEN` after a close committed, gets `409 CONFLICT` and writes nothing.

| Turn                        | What the compare-and-set also checks                         | What it changes                                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Customer                    | Status, channel, the open customer wait and the paused total | `lastMessageAt`; ends the customer wait and adds it to `pausedSeconds` (`userRepliedPatch()`)                                                                                |
| Staff, public               | `updatedAt`, and `lastMessageAt <= expectedLastMessageAt`    | `lastMessageAt`; fills `firstAgentReplyAt` and `acknowledgedAt` if empty; starts a customer wait; moves `OPEN` to `IN_PROGRESS` and assigns the author if nobody is assigned |
| Internal note               | Only that the case is not deleted                            | The sequence number, never `lastMessageAt`                                                                                                                                   |
| Bot or system line (public) | The status it read                                           | The sequence number and `lastMessageAt`                                                                                                                                      |

The second check is what stops a staff reply from crossing a customer message the agent never saw.

```mermaid
sequenceDiagram
  accTitle: A staff reply crossing a customer message
  accDescr: The staff reply is refused because the customer wrote after the agent opened the case, and succeeds after the agent reloads.
  autonumber
  participant A as Grace (staff)
  participant P as Priya (learner)
  participant DB as Postgres
  A->>DB: opens the case, last message 10:02 IST
  P->>DB: replies at 10:05 IST (seq 4)
  A->>DB: replies with expectedLastMessageAt 10:02
  DB-->>A: 409 NEW_CUSTOMER_MESSAGE, nothing written
  A->>DB: reloads, reads seq 4, replies with 10:05
  DB-->>A: seq 5 stored, OPEN to IN_PROGRESS, waiting on Priya
```

**Who sends as whom.** The messages route (`app/api/support/cases/[caseId]/messages/route.ts`) sends a caller with `tickets.manage` as `AGENT` and anyone else as `USER`, limited to 5 posts an hour. It answers 404 to a caller who cannot see the case and 403 to a non-staff internal note. Only non-staff may pass `reopen`; operators reopen with a `PATCH`.

**Reading.** A case read carries the newest 200 messages, and `GET .../messages` pages older ones (`beforeSeq`, `limit` 1 to 200), uncached. A customer never sees internal notes, the assignee or staff-only events; their timeline keeps only `CREATED`, `STATUS_CHANGED`, `REOPENED` and `AUTO_CLOSED`, without actor or note. A message marked `actorKind: "PRESENTER"` is labelled Presenter.

## Staff edits

`PATCH /api/support/cases/[caseId]` needs `tickets.manage` and an `expectedUpdatedAt`. It can change status, priority, assignee, problem link and legal hold, and add an internal note or a closing message. It cannot change the channel or the case kind. Only an admin may send `legalHold`.

`executePatchLifecycleTx()` checks in this order, in one transaction:

| Order | Refusal                                                                                      | Why                                                                                                                                                      |
| ----- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | `404 NOT_FOUND`                                                                              | No such case                                                                                                                                             |
| 2     | `400 CASE_CLOSED`                                                                            | A closed case takes only a status move or a legal-hold toggle                                                                                            |
| 3     | `400 VALIDATION_FAILED`                                                                      | A problem link must name another unresolved `PROBLEM` case; the assignee must be `STAFF` or `ADMIN`                                                      |
| 4     | `409` from the transition table                                                              | Checked as staff                                                                                                                                         |
| 5     | `409 APPEAL_DECISION_REQUIRED`                                                               | An appeal with no decision cannot be resolved or closed                                                                                                  |
| 6     | `400 RESOLUTION_NOTE_REQUIRED`                                                               | A move to `RESOLVED` needs a `closingMessage`, unless a decision is in force, whose explanation the customer reads. Guided and system resolves need none |
| 7     | `409 RECOMMENDATION_OPEN`, `403 REAUTH_REQUIRED`, `503 MAINTENANCE` or `MAINTENANCE_UNKNOWN` | Resolving or closing would release payout holds ([money remedies](05-money-remedies.md#payout-holds))                                                    |
| 8     | `409 CONFLICT`                                                                               | Compare-and-set on `updatedAt`, plus the prior status for a status move                                                                                  |

- **Appeals.** An appeal leaves review only through its decision, which resolves it in the same transaction. The problem cascade and the auto-close skip an undecided one (`NOT_UNDECIDED_APPEAL`), and no route lets the appellant withdraw it. The operator who made the appealed decision may work the case like anyone else; only their decision needs a self-review reason.
- **Priority.** Raising it tightens targets that are not yet met and never extends one.
- **Audit rows** are written in a fixed order: status (`REOPENED` when a settled case goes back to work, else `STATUS_CHANGED`), legal hold, priority, assignee, problem link.
- **Closing message.** On a move to `RESOLVED` it is stored as the last public staff message and as the note on the status row, which the problem cascade copies to linked incidents. Its notices are staged in the same transaction: an outside complainant gets the note by email (once their address is confirmed), and an account holder gets the bell "Resolved, with a reply from our team" and a short email without the note. Other status changes send their notice after the commit (`patchCaseAndNotify()`).
- **The resolve controls** ("Solve with a note only" under **Decide and solve**, and a saved reply marked "Send + Resolve") send the note with the move in one request.
- **A colliding reopen.** Reopening a closed case can collide with a newer open case on the same scope. The unique index `support_case_open_scope_key` refuses it, and the service answers `409 OPEN_CASE_EXISTS` with that case's id, reference and key.

## Resolve, reopen and close

**Resolving** by patch, decision or problem cascade stamps `resolvedAt`, releases every payout hold on the case (with a `support.case.release-holds` ops-log row), ends every live chat grant as `CASE_RESOLVED`, and stages a rating bell to the case's correspondents, held for at least 24 hours. A case from an outside requester gets no rating prompt. A guided flow that resolves its own self-serve case only stamps `resolvedAt`.

Repeating the current status changes no lifecycle stamp, so a priority change on a resolved case leaves the follow-up, auto-close and retention clocks where they were.

**A customer writing on a resolved case** adds a follow-up and does not reopen it. Reopening takes an explicit request ("This didn't fix it" on the page, `reopen: true` on the API). A further guided turn on a self-serve case can move it back to `IN_PROGRESS` with no window, because such a case has no clocks.

```mermaid
flowchart TD
  accTitle: A customer message on a resolved case
  accDescr: Without a reopen request the message is a follow-up, and a self-serve case is also handed to a person. A reopen request is refused for the wrong author, a decided case or after fourteen days, and otherwise reopens the case.
  A["Customer posts on a RESOLVED case"] --> B{"Asked to reopen?"}
  B -->|no| F["Follow-up stored,<br/>status stays"]
  F --> H{"Still SELF_SERVE?"}
  H -->|yes| I["Handed to a person"]
  H -->|no| J["Waits for staff"]
  B -->|yes| C{"Requester or<br/>submitter?"}
  C -->|no| R1["403 REOPEN_NOT_ALLOWED"]
  C -->|yes| D{"Has a decision?"}
  D -->|yes| R2["409 CASE_DECIDED"]
  D -->|no| E{"Resolved more than<br/>14 days ago?"}
  E -->|yes| R3["409 REOPEN_WINDOW_EXPIRED"]
  E -->|no| G["Reopened"]
```

| Branch             | What the customer gets                            | What is written                                                                                                                                                                                     |
| ------------------ | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Follow-up          | "We have your follow-up and will reply here."     | The message. The case stays `RESOLVED`                                                                                                                                                              |
| Handed to a person | A receipt                                         | Channel `HUMAN`, `receivedAt`, the priority's targets, the statutory deadline, the acknowledgement if empty, a `CHANNEL_CHANGED` event and the staff bell                                           |
| Refused            | The reason. After a decision, the route is appeal | Nothing                                                                                                                                                                                             |
| Reopened           | The case is back in work                          | `IN_PROGRESS` if assigned, else `OPEN`; `resolvedAt` cleared; a `REOPENED` event; a new resolution target; `pausedSeconds` zero; `reopenedAt` stamped. A self-serve case is also handed to a person |

The 14 days are `REOPEN_WINDOW_MS` in `lib/support/deadline-policy.ts`. A reopened case does not get back the chat grants that ended at resolution.

**What keeps a follow-up in view.** While a human case's `lastMessageAt` is later than `resolvedAt` and no customer wait is open, it stays in the views "Needs a reply", "Yours" and "Nobody has it" (`followUpPendingWhere()` in `lib/support/inbox-query.ts`) and the auto-close skips it. A staff reply opens a customer wait and ends that. An approved refund that has not settled keeps the case under the "Refund waiting or in flight" chip, resolved or not.

**A matching intake on a resolved case** adds its description as a follow-up (`dedupeReason: "resolved_case"`, and a repeat of the same text becomes a one-line note). If it asks for a person, and the case is undecided and still self-serve, it hands the case over and moves it to `OPEN` or `IN_PROGRESS`, with no 14-day limit.

**Closing.** Staff may close a case from any other status. The sweep closes a resolved case 28 days after `resolvedAt`, writes `AUTO_CLOSED` and sends nothing. A closed case takes no public message and is ignored by intake de-duplication, so a new request opens a new case. Only staff may reopen it, and only while it is undecided.

## CSAT

`POST /api/support/cases/[caseId]/csat` takes a whole number from 1 to 5 from a customer who can correspond on the case, at most 5 requests an hour. The case must be `RESOLVED` or `CLOSED` and resolved no more than 28 days ago. The write applies only while `csatRating` is empty, so a second rating gets 409. It adds a `CSAT_RATED` event, and the database also keeps the score between 1 and 5. Self-service helpfulness ratings are [a separate thing](01-intake-and-flows.md#deflection-and-helpfulness).

## Errors and Sentry

An expected refusal (a lifecycle refusal or a `CaseConflictError`) returns plain `{ error, code, ...detail }` and creates no Sentry event. Anything else goes through `supportError()` in `lib/api/support-http.ts`, which captures a 5xx as an error and a 4xx as a warning (never 401, 429, or a `NOT_FOUND` or `FORBIDDEN` with no exception) and never returns a 5xx's detail. The client treats a fixed set of 409 codes as final (`DEFINITE_CONFLICTS` in `lib/support/error-copy.ts`).

Case actions, appeals, the email confirmation of an outside requester and attachment uploads run Serializable inside `withSerializableRetry()` (up to 3 retries on a serialization failure or deadlock). The case service runs at default isolation and relies on its compare-and-sets and [the database rules](11-schema-and-invariants.md).

## Why it works this way

### Why one case for every conversation

**Enforced by** `createOrReuseSupportCase()` and the single `SupportCase` table.

Booking help, platform help, payment and organisation entry points all create or reuse the same row, so there is one queue, one lifecycle and one reference series. Some names still say "ticket" or "thread" (`support-ticket-update`, `SupportThreadCategory`); read them as "case".

| Considered                         | Why not                                                   |
| ---------------------------------- | --------------------------------------------------------- |
| Read both old shapes behind a flag | A dual read is banned here, and there was no data to keep |

### Why a reply never reopens a case

**Enforced by** `advanceUserTurnState()`, which moves the status only for an explicit reopen. The resolved email and the saved replies say a reply will not reopen the request. A new topic on a resolved human case starts a new case.

| Considered                   | Why not                                                                          |
| ---------------------------- | -------------------------------------------------------------------------------- |
| Reopen on any customer reply | It reopened cases by surprise, got round the appeal and collided with open cases |

### Why the channel never goes back to self-service

**Enforced by** the writers: none sets `activeChannel` to anything but `HUMAN` after creation, and guided turns never write it.

| Considered                                   | Why not                                                             |
| -------------------------------------------- | ------------------------------------------------------------------- |
| Let a resolved human case drop to self-serve | It left the staff queues and the monthly compliance report silently |

### Why a reopened case gets a new resolution target

**Decided** 12 November 2026 by the owner. **Enforced by** `reopenedClockPatch()` in `lib/support/sla.ts`; the rule in full is in [intake and flows](01-intake-and-flows.md#references-and-clocks).

A reopened case must not be born already breached. The statutory deadline keeps its date, because it is a promise made at receipt and not an internal target. While that date is still ahead, the new target is never later than it. Once it has passed, the case works to its new target alone: `SupportCase.reopenedAt` records the reopen, and the badge, the sweep, the "Deadline near or past" view and the SLA order all skip the passed date (`effectiveResolutionDueAt()`, `statutoryStillBinds()`, `compareCasesBySla()`), so they agree. Compliance reporting still reads the original date. A case that was never acknowledged, not even by the automatic receipt, also restarts its first-reply deadline.

| Considered                                               | Why not                                                                                                                                       |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Resume the old clock, counting resolved time as a pause  | The owner rejected it                                                                                                                         |
| Keep the original resolution deadline                    | The owner rejected it                                                                                                                         |
| Restart the statutory date as a new complaint            | It needs a legal view                                                                                                                         |
| Count resolving as the acknowledgement                   | A silent resolve would satisfy the first-reply promise                                                                                        |
| Leave the old first-reply deadline running               | The case would read as overdue the moment it reopens                                                                                          |
| Let the new target run past a statutory date still ahead | The promise made at receipt stands, so the target is capped at that date                                                                      |
| Keep the statutory date without storing the reopen time  | A late reopen would look like a content-removal case, whose statutory date is earlier than its target by design, and read as breached at once |

**Example.** Priya's `HIGH` case is resolved on Thursday 12 November 2026 at 10:00 IST and she reopens it on Friday 20 November at 09:00 IST. A `HIGH` case has 3 days, so the new target is Monday 23 November at 09:00 IST, the banked pause is zero, and the warning and breach notices can fire again.

### Why a refusal is not a Sentry event

**Enforced by** the routes, which return refusal bodies directly. A refusal is the system working, and every error counts against a small shared quota. The repo-wide form of the rule is in [refusals](../errors/01-refusals.md).

## Where in code

- `lib/support/case-transitions.ts`: `CASE_TRANSITIONS`, `caseTransitionRefusal()`, `CaseConflictError`.
- `lib/support/case-service.ts`: `createOrReuseSupportCase()`, `appendSupportCaseTurn()`, `executePatchLifecycleTx()`, `submitSupportCaseCsat()`.
- `lib/support/sla.ts`, `deadline-policy.ts`, `system-case-close.ts`, `inbox-query.ts`, `own-case-read.ts`.
- `app/api/support/cases/[caseId]/`.
- Tests: `__tests__/support/lifecycle-*.test.ts`, `__tests__/db/support/turn-replay.db.test.ts`.

## Deprecated & Superseded Approaches

- `SupportTicket` and `AppointmentSupportThread` became one `SupportCase`. `app/api/support/tickets/route.ts` remains as a staff-only outbound intake.
- A staff resolve could say nothing; it now needs a note or a decision.
- A reply on a resolved case left every working view; it now stays until staff answer.
- A `PATCH` repeating `RESOLVED` restamped `resolvedAt`.
- A reply reopened a resolved case, and a reopen kept the old deadline.
- A 15-day clock extended by customer waits gave way to category deadlines fixed at receipt.
