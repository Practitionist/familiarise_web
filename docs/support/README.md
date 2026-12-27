---
title: Support system
type: reference
band: index
audience: sde2
status: live
last-reviewed: 2026-12-27
---

# Support system

Support is how a person gets help with a booking, a payment, their account or their organisation, and how the platform investigates, decides and puts things right. Every request is one `SupportCase`. A guided flow tries to answer first, and a person takes over when it cannot. The case **deliberates** (it gathers context, asks the other party for their side and records a decision that can be appealed) and the **owning domain executes** (refunds, payout holds and booking changes go through that domain's audited doors).

The big picture, with diagrams and worked examples, is in [support system design](../start-here/05-support-system-design.md). The pages below are for engineers changing one part.

## Which page do I read?

| #   | Page                                                                      | Answers                                                                  |
| --- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 01  | [Intake, flows and deflection](01-intake-and-flows.md)                    | How does a request become a case, and when does a person take over?      |
| 02  | [Case lifecycle](02-case-lifecycle.md)                                    | Which status moves happen, who makes them, and how are writes kept safe? |
| 03  | [Decisions, appeals and supersede](03-decisions-appeals-and-supersede.md) | What does a decision do, and how is it corrected or appealed?            |
| 04  | [Evidence requests and attachments](04-evidence-and-attachments.md)       | Who can be asked, and how is a file checked and served?                  |
| 05  | [Money remedies](05-money-remedies.md)                                    | How does a case get money back or freeze pay?                            |
| 06  | [Chat access and intervention](06-chat-access-and-intervention.md)        | When may staff read or join a booking chat?                              |
| 07  | [The SLA sweep](07-sla-sweep.md)                                          | What does the background job finish, and what stops each part of it?     |
| 08  | [Privacy and retention](08-privacy-and-retention.md)                      | What do export, erasure, the evidence purge and legal hold guarantee?    |
| 09  | [Scopes and visibility](09-org-scopes-and-visibility.md)                  | Who can see which case, and where?                                       |
| 10  | [Notifications](10-notifications.md)                                      | What is sent, to whom, and how is it kept exactly-once?                  |
| 11  | [Schema and invariants](11-schema-and-invariants.md)                      | Which table and constraint holds each rule?                              |
| 12  | [Runbooks](12-runbooks.md)                                                | What do I do when support is stuck?                                      |
| 13  | [Booking help threads](13-booking-help-threads.md)                        | Which case does a help turn write to, and how does a report get counted? |

Agents start from [the support skill](../../.claude/skills/support/SKILL.md).

## Patterns other subsystems copy

A subsystem that must hear two sides before it acts can reuse these:

- Keep your own record, and change other domains only through their audited doors ([money remedies](05-money-remedies.md)).
- One table of allowed moves, and a compare-and-set in every writer ([lifecycle](02-case-lifecycle.md)).
- A client key and a unique index on every action, replayed only when the details match.
- Outcomes as immutable rows, corrected by appending ([decisions](03-decisions-appeals-and-supersede.md)).
- Privileged access as append-only grant rows, audited before the read ([chat access](06-chat-access-and-intervention.md)).
- One sweep job with capped arms and one error report per run ([sweep](07-sla-sweep.md)).
- Notices staged in the business transaction, and retention on a clock with holds.

## Back-office inbox layout

From 1280px wide the list sits beside the chosen case (**Split**; **List** gives the list the full width). The chosen case is in the address (`?case=c_…`) with the view and filters, so Back and reload return to it. The split side reads and replies, takes or gives the case, and offers **Open case**. Narrower screens always open the case page, `support/<caseKey>`.

The case page reads top to bottom: the conversation and reply box, then **Put it right**, one line per action (decision, refund, payout hold, proof, legal hold, booking chat), each saying what is true now and opening one dialog. Facts sit at the side. **Decide and solve** opens the decision, with solving by a note alone as a choice inside it.

A reply being typed is saved on the device per case (`useReplyDraft` in `CaseConversation.tsx`), as private notes are, so moving to another case, going back or reloading keeps it.

## The public help centre

`/support` lists every guide on one page and narrows the list as the reader types (`?q=`). Every help page ends the same way: a support case for a signed-in person, the contact form for everyone else, the refund and grievance pages, and the safety notice. A topic's `heading` in `app/support/_data/support-categories.ts` is its short name there; `title` names it in page titles and dashboard help panels.

## Deprecated & Superseded Approaches

- Separate tickets, appointment threads and their short schema page were replaced by one `SupportCase` and this set.
- The inbox once held the admin support reports. The monthly grievance summary now sits on the back-office Compliance page.
- The inbox once split by its own width, with a Details column beside the conversation. It now splits from 1280px, and the facts sit on the case page.
