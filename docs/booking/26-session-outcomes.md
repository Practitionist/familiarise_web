---
title: Session outcomes
type: explanation
audience: engineers changing how a past session is judged, confirmed or paid for
status: live
last-reviewed: 2026-12-24
---

# Session outcomes

After a session's end, what is it recorded as, who decides, and what does it cost? Each past session gets an **outcome** (`AppointmentOccurrence.outcome`), which sets its [completion status](./18-state-machines.md#4-sessions). An outcome that counts against a person is only a proposal until it is confirmed.

## 1. From the end to a verdict

One pass inside `auto-complete-appointments` (every 30 minutes) judges each `SCHEDULED`, non-tentative session whose booked end is over an hour old.

```mermaid
sequenceDiagram
  accTitle: From a session's end to a confirmed verdict
  accDescr: The pass reads Stream's settled record once the room has been quiet for six hours, stores it and writes a verdict. A negative verdict is announced to both sides and confirmed after 48 hours on strong evidence, unless someone disputes it.
  participant P as Outcome pass
  participant V as Stream
  participant D as Postgres
  participant L as Learner and expert
  P->>V: read attendance, 6 h after room activity
  V-->>P: complete record, or not yet
  P->>D: store the record once, then the outcome
  alt negative verdict
    P->>L: notice with the window's close
    L->>D: report, "I was there" or "never showed up"
    P->>D: confirm after 48 h if strong and undisputed
  else other verdict
    D-->>L: final as written
  end
```

### When the pass waits or gives up

| Case                                                      | What happens                                                                           |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| The room has not ended, within 30 minutes of its time     | Waits: a live overrun                                                                  |
| Under 6 hours since the room's last activity              | Waits, without asking Stream                                                           |
| Stream unreachable, rate-limited or out of run time       | Waits at any age. After one throttled read the run stops asking                        |
| Stream answers with an incomplete record                  | Waits. 72 hours past the booked end: `UNVERIFIED`, `INCONCLUSIVE`, nobody blamed       |
| Stream no longer holds the detail (90 days)               | The same park, at once                                                                 |
| A consultation reads expert absent                        | Left to [the no-show detector](#a-consultation-the-expert-never-joined) for some hours |
| A negative verdict's notices cannot be prepared           | Nothing written. After 6 hours a standing finding names the session                    |
| The booking's lock is busy (voids and plan verdicts only) | Next run                                                                               |

A declared incident needs no read, and no room means no call to read. Sessions parked because attendance could not be read raise one standing finding, `session-outcome-sweep:attendance-unreadable`.

### Attendance

Attendance is **Stream's settled participant record**, stored once as `MeetingPresence` rows with `Meeting.attendanceSettledAt` by `settleOccurrenceAttendance` (`lib/meetings/settle-attendance.ts`). No webhook writes it: the end webhooks record when and why the room closed, and the join webhook reopens a room that had timed out or ended early and remembers the latest join ([webhooks and jobs](../stream/40-platform/03-webhooks-and-jobs.md)).

- The six hours run from the latest of the room end with extensions, the recorded end and the last join, so an overrun counts. A session Stream ended more recently gets its own six hours.
- Every call id the session used is read. A read is accepted only when every Stream session has ended, each is announced ready or corroborated by what our webhooks saw, every session known to us is listed, and the row counts match Stream's totals.
- The record is immutable, and `prune-system-job-executions` deletes it three years after the session ([retention windows](../compliance/02-dpdp-and-privacy.md#retention-windows)). The write is a compare-and-set on the room exactly as read, and the outcome write re-checks the room's end under a lock.
- The no-show detector, the rating prompt and the operator's **Read from Stream again** use the same step. The re-read is offered until day 80; it stores and reports a verdict, and applies nothing.

## 2. What a session is recorded as

`classifySessionOutcome` (`lib/booking/session-outcome.ts`) is a pure function over that record. The **host side** is the plan's expert plus every collaborator whose accepted period overlaps the session. The **loss** is the booked minutes, from the first learner's arrival, in which nobody on the host side was in the room. The **void line** is the smaller of 15 minutes and half the booked length.

| Outcome           | Status       | When                                                                                                                    |
| ----------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `HELD`            | `COMPLETED`  | Both sides came and the loss is under the void line                                                                     |
| `LEARNER_ABSENT`  | `COMPLETED`  | The host side came, no learner did                                                                                      |
| `CUT_SHORT`       | `VOIDED`     | Loss at or over the line, mostly the host's                                                                             |
| `HOST_ABSENT`     | `VOIDED`     | A learner waited, no host ever came, no maintenance overlapped                                                          |
| `PLATFORM_OUTAGE` | `VOIDED`     | A declared incident overlaps the booked time at all (checked first), or loss at or over the line, mostly the platform's |
| `NOBODY_JOINED`   | `UNVERIFIED` | Stream's record shows nobody                                                                                            |
| `INCONCLUSIVE`    | `UNVERIFIED` | No complete record, a stay with no leave, no host on record, or a host absence under the line or during maintenance     |
| `OFFLINE`         | `UNVERIFIED` | There was never a room                                                                                                  |

- A user's devices are merged and gaps under 5 minutes are ignored. Time both sides spend together in the 15 minutes before the start, and up to 30 after the end, is credited back. A learner who joins late never causes a void.
- Platform loss is time under maintenance, or time after everyone left together without the host ending the call. A host's "End for everyone" counts against the host.
- A free extra session is never voided. It reads `HELD`, `NOBODY_JOINED` or `INCONCLUSIVE`, and is always `COMPLETED`.
- Learners seen in a completed session move to `ATTENDED`. A webinar or class seat absent from a held, recorded session is told about the recording.

**Example.** Priya and Hannah book Monday 23 November 2026, 10:00 to 11:00 IST. Priya joins at 09:58, Hannah at 10:02, and Priya drops for 3 minutes at 10:20. The loss is 2 minutes, so the session is `HELD`. Had Hannah also been away from 10:10 to 10:24, the loss would be 16 minutes, over the line of 15: `CUT_SHORT`.

## 3. Confirming a negative verdict

`LEARNER_ABSENT`, `CUT_SHORT` and `HOST_ABSENT` are written with `outcomeConfirmedAt` empty, and both sides are told when the window closes ([notices](../decisions/2026-11-24-session-outcome-notices.md)). No money moves and no strike is written while it is empty. `PLATFORM_OUTAGE` blames nobody and needs no confirmation.

```mermaid
stateDiagram-v2
  accTitle: A proposed negative verdict
  accDescr: A proposed verdict is confirmed by the window close pass, or goes to operators when it is disputed or weak. Operators confirm it or give the session another outcome.
  [*] --> Proposed: negative verdict
  Proposed --> Confirmed: strong, 48 h, undisputed
  Proposed --> Confirmed: strong, learner agrees
  Proposed --> WithOperators: disputed, or weak at close
  Proposed --> Confirmed: operator confirms
  WithOperators --> Confirmed: operator confirms
  Proposed --> Relabelled: operator sets outcome
  WithOperators --> Relabelled: operator sets outcome
```

**Strong evidence** (`judgeOutcomeEvidence`) needs all of these. `CUT_SHORT` needs only the first and last, because both sides were there.

1. Stream announced every session of the record ready, none was taken on corroboration.
2. The accused side has no stay anywhere in the record.
3. The other side was in the room for at least the void line.
4. No maintenance window or incident overlapped the booked time.

**Reports.** A participant reports from the session's "Report a problem with this session" entry or the booking's "Get help". The report is a support case on that session, and it counts when its reason was answered between the booked end and the window's close (`outcomeAt` plus 48 hours).

| Who                                    | Says                                | Effect                                     |
| -------------------------------------- | ----------------------------------- | ------------------------------------------ |
| The accused side                       | "I couldn't get in" / "I was there" | Dispute: never confirmed by a job          |
| The learner, on a host-side miss       | "The expert never showed up"        | Agreement: confirms a strong verdict early |
| Anyone else, or an organisation's case | Anything                            | None on the verdict                        |

A `HELD` verdict has no dispute door: a learner raises a quality complaint, and an operator can hold the expert's earning.

A dispute beats any number of agreements. A report can speed up or block a verdict and can never create one. A learner seat taken after the session started is no party to it ([late joiners](./24-late-joiners.md)).

The window-close pass (`confirmClosedOutcomes`) runs first in each `auto-complete-appointments` run, newest verdict first, and resumes from a stored cursor, so a backlog of weak verdicts cannot hide older ones.

**Who is told when.** The learner and the expert read a result as soon as it is written. An organisation that pays for the session and does not host it reads it only once it is final: a held session when its 48 hours are over and no complaint sent in that time is still open with our team, a negative one when it is confirmed, and any result staff set at once ([when a payer learns the attendance](../enterprise/20-iam-and-security/05-what-organisations-see.md#when-a-paying-organisation-learns-the-attendance)).

### What operators do

| Action on the needs-human list                           | What it does                                                                     |
| -------------------------------------------------------- | -------------------------------------------------------------------------------- |
| **Confirm** (`session.confirm-outcome`)                  | Stamps the verdict as it stands                                                  |
| **Set outcome** (`session.set-outcome`)                  | Gives a past, decided session an outcome; a negative one is confirmed as written |
| **Read from Stream again** (`session.reread-attendance`) | Stores the record and suggests a verdict                                         |

All three are audited with a reason. Undoing a void also cancels a make-up that has not started. A later `HELD` ruling does not restore a cancelled trial, remove a strike or undo a plan's extra 7 days.

| Refusal                        | Meaning                                                                                                                                              |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SESSION_NOT_DECIDED`          | Not a past session the pass has decided                                                                                                              |
| `TRANSITION_NOT_ALLOWED`       | The status cannot take it: a voided session cannot be given `NOBODY_JOINED`, `INCONCLUSIVE` or `OFFLINE`                                             |
| `OUTCOME_SETTLED`              | A void already settled, made up, refunded or owed cannot be undone                                                                                   |
| `PLAN_SETTLED`                 | On an ended or cancelled plan only an expert absence can still void a session                                                                        |
| `OUTCOME_NOT_CONFIRMABLE`      | Only a negative verdict takes a confirmation                                                                                                         |
| `SESSION_PAY_ON_ITS_WAY`       | The session's pay is on its way to the bank, and [the change would move it](./30-pay-for-a-session-not-held.md#staff-correct-whose-fault-it-was)     |
| `SESSION_MOVED`                | The session changed meanwhile: reload                                                                                                                |
| `DECISION_PRICE_CHANGED`       | What it refunds or pays changed after [the staff limit](../finance/70-operations/08-staff-refund-limits.md) was checked: reload                      |
| `NOTICE_UNPREPARED` (503)      | A required notice could not be prepared. Nothing changed                                                                                             |
| `NO_SHOW_SIBLING_SESSION`      | Another session of the consultation is undecided: decide it first                                                                                    |
| `NO_SHOW_OTHER_SESSIONS_STAND` | A paid booking's other sessions stand                                                                                                                |
| `NO_SHOW_DURING_OUTAGE`        | An incident or maintenance overlaps: the miss is not the expert's                                                                                    |
| `NO_SHOW_NOT_CLAIMABLE`        | On **Confirm**, the booking no longer qualifies: use **Set outcome**. On **Set outcome**, no expert or learner is on record: escalate to engineering |

The list ("Sessions that need a decision") holds parked sessions ([why they hold the booking](./18-state-machines.md#a-parked-session-holds-its-booking)), voided paid trials nobody has refunded, verdicts whose window closed unconfirmed and reported ones. Rows older than 72 hours are recorded as a standing finding, and after 7 days a Sentry warning is raised.

## 4. What a confirmed verdict costs

Look at who pays for each verdict. Amounts and keys are in [refunds](../finance/30-refunds-disputes/01-refunds.md) and [class series money](../finance/30-refunds-disputes/04-released-seats-and-owed-refunds.md#2-class-series-money).

```mermaid
flowchart TD
  accTitle: Remedy for a confirmed verdict
  accDescr: A learner absence pays the expert. An expert-side miss is refunded or made up according to the product.
  V{"Confirmed verdict"} -->|"learner absent"| E["expert is paid,<br/>nothing refunded"]
  V -->|"host absent or<br/>cut short"| K{"Product?"}
  K -->|"consultation"| C["absent: cancel, refund, strike.<br/>cut short: refund on day 14"]
  K -->|"webinar"| W["absent: 3 days for a new date.<br/>cut short: refund on day 14"]
  K -->|"class"| L["make-up within 14 days,<br/>else one session refunded"]
  K -->|"plan"| P["session back to the plan"]
  K -->|"trial"| T["absent: cancelled, and<br/>a paid one refunded in full"]
```

| Product      | Confirmed `HOST_ABSENT`                                                                                                                                                                                            | Confirmed `CUT_SHORT`                       |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| Consultation | [Cancelled, refunded in full, one strike](#a-consultation-the-expert-never-joined)                                                                                                                                 | The balance is refunded 14 days later       |
| Webinar      | One strike. Buyers may leave free while the host has 3 days for [a new date](./07-rescheduling-flow.md#why-a-missed-webinar-gets-one-new-date); without one, or if it is missed too, all refunded                  | Each seat refunded 14 days later            |
| Class        | A miss: 14 days for a make-up, then one session's share to each seat that held it. It counts toward the [exit right](./27-leaving-removal-and-freezes.md#the-exit-right)                                           | The same                                    |
| Plan         | [The plan reopens 7 days, one strike](#a-plan-session-the-expert-missed)                                                                                                                                           | Returns to the allowance                    |
| Trial        | One strike. The trial ends `CANCELLED`, so the learner may book again, and one that became a plan stays converted. A paid one owes its full refund in the same commit, under `expert-absent:` and the session's id | Paid: a person decides. Free: a record only |

- `settle-cancelled-sessions` refunds a cancelled class session, or a voided class, webinar or consultation session, not made up in 14 days. Plan and trial voids follow the table. The 14 days of a void that waited run **from the confirmation**. Relabelling a void that was still waiting starts them at the relabel.
- Only a class has a make-up door. A plan's void that is never retaken is refunded in the plan-end settlement.
- Until an expert absence is confirmed a trial keeps its status, so the learner cannot book that expert's trial again.
- A consultation's confirmed void that is not yet settled is refunded in full whoever cancels the booking.
- A `LEARNER_ABSENT` verdict keeps the expert's earning `PENDING` until confirmed. On a plan, every weekly tranche waits.
- While a void's negative verdict is unconfirmed, the paid cancel of a consultation, plan or class (the platform cancel door included), a paid seat leave, the class exit and a make-up skip refuse (`CANCEL_WAITS_FOR_VERDICT`, `EXIT_WAITS_FOR_VERDICT`, `MAKEUP_SKIP_WAITS_FOR_VERDICT`). A moderation cancel still runs, and leaves that session to its confirmation.
- A plan cancelled while a session waited for its verdict owes that session's share as soon as it is found not held, for any cause ([the rule](./08-cancellation-flow.md#mentorship-cancellation-detailed)).
- A class cancelled after a session ended and then judged a miss is [decided by staff](../finance/30-refunds-disputes/04-released-seats-and-owed-refunds.md#why-staff-decide-a-session-judged-after-its-class-was-cancelled).
- A strike is private to the expert and staff, one per session, and none is written inside a declared incident or a maintenance window. A strike for dropping a session stays: it is about the drop, before the session's time.

### A consultation the expert never joined

`detect-expert-no-shows` looks two hours after the end at paid, `APPROVED` consultations. It proposes only when every judged session reads `HOST_ABSENT` and the expert has no stay on any: the sessions become `UNVERIFIED`. Four hours after the end (longer after an outage or a late record) the outcome pass parks the same proposal itself.

Confirming the proposal is one claim: the booking moves to `CANCELLED`, the refund is recorded as owed and the strike is written, together. The refund is sent after the commit and retried if it fails. By **Set outcome**, an expert absence on a consultation records the strike and returns paid money; a booking already cancelled keeps what its cancel paid.

**Example.** Priya pays ₹1,500.00 (150,000 paise) and waits the whole hour; Hannah never joins. At 17:15 IST on Monday the proposal is written. Priya is told the refund follows after Wednesday 17:15, or sooner if she confirms. If Hannah writes "I was there" on Tuesday, nothing moves until an operator decides.

### A plan session the expert missed

The confirmation (`applyPlanNoShowTx`) tells both sides and writes one strike. A live plan whose money is still held is reopened until 7 days after the later of its end and the confirmation. On a plan already closed, an operator's late ruling refunds that session's share once, and so does the confirmation on a plan cancelled while the session waited for its verdict.

## 5. Declared platform incidents

An outage leaves no attendance, which would read as someone's absence. An administrator declares the window ([the console rules](../finance/70-operations/02-admin-money-doors.md#declaring-a-platform-incident): past, at most 24 hours, ended within 7 days), and `settle-platform-incidents` (hourly) does the rest.

```mermaid
flowchart TD
  accTitle: From a declared incident to the learner's remedy
  accDescr: The sweep voids each overlapping session and writes one remedy per seat. One to one sessions are refunded after 48 hours unless the learner rebooks free first.
  D["Admin declares the window"] --> V["sweep voids overlapping sessions<br/>as PLATFORM_OUTAGE, one remedy per seat"]
  V --> K{"Product?"}
  K -->|"consultation,<br/>paid trial"| H["refund due in 48 h"]
  H -->|"learner picks a time"| R["free rebook"]
  H -->|"nothing, or<br/>refund now"| F["refunded"]
  K -->|"webinar"| F
  K -->|"free trial"| T["cancelled, book again"]
  K -->|"plan"| P["plan end +7 days"]
  K -->|"class"| M["14-day make-up, then refund"]
```

- The pass voids `COMPLETED`, `UNVERIFIED` and past `SCHEDULED` sessions, and relabels an earlier void. A session still `SCHEDULED` is voided only an hour past its end, and only a seat that held a session is owed.
- It skips `RESCHEDULED` and `CANCELLED` sessions. A free extra session is never voided.
- What already came back is not paid again. On a class, a seat already refunded for the session gets no second remedy, and each released seat is priced on its own payment. A plan that can no longer be extended, and a cancelled class, are owed the session's share in cash; referral credit cannot be split, so a person handles it, and the notices then say our team reviews it and promise no refund. A session repaid in cash [leaves the plan](../finance/30-refunds-disputes/04-released-seats-and-owed-refunds.md#why-a-ruined-plan-session-is-refunded-in-full).
- The database keeps one window per start and end (`platform_incident_time_order` orders them) and one remedy per session and person. A remedy that fails 3 times waits for an operator's **Settle now**.
- No strike counts inside the window, including one claimed before the declaration. Such a claim is listed for operators to check.

### The free rebook

While a one-to-one refund is not yet due, the learner may rebook the same expert for the same length, within 30 days, with no new payment (`rebookIncidentRemedy`, `lib/booking/incident-rebook.ts`). The consultation must be `APPROVED` or `COMPLETED`, the trial `SCHEDULED` or `COMPLETED`, and no payment dispute may be open. A completed booking reopens. Rebook and refund exclude each other under the appointment lock; a late try reads `INCIDENT_REMEDY_CLOSED`.

## 6. Decisions

### Why a negative verdict waits for a confirmation

**Decided** 23 November 2026 by the owner. **Enforced by** `confirmClosedOutcomes`, the earning gate and `SETTLEABLE_VOID_VERDICT`. A record Stream has not finished listing can only lose presence, never invent it, so a mistake lands on the negative side and would move money that cannot be taken back. The window is 48 hours and must not exceed the consultation earnings hold (`HOLD_PERIOD_HOURS.CONSULTATION`), so lengthen the hold in the same change. Look again, and freeze an earning on a report, if learners lose disputes to the weekly payout.

| Considered                        | Why not                                                     |
| --------------------------------- | ----------------------------------------------------------- |
| A 24 or 72 hour window            | Too short to read a weekend email; or delays every payout   |
| Apply a weak verdict on silence   | A missing session and a silent learner make a wrong forfeit |
| Treat a weak verdict as held      | A real no-show would pay the expert                         |
| A report that freezes on its word | Any learner could freeze any expert's pay                   |

### Why attendance is read once from Stream

**Decided** 22 November 2026, and the six hours on 23 November, by the owner. Stream promises neither order nor delivery of join and leave webhooks, so a copy built from them was wrong whenever one was lost. A 30-minute wait, and settling before six hours on signs of readiness, were rejected: a camera check before the start could stand in for a session not yet listed. Keeping the webhook mirror and adding new snapshot tables were rejected too. Look again if Stream offers a final-record signal that covers every session.

### Why there is no recording instead of a refund

A voided session's recording is empty or partial. **(planned)**, after launch: crediting a voided session to a wallet instead of refunding cash (#1828).

## Where in code

- `lib/booking/session-outcome.ts`, `session-outcome-sweep.ts`, `outcome-evidence.ts`, `outcome-reports.ts`, `outcome-notices.ts`, `misses.ts`, `pending-void-gate.ts`, `session-hosts.ts`
- `lib/booking/expert-no-show.ts`, `plan-no-show.ts`, `plan-late-no-show-refund.ts`, `event-host-miss.ts`, `expert-reliability.ts`, `cancelled-class-miss.ts`, `platform-incidents.ts`, `incident-rebook.ts`
- `lib/meetings/settle-attendance.ts`, `lib/stream/call-presence.ts`, `lib/backoffice/session-outcomes.ts`
- `scripts/appointments/auto-complete-appointments.ts`, `detect-expert-no-shows.ts`, `settle-cancelled-sessions.ts`, `settle-platform-incidents.ts`
- Tests: `__tests__/db/stream/no-show-confirmation.db.test.ts`, `__tests__/db/booking/awaiting-decision.db.test.ts`

## Deprecated & Superseded Approaches

- Attendance built from join and leave webhooks (`MeetingAttendance`), and a 24-hour wait for Stream before parking.
- A refund, strike or forfeit applied on the run that judged the session, by the sweep or the detector.
- A free trial the expert missed ending `COMPLETED`, and no strike for a missed webinar or trial.
- A paid trial the expert missed keeping its status until a person refunded it.
- A missed plan session returning silently to the allowance.
- A recording offered in place of a refund.
