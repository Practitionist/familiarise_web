---
title: Chat access and intervention
type: reference
band: domain
audience: sde2
status: live
last-reviewed: 2026-12-26
---

# Chat access and intervention

This page answers one question: when may staff read or join a booking chat, and what is recorded when they do?

Booking chats are private between the parties, and every account, staff included, is an ordinary `user` at Stream (our chat vendor). Staff reach a chat only through a **grant**: a row tied to one support case, with a reason and an end time.

- A **READ** grant opens a transcript viewer for 24 hours.
- An **INTERVENE** grant also seats a visible member called "Familiarise Support" in the chat, so staff can post there.

Grants are an append-only access log. After the case ends, the parties are told that messages were reviewed.

## Who can do what

Both permissions belong to `STAFF` and `ADMIN` (`lib/auth/backoffice-permissions.ts`). Customers, experts and organisation members get 403, and organisations never receive a transcript.

| Action                           | Route under `/api/support/cases/[caseId]/chat` | Permission              | Ops-log action                 |
| -------------------------------- | ---------------------------------------------- | ----------------------- | ------------------------------ |
| See grants, parties and refusals | `GET`                                          | `supportChat.read`      | none                           |
| Open a READ                      | `POST` `OPEN_READ`                             | `supportChat.read`      | `support.chat.read.grant`      |
| End your own READ                | `POST` `END_READ`                              | `supportChat.read`      | `support.chat.read.end`        |
| Start an intervention            | `POST` `START_INTERVENTION`                    | `supportChat.intervene` | `support.chat.intervene.start` |
| End any intervention on the case | `POST` `END_INTERVENTION`                      | `supportChat.intervene` | `support.chat.intervene.end`   |
| Read a transcript page           | `GET .../transcript`                           | `supportChat.read`      | a `SystemEvent` per page       |
| Post as Familiarise Support      | `POST .../messages`                            | `supportChat.intervene` | `support.chat.message.post`    |

The four `POST` actions on the grant itself are `withOpsAction()` doors in `lib/support/chat-doors.ts`. Each needs a reason of 5 to 1,000 characters and a sign-in confirmed within the last 15 minutes, else `403 REAUTH_REQUIRED`. Reading and posting then run under the grant without asking again.

## Which cases qualify, and on what basis

Look for the two questions: does the case have a chat staff may open, and, to join it, is there a reason strong enough?

```mermaid
flowchart TD
  accTitle: Whether staff may read or join a booking chat
  accDescr: An open case handled by a person and linked to a booking with a chat allows a read. Joining also needs an overdue evidence request, or a safety or fraud concern, and a chat that exists and is not frozen.
  C["Staff ask for access"] --> A{"Open case, with<br/>a person on it?"}
  A -->|no| R1["409 CASE_NOT_OPEN or<br/>CASE_NOT_HUMAN"]
  A -->|yes| B{"Linked booking<br/>with a chat?"}
  B -->|no| R2["NO_BOOKING, CHAT_DISABLED<br/>or CHAT_NOT_FOUND"]
  B -->|yes| K{"Read or join?"}
  K -->|read| RD["READ grant, 24 h"]
  K -->|join| F{"Chat started<br/>and not frozen?"}
  F -->|no| R3["CHAT_NOT_FOUND or<br/>CHANNEL_FROZEN"]
  F -->|yes| V{"Basis?"}
  V -->|"evidence not overdue"| R4["409 BASIS_NOT_MET"]
  V -->|"overdue, safety or fraud"| IV["INTERVENE grant,<br/>24, 72 or 168 h"]
```

`caseChatRefusal()` and `resolveCaseChat()` in `lib/support/chat-access.ts` decide the first two questions.

| Refusal              | Meaning                                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `404 CASE_NOT_FOUND` | No such case, or a deleted one                                                                                            |
| `409 CASE_NOT_OPEN`  | The case is not `OPEN`, `IN_PROGRESS` or `ESCALATED`                                                                      |
| `409 CASE_NOT_HUMAN` | It is still in the guided flow                                                                                            |
| `409 NO_BOOKING`     | No linked booking, or a deleted one                                                                                       |
| `409 CHAT_DISABLED`  | A free trial, which has no chat                                                                                           |
| `404 CHAT_NOT_FOUND` | The booking has no canonical chat, or, for an intervention, nobody has started it. A collaborators' own chat never counts |
| `409 CHANNEL_FROZEN` | The chat is read-only, so nobody can be added                                                                             |
| `409 BASIS_NOT_MET`  | `EVIDENCE_OVERDUE` was claimed, but no unanswered, uncancelled evidence request on the case is past its deadline          |

The **canonical chat** is the one-to-one chat of the pair for a consultation or mentorship, and the group's chat for a webinar or class (`resolveCanonicalMeetingChannel()`).

**The basis.** A READ is always `OPEN_CASE`, and `OPEN_CASE` can never justify an intervention: the request schema leaves it out and the database refuses it (`support_chat_access_shape`). An intervention names one of three:

| Basis                       | Verified by the system when                | Can staff assert it otherwise?                 |
| --------------------------- | ------------------------------------------ | ---------------------------------------------- |
| `EVIDENCE_OVERDUE`          | An evidence request on the case is overdue | No                                             |
| `SAFETY` or `FRAUD_OR_SCAM` | The case category is `SAFETY_CONCERN`      | Yes. The log records "asserted" and the reason |

An intervention lasts 24, 72 or 168 hours, and the form offers 72. No grant can be extended: staff open a new one with a new reason.

## Whose messages a grant covers

`scopeFor()` fixes the list of people when the grant opens.

- **One-to-one chat:** always both members of the pair. Picking anyone else gets `400 TARGET_NOT_PARTY`.
- **Group chat:** the case's requester, if they are a party, plus up to 20 people staff pick. Everyone picked must be a live attendee or someone delivering the booking: its expert, or an accepted co-presenter, never crew. If the requester is an attendee and staff pick nobody, it covers the people delivering. Otherwise an empty pick gets `400 TARGETS_REQUIRED`, and someone outside the booking gets `400 TARGET_NOT_PARTY`.
- **Time:** messages from 7 days before the booking was made (`CHAT_DM_LEAD_IN_MS`). There is no end date, because the grant's own expiry limits access.

## Opening a grant

One transaction does all of it, so an audit row and a grant never exist without each other:

1. The case and its chat are checked again, inside the transaction.
2. Grants that have expired but were not yet swept are ended, so they stop occupying the slot.
3. The `SupportCaseChatAccess` row is inserted. Two unique indexes decide races: one live READ per operator and case (`409 READ_ACTIVE`), and one live intervention per chat, whichever case it is on (`409 INTERVENTION_ACTIVE`).
4. A `CHAT_ACCESS_GRANTED` event goes on the case, for staff only, and an ops-log row holds the reason.
5. Each organisation tied to the booking gets an audit row saying that support reviewed or joined a booking chat (`SUPPORT_CHAT_REVIEWED`, `SUPPORT_CHAT_INTERVENTION`). It has no content and no case reference.
6. An intervention also stages a bell to the people it covers: "joined by Familiarise Support".

A READ tells nobody when it opens. The parties learn of it from the review notice, unless staff set `withholdNotice` because telling them would create a risk.

## The states of a grant

```mermaid
stateDiagram-v2
  accTitle: States of a chat grant
  accDescr: A grant is live until it expires, staff end it or the case ends. An intervention is also seated in the chat and leaves after it ends. When the case is over, the grant is marked as noticed.
  [*] --> Live: door commits
  state Live {
    [*] --> Waiting: INTERVENE only
    Waiting --> Seated: streamJoinedAt
  }
  Live --> Ended: EXPIRED, ENDED_BY_STAFF or CASE_RESOLVED
  Live --> Ended: CHANNEL_GONE, chat deleted before the join
  state Ended {
    [*] --> StillSeated: if it was seated
    StillSeated --> Left: streamLeftAt
  }
  Ended --> Noticed: case over, no live grant left
  Noticed --> [*]
```

A READ is only live, ended and noticed, and the database refuses Stream stamps on it. Every stamp is written once, and nothing else on the row may change: the trigger `support_chat_access_append_only` refuses any other update and every delete.

## Reading a transcript

`readTranscriptPage()` in `lib/support/chat-transcript.ts` serves one page to the operator who opened the grant, READ or INTERVENE. Another operator opens their own.

- It reads from Stream without watching the channel, because a watch from the server can create a channel that never existed. It reads 200 messages at a time and up to three times, until it has at least 50 messages to show or reaches the start of the window.
- It keeps messages from the people the grant covers, from Familiarise Support and from the system.
- A deleted message shows its original text, marked as deleted by its sender, for up to 20 a page. An edited one shows its current text and the time of the edit. An attachment shows its type and name, never a link.
- **Audit first.** A `SystemEvent` (`SUPPORT_CHAT_ACCESS`, with the grant and the message ids) is written before the page is returned. If that write fails, the operator gets a 500 and no messages.

An ended grant answers `410 GRANT_ENDED`, someone else's answers `404 GRANT_NOT_FOUND`, and a chat Stream no longer has answers `404 CHAT_NOT_FOUND`.

## Intervention: join, post, leave

Look for the order: the database commits first, then the chat is locked, then Support is seated. Whatever fails at Stream is retried by the sweep.

```mermaid
sequenceDiagram
  accTitle: An intervention from start to leave
  accDescr: The grant commits, then the chat is locked and Familiarise Support joins. Posts are audited before they are sent. When the grant ends, Support leaves and the chat is unlocked, and the sweep retries what failed.
  autonumber
  participant O as Operator
  participant D as Postgres
  participant S as Stream
  participant W as SLA sweep
  O->>S: does the chat exist, is it frozen?
  O->>D: grant, event, audits, bells, one transaction
  O->>S: lock the chat
  O->>S: add Familiarise Support
  O->>D: stamp streamJoinedAt
  O->>S: system message "has joined"
  O->>D: post: event and ops-log row
  O->>S: post: send as familiarise-support
  Note over D: case resolved, expiry, or ended by staff
  D->>S: after commit: "has left", remove member, unlock
  D->>D: stamp streamLeftAt
  opt a Stream call failed
    W->>S: retry the leave, the lock or the join
  end
```

- **The Support user.** `familiarise-support` never signs in and has no `User` row. The server acts as it, through the Stream circuit breaker and never inside a database transaction.
- **Join** (`joinIntervention()`). The message is general, so a group never learns who reported. If the chat is frozen by then, nothing is stamped and the sweep tries again.
- **Post** (`postSupportMessage()`). The text is 1 to 2,000 characters. Any operator with the permission may post on a live grant of the case, and the operator's name never goes to Stream. Before Support is seated the answer is `409 NOT_JOINED`. The message id is built from the grant and the client's key, so a retry is the same message; another operator reusing the key gets `409 IDEMPOTENCY_KEY_REUSED`.
- **Leave** (`leaveIntervention()`). If another intervention is already seated in the same chat, the member stays and only the stamp is written. A deleted chat counts as left. Join and leave messages have fixed ids, so a retry never repeats them.
- **What the parties see.** A banner while Support is a member, a line when it joins and leaves, and its messages, which have no edit, delete or report menu. It never turns a one-to-one chat into a group on screen.

## The Stream boundary

While an intervention is live, `syncSupportBoundary()` in `lib/stream/support-boundary.ts` sets grants on that one channel which take member changes and clearing the history away from the `user` and `channel_moderator` roles. When the last live intervention ends, the same call clears them.

It reads the wanted state from the database each time, so a repeat or a late retry ends in the right place, and nothing else writes that setting (`config_overrides`). Only an intervention touches this setting. The chat job leaves the Support member alone while an intervention names the channel ([channel lifecycle](../stream/10-chat/02-channel-lifecycle.md)).

## Ending, the sweep and the review notice

| What ends it              | How                                                                                                                                                                                                                    |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Staff                     | A READ only by its opener, an intervention by any operator with the permission                                                                                                                                         |
| The case ends             | Every live grant ends as `CASE_RESOLVED` in the same transaction as the move, whether a person, the [cascade](07-sla-sweep.md#3-problem-to-incident-cascade) or the [auto-close](07-sla-sweep.md#2-auto-close) made it |
| Time                      | Access stops at `expiresAt`, and the sweep stamps `EXPIRED` later                                                                                                                                                      |
| The chat no longer exists | The join retry ends the intervention as `CHANNEL_GONE`                                                                                                                                                                 |

The sweep's [chat arm](07-sla-sweep.md#5-chat-access-backstop) finishes whatever an earlier step could not.

**The review notice.** Once the case is `RESOLVED` or `CLOSED` and has no live grant, the sweep stamps `reviewNoticeAt` on all its ended grants together, writes one `CHAT_REVIEW_NOTIFIED` event and stages one bell to the people covered: "reviewed: our team read messages from your booking chat". If any of those grants has `withholdNotice`, no bell is sent for the batch and the event says so.

People who can write on the case get a link to it. The others get a link to the help article on how we review messages, never the case title or reference.

A reopened case does not get its grants back.

A worked example, from a report to the notice, is in [support system design](../start-here/05-support-system-design.md#6-chat-access).

## Opening a case from a chat report

A moderation report never unlocks a chat by itself. `POST /api/staff/moderation/reports/[reportId]/case` (permission `tickets.manage`, ops-log action `moderation.report.open-case`) opens a `PERSONAL` case for the reporter, handled by a person, on a booking both people share. Staff then open a grant on that case like any other.

- The category is `SAFETY_CONCERN` (urgent), `QUALITY_COMPLAINT` or `OTHER`.
- The case holds only the reporter's own words, never the reported message or person.
- A report has at most one case (`SupportCase.moderationReportId` is unique).

| Refusal                   | Meaning                                                               |
| ------------------------- | --------------------------------------------------------------------- |
| `409 REPORT_HAS_CASE`     | The answer names the existing case                                    |
| `400 NOT_BOOKING_PARTIES` | The two people do not share that booking                              |
| `409 CHAT_DISABLED`       | A report about a message, on a trial booking                          |
| `400 CHANNEL_MISMATCH`    | The report was made in another chat                                   |
| `409 OPEN_CASE_EXISTS`    | The reporter already has an open case of that category on the booking |

## Failure modes

| Symptom                                                        | Cause                                                             | Recovery                                                                                                                     |
| -------------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Intervention live, posting gives `409 NOT_JOINED`              | The join failed, or the chat was frozen after the start           | The sweep retries from 2 minutes on. See [the runbook](12-runbooks.md#intervention-seat-stuck)                               |
| Grant ended, Support still in the chat                         | The leave failed, `streamLeftAt` is empty                         | The sweep retries every run. Same runbook                                                                                    |
| Parties got the "joined" bell, but nobody joined               | The bell commits with the grant, before the join                  | Wait for the retry, or end the grant                                                                                         |
| Support is a member with no live grant and no `streamJoinedAt` | The member was added, but the stamp failed before the grant ended | `reconcile-chat-channels` removes it when it next processes that chat. To act sooner, remove `familiarise-support` in Stream |
| Sweep error `chat-access boundary <channel>`                   | The lock or unlock call failed                                    | The sweep repeats it. See [the runbook](12-runbooks.md#intervention-seat-stuck)                                              |
| `409 INTERVENTION_ACTIVE`                                      | Another case holds the seat in this chat                          | Work on that case, or end its intervention first                                                                             |

## Why it works this way

### Why staff read a chat only through a grant

**Enforced by** the doors in `lib/support/chat-doors.ts`, the strict audit in `readTranscriptPage()`, and `support_chat_access_shape` and `support_chat_access_append_only` in the migration `0_baseline_10_support_trust_guards`.

Staff need a sanctioned way to read a chat for a case, and the privacy copy promises that it is not done silently. So a read is tied to a case someone is working on, is short, carries a reason, leaves a record nobody can edit, and is followed by a notice.

| Considered                                                 | Why not                                                                                                                          |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Staff never read a chat, and the parties paste in excerpts | Replaced by the grant. Excerpts are still accepted as evidence                                                                   |
| Extend a live grant                                        | A longer need is a new grant with a new reason                                                                                   |
| Mark the channel's own data as "under review"              | The banner follows membership instead, so it cannot disagree with who is in the chat                                             |
| End an intervention when its chat is frozen                | A freeze is not always permanent: a new booking or a reactivated organisation can lift it, and the grant would have worked again |

## Where in code

- `lib/support/`: `chat-access.ts`, `chat-doors.ts`, `chat-access-end.ts`, `chat-sweep.ts`, `chat-transcript.ts`, `chat-notices.ts`, `evidence-parties.ts`; `schemas/support-chat.ts`.
- `lib/stream/`: `support-intervention.ts`, `support-boundary.ts`, `support-user.ts`; `lib/moderation/report-case.ts`.
- `app/api/support/cases/[caseId]/chat/`, `components/dashboard/backoffice/support/CaseChatPanel.tsx`, `components/chat/SupportInterventionBanner.tsx`.
- Tests: `__tests__/support/chat-doors.test.ts`, `chat-access-eligibility.test.ts`, `chat-transcript.test.ts`, `sla-sweep-chat-arm.test.ts`; `__tests__/stream/support-intervention.test.ts`, `support-boundary.test.ts`.

## Deprecated & Superseded Approaches

- Operators once held a global admin role at Stream and could mint a token for another user. Every account is now a plain `user`, and tokens are minted only for oneself.
- The chat list once counted every member, so a third one changed how a one-to-one chat looked. `partyMembers()` now leaves Familiarise Support out.
- Threats and scams were once filed under quality or "other". `SAFETY_CONCERN` now marks them urgent and verifies the safety and fraud bases.
