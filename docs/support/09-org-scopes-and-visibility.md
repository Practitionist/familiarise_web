---
title: Organization scopes and visibility
type: reference
band: domain
audience: sde2
status: live
last-reviewed: 2026-12-27
---

# Organization scopes and visibility

This page answers one question: who can see which case, and where? It ends with how support sits beside private feedback and public reviews.

Every case has an **ownership scope**. A `PERSONAL` case belongs to its submitter, which is the customer even when staff file it for them. An `ORG_OPERATIONS` or `ORG_BILLING` case belongs to an organisation: whoever holds the matching permission today may work on it, not the person who filed it. A booking's organisation tag never grants access to a personal case.

## Scopes

| Scope            | Who reads and writes the transcript                                                              | Permission                       |
| ---------------- | ------------------------------------------------------------------------------------------------ | -------------------------------- |
| `PERSONAL`       | The submitter and platform operators                                                             | none                             |
| `ORG_OPERATIONS` | Any `ACTIVE` member whose role holds the permission: `OWNER`, `MAINTAINER`, `MANAGER`, `SUPPORT` | `supportCases.operations.manage` |
| `ORG_BILLING`    | The same, for `OWNER`, `MAINTAINER`, `BILLING_ADMIN`                                             | `supportCases.billing.manage`    |

`caseOwnershipPermission()` in `lib/support/case-access.ts` maps scope to permission, and `ORG_PERMISSIONS` in `lib/auth/org-permissions.ts` grants it. The database requires an organisation on every non-personal case. Platform operators (`STAFF` and `ADMIN`, through `tickets.manage`) correspond on every case.

Case notices go to the same people who correspond (`caseCorrespondentIds()`). A case that an outside complainant filed without an account (`externalRequesterEmail` set) is staff-only and appears in no customer or organisation list.

## What a viewer gets

Look for the three outcomes of opening a case: the full view, a summary, or 404.

```mermaid
flowchart TD
  accTitle: What a viewer gets when opening a case
  accDescr: Operators see everything, the submitter of a personal case and current permission holders of an organisation case see the customer view, the member a case was filed about sees a summary, and everyone else gets 404.
  V["Viewer opens a case"] --> S{"Holds tickets.manage?"}
  S -->|yes| Full["Staff view"]
  S -->|no| X{"Outside complainant?"}
  X -->|yes| NF["404"]
  X -->|no| P{"Personal scope?"}
  P -->|yes| Sub{"Submitter?"}
  P -->|no| G{"ACTIVE member with<br/>the permission?"}
  Sub -->|yes| C["Customer view"]
  G -->|yes| C
  Sub -->|no| R{"Filed about them<br/>by someone else?"}
  G -->|no| R
  R -->|yes| M["Summary only"]
  R -->|no| NF
```

| Outcome       | What it holds                                                                                                                                                                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Staff view    | Everything, including internal notes. The callback number needs `users.read`, and payment, refund and invoice subjects need `payments.read`                                                                                                          |
| Customer view | Public messages and a short timeline. No internal notes and no assignee. Only the submitter sees the callback number                                                                                                                                 |
| Summary only  | The title "Organization support case", reference, status, category and date. No messages and no description (`projectCaseForViewer()`); no payment or rating. Their own list adds the plan's title, the first start time and the organisation's name |
| 404           | Nothing. A member who filed an organisation case and then lost the permission lands here, even if the case was about them                                                                                                                            |

**Collaborators have no access to a case someone else opened.** A co-presenter or crew member of a webinar or class plan gets no list row, page, message, bell or email for it, because the access rules know only the submitter, organisation grants and staff. A complaint may be about them. Two other doors reach an accepted co-presenter and neither opens the case: an [evidence request](04-evidence-and-attachments.md) addressed to them, and the bell every party of a booking chat gets when staff read or join it ([chat access](06-chat-access-and-intervention.md)). The plan's host has no access to a learner's case either. A case a collaborator opened themselves is theirs like anyone's.

## Filing for an organisation

`POST /api/support/cases` checks, for a caller who is not staff:

| Filing                                     | Rule                                                                                                                                                                             |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An organisation scope                      | Needs the scope's permission on an `ACTIVE` membership, and an organisation id                                                                                                   |
| About another member                       | Only an `ACTIVE` `OWNER` or `MAINTAINER` may name them, and they must be `ACTIVE` in the same organisation. The case becomes `ORG_OPERATIONS`, so the member sees only a summary |
| With a payment                             | Only the filer's own payment, or for `ORG_BILLING` a payment billed to the organisation                                                                                          |
| A personal request "about" an organisation | The member must be `ACTIVE`. The tag does not make the organisation a correspondent                                                                                              |

When staff file a personal case for a customer, the customer is the submitter.

## What each surface shows

| Surface                                               | Gate                  | Shows                                                                                                                                                                                                                                               |
| ----------------------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Support cases" on a learner, expert or org-workspace | Signed in             | The viewer's personal cases and cases filed about them (`ownership=personal` on `GET /api/support/requests`). Operators see only their own                                                                                                          |
| Organisation "Cases"                                  | `supportRequests.org` | Organisation-scope cases the viewer may work on, with subject and metadata (`.../support-tickets`)                                                                                                                                                  |
| Organisation "Members’ sessions"                      | `operations.read`     | Booking-linked cases as metadata only, including the member's name, never a message. A row opens the case only if the viewer may correspond; otherwise **Raise it** opens the organisation's own request about that booking (`.../support-threads`) |
| Organisation "Your answer needed"                     | The named recipient   | Requests addressed to the viewer for bookings the organisation sponsors or hosts                                                                                                                                                                    |
| Back-office inbox                                     | `tickets.manage`      | Every case                                                                                                                                                                                                                                          |

The activity feed lists a personal case only if its category is not in `ORG_SENSITIVE_PERSONAL_CATEGORIES` (`lib/support/case-access.ts`). A case in that list is added to a single count, `withheld.sensitivePersonal`, without the member's name. Feeds return an explicit column list with no message text. Organisation admins never read booking chats: chat routes need the operator permission `supportChat.read`. What an organisation sees across the product is in [what organisations see](../enterprise/20-iam-and-security/05-what-organisations-see.md).

## Inbox and case pages

A case has one address. `lib/support/case-key.ts` writes `c_<caseId>` for a case and `b_<appointmentId>` for booking help that has no case yet, so "Get help" has a stable page before the first message.

- Bells and emails link to `/dashboard/support/c_<id>`, which sends each viewer to their own tree: staff to the admin or staff inbox, an organisation-scope case to the organisation dashboard, anyone else to their own dashboard. A viewer who cannot see the case gets 404.
- Every user tree (learner, expert, organisation, org-workspace) has a page per request at `.../support/requests/<caseKey>`.
- The back office has one inbox at `.../support`, with a case at `.../support/c_<id>`. Views and filters live in the URL, 25 cases a page and up to 1,000 rows deep.
- The inbox routes under `/api/staff/support-inbox` need `tickets.manage`, and responses are not cached. The case workspace adds contact details only with `users.read`, the payment card only with `payments.read` and error links only with `engineering.escalate`; recommendations and payout holds also need `payments.read`. A role without one of these still sees the rest.
- The composer keeps the reply and the private note as separate drafts. Its **Insert** menu offers saved replies and help articles.
- One sheet remains: `PlatformSupportSheet`, for a person whose chat is unavailable and for starting a platform request. Every existing request opens as a page.

The layout of the inbox is in the [support index](README.md#back-office-inbox-layout).

## Why it works this way

### Why organisation access follows membership

**Enforced by** `canCorrespondOnCase()`, which reads the `ACTIVE` membership on every call.

A tag on a booking or the fact that someone filed a case is not a permission. When a filer leaves, the other permission holders carry on with the full transcript and no handover is needed.

### Why one inbox and a URL for every request

**Enforced by** `lib/support/case-key.ts` and the routes above.

| Considered                             | Why not                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------- |
| Separate ticket and conversation lists | One problem could be worked twice, and staff had no single view of what needs a reply |
| A drawer over the current page         | It cannot be linked, bookmarked or opened from a notification                         |

## Worked example

IIT Madras sponsors and hosts a class taught by Hannah Anderson. Priya Anderson attends and is also a `LEARNER` member of IIT Madras.

1. On Monday 11 January 2027 at 18:00 IST Priya asks for help: the session ended early. Her case is `PERSONAL` with category `QUALITY_COMPLAINT`. IIT Madras's `MANAGER` sees the activity feed's withheld count go up, never her name or words. Staff ask Hannah and IIT Madras's `SUPPORT` member for evidence, and each sees only their own question.
2. IIT Madras's `OWNER` files a billing question about an invoice. It is `ORG_BILLING`: the `BILLING_ADMIN` and `MAINTAINER` can read and reply, the `MANAGER` cannot.
3. The `OWNER` files about Priya's missed sessions, naming her. The case becomes `ORG_OPERATIONS`. Priya sees only the summary; the `OWNER`, `MAINTAINER`, `MANAGER` and `SUPPORT` members correspond.
4. The `OWNER` leaves. Their membership is no longer `ACTIVE`, so both organisation cases disappear for them, and the `MAINTAINER` continues them.

## Support beside feedback and reviews

A **rating** is about a conversation, a **review** is about a person and a **case** is about a problem.

| Rail             | Model                                  | Who sees it                                                                                          | Home                                        |
| ---------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Private feedback | `AppointmentFeedback`                  | The rater sees score and note, the rated party the score, an organisation an aggregate above a floor | [feedback](../feedback/README.md)           |
| Public review    | `ExpertReview`, `ExpertReviewRevision` | Public on the expert's profile; staff moderate it                                                    | [reviews](../reviews/README.md)             |
| Support case     | `SupportCase`                          | The scopes above                                                                                     | this folder                                 |
| Support CSAT     | `SupportCase.csatRating`               | Staff reporting only                                                                                 | [case lifecycle](02-case-lifecycle.md#csat) |

A moderation action on a review or a rating can be appealed through a support case (`MODERATION_APPEAL`). The operator who took the action may decide it only with a self-review reason ([decisions and appeals](03-decisions-appeals-and-supersede.md#appeals)).

## Where in code

- `lib/support/case-access.ts`: `canCorrespondOnCase()`, `caseCorrespondentIds()`, `visibleCaseAccess()`, `projectCaseForViewer()`, `ORG_SENSITIVE_PERSONAL_CATEGORIES`.
- `lib/support/about-org.ts`, `evidence-parties.ts`, `evidence-scope.ts`, `case-key.ts`, `inbox-query.ts`, `case-workspace.ts`.
- `lib/auth/org-permissions.ts`, `lib/auth/backoffice-permissions.ts`.
- `app/api/support/cases/route.ts`, `app/api/organizations/[orgId]/support-threads/route.ts`, `app/api/organizations/[orgId]/support-tickets/route.ts`, `app/api/staff/support-inbox/`.
- Tests: `__tests__/support/case-access.test.ts`, `__tests__/support/own-case-read.test.ts`, `__tests__/security/org-support-threads-sensitive.test.ts`, `__tests__/security/org-scope-payload-allowlist.test.ts`.

## Deprecated & Superseded Approaches

- Co-presenters could once read and reply to a case on their booking. A complaint may be about them, so they now have no access.
- Tickets and per-appointment threads were stored apart, with ownership implied by where a message lived. The `/support-threads` route, `SupportThreadCategory` and the unused `threads.manage` surface keep the old name.
- Access was once inferred from a booking's organisation tag; the scope column decides now.
- Organisation cases were once tied to the filer; access is now re-read from current memberships.
- The customer view once showed operator controls such as "Record organization handover"; the two views are now separate components.
- Cases once opened in a drawer, under `t_` and `s_` addresses.
