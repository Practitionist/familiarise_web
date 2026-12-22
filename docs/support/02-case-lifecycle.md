---
title: Case lifecycle and the transition table
type: reference
band: domain
audience: sde2
status: live
last-reviewed: 2026-11-12
---

# Case lifecycle and the transition table

Every support request is one `SupportCase` row. It owns the conversation (`SupportCaseMessage` rows in a strict sequence), the audit timeline (`SupportCaseEvent`), the clocks, the CSAT score, and links to decisions, evidence, recommendations and attachments. This page explains how a case moves between statuses, who may move it, how messages are written safely under concurrency, and what happens on resolve, reopen and close.

How a case is created is in [intake and flows](01-intake-and-flows.md). What the formal decision does is in [decisions, appeals and supersede](03-decisions-appeals-and-supersede.md).

## Statuses and the transition table

A case is OPEN, IN_PROGRESS, ESCALATED, RESOLVED or CLOSED. `CASE_TRANSITIONS` in `lib/support/case-transitions.ts` lists every move a writer may make and who may make it. A pair missing from the table is refused. A move marked "undecided only" is refused once the case has a decision in force.

| From \ To   | OPEN                             | IN_PROGRESS                      | ESCALATED                 | RESOLVED                | CLOSED        |
| ----------- | -------------------------------- | -------------------------------- | ------------------------- | ----------------------- | ------------- |
| OPEN        | —                                | customer, staff                  | customer                  | customer, staff, system | staff         |
| IN_PROGRESS | customer, staff                  | —                                | customer                  | customer, staff, system | staff         |
| ESCALATED   | not allowed                      | staff                            | —                         | staff, system           | staff         |
| RESOLVED    | customer, staff (undecided only) | customer, staff (undecided only) | customer (undecided only) | —                       | staff, system |
| CLOSED      | staff (undecided only)           | staff (undecided only)           | not allowed               | not allowed             | —             |

```mermaid
stateDiagram-v2
    [*] --> OPEN: intake (IN_PROGRESS when staff file it)
    OPEN --> IN_PROGRESS: staff reply or customer guided turn
    IN_PROGRESS --> OPEN
    OPEN --> ESCALATED: customer hands off
    IN_PROGRESS --> ESCALATED: customer hands off
    ESCALATED --> IN_PROGRESS: staff
    OPEN --> RESOLVED
    IN_PROGRESS --> RESOLVED
    ESCALATED --> RESOLVED: staff, or DECIDE
    RESOLVED --> OPEN: reopen (undecided only)
    RESOLVED --> IN_PROGRESS: reopen (undecided only)
    RESOLVED --> ESCALATED: customer hand-off (undecided only)
    RESOLVED --> CLOSED: staff, or sweep after 28 days
    OPEN --> CLOSED: staff
    IN_PROGRESS --> CLOSED: staff
    ESCALATED --> CLOSED: staff
    CLOSED --> OPEN: staff (undecided only)
    CLOSED --> IN_PROGRESS: staff (undecided only)
```

`caseTransitionRefusal()` returns `{ status, code, error }`: 409 `CASE_DECIDED` for an undecided-only move on a decided case, and 409 `INVALID_TRANSITION` otherwise. It carries no decision detail: `reopenRefusalTx()` and `patchTransitionRefusalTx()` add the decision id and `appealUntil` with `caseDecidedDetail()`, while `assertCaseTransition()` throws the bare body as a `CaseConflictError`. A same-status write is not a move and is never refused. Callers keep their own compare-and-set; the table only says whether the move is legal.

Who calls the table, and as which actor:

- the customer's intake hand-off (`appendOpenScopeTurn()` in `lib/support/case-service.ts`), the customer reopen check (`reopenRefusalTx()`), guided turns and the guided escalation (`lib/support/service.ts`) pass CUSTOMER;
- a staff status change through PATCH (`patchTransitionRefusalTx()`) passes STAFF.

One caller passes SYSTEM: a second conduct removal that finds its learner's decided, unclosed removal case closes it (RESOLVED → CLOSED) by compare-and-set before a fresh case opens for the new removal (`openOrJoinConductRemovalCaseTx` in `lib/support/conduct-removal-case.ts`; [conduct removal](../decisions/2026-11-15-conduct-removal.md), decision 9). The other two system writers, the sweep's 28-day auto-close and the problem cascade, write their own guarded updates (see [the SLA sweep](07-sla-sweep.md)); the auto-close and the removal close release the case's holds and chat grants through `releaseSystemClosedCaseTx` (`lib/support/system-case-close.ts`), and both first ask `systemCloseHoldRefusalTx`: while the case holds payouts and a refund recommendation awaits review or the money doors are closed, the auto-close leaves the case RESOLVED, and the removal close closes it but keeps the holds.

## Invariants

| Rule                                                                                           | Enforcer                                                                                                                                                      | Test                                                   |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Only listed moves by listed actors happen.                                                     | App: `assertCaseTransition()` / `caseTransitionRefusal()`.                                                                                                    | `__tests__/support/lifecycle-transitions.test.ts`      |
| A decided case never reopens.                                                                  | App: the `undecidedOnly` rule and `reopenRefusalTx()`.                                                                                                        | `__tests__/support/lifecycle-case-service.test.ts`     |
| One open case per ownership scope, organization, scope key, requester, submitter and category. | The database: partial unique index `support_case_open_scope_key` (NULLS NOT DISTINCT, open and not deleted).                                                  | `__tests__/db/support/intake-scope.db.test.ts`         |
| Messages have unique, gap-free per-case sequence numbers.                                      | The database: `@@unique([caseId, seq])`; the app increments `messageSeq` inside the case compare-and-set.                                                     | `__tests__/db/support/turn-replay.db.test.ts`          |
| A retried message is stored once.                                                              | The database: `@@unique([caseId, clientTurnId])`; the app replays first (`replayClientTurnIfExists()`).                                                       | `__tests__/db/support/turn-replay.db.test.ts`          |
| A staff reply cannot silently cross an unseen customer message.                                | App: compare-and-set on `lastMessageAt <= expectedLastMessageAt` (409 `NEW_CUSTOMER_MESSAGE`).                                                                | No dedicated test.                                     |
| Metadata edits never overwrite a newer version.                                                | App: compare-and-set on `expectedUpdatedAt` (409 `CONFLICT`).                                                                                                 | `__tests__/support/lifecycle-case-service.test.ts`     |
| A problem link is one level deep.                                                              | The database: `support_case_scope_and_shape_chk` (`problemCaseId IS NULL OR caseKind = 'INCIDENT'`); the app refuses linking to a RESOLVED or CLOSED problem. | `__tests__/support/lifecycle-case-service.test.ts`     |
| A case has a category or a flow key; an occurrence implies an appointment; CSAT is 1–5.        | The database: `support_case_scope_and_shape_chk`.                                                                                                             | `__tests__/support/case-service-and-sla-sweep.test.ts` |
| An organization-owned case has an organization.                                                | The database: `support_case_ownership_and_appeal_shape`.                                                                                                      | `__tests__/support/case-intake-scope.test.ts`          |
| At most one primary subject per case.                                                          | The database: `support_case_subject_primary_key`.                                                                                                             | No dedicated test.                                     |
| The channel never goes back from HUMAN.                                                        | App: no writer sets anything other than HUMAN after creation; guided turns never write the channel.                                                           | `__tests__/support/lifecycle-service.test.ts`          |

## Messages and concurrency

**Writing a turn.** `appendSupportCaseTurn()` runs one transaction at the database's default isolation, with the allocation timeouts `ALLOCATION_TX_MAX_WAIT_MS` (8 s) and `ALLOCATION_TX_TIMEOUT_MS` (30 s) from `lib/prisma.ts`. In order it:

1. replays first: if a message with the same `(caseId, clientTurnId)` exists, it returns that message and the ones after it (up to 200) with `replayed: true`;
2. refuses a public message on a CLOSED case (400 `CASE_CLOSED`); internal notes are still allowed;
3. runs the reopen checks if the customer asked to reopen;
4. updates the case with a compare-and-set that increments `messageSeq`, sets `lastMessageAt`, and banks customer-wait time. Every public turn through it (customer, staff, presenter, a system or bot line) matches the status it read and `deletedAt: null` (`observedCaseWhere()`); an internal note matches `deletedAt: null` only. A turn that loses, such as a reply read while OPEN when a close commits first, answers 409 `CONFLICT` and writes no message. A deleted case answers 404;
5. reads the new `messageSeq` and inserts the message at that sequence number;
6. stages a bell (`case-message:<messageId>`) and, for a staff or presenter reply, response emails, in the same transaction; a presenter's emails go to the case correspondents only, never the staff assignee.

A unique violation on a `clientTurnId` (two tabs sending the same draft) is retried as a replay. The guided path uses its own allocator (`allocateMessageSeq()` in `lib/support/service.ts`) that reserves several sequence numbers at once for a bot turn.

**Customer turn.** The compare-and-set matches the status, `awaitingUserSinceAt` and `pausedSeconds`. It closes the open customer wait and adds it to `pausedSeconds` (`userRepliedPatch()` in `lib/support/sla.ts`).

**Staff public reply.** The compare-and-set also matches `updatedAt` and `lastMessageAt <= expectedLastMessageAt`, the newest message the agent saw. If the customer wrote since, the reply fails with 409 `NEW_CUSTOMER_MESSAGE` ("Customer replied since you opened this case."). On success it sets `firstAgentReplyAt` (and `acknowledgedAt`, for a case the system filed without a receipt) if empty, starts a customer wait (`awaitingUserSinceAt = now`), moves OPEN to IN_PROGRESS, and assigns the author if the case is unassigned.

**Presenter reply.** An ACCEPTED PRESENTER on the linked booking replies through the same route and is stored as `sender: AGENT` with `metadata: { actorKind: "PRESENTER" }`; the database has no presenter sender value. Reads expose that marker as `actorKind`, so the UI labels the bubble Presenter rather than Familiarise support, and the external-requester digest skips it. Its state update only increments `messageSeq` and sets `lastMessageAt`. It does not reopen a resolved case, assign the presenter, set `firstAgentReplyAt` or `acknowledgedAt`, start a customer wait, or count as the first staff response. A presenter cannot write an internal note and cannot reply on a CLOSED case, an anonymous grievance, or a sensitive complaint about delivery or safety (`isSensitivePresenterCase()`).

**Internal notes, bot and system turns** only increment the sequence. Notes never change `lastMessageAt`.

**Who sends as whom.** The messages route (`app/api/support/cases/[caseId]/messages/route.ts`) maps a caller with `tickets.manage` to AGENT, an accepted presenter to AGENT with `actorKind: PRESENTER`, and everyone else to USER. A non-staff caller asking for an internal note gets 403. Only non-staff may pass `reopen`; operators and presenters reply without it, and operators reopen through PATCH. Non-staff posts are rate-limited to 5 per hour (`spamLimiter`, key `ticket-response:<userId>`).

**Reading.** Case reads include the newest 200 messages in ascending order. `GET .../messages` pages older messages with `beforeSeq` and `limit` (1–200), returning `hasMore` and `nextBeforeSeq` with `Cache-Control: private, no-store`. Customers never see internal notes, the assignee, or staff-only events; their timeline keeps only CREATED, STATUS_CHANGED, REOPENED and AUTO_CLOSED, with actor and note removed (`readSupportCaseForViewer()`).

```mermaid
sequenceDiagram
    autonumber
    participant A as Asha (staff tab)
    participant P as Priya (customer)
    participant DB as Postgres
    A->>DB: open case, sees lastMessageAt = 10:02
    P->>DB: reply at 10:05 (seq 4)
    A->>DB: reply with expectedLastMessageAt = 10:02
    DB-->>A: CAS misses (lastMessageAt 10:05 > 10:02)
    A-->>A: 409 NEW_CUSTOMER_MESSAGE, reload and read seq 4
    A->>DB: reply with expectedLastMessageAt = 10:05
    DB-->>A: seq 5 stored, OPEN to IN_PROGRESS, awaitingUserSinceAt = now
```

## Staff edits (PATCH)

`PATCH /api/support/cases/[caseId]` needs `tickets.manage` and an `expectedUpdatedAt`. It can change status, priority, assignee, problem link and legal hold, and can add an internal note or a closing message. The body is `PatchSupportCaseBodySchema` (`lib/support/case-service.ts`). It cannot change the channel or the case kind. `executePatchLifecycleTx()` runs the checks in this order inside one transaction:

1. 404 `NOT_FOUND`;
2. 400 `CASE_CLOSED` for any change to a CLOSED case other than a status move or a legal-hold toggle;
3. 400 `VALIDATION_FAILED` for a bad problem link or an assignee who is not STAFF or ADMIN;
4. the transition table, as STAFF;
5. 409 `APPEAL_DECISION_REQUIRED` for a move of an appeal case to RESOLVED or CLOSED while no decision is recorded on it (`undecidedAppealRefusalTx()`);
6. 400 `RESOLUTION_NOTE_REQUIRED` for a move to RESOLVED with no `closingMessage` the customer can read, unless a decision is in force on the case, whose explanation the customer reads (`resolutionNoteRefusalTx()`);
7. the payout-hold gate: 409 `RECOMMENDATION_OPEN`, then 403 `REAUTH_REQUIRED`, then 503 `MAINTENANCE` (see [money remedies](05-money-remedies.md#payout-holds));
8. the compare-and-set on `updatedAt`, and on the prior status for a status move (409 `CONFLICT`).

An appeal leaves review only through its decision: DECIDE writes the decision and moves the case to RESOLVED in one transaction, and nothing else may resolve or close an undecided appeal. The problem cascade leaves a linked undecided appeal open, and the auto-close leaves an undecided RESOLVED appeal (resolved before this rule) for staff to reopen and decide (`NOT_UNDECIDED_APPEAL`). No route lets the appellant withdraw one. On an appeal case the operator who made the appealed decision or moderation action passes these checks like anyone: they may be assigned it and, once it is decided, close it. Only their DECIDE needs a self-review reason ([decisions and appeals](03-decisions-appeals-and-supersede.md)).

Only an ADMIN may send `legalHold` (403 `FORBIDDEN` otherwise). Raising the priority tightens unacknowledged and unresolved targets and never extends them (`tightenDeadlinesForPriorityRaise()`). Audit rows are written in a fixed order: the status row (REOPENED when leaving RESOLVED or CLOSED for an active status, STATUS_CHANGED otherwise), LEGAL_HOLD_CHANGED, PRIORITY_CHANGED, ASSIGNED or UNASSIGNED, and LINKED_PROBLEM. A closing message on a move to RESOLVED is written as a public AGENT message, the last message of the case, in the same compare-and-set write, and its notices are staged in the same transaction, one per complainant (`stageResolutionNoticesTx()`): an outside complainant gets the note in their email (once their address is confirmed, as every staff reply to them); an account party gets the "Resolved, with a reply from our team" bell and the short `SUPPORT_TICKET_UPDATE` email, never the note's text; and `patchCaseAndNotify()` then sends no separate status notice (`messageSeq`, `lastMessageAt`, and `firstAgentReplyAt` if empty), and is also stored as the note on the RESOLVED status row, which the problem cascade reuses for its incidents. Every staff resolve control asks for it: "Resolve and next" and the Details "Resolve" open `ResolveCaseDialog`, whose required note is sent with the move in one PATCH (`resolveCaseBody()` in `lib/support/resolve-body.ts`), and a saved reply marked "Send + Resolve" is sent as that note. A customer's own resolve in a guided flow and the system's moves need none.

A staff reopen that collides with a newer open case on the same scope violates `support_case_open_scope_key`. The service maps that to 409 `OPEN_CASE_EXISTS` with the other case's id, reference and key (`openCaseConflict()`).

Status notifications for a PATCH are staged after the transaction commits, unlike message and intake notifications, which are staged inside it.

## Resolve, reopen and close

A PATCH that repeats the case's current status (RESOLVED on a resolved case, CLOSED on a closed one) changes no lifecycle stamp: `resolvedAt`, `closedAt`, the banked pause and the reopen clocks move only on a real transition (`buildLifecycleUpdateData()` in `lib/support/case-service.ts`), so a priority or assignee change on a resolved case keeps a pending follow-up and the auto-close and retention clocks where they were.

**Resolving** (by PATCH or by a DECIDE action) sets `resolvedAt`, releases every payout hold on the case with one `support.case.release-holds` ops-log row, ends every live chat-access grant as `CASE_RESOLVED`, and stages a CSAT bell keyed `csat:<caseId>:<resolvedAt>` that is delivered no earlier than 24 hours later. Anonymous grievance cases get no CSAT prompt, and the prompt goes only to case correspondents, never to presenters.

**A customer reply on a RESOLVED case** is a follow-up: it is stored and the status does not change. A presenter reply is also a follow-up: it is stored as a provider turn and neither reopens nor moves the status. A follow-up staff have not answered keeps the case in view: while `lastMessageAt` is later than `resolvedAt` and no customer wait is open, the case is in Needs reply, Mine and Unassigned (`followUpPendingWhere()` in `lib/support/inbox-query.ts`, bound by the server reader in `lib/support/case-read.ts`), the auto-close skips it, and the customer's case page says "We have your follow-up and will reply here." (`followUpPending` from `readOwnSupportCase()`). A staff reply opens a customer wait and ends that. A presenter's message on a resolved case ends an open customer wait as a customer's does (compare-and-set on the status and the wait), so it is a follow-up too; a presenter whose seat has ended is refused before it writes (403). A customer's message on a resolved case that is still SELF_SERVE hands it to a person in the same write: channel HUMAN, `receivedAt`, the priority's targets, the statutory deadline and the receipt acknowledgement, a CHANNEL_CHANGED event, the staff bell and the customer's receipt; it stays RESOLVED, so the same follow-up rule puts it in the queue (`appendSupportCaseTurn()` only; intake reuse makes its own hand-off). An approved refund that has not settled (no refund yet, or one PENDING or FAILED, and not voided) keeps the case under the "Refund waiting or in flight" chip, resolved or not. To reopen, the customer must ask explicitly ("This didn't fix it" in the UI, `reopen: true` on the API). The reopen is refused, in order:

1. 403 `REOPEN_NOT_ALLOWED` when the author is neither the requester nor the submitter;
2. 409 `CASE_DECIDED` (with `appealUntil` and `decisionId`) when the case has a decision; the only path is an appeal;
3. 409 `REOPEN_WINDOW_EXPIRED` when `resolvedAt` is more than 14 days old (`REOPEN_WINDOW_MS` in `lib/support/deadline-policy.ts`).

A successful reopen moves the case to IN_PROGRESS if it has an assignee and OPEN otherwise, clears `resolvedAt`, and writes REOPENED. It also restarts the resolution clock: a new resolution target from the reopen time (no later than a statutory deadline that is still ahead), `pausedSeconds` back to zero, `reopenedAt` stamped, the acknowledgement and statutory deadlines unchanged (`reopenedClockPatch()` in `lib/support/sla.ts`; the rule and an example are in [intake and flows](01-intake-and-flows.md#references-and-clocks)). The SLA sweep keys each resolution notice by the deadline it was raised for, so the reopened case can be warned and breached again. A reopened case does not regain chat grants that ended at resolution.

**A matching intake on a RESOLVED case** appends the description as a follow-up and returns `reused: true, dedupeReason: "resolved_case"`. If the intake asks for a person and the case is undecided, it hands the case to a person instead.

**Closing.** Staff may close a case from any active status. The sweep closes RESOLVED cases 28 days after `resolvedAt` and writes AUTO_CLOSED. Auto-close stages no notice. In the same transaction it releases any payout holds the case still has (as the system, with one `support.case.release-holds` ops-log row whose actor role is SYSTEM) and ends live chat-access grants, like a staff close (`releaseAutoClosedCaseTx()` in `lib/support/sla-sweep.ts`). A CLOSED case takes no public messages, and the open-scope lookup ignores it, so new intake creates a new case. Staff may reopen a CLOSED case only if it is undecided.

## CSAT

`POST /api/support/cases/[caseId]/csat` accepts one integer from 1 to 5 from anyone who can correspond on the case, rate-limited to 5 per hour. Presenters are thread parties, not correspondents, so they cannot rate. The case must be RESOLVED or CLOSED and resolved no more than 28 days ago. The write is a compare-and-set on `csatRating IS NULL`, so a second rating gets 409, and it writes CSAT_RATED. The database CHECK `support_case_scope_and_shape_chk` also limits the score to 1–5. Self-service helpfulness ratings are separate; see [intake and flows](01-intake-and-flows.md#deflection-and-helpfulness).

## Errors and Sentry

Expected refusals (a lifecycle refusal or a `CaseConflictError`) return plain JSON `{ error, code, ...detail }` with their status and create no Sentry event. Unexpected failures go through `supportError()` in `lib/api/support-http.ts`, which captures 5xx at error level and 4xx as warnings, never captures 401, 429 or causeless NOT_FOUND and FORBIDDEN, and never echoes 5xx detail to the client. The client treats a fixed set of 409 codes as final rather than retryable (`DEFINITE_CONFLICTS` in `lib/support/error-copy.ts`).

Case actions, appeals, external-requester intake and attachments run Serializable with `withSerializableRetry()` (`lib/db/serializable-retry.ts`: up to 3 retries on serialization failures and deadlocks, 50, 100 and 200 ms backoff plus jitter). The case service itself runs at default isolation and relies on compare-and-set updates and unique indexes.

## Verifying changes

- Unit and route tests: `npx jest __tests__/support/lifecycle-transitions.test.ts __tests__/support/lifecycle-case-service.test.ts __tests__/support/lifecycle-routes.test.ts`.
- The database race tier runs in CI (`db-guards` job in `.github/workflows/ci.yaml`), or locally per booking verification §11 (`.claude/skills/booking/references/verification.md`), against a disposable Postgres 17: `jest -c jest.db.config.ts` over `__tests__/db/**/*.db.test.ts`. Its guard (`__tests__/db/guard.ts`) refuses to run unless `CI=true` and `DATABASE_URL` points at a local `/ci` database. Never point it at the shared database.

## Where in code

- `lib/support/case-transitions.ts`: `CASE_TRANSITIONS`, `caseTransitionRefusal()`, `assertCaseTransition()`, `CaseConflictError`.
- `lib/support/case-service.ts`: `createOrReuseSupportCase()`, `appendSupportCaseTurn()`, `executePatchLifecycleTx()`, `reopenRefusalTx()`, `appendOpenScopeTurn()`, `readSupportCaseForViewer()`, `submitSupportCaseCsat()`, `openCaseConflict()`.
- `lib/support/sla.ts`, `lib/support/deadline-policy.ts`, `lib/support/case-workspace.ts`, `lib/support/own-case-read.ts`, `lib/support/inbox-query.ts`.
- `app/api/support/cases/[caseId]/route.ts`, `.../messages/route.ts`, `.../csat/route.ts`.

## Deprecated & Superseded Approaches

- **Resolving with nothing said.** A staff move to RESOLVED needed no message, so a customer could be told only "resolved". It now needs a closing message, posted to the customer in the same write, or a decision in force.
- **Follow-ups that dropped out of the queue.** A reply on a resolved case left every working view, which listed open cases only, and the auto-close closed it 28 days after the resolution; an approved refund still in flight left the refund chip once approved. Both now stay in view until staff answer or the refund settles.
- **A presenter's reply on a case closed under it.** The presenter's update on an unresolved case matched only the case id, so a reply read while OPEN still committed after a concurrent close. It now matches the status it read, as every public turn does.
- **Restamping on a repeated status.** A PATCH that repeated RESOLVED set `resolvedAt` to now, which hid a pending follow-up and restarted the auto-close and retention clocks. Stamps now move only on a transition.

- **Separate tickets and appointment threads.** `SupportTicket`, `SupportResponse`, `AppointmentSupportThread` and `SupportMessage` were replaced by one `SupportCase` with its messages. Names survive in identifiers only: `createSupportTicket()`, the `support-ticket-update` Novu workflow, `SupportThreadCategory`, `supportKeys.threads`. They all act on `SupportCase`. `app/api/support/tickets/route.ts` remains as a staff-only outbound intake that creates a case; nothing in the UI calls it.
- **Resuming the original clock on reopen.** The resolution deadline used to stay as it was at receipt, so a reopened case could be born already breached. A reopen now starts a fresh target from the reopen time; the statutory deadline still keeps its date.
- **Implicit reopen.** Any customer reply used to reopen a resolved case, including a decided one. Only an explicit reopen on an undecided case within 14 days does now. The saved replies and the RESOLVED status email now say a reply won't reopen the request and point to "This didn't fix it" within 14 days, or an appeal if the request was decided.
- **Channel downgrade.** A resolved human case could drop back to SELF_SERVE with no audit row and leave the queues. The channel now only moves to HUMAN, with a CHANNEL_CHANGED event.
- **Unhandled reopen collisions.** Reopening a closed case or switching intent used to hit `support_case_open_scope_key` as a 500. It is now 409 `OPEN_CASE_EXISTS` naming the open case.
- **A universal 15-day clock with customer-wait extensions.** Replaced by fixed category deadlines captured at receipt; see [intake and flows](01-intake-and-flows.md#references-and-clocks).
- **Staff reopening decided cases, and silent hand-offs.** Staff could reopen a decided case, and a hand-off changed the channel without a STATUS_CHANGED row. The transition table now refuses the reopen with 409 `CASE_DECIDED`, and every hand-off writes both events.
- **A stale version from the resolution panel.** The staff panel once sent an old `expectedUpdatedAt`, so evidence and refund actions failed right after a reply. The client now reads one `updatedAt` from a single query-key factory (`lib/support/support-keys.ts`).
