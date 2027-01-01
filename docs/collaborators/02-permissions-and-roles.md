---
title: Collaborators — permissions and roles
type: reference
status: live
last-reviewed: 2026-12-28
---

# Collaborators: permissions and roles

This page answers three questions: who may change a plan's team, what each audience is shown, and what each role may do in the live room and in chat. Every answer is derived from the `Collaborator` row at the time of the request; nothing is cached on the user.

## Who the caller is

`resolveCollaborationViewer(db, ref, userId)` in `lib/collaborators/viewer.ts` is the one place that decides what a signed-in user is to a plan's team. Routes never repeat the check. It returns one of five kinds:

| Kind        | Who                                                                                                                                                                                                                                                                                      |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manager`   | Via `owner`: the plan has an owning expert and it is the caller. On an organisation's plan the owner must also be an active expert member of that organisation (`isActiveOrgExpert`). Via `org`: the caller holds an active membership of the plan's organisation with `catalog.manage`. |
| `presenter` | The caller holds the plan's accepted `PRESENTER` row.                                                                                                                                                                                                                                    |
| `crew`      | The caller holds an accepted `CREW` row on the plan.                                                                                                                                                                                                                                     |
| `invitee`   | The caller holds a `PENDING` row on the plan.                                                                                                                                                                                                                                            |
| `none`      | Anyone else.                                                                                                                                                                                                                                                                             |

On an organisation's plan an accepted collaborator that organisation has suspended is `none` until reinstated (`mayHostSession`), and their row stays. They may still leave: the leave route asks for the caller's own row, not the viewer. A pending invitation still shows; accepting it reads their standing again.

A manager also carries `canWrite`. It is true on a personal plan, and on an organisation's plan only while the organisation is `ACTIVE`. An organisation that is not active can be read by its managers and not changed; a `DEACTIVATED` organisation has no manager at all. `requireManager` (`lib/api/collaborations/http.ts`) turns both into a 403 `FORBIDDEN` with a sentence that says which.

The owner comparison only ever matches a plan that has an owning expert, so a plan owned by an organisation alone is managed through the `org` path and by nobody else. An operator who has no expert profile can invite; the row then records no inviting profile (`invitedById` is null).

## Who sees what

| Audience                                                                                    | Team list                                                             | Shares                           | Attendee list and attendance   | What an attendee paid |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------- | ------------------------------ | --------------------- |
| Manager, the plan's own expert                                                              | Every live row: invitations and the team.                             | Every share.                     | Yes                            | Yes                   |
| Manager, for the plan's organisation                                                        | Every live row: invitations and the team.                             | Every share.                     | Yes                            | Not on the roster     |
| Presenter                                                                                   | Their own row and the accepted team.                                  | Their own. A peer's is withheld. | Yes                            | No                    |
| Crew                                                                                        | Their own row and the accepted team.                                  | Their own. A peer's is withheld. | No                             | No                    |
| Invitee                                                                                     | Their own invitation and the accepted team, never another invitation. | Their own. A peer's is withheld. | No                             | No                    |
| An organisation member admitted to the roster by `operations.read` alone (the support role) | Refused with 403.                                                     | None                             | The roster, without attendance | No                    |
| Any other signed-in user                                                                    | Refused with 403.                                                     | None                             | No                             | No                    |
| The public and learners                                                                     | Accepted collaborators' role and public profile.                      | None                             | No                             | No                    |

What enforces each column:

- **Team list and shares.** `projectTeamForViewer` builds the list for the caller's kind from one select (`COLLABORATOR_VIEW_SELECT`), which carries a name and a picture and no contact detail. `toManagerView` keeps every share; `toTeamView` keeps the caller's own and sets a peer's `revenueShareBps` to `null`. A withheld share is `null`, never `0`, so a screen cannot mistake "not shown" for "nothing". A pending row also carries `expiresAt`, the time it lapses.
- **Attendee list and attendance.** `seesAttendees(viewer)` is true for a manager and a presenter. The attendance route (`app/api/appointments/[appointmentId]/occurrences/[occurrenceId]/attendance/route.ts`) answers "not found" to anyone else on the team.
- **Collaborators' email addresses.** Only the plan's manager receives them, on the roster. The roster route cuts them from its answer for every other reader (`teamForReader`), platform staff included, in both places the team is carried. Everyone else reads a name, a picture and a role, and a co-presenter reaches the others in the team chat.
- **Attendee payments.** `seesAttendeePayments(viewer, orgRole)` is the one rule: true for a manager, and for a member of the plan's organisation whose active role holds `audit.read.money` (owner, maintainer, billing admin) when the reader passes that role. A viewer the team rule does not know is never enough. The roster route (`handleGroupParticipantsGet` in `lib/api/participants/group-participants-route.ts`) sends `seatPayments` to platform staff, the plan's own expert and a presenter whose organisation role reads money. Anyone it admits for the plan's organisation alone gets no price, and email addresses masked unless their role holds `dataExports.people` ([who joined, for the host organisation](../enterprise/20-iam-and-security/05-what-organisations-see.md#who-joined-for-the-host-organisation)). A billing admin does not open attendee lists: the roster is an operations surface, and money stays on the billing and payout pages. The role's money permission counts only for someone the roster admits another way (as a presenter, say). For example, IIT Madras's billing admin gets "not found" on the roster of its webinar, and reads what the seats paid under Billing. The appointment detail route (`app/api/scheduling/appointments/[appointmentId]/route.ts`) passes no role: it returns every row to a manager, seats without payments to a presenter, and neither to crew.
- **Public pages.** The public plan loaders select `planCollaboratorScalars` (`lib/api/plans/expert-projection.ts`): the row's id and role beside the expert's public profile fields. No share, no inviter and no timestamp leaves the server on a public response. A public surface lists only the accepted collaborators whose own expert page is public, the rule `isPublicExpertProfile` in `lib/profiles/public-profile.ts` (verified and not deleted). The webinar and class list APIs and `/explore/programs` filter in the query (`publicExpertProfileWhere`); the plan pages and the by-id plan GETs filter through `planTeamForViewer` (`lib/api/plans/public-team.ts`), which keeps the whole team for the plan's manager, a member of its team and an operator. For example, a class hosted by a verified expert with a verified guest lecturer and a guest lecturer waiting for verification shows the public one team member, while the host, either lecturer and support staff see both. A by-id answer for a plan with such a member is never shared by the CDN, and no public collaborator payload carries a user id.

## What each role may do

The labels and the "can" lines the screens and emails show come from `ROLE_INFO` in `lib/collaborators/roles.ts`; no other label map exists. The table below is what the gates do.

| Role                                                    | Group         | In the live room, on joining                                                         | Host controls (record, end for everyone) | Session chat         | Team chat | Learners may message them directly |
| ------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------ | ---------------------------------------- | -------------------- | --------- | ---------------------------------- |
| `CO_HOST`, `CO_INSTRUCTOR`                              | Presenter     | Call role `co_presenter`; publishes audio, video and screen.                         | Yes                                      | Member and moderator | Member    | Yes                                |
| `GUEST_SPEAKER`, `GUEST_LECTURER`, `TEACHING_ASSISTANT` | Speaking crew | Call role `call_member`; publishes audio, video and screen.                          | No                                       | Member               | Member    | No                                 |
| `MODERATOR`                                             | Support crew  | Call role `viewer`; joins as an attendee, publishing nothing until brought on stage. | No                                       | Member and moderator | Member    | No                                 |
| `TECHNICAL_SUPPORT`, `CONTENT_CREATOR`                  | Support crew  | Call role `viewer`; joins as an attendee, publishing nothing until brought on stage. | No                                       | Member               | Member    | No                                 |

What enforces each column:

- **Starting the broadcast.** The plan's host may start a webinar or class at any time its room is open. A presenter may start it from the booked start time on, so learners do not wait for a late host. For example, a webinar booked for 18:00 IST opens its room to both at 17:45: until 18:00 only the host has the **Start the webinar** button, and the co-host reads who can start it and from when. A session that names no expert (an organisation's plan with no owning expert and nobody assigned) has no host to start it early, so its presenter may. `resolveMeetingAccess` marks a presenter who must wait (`startsLiveAtBookedTime`); the go-live route refuses them with `before_start`, and the join answer carries the session's current start as `startsLiveFrom`, because Stream's copy of it stays old when a session moves.
- **The room.** `resolveMeetingAccess` (`lib/meetings/access.ts`) reads the caller's accepted row for the session's plan and grants a presenter the `host` meeting role and crew the `participant` role. On an organisation's plan it admits nobody that organisation has suspended (`mayHostSession`). The join route (`app/api/meetings/[meetingId]/join/route.ts`) then writes the call role shown; `viewer` holds no publishing grant. The details are in [05 — Stream video](05-stream-video-integration.md).
- **Brought on stage.** The stage route (`app/api/meetings/[meetingId]/stage/route.ts`) accepts a member of the plan's current team as its target, so a host can give support crew the floor the way they would an attendee.
- **Session chat.** Every accepted collaborator is a member of each of the plan's event channels. Presenters and the moderator role also receive Stream's `channel_moderator` role there (`MODERATOR_COLLABORATOR_ROLES` in `lib/stream/event-channel-service.ts`).
- **Team chat.** The plan's `collab-` channel holds the host and every accepted collaborator. See [04 — Stream chat](04-stream-chat-integration.md).
- **Direct messages.** A learner with a seat may open a direct message with the host or the plan's presenter; crew are not offered.
- **Nobody on a team is a learner.** A collaborator holds no seat, is not counted against capacity, and cannot be invited or accept while they hold a learner's seat on the plan (`assertHoldsNoSeat`, refusal `HOLDS_A_SEAT`).

No collaborator of any role can change the plan, its price, its schedule or its team. Those belong to the manager.

## Joining a team

An expert can be invited, and can accept, only while all of the following hold. `readStanding` and the checks around it in `lib/collaborators/service.ts` run inside the invite transaction and again inside the accept transaction, because standing can change between the two.

- The plan exists and is not archived (`PLAN_ARCHIVED`).
- The expert is not the plan's host and is not the person sending the invitation.
- Their profile exists, is not deleted, and their account is not erased.
- Their profile is verified.
- Their account is not under a ban that is in force. A suspension that has run out no longer counts.
- They are resident in India for tax purposes, because earnings cannot yet be paid to a non-resident.
- No organisation holds them exclusively, unless it owns the plan. An `ACTIVE` membership with `isExclusive` refuses every other plan, another organisation's included, even one they also teach for. Example: IIT Madras holds Angela exclusively, so a friend cannot invite her onto a webinar, and she still joins a team on IIT Madras's own webinar.
- They hold no learner's seat on the plan.

At invite, every standing failure gives the inviter the same answer, 400 `INVITEE_INELIGIBLE` with "This expert cannot be invited right now", so an invitation reveals nothing about another expert's account. At accept, the invitee is told the actual reason about their own account (`INVITEE_INELIGIBLE` or `NOT_PAYABLE`). They can always decline. A co-hosting accepted before the membership became exclusive keeps running.

A missing payout account does not block either step. The Collaborations page warns the expert on the invitation and on the accepted card that earnings cannot be paid out until one is verified (`payoutAccountReady` from `getMyCollaborations` in `lib/collaborators/queries.ts`).

## Standing

A collaborator who loses the standing above after joining is taken off every team, and every invitation they hold is withdrawn. Each path calls `endCollaborationsForUser` (`lib/collaborators/ending.ts`) inside its own transaction, which ends each live row as `REMOVED` through the one ending function, so the Stream revocation is owed in the same commit.

| Event                                                       | Where                                                        | `endedByUserId`      |
| ----------------------------------------------------------- | ------------------------------------------------------------ | -------------------- |
| A permanent ban                                             | `lib/moderation/side-effects.ts` (`USER_BANNED`)             | The staff member     |
| A profile un-verified by moderation                         | `lib/moderation/side-effects.ts` (`PROFILE_UNVERIFIED`)      | The staff member     |
| Erasure, admin-processed or self-service                    | `lib/compliance/erasure/scrub-user.ts`                       | null                 |
| The expert deactivates or deletes their own profile         | `app/api/user/experts/[id]/route.ts`                         | The expert           |
| Removal from an organisation, for that organisation's plans | `endOrgCollaborations` in `lib/enterprise/member-removal.ts` | Whoever removed them |

A suspension with an end date is not on the list. The account cannot sign in while it runs and keeps its place on every team, so the terms it agreed survive a sanction that expires.

An erasure that is processing a request records the Stream access to take back in that request's outbox, which covers everything the erased user held, so it tells the ending function not to write a second order (`ownRevocationQueue`). A scrub with no request to process has no outbox, so each ending writes the ordinary `COLLAB_REVOKE` order and the scrub drives it once after the commit.

### When the organisation closes

Deactivating an organisation is final, so its webinar and class plans keep no team: every invitation and every team place on them ends as `REMOVED` with no `endedByUserId`, and each person gets the removal notice. Room, chat and attendee-list access goes with it through the ordinary revocation. Money is untouched: a seat captured before the ending keeps its split. Suspending an organisation ends nothing.

The two doors are the admin's **Deactivate** and an owner's delete that keeps the organisation. Each calls `endClosedOrganisationTeams` (`lib/collaborators/closed-organisation.ts`) once its transaction has committed, and that ends one row per transaction, because an organisation with many plans would outlast the deactivation's own transaction. What a door leaves (a crash, its time limit, an accept that crossed it) is found again by the organisation's status, and the daily collaborator sweep (`sweepCollaborations`) ends it. An organisation that is already deactivated is therefore never deleted outright: a delete that meets the deactivation half-way is refused with "Organization has been deactivated". An untouched organisation that is deleted outright gives its plans back to their experts, so their teams stay.

For example, LearnPro closes with eight plans and fourteen people on their teams. The deactivation commits at once, the fourteen are told and taken out of the chats and rooms within seconds, and a co-host whose share of a seat sold in the morning is waiting still receives it.

## Deprecated & Superseded Approaches

- **Three copies of the owner and organisation check** (in the member handlers, the plan route and the list query). Replaced by `resolveCollaborationViewer`.
- **Peers shown with a share of zero.** Replaced by a withheld (`null`) share.
- **Crew joining with full publishing rights, or all crew joining muted.** Replaced by the speaking and support split.
- **Ending collaborations on any suspension.** Only a permanent loss of standing ends them.
- **`assertInviteeEligible` and `assertNotAttendee`.** Replaced by `readStanding` and `assertHoldsNoSeat`, which answer with a `CollaborationError`.
