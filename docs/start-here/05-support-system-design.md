---
title: Support system design
type: explanation
band: index
audience: sde1
status: live
last-reviewed: 2026-12-24
---

# Support system design

How a problem becomes a case, how the platform decides it, and how the part of the system that owns the fix carries it out.

**The case deliberates and the owning domain executes.** A support case gathers context, asks the other party for their side and records a decision. It never edits another domain's tables. When money, a seat or a chat must change, the case calls that domain's own audited **door**: an operator entry point with its own guards, limits, idempotency and audit row. The result is written back to the case timeline. So a support refund cannot skip the refund rails, and a payout hold is an ordinary `EarningsHold` row that payout batching already respects.

A **CAS** (compare-and-set) below is a write whose `WHERE` names the state the writer expects, so a row that has already moved matches nothing and the write fails.

## 1. The parts

Look for the one arrow that leaves the case for each thing it may change.

```mermaid
flowchart LR
  accTitle: Support system parts
  accDescr: Intake creates a case in the case service. Staff work it in the workspace and change money, bookings or chat only through domain doors. A 30 minute sweep does the scheduled work, and notices leave through an outbox.
  IN["Intake: flows, forms,<br/>staff, host removal"] --> CS["Case service<br/>case, messages, events"]
  CS <--> WS["Staff workspace<br/>evidence, decisions"]
  WS --> DOORS["Domain doors<br/>step-up, limits,<br/>one audit row"]
  DOORS --> FIN["Finance<br/>refunds, payout holds"]
  DOORS --> BK["Booking<br/>cancel, reschedule"]
  DOORS --> ST["Stream chat<br/>read, join"]
  SW["Support sweep<br/>every 30 minutes"] --> CS
  CS --> OUT["Outbox<br/>bells and email"]
  SW --> OUT
```

| Part                                                   | Read                                                                                                                                                                                |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Guided flows, forms, clocks, the no-show report        | [Intake, flows and deflection](../support/01-intake-and-flows.md)                                                                                                                   |
| Status moves and safe writes                           | [Case lifecycle](../support/02-case-lifecycle.md)                                                                                                                                   |
| Decisions, appeals, evidence and files                 | [Decisions](../support/03-decisions-appeals-and-supersede.md), [evidence](../support/04-evidence-and-attachments.md)                                                                |
| Refunds, staff limits, payout holds                    | [Money remedies](../support/05-money-remedies.md)                                                                                                                                   |
| Reading or joining a booking chat                      | [Chat access and intervention](../support/06-chat-access-and-intervention.md)                                                                                                       |
| Background job, retention, visibility, notices, schema | [Sweep](../support/07-sla-sweep.md), [privacy](../support/08-privacy-and-retention.md), [org scopes](../support/09-org-scopes-and-visibility.md), [all pages](../support/README.md) |

## 2. Intake: how a problem becomes a case

A person reaches support through **booking help** (a short guided tree for one booking), the **help centre** (platform topics that store nothing until a hand-off), the **request form** (also how an organisation owner or maintainer files for a member), the public **grievance form**, or the **privacy complaint** form in account settings. Staff can also open a case to a user, from a chat moderation report, or record a complaint taken by phone. A host removing an attendee from a group session for conduct opens a review case by itself, decided within 72 hours.

Most questions end inside the tree. It then writes a `SupportFlowOutcome` of `RESOLVED` (a **deflection**) and nobody is paged. A turn hands off to a person when:

- the tree reaches an escalating answer, or the topic has no tree;
- the person types a word such as `human`, `complaint`, `chargeback` or `fraud`;
- the refund at stake is at least ₹500.00 (50,000 paise);
- two replies in a row are not understood, or a recording is asked for more than 48 hours after the session ended.

The hand-off moves the case to `ESCALATED` on the `HUMAN` channel, starts its clocks, writes a brief for staff and stages the notices. Code never moves a case back from `HUMAN`.

`createOrReuseSupportCase()` runs in one transaction. A repeat with the same `clientIntakeId` returns the first case. An open case in the same **scope slot** (requester, submitter, booking or session, category, organisation, ownership) gets the new message instead of a duplicate, and the partial unique index `support_case_open_scope_key` backs this. A no-show report is always its own case on its session, because the outcome sweep reads it before it confirms that session's verdict. A grievance and a privacy complaint are always new cases. Each case gets a reference such as `FAM-2026-000412`, numbered per IST year.

| Priority | First reply due | Resolution due | Typical source                                              |
| -------- | --------------- | -------------- | ----------------------------------------------------------- |
| URGENT   | 2 h             | 1 day          | Safety concern (threat, scam, other)                        |
| HIGH     | 8 h             | 3 days         | No-show by the expert, double charge, large refund, appeals |
| MEDIUM   | 24 h            | 7 days         | Default                                                     |
| LOW      | 24 h            | 7 days         | Set by staff                                                |

A second, **statutory** clock depends on the category: 7 days for general and grievance cases, 72 h for a conduct removal, and 36 h, 3 h or 2 h for content removal reports. The earlier of the two resolution dates wins. The resolution clock pauses while staff wait on the person; the first-reply and statutory clocks never pause. The automatic receipt counts as the first reply.

## 3. The case lifecycle

Look for which moves a decision blocks: everything marked "undecided". The allowed moves are one table, `CASE_TRANSITIONS`. A missing move is 409 `INVALID_TRANSITION`, and a reopen of a decided case is 409 `CASE_DECIDED` with a pointer to the appeal.

```mermaid
stateDiagram-v2
  accTitle: Support case status
  accDescr: A case starts open, or in progress when staff write first. It can be escalated, resolved and closed. Only undecided resolved or closed cases can be reopened.
  [*] --> OPEN: intake
  [*] --> IN_PROGRESS: staff write first
  OPEN --> IN_PROGRESS: customer, staff
  IN_PROGRESS --> OPEN: customer, staff
  OPEN --> ESCALATED: customer hand-off
  IN_PROGRESS --> ESCALATED: customer hand-off
  ESCALATED --> IN_PROGRESS: staff
  OPEN --> RESOLVED: customer, staff, system
  IN_PROGRESS --> RESOLVED: customer, staff, system
  ESCALATED --> RESOLVED: staff, system
  OPEN --> CLOSED: staff
  IN_PROGRESS --> CLOSED: staff
  ESCALATED --> CLOSED: staff
  RESOLVED --> CLOSED: staff, system
  RESOLVED --> OPEN: reopen, undecided
  RESOLVED --> IN_PROGRESS: reopen, undecided
  RESOLVED --> ESCALATED: customer, undecided
  CLOSED --> OPEN: staff, undecided
  CLOSED --> IN_PROGRESS: staff, undecided
```

- The person has **14 days** after resolution to press "This didn't fix it" (409 `REOPEN_WINDOW_EXPIRED` after that). A reopen restarts the resolution clock.
- The sweep closes a `RESOLVED` case after **28 days**. It leaves it resolved while a refund recommendation is open, money doors are closed, the person has written without an answer, or it is an appeal with no decision.
- A satisfaction rating (1 to 5) is asked for 24 hours after resolution and accepted for 28 days, once.
- Resolving or closing releases the case's payout holds and ends its chat grants in the same transaction. When it holds a payment, that move needs a fresh sign-in, open money doors and no undecided recommendation.

A **problem** case groups **incident** cases with one cause, such as a video outage. Problems do not nest, and a resolved problem takes no new incidents. A problem is resolved, never decided. The sweep then resolves its incidents, ten per run.

## 4. Decisions, appeals and evidence

A decision is `NO_REMEDY`, `SERVICE_REMEDY`, `REFUND_APPROVED` or `REFUND_DECLINED` on an ordinary case, and `UPHELD` or `OVERTURNED` on an appeal or a conduct removal. It moves the case to `RESOLVED` and opens a **7-day appeal window**. It must match the money: `REFUND_APPROVED` needs an approved recommendation with a live refund, `REFUND_DECLINED` is refused while any approval stands, and no decision is recorded while a recommendation waits.

A decision row is never edited or deleted (trigger `support_case_decision_immutable`). An ADMIN corrects one by **superseding** it: a new row that names the old one, before the window ends and before any appeal. It keeps the original window, so a correction cannot reset the right to appeal. One original per case is enforced by `support_decision_one_original_per_case`.

An **appeal** is a new HIGH-priority case. Anyone who may write on the case, or was asked for evidence on it, may appeal once. The person who made the decision may decide its appeal only with a written self-review reason, which is logged and told to the appellant. An appeal's decision is final. A moderation appeal has a 6-month window, and overturning it restores the removed review or rating. Overturning a service decision moves no money by itself.

**Evidence.** Staff can ask the people who delivered the booking: the expert, presenting collaborators (never crew), and the host organisation's owners, maintainers, managers and support members. A request is due in **48 hours**, never later than the statutory date, and the recipient sees only their own request and the decision outcome. Files are private: 20 MiB each, six types checked against their first bytes, at most 20 per person per case, and download links that last 60 seconds.

## 5. Money: refunds, staff limits and payout holds

A refund starts as a **recommendation** on a payment linked to the case. Any operator may propose one; a reviewer approves or declines it, and the reviewer may be the person who proposed it. Look for the order: the approval commits first, and the money moves after it.

```mermaid
sequenceDiagram
  accTitle: Support refund from recommendation to money
  accDescr: The door checks limits and the preview, claims the recommendation, then sends the refund. A refusal moves no money. A failed send can be retried by the decider or voided by an admin.
  autonumber
  participant R as Reviewer
  participant D as Refund door
  participant DB as Postgres
  participant F as Refund rail
  R->>D: approve, previewed balance, fresh sign-in
  D->>D: limits, chargeback, maintenance
  alt refused, for example PREVIEW_CHANGED or ADMIN_REQUIRED
    D-->>R: no money moved
  else allowed
    D->>DB: CAS claim on decidedAt, commit
    D->>F: send, key case-recommendation:id
    alt PENDING or SUCCEEDED
      F-->>D: refund id
      D->>DB: audit row with movedPaise
    else failed or never created
      R->>D: retry (decider) or void (ADMIN)
    end
  end
```

The refund uses `refundBookingPayment()`, the same function a cancellation uses. It goes back the way the money came (card, organisation wallet or invoice, or platform credits) and reverses earnings, TDS, GST and the journal ([refunds](../finance/30-refunds-disputes/README.md)). The buyer **keeps their place** while money is left; giving back the whole price ends the booking. "Also take away their place" ends their access on a part refund, but cancels no booking; for that staff use **Cancel booking** on the Ops panel. A credit refund always takes the place.

| Rule                 | Limit                                                                                                                                                     | Enforced by                                             |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| STAFF per payment    | ₹5,000.00 (500,000 paise) in total, counting every live refund and approved remedy; above it, `ADMIN_REQUIRED`                                            | `assertBoundedRefund()`                                 |
| STAFF per day        | ₹30,000.00 (3,000,000 paise) per person in a rolling 24 hours, every door that refunds together, session outcomes included; above it, `STAFF_DAILY_LIMIT` | the same, serialised per person by `lockStaffRefunds()` |
| ADMIN                | No cap beyond what is still refundable. No second admin approves anything ([why](../finance/70-operations/02-admin-money-doors.md#one-admin-decides))     | `assertBoundedRefund()`                                 |
| Large actions        | A cash refund of ₹10,000.00 (1,000,000 paise) or more asks the reviewer to type `REFUND`; a daily digest lists large actions for the admins               | the door, `large-action-digest`                         |
| Chargeback           | A live chargeback blocks any support refund on the payment                                                                                                | `quoteCaseRefund()`                                     |
| Never more than paid | Refunds issued plus chargebacks lost never exceed the payment                                                                                             | trigger `payment_refunds_within_amount`                 |
| Maintenance          | Approvals and hold changes answer 503 in any maintenance phase, or when the phase cannot be read                                                          | `assertMoneyDoorsOpen()`                                |

**Payout holds.** If an expert should not be paid yet, staff place a hold: `EarningsHold` rows with reason `SUPPORT_CASE` on that payment's unpaid expert, collaborator and organisation earnings, including earnings written later. It cancels payouts whose request to the bank has not started, prepared or not, and refuses with `PAYOUT_IN_FLIGHT` when one went to the bank or may have. Only the case releases it, by hand or when the case resolves or closes.

**The other doors.** Staff cancel or reschedule a booking from its Ops panel; the participant routes refuse an operator who is not a party. An ADMIN can cancel a whole class series with refunds in one action (`classSeries.money`).

## 6. Chat access

Staff cannot read a booking chat by default: every account is an ordinary Stream `user`, and tokens are minted only for oneself. A **grant** tied to a case, with a reason and a fresh sign-in, is the only way.

- A **read** grant lasts 24 hours. The parties are told after the case resolves, unless staff withheld the notice.
- An **intervention** adds a visible "Familiarise Support" member for 24, 72 or 168 hours and tells the parties at once. It needs an overdue evidence request, or a safety or fraud concern. While it lasts, the parties cannot change members or clear the history.
- A grant needs a case that is open, handled by a person and linked to a booking with a chat. Grants are append-only (`support_chat_access_append_only`): none can be extended, only replaced. Each transcript page is audited before it is shown. Organisation admins never see a transcript.

For example, Daniel reports on Wednesday 21 October 2026 at 21:00 IST that an expert asked him to pay outside Familiarise: URGENT, first reply due by 23:00. Michael opens a read grant at 21:40, then a 72-hour intervention on the fraud category. Maria resolves on Friday 10:00: both grants end at once, and the next sweep tells both parties that messages were reviewed.

## 7. Who can see a case

Look for the two dead ends: an outsider's grievance is staff only, and a member someone else filed about sees only a summary.

```mermaid
flowchart TD
  accTitle: Who may see a support case
  accDescr: Staff see every case. An anonymous grievance is staff only. Otherwise the submitter of a personal case, or a member with the organisation permission, sees the case. A member it was filed about sees a summary.
  V["Viewer"] --> S{"Platform staff?"}
  S -->|yes| ALL["Every case and internal notes"]
  S -->|no| X{"Grievance from<br/>someone without an account?"}
  X -->|yes| NO["No in-app access"]
  X -->|no| P{"May the viewer write on it?"}
  P -->|"PERSONAL: the submitter"| FULL["The case"]
  P -->|"ORG_OPERATIONS:<br/>operations permission"| FULL
  P -->|"ORG_BILLING:<br/>billing permission"| FULL
  P -->|no| R{"Filed about the viewer<br/>by someone else?"}
  R -->|yes| SUM["Summary only"]
  R -->|no| NONE["Nothing"]
```

Operations means owner, maintainer, manager and support; billing means owner, maintainer and billing admin. Only an owner or maintainer may file about another member, and such a case is never `PERSONAL`. Organisation views count sensitive complaints (no-show, early end, safety, grievance and the like) but never name who raised them. A collaborator never sees a case another person opened.

## 8. The sweep and what it purges

One job, `support-sla-sweep`, runs every 30 minutes under a Postgres lease, so two runs never overlap. Each arm has its own cap, each row commits alone, and errors are reported to Sentry once per run.

| Arm                                                     | What it finishes                                                                 |
| ------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Deadline notices                                        | Warnings and breaches, once per deadline                                         |
| Auto-close                                              | `RESOLVED` for 28 days, releasing holds and grants                               |
| Problem cascade                                         | Up to 10 incidents of a resolved problem; one that cannot release stays open     |
| Evidence purge                                          | Files after 1 year, text after 3, up to 5 cases                                  |
| Chat backstop                                           | Expired grants, missed Stream joins and leaves, the chat lock, the review notice |
| Dispute, moderation and evidence deadlines (three arms) | Deadline warnings for chargebacks and moderation; a bell for overdue evidence    |
| Conduct removals                                        | A removal not decided in 72 hours becomes a refund owed                          |

**Retention.** The clock runs from the latest close of the case or of any appeal of it. Decisions, recommendations and money links are kept. A purge is blocked by an ADMIN's **legal hold**, by a live chargeback and by an open appeal. It locks the case row, so a legal hold placed at the same moment either wins or waits. Account erasure replaces the person's text with "[erased]"; confirmed files stay until the purge.

## 9. What happens for common problems

| Problem                                      | What happens                                                                                                                                                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "The expert didn't show up."                 | A 48-hour report window, then the session is voided: a consultation is refunded, a class gets a make-up then a refund, a mentorship gets the allowance back ([how](../support/01-intake-and-flows.md#a-no-show-report)). |
| "Refund me, it was poor or short."           | Recommendation, preview, review, refund on the original rail, then `REFUND_APPROVED`.                                                                                                                                    |
| "I disputed it with my bank."                | The chargeback blocks a support refund; the dispute flow handles the money.                                                                                                                                              |
| "Don't pay them yet."                        | A payout hold.                                                                                                                                                                                                           |
| "Move or cancel my session" as staff         | Platform reschedule (nothing refunded) or platform cancel (policy refund, counted against staff limits).                                                                                                                 |
| "He asked me to pay outside the platform."   | An URGENT safety case; a read grant or an intervention.                                                                                                                                                                  |
| "Video was down and the class failed."       | One problem case, one incident per learner; declared platform incidents are settled by booking's own sweep; refunds stay per learner.                                                                                    |
| GST invoice, TDS certificate or PAN mismatch | Tax issue types in the payments topic.                                                                                                                                                                                   |
| "Our organisation was overcharged."          | An `ORG_BILLING` case, or an operations case if the filer has no billing permission.                                                                                                                                     |
| "Delete or send my data."                    | Support data is in the data export and is scrubbed on erasure.                                                                                                                                                           |
| Maintenance                                  | In `DEGRADED`, intake and messages stay open and money doors refuse. In `OFFLINE`, support is closed.                                                                                                                    |

**(planned)** A customer-visible case that opens by itself when half a class's sessions are missed, with a hold on that class's earnings, or when a refund still fails after 72 hours; a no-money remedy from a case (extra sessions or weeks); a typed remedy registry; pro-rata refunds from call-quality data; automatic linking to platform incidents and a service-disruption banner; in-chat resolution offers and newer Stream moderation; audio and video evidence and recording playback under dual control; privileged-access tiers; a customer-health panel; the rename of "ticket" to "case"; referral and trial problems; an AI copilot that only proposes.

## 10. Worked example: a staff refund, then the same rules larger

Daniel Brown is a learner, Hannah Anderson an expert, Maria Brown and Michael Brown are STAFF, and Priya Brown is the seeded ADMIN. Times are IST, and the platform is assumed GST-registered. Daniel paid ₹4,720.00 (472,000 paise: ₹4,000 plus ₹720 GST) for Hannah's one-hour consultation on Thu 15 October 2026 at 18:00. She ended the call after 20 minutes.

| When          | What happens                                                                                                                                | State afterwards                                 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Thu 15, 19:20 | Daniel picks "Session quality", then "Session ended much earlier than booked"                                                               | `ESCALATED`, `HUMAN`, MEDIUM; reply by Fri 19:20 |
| Fri 16, 10:00 | Michael takes it and asks Hannah for her side, due Sun 18, 10:00; she answers Sat 09:00                                                     | `IN_PROGRESS`                                    |
| Sat 17, 11:00 | Michael recommends ₹4,000.00 (400,000 paise), seat kept                                                                                     | recommendation open                              |
| Sat 17, 11:30 | Maria approves with a fresh sign-in. 0 + 400,000 is within 500,000. She has moved ₹12,000 today, so 1,200,000 + 400,000 is within 3,000,000 | refund sent; audit row `movedPaise: 400000`      |
| Sat 17, 12:00 | Maria records `REFUND_APPROVED`                                                                                                             | `RESOLVED`; appeal until Sat 24, 12:00           |
| Sat 14 Nov    | The sweep closes it, 28 days later                                                                                                          | `CLOSED`                                         |

What if:

- Daniel had already had ₹1,500 back from his own cancellation: 150,000 + 400,000 is above 500,000, so Maria gets `ADMIN_REQUIRED` and Priya must approve.
- Maria had moved ₹27,000 that day: she gets `STAFF_DAILY_LIMIT`.
- David Brown's ₹30,000.00 (3,000,000 paise) refund on a mentorship is above both STAFF limits. Maria is refused before any audit row. Priya approves with a fresh sign-in and types `REFUND`; she could even approve her own recommendation.
- Daniel's bank had opened a chargeback: `REFUND_BLOCKED_BY_DISPUTE`.
- Later: Hannah's files are deleted by the first sweep from 14 November 2027, and the text is replaced from 14 November 2029. A legal hold placed by Priya stops both. An appeal closed on 30 November 2026 would move both dates to 30 November.

## 11. Rules that always hold

| Rule                                                                              | Enforced by                                                                                                |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| A double-tapped intake creates one case                                           | unique `(submitterUserId, clientIntakeId)`                                                                 |
| One open case per scope slot                                                      | `support_case_open_scope_key`                                                                              |
| Every status move is in the table, and a decided case is never reopened           | `assertCaseTransition()` and CAS writes                                                                    |
| Decisions are immutable, one original and one correction each                     | `support_case_decision_immutable`, `support_decision_one_original_per_case`, unique `supersedesDecisionId` |
| One appeal per person per decision                                                | unique `(appealOfDecisionId, submitterUserId)`                                                             |
| One undecided recommendation per payment; one remedy sends one refund             | `support_recommendation_one_open_per_payment`, CAS on `decidedAt`, refund dedupe key                       |
| Case events are append-only; a scrub may only clear a note or an actor            | trigger `support_case_event_append_only`                                                                   |
| Every door action leaves an audit row whose actor, target and reason never change | `withOpsAction()`, trigger `ops_action_log_append_only` (deletable only after 2 years)                     |
| Held earnings are never paid, and one hold per earning per source                 | batching selects only `READY`; active-hold unique indexes                                                  |
| One Familiarise Support seat per chat, one live read per operator                 | `support_chat_one_live_intervention_per_channel`, `support_chat_one_live_read_per_operator`                |
| A notice is sent only for a committed change                                      | `NotificationOutbox` rows staged in the same transaction                                                   |

## 12. Failure modes and recovery

| Failure                           | What happens                                                                   | Recovery                                                |
| --------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------- |
| Approval committed, refund failed | Approved with no live refund                                                   | The decider retries, or an ADMIN voids after 15 minutes |
| Refund outcome unknown            | Stays `PENDING`; the STAFF reservation stays counted                           | Webhooks and `reconcile-refunds` settle it              |
| Two staff act at once             | One CAS wins, the other gets 409                                               | Reload and retry                                        |
| The same action sent twice        | The first result is replayed; a different body is 409 `IDEMPOTENCY_KEY_REUSED` | None needed                                             |
| Stream join or leave fails        | The grant exists, the seat does not match                                      | The sweep retries                                       |
| Storage delete fails in a purge   | Nothing is written for that case                                               | The next run retries                                    |
| One sweep row throws              | The others continue                                                            | One Sentry report; retried next run                     |

Operator steps are in the [support runbooks](../support/12-runbooks.md).

## 13. Open, not confirmed

The code cannot show whether these are done.

- **Old operator Stream users.** Operators who existed before tokens became self-only keep Stream's global `admin` role until they are upserted again once.
- **Production support tables.** Production once failed because legacy support tables were dropped while it still read them. The runbook records that both databases were rebuilt from the migration history on 12 December 2026; nobody has confirmed the errors stopped.
- **Grievance Officer.** `COMPANY_INFO.grievanceOfficerName` is still empty, so `/grievance` omits the row.
- **Counsel sign-off.** The privacy page's source still asks counsel to confirm the retention periods and what is kept.
- **Launch gates.** The owner and legal gates are tracked in the issues listed below; the code cannot show their state.

## Glossary

| Term          | Meaning                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------- |
| Door          | An audited operator action: permission check, reason, sometimes a fresh sign-in, one audit row |
| Fresh sign-in | A sign-in within the last 15 minutes, required for money, holds and chat access                |
| Deflection    | A question answered by a guided flow, with no case handed to a person                          |
| Scope slot    | The combination that may hold only one open case                                               |
| Grant         | A time-boxed permission to read or join one booking chat                                       |
| Payout hold   | An `EarningsHold` row that keeps unpaid earnings out of payouts                                |
| Sweep and arm | One scheduled job and one bounded step inside it                                               |
| Outbox        | Rows written with a change and sent after it commits                                           |

## Where in code

- Intake and flows: `lib/support/service.ts`, `lib/support/flows.ts`, `lib/support/platform-flows.ts`, `lib/support/escalation.ts`, `lib/support/priority.ts`
- Cases: `lib/support/case-service.ts`, `lib/support/case-transitions.ts`, `lib/support/sla.ts`, `lib/support/deadline-policy.ts`, `lib/support/case-access.ts`
- Decisions, evidence, money: `lib/support/case-actions.ts`, `lib/support/refund-door.ts`, `lib/support/money-policy.ts`, `lib/support/case-holds.ts`, `lib/support/attachment-policy.ts`
- Chat and privacy: `lib/support/chat-access.ts`, `lib/support/chat-doors.ts`, `lib/support/evidence-retention.ts`, `lib/support/erasure.ts`, `lib/support/privacy-export.ts`
- Sweep: `lib/support/sla-sweep.ts`, `lib/support/problem-cascade.ts`, `lib/support/chat-sweep.ts`

Related issues: support roadmap #2270, launch umbrella #2293, Grievance Officer #2288, launch gates #1873, #2168, #1933, #2065, #2164, #1604 and #2286, planned remedies #2563, #2561 and #2302, AI copilot #739.

## Deprecated & Superseded Approaches

- **Tickets and per-booking threads** (`SupportTicket`, `SupportResponse`) became one `SupportCase`. Names such as `/api/support/tickets` are leftovers awaiting the rename to "case".
- **A support-only payment hold table** was folded into `EarningsHold`.
- **Operator Stream superpowers** (minting any user's token, global `admin`) allowed unaudited reads and were removed.
- **Staff cancelling through the learner's own routes** bypassed the staff limits; those routes now refuse a non-party operator.
- **Reply or repeat intake reopening a decided case**, and a repeated decision resetting the appeal clock, are gone: decisions are terminal and superseded only within the window.
- **Second-admin proposals, the author-may-not-approve rule and independent appeal review** were removed: one admin decides, and reviewing your own decision is logged.
- **A purge inside storage reconciliation, and a problem resolving every incident in one request**, were replaced by capped sweep arms.
- `SupportChannel.AI` remains in the schema with no writer.
