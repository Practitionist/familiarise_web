---
title: What organisations see
type: explanation
audience: engineers adding a field, a list or a page that an organisation role can reach
status: live
last-reviewed: 2026-12-24
---

# What organisations see

**An organisation may see that a session happened. It may not see what happened in it.** The first part is its operational record. The second belongs to the people who were in the session, and no organisation role reaches it. Which role holds which key is in [roles and permissions](../00-foundations/04-roles-and-permissions.md).

A person sees content because they took part, never because of their role. An owner who attends or delivers a session sees it as any participant does.

## Metadata and content

| About a member's session  | An organisation can see                                                                                                                                                             | It never gets                                                                                   |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| The booking               | Names and email addresses, type, plan title, times, status (a payer waits for [the attendance](#when-a-paying-organisation-learns-the-attendance)), an open reschedule, when booked | Request notes, cancellation reason, the plan's long description                                 |
| Feedback and rating       | Only the aggregate below                                                                                                                                                            | Anyone's rating or comment                                                                      |
| Recording                 | That it exists: title, status, length, date                                                                                                                                         | Anything that plays it: no URL, storage path, thumbnail, preview or Stream recording id         |
| Session documents         | How many threads there are, open and done                                                                                                                                           | The file, its name, the review note, a link to it, its storage path, the uploader's description |
| Chat                      | With `messaging.read`: channel names, member counts, last activity, and a log of calls with each recording's status and length                                                      | A message. The Messages page shows only the channels the viewer belongs to                      |
| Support case              | Type of problem, status, channel, times, the member's name, the plan title                                                                                                          | The transcript, or a preview of it                                                              |
| Calendar, when allocating | Which times of the expert are taken                                                                                                                                                 | What the taken blocks are                                                                       |

- **Money is not on the session.** Lists and the session page carry no price; only the person about to cancel is shown the refund estimate. Money is on Billing, invoices and reimbursements, behind keys that `SUPPORT` does not hold.
- **The plan title crosses.** It is free text by the expert and could reveal a topic. A roster with no session names is not usable, and the title is already public listing copy.
- **Recordings of a webinar or class on the organisation's own plan** can be renamed or deleted by its `catalog.manage` holders, never those of a one-to-one. They still cannot play them.
- **Support.** A member's personal complaints in sensitive categories are only counted (`withheld`), so admins cannot tell who raised them. A payer is not told of [a "No show" complaint](#a-no-show-complaint) before it is settled. An operator with `operations.read` may open their **own** thread on an organisation booking, for `ORG_ADMIN_DISPUTE` or `SPONSORSHIP_BILLING`, and reads nobody else's ([support scopes](../../support/09-org-scopes-and-visibility.md)).
- **Call and channel reads are audited** (`STREAM_CALLS_EXPORTED`, `STREAM_CHANNELS_EXPORTED`). The call log offers no playback, behind a flag or otherwise. Only the Messages page opens a chat connection.
- **Platform staff are not the member's employer.** They do read a support transcript, to answer a case that has reached a person.
- **No organisation surface shows** a member's signed-in devices, a booking's audit timeline, or content in a notification sent to its roster.

## Mine and Everyone

Appointments and the Library (Documents, Recordings) each have two views.

| View     | Who                                                                           | Shows                                                                                       |
| -------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Mine     | Any active or suspended member                                                | Their own sessions, attended or delivered, with their files                                 |
| Everyone | An active member with `operations.read` (owner, maintainer, manager, support) | The organisation's bookings. In the Library, counts only, and each row links to the session |

The Everyone view of the Library ignores text search and the person and source filters, because a match on a file name or a participant would confirm content the view never shows. Type, date and status filters still apply. Appointments also has an Unscheduled tab (`appointments.unscheduled.read`) for bookings that are paid and have no time yet.

Lists that take `?orgScope=` follow the same line. Look for which queries make the caller a participant.

```mermaid
flowchart TB
  accTitle: Which fields a scoped list returns
  accDescr: Personal and own-rows scopes restrict the query to sessions the caller took part in and return participant fields. Organisation-wide and platform scopes read other people's sessions and return metadata only.
  Q["Recording or<br/>document list"]
  S{"Resolved scope?"}
  P["personal, orgMember:<br/>the caller took part"]
  O["org, all:<br/>other people's sessions"]
  F["Participant select:<br/>file details"]
  M["Metadata select"]
  Q --> S
  S --> P
  S --> O
  P --> F
  O --> M
```

A member without `operations.read` who names the organisation gets `orgMember`, their own rows ([scope](../00-foundations/04-roles-and-permissions.md#which-rows-a-list-returns)). The metadata and participant selects are explicit allowlists in `lib/api/scope/list-recordings.ts` and `list-documents.ts`. For documents the organisation-wide scope has a narrower select still, without the file name or the review note, which only the back office's platform scope adds; content fields are optional in the result type, so a caller has to handle their absence. Playing a recording goes through `GET /api/stream/recordings/[recordingId]`, which answers an organisation role with metadata only.

## Which bookings are the organisation's

A tag is not ownership. Checkout also tags a booking the member paid for by card. `orgOwnedAppointmentWhere` (`lib/api/scope/list-appointments.ts`) counts a booking when the organisation is not deactivated and either

- it is tagged to the organisation **and** has no payment, or was paid from the organisation's money (a `WALLET`, `INVOICE_ACCRUAL` or `LICENSE` leg), or
- it is on a plan the organisation hosts, whoever paid.

So a personally paid, tagged booking on somebody else's plan is not the organisation's. Lists, the No time yet queue, the Library and the session page all use this one rule.

A trial on a mentorship plan the organisation owns shows on the Everyone list and the session page only (`orgPlanTrialWhere`): who, when, which plan and the status. Its files, recordings, notes and price stay with the learner and the expert.

## The operator's session page

`/dashboard/organization/[orgId]/appointments/[appointmentId]` shows the attendee their own detail, else the expert theirs, else an operator the metadata the lists show: title, type, status, expert, attendee and session times. From it the funding organisation may cancel or ask to reschedule a one-to-one it paid for, and the plan's organisation may cancel any booking on its plan, a trial included. Everyone else gets "not found", which does not confirm the booking exists.

## A group seat belongs to whoever paid for it

One webinar or class can seat people from several organisations and people buying for themselves. Each seat records a payer organisation only when that organisation's money paid (`seatPayerOrganizationId`), and feedback and support use the seat's organisation, not the host's. So a rating from someone who bought their own seat never reaches the host's quality figures.

For its own members' seats in sessions hosted elsewhere, Appointments › Everyone shows the member, the session title, the date and, once it is final, whether they attended. It names no other attendee and says nothing else about the host. Every checkout and registration page for a webinar or class says: "This is a group session; other participants may attend from other organisations or independently." No consent record rides on that line.

## When a paying organisation learns the attendance

An organisation that **pays for a session and does not host it** learns whether its member came only when nobody can report the result any more: 48 hours after it is recorded, and later if a complaint sent to our team in that time is not settled yet. Until then it reads "Waiting for confirmation". The host of the session keeps its own view, also when it pays as well.

```mermaid
flowchart TD
  accTitle: What an organisation reads of a past session
  accDescr: A host reads the verdict as written. A payer waits until the verdict is final, then reads attended or missed.
  S["Session ended"] --> H{"Is it on this<br/>organisation's plan?"}
  H -->|"yes, the host"| V["The verdict<br/>as written"]
  H -->|"no, only pays"| F{"Verdict final?"}
  F -->|"not yet"| W["Waiting for<br/>confirmation"]
  F -->|"yes"| A["Attended, or Missed<br/>and why"]
```

| The result                               | Final when                                                   |
| ---------------------------------------- | ------------------------------------------------------------ |
| Held                                     | The report window closes, 48 hours after `outcomeAt`         |
| Learner absent, expert absent, cut short | It is confirmed (`outcomeConfirmedAt`), early or late        |
| Parked for a person, or not judged       | A person decides                                             |
| Any result staff set                     | At once                                                      |
| A platform outage                        | At once: it blames nobody, and says nothing about the member |
| Any of these, with a complaint in time   | Our team closes the complaint, or settles the result         |

**Example.** A sponsor pays ₹800 of a ₹1,000 session, Monday 10:00 to 11:00. At 17:30 it is recorded as held. The sponsor reads "Waiting for confirmation" until Wednesday 17:30, then "Attended". If the member writes to our team on Tuesday that the expert never came, it keeps waiting until our team has answered.

`lib/booking/payer-attendance.ts` holds the one rule, and the server applies it before an answer leaves. While a result is open, every answer is the same whatever was recorded:

- **The Everyone list and the session page:** the status, each session, the calls and the last-changed time. The status filter lists the booking under Confirmed.
- **Recordings**, which exist only when a session was held: the Library, the recordings list, the count on the page and the call log.
- **Cancel, its quote and a move** of an ended one-to-one (`SESSION_AWAITS_CONFIRMATION`).
- **Seats paid for elsewhere** read "waiting for confirmation", then "attended", "missed" or "not held".
- **A complaint about whether the session took place**: Support, its counts and the overview leave it out, the count of withheld requests too.

### A "No show" complaint

A member (or the expert) who reports that somebody did not come opens a support case. The paying organisation learns nothing of it until the result is final **and** the case is settled: our team resolved or closed it, or settled the result after it came in. Then Support lists it with the member's name and the outcome, for example "No Show", "outcome: Expert never joined"; what came back is on Billing. Nobody at an organisation reads its words.

`lib/support/payer-no-show-cases.ts` decides which cases these are and asks `payer-attendance.ts` whether they are settled:

- **Counted as one:** a personal case filed as `NO_SHOW` or `EXPERT_NO_SHOW`, or whose answer said that somebody came or did not (`flowReason`), even when its subject changed later. A request from the general help form stays anonymous afterwards too: it joins the withheld count.
- **Not counted as one:** billing, technical, conduct, quality, a late start and an early end. They show or stay withheld as before.
- **The session it is about** is the one it names, else those that had begun when it was filed, so a later session of a plan does not hide an earlier case again.
- **It also holds the attendance** when our team got it before the result was final and still has it open. The payer keeps reading "Waiting for confirmation" everywhere, after the 48 hours too. A conversation with the help guide that the person never sent to us holds nothing, and neither does a case reopened after the payer was told.
- **Sent after the result was final**, it changes nothing in what the payer already reads. Only the case stays hidden until it is settled.
- **The host** of the session lists the case at once, because its side has to answer.

Money is not held back: an invoice line, a programme's use and a refund say what was charged or returned.

## Who joined, for the host organisation

`/dashboard/organization/[orgId]/appointments/participants/{webinars|classes}/[eventId]` lists everyone who joined one webinar or class. It opens from Offerings, in the menu of the offering. It is the expert's own roster (`components/events/EventRoster.tsx`) on the same routes, and only the **host** has it: the organisation on the event's plan (`hostsGroupEvent`). An organisation that only pays for seats, another organisation and a member without the role all get "not found", on the page and from each route.

| Role                  | Reads the list | Email addresses       | Removes a person | Is told where a refund goes |
| --------------------- | -------------- | --------------------- | ---------------- | --------------------------- |
| Owner, maintainer     | Yes            | Whole                 | Yes              | Yes                         |
| Manager               | Yes            | `a***@school.example` | Yes              | Yes                         |
| Support               | Yes            | `a***@school.example` | No               | No                          |
| Billing admin, member | No             | None                  | No               | No                          |

- **Keys.** Read: `catalog.manage` or `operations.read`. Remove: `catalog.manage` or `appointments.actForOrg.cancel`. Whole addresses: `dataExports.people`, whose holders may already export people's data. They are in `lib/enterprise/host-roster.ts`, and the server masks the rest (`rosterReach`).
- **No price.** The answer carries no amount. Before a removal, a manager sees whether its refund goes to the learner, to the learner's credits or to the organisation that paid, which is not named.
- **Someone who also gives the session** (its own expert, or an accepted presenter) reads what the expert's page shows.
- **Removal** asks for a reason and is logged as `EVENT_LEARNER_REMOVED`. One that support has not decided on reads "Removal under review", and only support lets a person back ([removal](../../booking/27-leaving-removal-and-freezes.md#3-organiser-removal)). Pay held meanwhile is on the payout pages.

### Why a sponsor has no such list

**Decided** 31 December 2026 by the owner. The host needs the list to run its session. A sponsor would learn from it whether its own people came, so that list comes later, and members must be told first that their organisation sees their attendance.

## The quality aggregate

`GET /api/organizations/[orgId]/feedback-summary` (`quality.read`) is the one place a rating reaches an organisation: averages of its learners' per-call ratings, all time, last 30 days and per expert, by name. A rating removed by moderation, or put down to a platform fault, is left out. Nothing is shown below **5 different people**, not even the count. Hidden groups must themselves reach 5 people, so that subtraction reveals nobody, and the 30-day figure is withheld when 1 to 4 people answered only outside it. The floor is a constant in code that no organisation can lower. The arithmetic is in [the org quality signal](../../feedback/02-org-quality-signal.md).

## Worked example

Priya Anderson of Wipro has the one-hour consultation with Aarav Anderson from [the enterprise design](../../start-here/07-enterprise-system-design.md#5-one-cross-organisation-booking): Monday 26 October 2026, 10:00 to 11:00 IST, on Wipro's invoice (the platform is assumed to be GST-registered). Samantha Anderson is Wipro's `OWNER` and was not in it.

| Samantha looks at                   | She gets                                                                                |
| ----------------------------------- | --------------------------------------------------------------------------------------- |
| Appointments › Everyone             | Priya's name, the plan title, 26 October 10:00 IST and the status                       |
| The session page                    | The same, with Aarav named. Nothing Priya wrote                                         |
| Library, after Priya uploads a CV   | One thread, open. No file                                                               |
| Library, after a recorded hour      | One recording, 60 minutes. No playback                                                  |
| The quality card, one rating so far | No average and no count                                                                 |
| Billing, after the monthly invoice  | A line "Sponsored session" with a booking reference, ₹1,180.00 (118,000 paise) with tax |

Had Priya paid by her own card with Wipro's tag on the booking, none of the session rows would be Wipro's.

## Decisions

### Why an organisation sees that a session happened and not what happened in it

**Enforced by** the select allowlists, `orgOwnedAppointmentWhere`, `requireOrgAccess` and the tests below.

The organisation pays, and its programme seats already show what each member has used, so hiding which sessions took place would protect little. But sessions include career coaching, and a member who thinks their employer can watch will use the product differently or not at all. These two pull apart only if visibility is one switch.

| Considered                                               | Why not                                                                                                                         |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Let an owner open content, with an audit row             | The log deters browsing only if someone reads it, and it does not change what a member must assume. A dispute goes to support   |
| Let the expert opt a session in                          | The most flexible answer, and right for an organisation-wide training. It needs a new field for a workflow nobody has asked for |
| Narrow the metadata: drop `SUPPORT`, or show totals only | Removes the ability to act without removing the ability to know. Triage without seeing the session is only escalation           |

The accepted cost is that an organisation looking into a complaint cannot collect evidence itself and opens a support ticket. Platform staff's document list also stops at metadata; giving the back office a file should be a deliberate decision.

**Look again when** a customer with a regulated training duty needs attested proof of what was covered. The expert opt-in is then the design to reach for.

### Why a response is shaped on the server

**Decided** 27 September 2026. **Enforced by** each route and read below.

A response must already fit the caller's role before it leaves the server. Hiding a field in a component is not a substitute, because the value is still in the network response.

| Response                               | How it is shaped                                                                                                               | Where                                            |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| Organisation details, on every page    | Balance and credit limit only with `billing.read`, bank details only with `payouts.read`; a suspended member gets a short form | `redactOrgDetailsForRole`, `suspendedOrgDetails` |
| Analytics                              | Money removed without `billing.read`, earnings without `payouts.read`                                                          | `orgAnalyticsForRole`                            |
| Member list                            | Payout recipient only with `payouts.read`                                                                                      | members route                                    |
| Programme seats                        | Without `programs.read`, only your own rows, without spend                                                                     | assignment routes                                |
| Domain claims and SSO                  | DNS token only with `identity.manage`; the client secret to nobody                                                             | domain-claim and SSO routes                      |
| Audit feed and data exports            | Rows and bundles by key                                                                                                        | `auditRowScope`, `canHandleExportKind`           |
| Recordings, documents, support threads | Metadata allowlist unless the caller took part                                                                                 | the list helpers and support-threads route       |

The rejected alternative is to send every field and let the page choose what to draw.

### Why a payer waits for the attendance

**Decided** January 2027 by the owner. **Enforced by** `readOpenVerdicts()`. A first result can be wrong, and a learner has 48 hours to say so. An employer that reads "missed" on the first evening acts on it before the correction. A complaint waits for the same moment, because it would tell the same thing earlier and name the member while nothing is decided. The delay costs the payer two days and no money. Hiding attendance from payers for good was rejected: it is part of what they pay for.

## Tests that hold this

| Test                                                          | Holds                                                                    |
| ------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `__tests__/security/org-scope-payload-allowlist.test.ts`      | No content field in a metadata select, no `include`, no support messages |
| `__tests__/dashboard/org-library-everyone-scope.test.ts`      | Library Everyone: ownership rule and ignored filters                     |
| `__tests__/security/org-appointment-detail-ownership.test.ts` | The session page checks the booking and the viewer                       |
| `__tests__/security/org-sponsor-event-visibility.test.ts`     | Only the sponsor's own seats                                             |
| `__tests__/db/enterprise/payer-final-attendance.db.test.ts`   | A payer's answers do not change with an open result or a complaint on it |
| `__tests__/db/enterprise/org-host-roster.db.test.ts`          | Who joined: the host's roles, masked addresses, nothing for anyone else  |
| `__tests__/security/org-support-threads-sensitive.test.ts`    | Sensitive complaints are counted, not listed                             |
| `__tests__/security/novu-payload-allowlist.test.ts`           | Roster notifications carry no content                                    |
| `__tests__/stream/recording-operator-access.test.ts`          | The call export names nothing that reaches the media                     |
| `__tests__/enterprise/org-quality-cohorts.test.ts`            | The floor and both suppression rules                                     |

A new field on an organisation-facing list is a change to this rule. Add it to a metadata select only if it says that something happened, not what.

## Where in code

- `lib/api/scope/`, `lib/library/library-route.ts`, `lib/library/library-query.ts`
- `lib/data/document-library.ts`, `recording-library.ts`, `org-sponsored-seats.ts`
- `app/dashboard/organization/[orgId]/appointments/`, `app/dashboard/organization/[orgId]/messages/page.tsx`
- `app/api/organizations/[orgId]/support-threads/route.ts`, `app/api/organizations/[orgId]/feedback-summary/route.ts`, `app/api/organizations/[orgId]/stream/`
- `lib/booking/payer-attendance.ts`, `lib/booking/misses.ts`, `lib/support/payer-no-show-cases.ts`
- `lib/enterprise/host-roster.ts`, `lib/booking/org-seat-removal.ts`, `lib/api/participants/group-participants-route.ts`
- `lib/enterprise/quality-thresholds.ts`, `lib/booking/participants.ts`, `lib/booking/org-actor.ts`

## Deprecated & Superseded Approaches

- **Whole-row `include` on the organisation's recording and document lists,** which sent media links and file paths that the page did not draw.
- **The call export returning a recording's signed link.** It returns metadata only.
- **No session page at all for operators,** and Everyone rows that linked nowhere.
- **Attributing a group seat to the booking's organisation,** which credited a host with another organisation's feedback.
- **A quality floor of 3 ratings.** It is 5 different people.
- Code comments that say "ADR 20" mean this page.
