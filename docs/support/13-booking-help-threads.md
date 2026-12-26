---
title: Booking help threads and no-show reports
type: reference
band: domain
audience: sde2
status: live
last-reviewed: 2026-12-26
---

# Booking help threads and no-show reports

This page answers one question: when someone uses "Get help" on a booking, which case does their turn write to, and how does a no-show report reach the session's verdict?

Booking help is one conversation per topic, not one per booking. General help about the whole booking shares one **booking-wide** case. A no-show report is always a case of its own, on one ended session, because a job reads its answer later. How a verdict is made and what it costs is in [session outcomes](../booking/26-session-outcomes.md); how the guided questions work is in [intake and flows](01-intake-and-flows.md#guided-flows).

## Which case a turn writes to

A **turn** is one `POST /api/appointments/[appointmentId]/support`: a chosen topic (`category`), a chosen answer, or typed text. `resolveThread()` in `lib/support/service.ts` picks the case before the turn does anything else. Look for the first question that is answered yes, because that one decides.

```mermaid
flowchart TD
  accTitle: Which case a booking help turn writes to
  accDescr: A no-show topic goes to its session's own case, a reply naming a case goes to that case, a reply naming only a session goes to that session's open case, and everything else goes to the booking-wide case.
  T["A turn arrives"] --> N{"Topic NO_SHOW, not an<br/>organisation operator?"}
  N -->|yes| R{"clientTurnId already<br/>on a case?"}
  R -->|yes| R1["That case"]
  R -->|no| S{"One reportable<br/>session?"}
  S -->|yes| S1["The session's<br/>NO_SHOW case"]
  S -->|no| S2["400 SESSION_REQUIRED"]
  N -->|no| C{"No topic, but<br/>a caseId?"}
  C -->|yes| C1{"The caller's own,<br/>and not closed?"}
  C1 -->|yes| C2["That case"]
  C1 -->|no| C3["404 CASE_UNAVAILABLE"]
  C -->|no| O{"No topic, but<br/>a session?"}
  O -->|yes| O1["Newest open case<br/>on that session"]
  O -->|no| B["Newest open<br/>booking-wide case"]
```

"Open" here means not closed and not deleted, so a resolved case still counts.

| The turn lands on            | The exact rule                                                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The case holding its token   | A retry finds its first copy, open or closed, before any session is chosen (`caseHoldingTurn()`). If it now names another session it gets `409 IDEMPOTENCY_KEY_REUSED`                      |
| The session's `NO_SHOW` case | The session is the one named, or the only reportable one. The case is opened, or reused if one is open. With none, or several and none named, the refusal says which                        |
| The case it names            | It must be the caller's own, on this booking, in the same organisation and [scope](09-org-scopes-and-visibility.md), and on the session the turn names, if it names one (`openNamedCase()`) |
| An open case on the session  | The newest, whatever its topic, else a new `OTHER` case there (`openSessionThread()`)                                                                                                       |
| The booking-wide case        | The newest, else a new one (`openBookingThread()`). It never picks a session's case. A new topic starts a new case when the old one is resolved and was handled by a person                 |

- **The client names what it answers.** Every reply from the server carries its case and session, and each follow-up sends both back. They are fixed when the turn is first sent, so a retry repeats them even if the page has moved to another conversation.
- **The route checks a named session first.** It must belong to this booking and not be deleted, cancelled or rescheduled, and for a new topic it must have ended. Otherwise the answer is `400 VALIDATION_FAILED`. A reply that names a case skips this, because the case lookup checks the session.
- **A retry key belongs to one booking.** The key for a new case is a hash of the booking, the scope, the organisation and the turn's token, so one token never replays another booking's case. The unique index on `(submitterUserId, clientIntakeId)` backs it.
- **One open report per person, session and topic.** The case's scope key is `OCCURRENCE:<session id>`, and the unique index `support_case_open_scope_key` refuses a second.
- **A person-handled case takes text, not choices.** A guided choice sent to it gets `409 OPTION_NOT_AVAILABLE`, so nobody is told an answer was accepted when nothing was stored.
- **Organisation operators** may raise only organisation topics (`ORG_PARTY_CATEGORIES`) and start on an `ORG_OPERATIONS` case, never a personal one.

A person may send 60 turns an hour (`supportTurnLimiter`).

## Which sessions can be reported

A report is about one ended session, chosen before the report opens. `buildSupportContext()` in `lib/support/context.ts` lists the sessions as `reportSessions`:

| Viewer                              | Can report on                                                                                                                                        |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| A host of the session               | Any ended session they hosted                                                                                                                        |
| A learner with a live seat          | Ended sessions their seat held (`seatHeldSession()`): in a class, the sessions the seat was sold; elsewhere, sessions that started after they joined |
| Someone else allowed on the booking | Any ended session                                                                                                                                    |

A cancelled or rescheduled session is never in the list. An extra-session booking has none at all, because a free extra gets no negative verdict and there is nothing to dispute.

There are two ways in, and both lead to the same place:

- **The session's own entry,** "Report a problem with this session" on the booking page, opens `?intent=NO_SHOW&occurrence=<id>` (`sessionReportHref()` in `lib/support/report-link.ts`). The notices about a verdict link there too.
- **"Get help" on the booking** opens the report directly when one session has ended, asks which one by date and time in the viewer's zone when several have, and does not offer it when none has.

## What each page shows

`readShownThread()` in `lib/support/shown-thread.ts` makes the page agree with where its next turn will land.

| Page          | Shows                                                                                                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The booking's | The case it names, else the newest booking-wide case, else a fresh start with the topic menu. Up to 10 unresolved session reports are links (`readOpenSessionReports()`) |
| A session's   | The case it names if that is this session's or a booking-wide one, else the session's newest `NO_SHOW` case, else a new report. Never another session's case             |

A new topic that lands on another case moves the page to it. Each session's page has its own cache entry (`supportKeys.thread()`), so one session's conversation never appears on another's.

## From a report to the verdict

Look for the write in the middle: the answer is stored once in a column, and the later job reads only that column.

```mermaid
sequenceDiagram
  accTitle: A no-show report reaching the verdict
  accDescr: The learner opens a report on an ended session and answers it. The answer is stored by compare-and-set on the case. The window-close pass reads it and leaves a disputed verdict for operators.
  autonumber
  participant P as Priya (learner)
  participant S as Support turn
  participant D as Postgres
  participant W as Window-close pass
  P->>S: topic NO_SHOW, session id
  S->>D: open or reuse the session's case
  S-->>P: "What happened?", case and session ids
  P->>S: "I was there", same case and session
  S->>D: set flowReason and flowReasonAt, if empty or not counted
  S->>D: hand the case to a person, same transaction
  W->>D: read the verdict and its reports
  alt a counted dispute
    W-->>D: verdict stays unconfirmed, for operators
  else strong, and silent for 48 h or agreed by the learner
    W->>D: confirm, re-checking for a new dispute in the write
  end
```

**The column.** When the flow reaches a `NO_SHOW` ending, `recordFlowReasonTx()` stores its reason in `SupportCase.flowReason` and the time in `flowReasonAt`, in the turn's own transaction. The write is a compare-and-set and applies only when:

- the case is on a session that is not deleted and has ended;
- the reason is one `SupportFlowReasonEnum` lists;
- the column is empty, or holds a reason that counts for no verdict.

| Answer                              | Reason stored         | Counts as (`REPORT_EFFECT`)               | Then                         |
| ----------------------------------- | --------------------- | ----------------------------------------- | ---------------------------- |
| Learner: the expert never showed up | `provider_no_show`    | Agrees with a host-side miss              | To a person, `HIGH` priority |
| Learner: I couldn't get in          | `attendee_join_issue` | Disputes a learner absence                | To a person                  |
| Learner: I was there                | `attendee_attended`   | Disputes a learner absence                | To a person                  |
| Expert: the participant never came  | `attendee_no_show`    | Nothing: the person it helps is saying it | Answered and resolved        |
| Expert: I couldn't get in           | `provider_join_issue` | Disputes a host-side miss                 | To a person                  |
| Expert: I was there                 | `provider_attended`   | Disputes a host-side miss                 | To a person                  |

The four without a priority go at `MEDIUM`. The side a person is asked about and the side their answer counts for are read the same way: `sessionHostUserIds()` gives the people who were hosting at that session's time, so a collaborator removed afterwards is still a host of it.

**Counting it.** `judgeReports()` in `lib/booking/outcome-reports.ts` counts an answer only from the right side of the session, and only when `flowReasonAt` falls between the booked end and 48 hours after the verdict was written. The time the case was opened does not matter. An organisation operator's case never counts. A report can confirm or hold up a verdict, and never creates one. What the window-close pass then does is in [confirming a negative verdict](../booking/26-session-outcomes.md#3-confirming-a-negative-verdict).

**Example.** Priya's consultation with Hannah ends at 11:00 IST on Monday 23 November 2026, and the outcome pass writes `LEARNER_ABSENT` at 17:15 IST. The window closes on Wednesday 25 November at 17:15 IST.

1. On Tuesday at 12:00 IST Priya opens the session's report. Her case is on `OCCURRENCE:<session id>`, with no reason yet.
2. She answers "I was there". The case holds `attendee_attended` and Tuesday's time, and goes to a person.
3. The pass finds a counted dispute. The verdict stays unconfirmed, no job releases Hannah's earning, and an operator decides.

_What if_ she opened it on Wednesday at 16:00 IST but answered on Thursday at 09:00 IST? The case still reaches support, but the answer is outside the window and changes no verdict. _What if_ she also has a payment question open on the booking? That is another case, and neither conversation carries the other's answer.

## Why it works this way

### Why a no-show report is a case on its own session

**Decided** 24 November 2026 by the owner. **Enforced by** `resolveThread()`, `recordFlowReasonTx()` and the unique index `support_case_open_scope_key`.

A negative verdict waits 48 hours before it moves money, and a participant's report may speed it up or block it. A job has to read that report, and it cannot read a conversation. So the report is an ordinary support case with one typed column, and there is no second report table. Tying it to the session means a payment question never carries a no-show reason, and two sessions of one booking get two reports.

The cost is one nullable column with its time, one index, and a no-show conversation that no longer shares the booking's open thread.

### Why a counted reason is never replaced

**Enforced by** the `WHERE` of `recordFlowReasonTx()`: a stored reason in `CLASSIFIED_REPORT_REASONS` matches no row, so it keeps its value and its time.

A person cannot turn a dispute into an agreement, or back. A neutral first answer can still be replaced, so a later "I was there" is not lost behind it.

## Where in code

- `lib/support/service.ts`: `runSupportTurn()`, `resolveThread()`, `recordFlowReasonTx()`.
- `lib/support/context.ts`, `flows.ts`, `shown-thread.ts`, `report-link.ts`, `support-keys.ts`; `app/api/appointments/[appointmentId]/support/route.ts`.
- `lib/booking/outcome-reports.ts`, `session-hosts.ts`, `seat-session.ts`; `confirmClosedOutcomes()` in `lib/booking/session-outcome-sweep.ts`.
- `schemas/support.ts` (`SupportTurnSchema`), `schemas/enums.ts` (`SupportFlowReasonEnum`).
- Tests: `__tests__/support/no-show-report-turn.test.ts`, `__tests__/support/shown-thread-read-policy.test.ts`, `__tests__/booking/outcome-reports.test.ts`, `__tests__/db/support/outcome-reports.db.test.ts`.

## Deprecated & Superseded Approaches

- A no-show turn once reused the booking's open thread and kept its reason only in the staff brief, where no job could read it.
