---
title: Acting on someone else's record
type: explanation
audience: engineers changing a route that reads or writes another person's booking, plan or profile
status: live
last-reviewed: 2026-12-24
---

# Acting on someone else's record

This page answers one question: what may staff, an admin or an organisation do to a learner's or expert's bookings, plans and profile. A **party** to a booking is its learner or its expert, and on the cancel route also an operator of the plan's host organisation. An operator here is a `STAFF` or `ADMIN` account. On the booking routes below, a role never stands in for being a party.

## 1. Changing a booking

An operator who is not a party changes no request or trial status through the routes the parties use. Declining a paid request or cancelling a trial refunds the buyer, and those routes ask no fresh sign-in, apply no staff limit and write no operator audit row. Operators act from the back office instead.

```mermaid
flowchart TB
  accTitle: Who may use the participant booking routes
  accDescr: A party keeps their own rights even if they are also staff. A non-party operator is refused unless the request carries the grant of the audited back-office door. Anyone else is not a participant.
  R["Cancel, decline, approve<br/>or trial status"] --> P{"A party?"}
  P -->|"yes"| OWN["Party's own rights"]
  P -->|"no"| O{"STAFF or ADMIN?"}
  O -->|"no"| ORG["Organisation actor<br/>or 403"]
  O -->|"yes"| G{"Request carries the<br/>back-office grant?"}
  G -->|"yes"| PASS["Runs, bounded<br/>and audited"]
  G -->|"no"| NO["403 PLATFORM_CANCEL_<br/>DOOR_REQUIRED"]
```

Sweeps and moderation do not go through these handlers. Party identity is judged before the role, so a staff member who bought the booking, or is its expert, keeps a party's rights. `platformCancelDoorRefusal` (`lib/booking/platform-cancel.ts`) is the one check, applied before anything is written:

| Route                                                                        | Refuses a non-party operator on          |
| ---------------------------------------------------------------------------- | ---------------------------------------- |
| `POST /api/appointments/[appointmentId]/cancel`                              | Every cancel                             |
| `/api/bookings/consultations/[id]`, `/api/bookings/mentorships/[id]` `PATCH` | Every status, approval included          |
| `/api/bookings/consultations`, `/api/bookings/mentorships` `PATCH`           | The decline, the only status they accept |
| `/api/trials/[trialId]` `PATCH` and `DELETE`                                 | Every status and the cancel              |

The back office has two doors, both `withOpsAction` routes that need a fresh sign-in and a reason:

- **Cancel** (`appointments.cancelForPlatform`, `POST /api/staff/appointments/[appointmentId]/cancel`). The operator types `CANCEL`. It runs the participant cancel under a grant for that one request. It is refused during maintenance, staff refunds are bounded per payment and per day, and the price is the expert-side tier, which refunds in full under the platform defaults ([cancellation](../booking/08-cancellation-flow.md)). It never cancels a trial: its learner or expert ends it. On a paid trial still to be held, the booking page shows operators an **End trial** button that is switched off, with the reason beside it: "Not available yet. Ask an admin." No route stands behind it. An admin's incident refund is not a general way to end one: it applies only to a session hit by a platform problem.
- **Reschedule** (`appointments.manage`, `.../reschedule`). It releases the time so the expert places a new one ([rescheduling](../booking/07-rescheduling-flow.md)).

**Example.** Priya Anderson has a paid request with Grace Anderson, ₹1,180.00 (118,000 paise), still pending. `qa-staff-1` opens Grace's dashboard from the back office and presses Decline: 403. From the booking's Ops panel they use Cancel booking, type `CANCEL` and confirm it is them. Priya is refunded in full and an `OpsActionLog` row records who and why.

### Why no staff approval or decline on the ordinary routes

**Decided** 13 November 2026 by the owner.

| Considered                                             | Why not                                                |
| ------------------------------------------------------ | ------------------------------------------------------ |
| Step-up and limits inside each participant handler     | Copies the back-office door into every handler         |
| Let non-party staff approve on the ordinary routes     | Reopens the routes the rule closes                     |
| A staff door for trials, or approval on the staff door | Deferred; it can be added if operators come to need it |

### Withdrawing a reschedule

An open reschedule may be withdrawn by whoever opened it, while they still act for the side they opened it from. A move an organisation actor opened may also be withdrawn by anyone acting for that same side. The learner side is the buyer or an admin of the paying organisation; the expert side is the plan's expert or a host-organisation operator, and for a trial its own expert (`rescheduleWithdrawAuthority`, `lib/booking/reschedule-withdraw.ts`). Someone who has since lost that side gets 403 `NO_LONGER_A_PARTY`, and a learner suspended in the funding organisation 403 `MEMBERSHIP_SUSPENDED`. Anyone else gets the same 404 as "no open request", so ids cannot be probed.

## 2. What an organisation may do

An organisation acts through its matrix keys on [roles and permissions](../enterprise/00-foundations/04-roles-and-permissions.md#what-an-organisation-may-reach), which lists what it may reach. Two rules matter for another person's record:

- **The named expert of an organisation plan** acts as its expert only while an `ACTIVE` member there with the `EXPERT` persona (`isNamedExpertOfPlan`, `orgPlanEditRefusal`, `lib/enterprise/membership-guards.ts`). Without that, an edit of the plan answers 403 `NOT_ACTIVE_ORG_EXPERT`, and nothing is written. A personal plan is unaffected and reads no membership. Creating an organisation plan applies the same test to the expert it names. The same standing decides the plan's materials (`hostMaterialWhere`), an update or delete of one webinar or class, its pinned recording source, and on a webinar or class plan every recording write: rename, delete, upload and stop.
- **A co-host the organisation has suspended** keeps their place on the team and may leave it, and reads and changes nothing of that plan until reinstated (`mayHostSession`, `notSuspendedByPlanOrgWhere`). Who may watch a recording does not follow this rule.
- **Materials.** A holder of `materials.manage.orgPlan` manages the materials of the organisation's own plans.
- **A meeting room.** A call without host details gives nobody host controls (`app/meetings/[id]/session-info.ts`).

**Example.** Hannah Anderson is the expert on a LearnPro Academy webinar plan. While her membership there is `ACTIVE` she edits its title and price. Once LearnPro removes her the same edit answers 403, and LearnPro's managers still manage the plan's materials.

### Why the expert must still be active

Reserving price and publishing for organisation managers needs an organisation-side plan editor that does not exist. Refusing every expert edit of an organisation plan would stop the person who keeps the plan current.

## 3. Reading a learner

| Reader                     | The learner's profile route | The learner inside a booking read |
| -------------------------- | --------------------------- | --------------------------------- |
| The learner, or `ADMIN`    | Whole                       | Whole                             |
| `STAFF` who is not a party | The public profile shape    | Ids, name and image only          |
| `STAFF` who is a party     | The public profile shape    | Whole                             |
| Anyone else                | 403                         | Parties only                      |

The learner-only fields are about me, goals, career stage, skills, budget preference and billing state. The reduced read applies to `GET /api/user/learners` and `.../[id]` (`publicProfileUserSelect`), and to the consultation, mentorship, trial and scheduling-appointment reads and the server-rendered expert appointments page (`publicRequester`, `withPublicRequesterForStaff`, `lib/booking/list-selects.ts`). An operator can still open a learner's dashboard: its layout needs only the name.

**One exception.** The back-office **Awaiting payment** panel (`GET /api/dashboard/admin/approval-payments`, key `appointments.manage`) keeps each learner's contact email, because staff use it to chase an unpaid approval. It carries no learner-only field.

### Why staff read the public shape

**Decided** 13 November 2026 by the owner. Keeping operator access and only adding an audit row would leave staff able to read a learner's private fields, and owner-only reads would break the operator's view of a learner's dashboard.

## 4. Editing a profile

| Route                                        | Who may write                                                                                                                                                                                                                                  |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PATCH` and `DELETE /api/user/learners/[id]` | The learner only. Operators erase accounts through the DPDP request queue                                                                                                                                                                      |
| `PUT` and `PATCH /api/user/[id]`             | The owner, or an `ADMIN` with a fresh sign-in and an audit row. Never role or email. A new photo must be in that person's own storage folder or on a sign-in provider's photo host (`isAllowedProfileImage`); the saved one always saves again |
| `DELETE /api/user/[id]`                      | The owner only, with a fresh sign-in                                                                                                                                                                                                           |

An admin's edit of another user writes one `OpsActionLog` row (`user.profile.update` or `user.background.update`, under `users.moderate`) in the same transaction, naming the fields written and not their values. No screen sends such an edit today; the rule binds the API. Learner profiles are created by onboarding and membership joins, never by an operator posting one.

## 5. Plans by id and invitations

- A draft or archived plan read by its id answers 404 to everyone but its expert, who can still preview it (`canViewPlanById`, `canViewPlanDetail`, `lib/data/plan-viewable.ts`). A failed session lookup on a hidden plan is a 503, so an outage never reads as hidden. The 1:1 and mentorship reads do not use `planDetailResponse`, which puts a public plan in a shared cache, because they are also the editor's own reads.
- `GET /api/invitations/preview` is public. It takes the invitation's random token, is limited to 30 a minute per IP, returns only the organisation name, logo, role label and expiry, and answers one 410 for unknown, expired or used.

## 6. Opening someone's dashboard

An operator reads a learner or expert dashboard only on a recorded reason. The reason is one `OpsActionLog` row, `user.view-dashboard`, naming the person, the kind of dashboard and why. It opens that one dashboard to that one operator for 60 minutes.

```mermaid
flowchart TD
  accTitle: How an operator opens someone's dashboard
  accDescr: The guard looks for the operator's own recorded view from the last hour. With one, the page opens. Without one, the person's back-office page opens its reason box, and the recorded reason leads back to the page first asked for.
  A["Operator opens a page under<br/>/dashboard/expert/[id] or /dashboard/learner/[id]"] --> G{"Own recorded view of this person<br/>and this kind, under an hour old?"}
  G -- yes --> P["The page opens"]
  G -- no --> B["Person's page in the operator's own tree,<br/>reason box open"]
  B -- "reason given: one audit row" --> A
```

| Part                | Where                                                                                                                                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The guard           | `requirePersonalProfileAccess()` on every page that reads by the id in its URL, and `requirePersonalDashboard()` in the trees' four server layouts, which covers the pages that read nothing themselves   |
| The read            | `readOperatorView()`: the owner and the operator's last row in one statement, once per render. An owner and a stranger cost no read                                                                       |
| The end of the hour | Moving between pages does not run a layout again, so `OperatorViewWindow` refetches the route on the first page opened after the hour, and the guard asks again                                           |
| The way back        | The page asked for travels as `returnTo`. `POST /api/admin/users/[userId]/view-dashboard` answers it only when it is a path of this site under that dashboard, and otherwise answers the dashboard's home |

The guard covers pages. An API route that an operator may call keeps its own check, and calling one directly leaves no view row.

## 7. A row for every change an operator makes

Every write a staff member or an admin can make leaves a row that says who made it, what changed and when. Which row depends on the route.

| The write                                                 | Its row                                                                                                                                           |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| A back-office route                                       | `OpsActionLog` from `withOpsAction`, or `recordOpsAction` on the write's own transaction                                                          |
| A route its owner also uses                               | `OpsActionLog` from `lib/backoffice/shared-route-log.ts`, only when an operator made the change. The owner's own change writes none               |
| A call to Stream or an email, which no transaction holds  | The same row, written right after the call with `after.status` `SUCCEEDED` or `FAILED`                                                            |
| A support case, or a seat or approval an operator removes | The record's own history: `SupportCaseEvent`, the message row or `BookingStatusHistory`, each naming the operator in the change's own transaction |

The row commits with the change, so neither exists without the other, and a refused change leaves none. It holds ids, field names, states and dates, and never what a person wrote. A route that asks for no reason records "No reason given".

**Example.** `qa-staff-1` rewrites the notes of a trial booked with Grace Anderson. The log reads `trial.update` on that trial, by `qa-staff-1`, with `fields: ["notes"]`, and the notes themselves stay out of it. When Grace edits the same notes, no row is written.

`__tests__/backoffice/back-office-writes-are-logged.test.ts` follows every write route and server action through the functions it calls and fails on one that an operator may use and that reaches no log. A write left out on purpose is listed there with its reason.

## Where in code

- `lib/auth/personal-dashboard-access.ts`, `lib/auth/operator-view-read.ts`, `lib/dashboard/profile-access.ts`, `lib/dashboard/dashboard-view.ts`, `components/dashboard/OperatorViewWindow.tsx`.
- `lib/backoffice/shared-route-log.ts`, `lib/backoffice/ops-action-log.ts`.
- `lib/booking/platform-cancel.ts`, `reschedule-side.ts`, `reschedule-withdraw.ts`, `list-selects.ts`, `app/api/staff/appointments/`.
- `lib/enterprise/membership-guards.ts`, `app/api/plans/shared/materials-handler.ts`.
- `app/api/user/learners/`, `app/api/user/[id]/route.ts`, `lib/data/expert-appointments.ts`, `lib/data/plan-viewable.ts`, `app/api/invitations/preview/route.ts`.

## Deprecated & Superseded Approaches

- **A logged button as the only record of opening a dashboard.** It handed out the address, and typing the address left no trace.
- **A privileged role standing in for a party** on the decline and trial routes, which refunded with no limit or audit row.
- **The plan's expert as the only test** for editing an organisation plan.
- **The whole learner profile for every operator**, operator edits of it, and an unused create endpoint.
- **A reschedule withdraw that checked only who had opened it.**
- **The invitation id as the preview token**: it is now a separate random column.
