# ADR: An organisation deals with an expert's sessions before the expert leaves, and an expert who is out hosts none of them

- **Status**: Accepted by the owner on 22 December 2026. Supersedes the last sentence of decision 18 of [the collaborator record](2026-11-16-collaborators.md) (a trial kept its own expert, and joining a room did not ask).
- **Date**: 2026-12-22
- **Author**: Platform engineering
- **Related**: [Expert lifecycle](../enterprise/30-programs-and-lifecycle/03-expert-lifecycle.md), [Roles and permissions](../enterprise/00-foundations/04-roles-and-permissions.md), [acting on someone else's record](../authorization/02-acting-on-someone-elses-record.md)

## Context

An organisation owns plans, and each names one of its experts, who delivers it. A learner books the plan and that expert together. When the organisation ends its relationship with the expert, something has to happen to the bookings that are still open and to the plans that name them. The owner was asked whether the expert may still host what is already booked.

Zoom answers the same question at the same moment: before an administrator deletes a user, it asks who receives that user's meetings.

## Decision

1. **Sessions first, then the expert.** An organisation cannot remove an expert, suspend them or take their Expert persona away while they still host open bookings on its plans. The same holds when the expert leaves by themself. It cancels those bookings, which refunds the learners, or lets the sessions finish. The refusal is 409 `EXPERT_HOSTS_SESSIONS` and names each booking, and the members page links each one to its appointment page.
   - An Owner's `?force=true` still passes the other obligations (program seats, money in progress, the member's own sessions as a learner). It never passes this one.
   - **Open** means a session ahead or whose room has not ended (the host's extension included), a session being moved, an unanswered or unpaid request that still holds its time, a paid mentorship with sessions left to book, a class that has sessions left to place or a make-up to give (`classOwesUntimedSession`, built on `classIsFinished`, the rule that completes a class; a missed session with a live or held session of the same number is made up and owes nothing; the cancel reads the same function, and is refused only while a session's room is on or, for a paid class, while a void waits for its verdict), and a booked trial. Who paid does not matter: the plan's organisation decides, not the booking's tag. A finished booking, a draft event and a lapsed checkout do not count. A voided consultation does not count either, because its remedy refunds it.
   - **Enforced by** `assertHostsNoSessions` (`lib/enterprise/hosted-sessions.ts`), called in the transaction of the removal (`lib/enterprise/member-removal.ts`) and of the member edit (`app/api/organizations/[orgId]/members/[memberId]/route.ts`).

2. **Once out, the expert hosts none of the organisation's sessions.** `mayHostSession` (`lib/enterprise/membership-guards.ts`) is asked wherever a host is admitted: `resolveMeetingAccess` (join, end, extend, go live, stage, questions, recording consent), the reopen route, the start of a recording, and the call's member list when a room is created. The plan's own expert must be an active expert member; a co-host or crew member must not be suspended there, and a guest expert with no membership is admitted as before. A trial on an organisation's plan follows the same rule for its room, its reschedule and its cancel. A suspension also takes the member's team places out of rooms that are already open: `suspendTeamPlacesInTx` (`lib/collaborators/ending.ts`) writes the same `COLLAB_REVOKE` order a removal writes, in the suspending transaction, and the sweep finishes what Stream refused. The place on the team stays, so a reinstated member gets their role back on the next join. Chat already followed membership (`desiredChatChannelStates`).
   - The expert's own plans, and their work for another organisation, read nothing here.

3. **A plan nobody can host is not sold.** The removal, suspension or loss of persona archives the expert's plans at that organisation in the same transaction, so every list, page and checkout that already hides an archived plan hides them. The write that creates a booking asks again: checkout inside its commit (`assertPlanExpertStandsInTx`), a request and a trial through `holdOrgPlanHostInTx` (`lib/booking/expert-standing.ts`). The learner reads "no longer offered" (`PLAN_ARCHIVED`), and nothing about the expert.
   - Making a suspended expert active again puts back exactly the plans the suspension withdrew. The audit row carries the instant (`plansWithdrawnAt`), so a plan the organisation archived itself stays archived. After a removal, nothing comes back by itself: the organisation restores plans from Catalog once the expert has rejoined. Catalog lists consultation and mentorship plans for that, where the organisation owns any.
   - The catalog refuses to restore a plan whose expert is not active (409 `PLAN_EXPERT_NOT_ACTIVE`).

4. **A booking made at the same moment cannot slip through.** The removal and the member edit are Serializable. Checkout is Serializable too, so when the two cross, Postgres aborts one and its retry sees the other. The request and trial doors are Read Committed: they write the membership row (a no-op update), so a removal that waited for one gets a serialization failure and reads again. A share lock would not do: the waiting removal would keep the snapshot it took before the booking committed.
   - `__tests__/db/enterprise/expert-offboarding.db.test.ts` runs both races on real Postgres.

5. **The organisation can cancel what it is asked to clear.** The appointment page now shows Cancel to an operator with `catalog.manage` on every booking on the organisation's own plans, including a webinar or class, a trial, and a booking the learner paid for. `mayCancelForOrg` (`lib/booking/org-actor.ts`) and the cancel routes apply one rule.
   - **The organisation's cancel is never the expert's.** Whatever the kind of booking, a member who cancels for the organisation gives nobody a strike, and neither the booking page nor a notice names the plan's expert, even when that member used to be the expert. The learner's refund does not change.
   - **A trial counts as a cancel by the host's side.** The learner is refunded in full whatever the notice, by the same path as the expert's own cancel; the learner and the expert are told once each; the expert gets no strike, and the booking does not read as cancelled by them, even when the member who cancels is a former expert of the plan. The trial's own door decides it (`resolveTrialCancelActor`, `lib/trials/cancel-actor.ts`). An organisation that only pays for the trial, a former or suspended member and a manager of another organisation may not.
   - The trial's page opens in the organisation's dashboard for `catalog.manage` holders only. Trials stay out of the organisation's lists.
   - A cancel by the learner, the expert and the organisation at the same moment gives one cancel and one refund: the status moves once in Postgres, and the others get a 409.

A ban or suspension by our own administrators is a different event. It cancels and refunds by itself, and is unchanged.

## Options not chosen

- **Let the expert finish what is booked.** The organisation has ended the relationship and would still have that person in a room with its learners.
- **Cancel and refund everything automatically on removal.** One click would move money on many bookings, and the organisation might prefer to let tomorrow's session run.
- **Hand the sessions to another expert.** Nothing in the code can change who delivers a booking, and the learner chose the expert. It stays possible as later work.
- **Filter unhostable plans in every list by a live membership read.** Prisma cannot compare the plan's expert with the member's in one filter, and twenty readers would each have to remember it. The archive flag is already read by all of them.

## Consequences

- An organisation cannot remove an expert at once while a session is booked. In an urgent case it cancels the bookings first, or asks our support team.
- A booking with an open payment dispute cannot be cancelled, so it holds the expert until the dispute is decided or the session is over.

## Deprecated & Superseded Approaches

- **Forcing past upcoming sessions.** `?force=true` removed an expert with sessions still booked. It no longer does.
- **Only the expert, the learner or platform staff could cancel a trial.** The organisation was asked to clear a booking it could not end. It now cancels the trial itself.
- **`isNamedExpertOfPlan` for 1:1 and mentorship only, with trials and rooms exempt.** Both now ask.
