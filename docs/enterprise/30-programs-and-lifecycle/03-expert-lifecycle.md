---
title: Expert lifecycle
type: explanation
band: 30-programs-and-lifecycle
audience: engineers changing how an expert joins, is paid or leaves a host organisation
status: live
last-reviewed: 2026-12-24
---

# Expert lifecycle

An organisation's expert is a member of a host organisation (`canHost = true`) with the `EXPERT` persona. The role is separate and says what the person may do as an operator ([roles and permissions](../00-foundations/04-roles-and-permissions.md)). Their `ExpertProfile` stays their own: the membership links to it (`OrgMembership.expertProfileId`), and they keep selling and working for others as before. This page covers joining, being paid and leaving.

## Joining

There are two ways in, an invitation or SSO. There is no application queue, and nobody adds a member directly.

| Way in     | What it needs                                                                                                                                                                                                     |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Invitation | A host organisation (`EXPERT_REQUIRES_CANHOST`) and, at acceptance, an `ExpertProfile` that already exists, else 400 `NOT_AN_EXPERT`; the invitation page links to the expert set-up and the same link then works |
| SSO        | A pending expert invitation or an expert default persona. The join creates a placeholder profile if there is none ([joining](../20-iam-and-security/02-jit-and-session-refresh.md))                               |

Creating a host organisation also needs `ENABLE_HOST_ORGS` ([feature flags](06-feature-flags-and-rollout.md)). The membership is `ACTIVE` as soon as the person accepts, and the organisation approves nothing further. A removed member who accepts again gets the same row back, with the invitation's role and persona.

Membership and verification are separate. Only the platform verifies a profile, and until it does the expert is active in the organisation but not public. Look for which moves the organisation makes and which the platform makes.

```mermaid
stateDiagram-v2
  accTitle: Expert membership and platform verification
  accDescr: An expert joins by invitation or SSO as active, listed or unlisted by verification. The platform verifies. The organisation suspends, reactivates and removes. An invitation brings a removed expert back.
  [*] --> Unlisted: join, profile not verified
  [*] --> Listed: join, profile verified
  Unlisted --> Listed: platform verifies
  Unlisted --> Suspended: suspend
  Listed --> Suspended: suspend
  Suspended --> Listed: reactivate
  Unlisted --> Removed: remove or leave
  Listed --> Removed: remove or leave
  Suspended --> Removed: remove or leave
  Removed --> Listed: accept a new invitation
```

`Unlisted` and `Listed` are both `ACTIVE` memberships. A reactivated or returning expert whose profile is not verified is `Unlisted`. While unlisted, the organisation's plans that name the expert are hidden from the marketplace and the member catalogue and cannot be booked, and the Members page shows "Waiting for verification" ([public pages](05-public-pages-and-discovery.md)).

An organisation cannot vouch for an identity the platform is liable for, so accepting is not an approval step. Waiting for platform review before joining would also stop the expert from finishing their profile and schedule.

### Changing the persona

An expert cannot become a learner on the same membership, or the reverse (409 `ROLE_TRANSITION_BLOCKED`). Remove the member and invite them again with the new persona. A persona can be taken off a member only while they have no booking, seat, delivered session or earning there (409 `REMOVE_AND_REINVITE`). Adding the `EXPERT` persona to a member needs an existing profile.

## Who is paid

`payoutRecipient` is stored on the membership, not the profile, so one expert can be a freelancer for one organisation and salaried at another. It defaults to `SELF` on every join and every persona change.

| Value          | The expert's share                               | The organisation's share  |
| -------------- | ------------------------------------------------ | ------------------------- |
| `SELF`         | Becomes `ExpertEarnings`, paid to the expert     | Its `orgBps` of the price |
| `ORGANIZATION` | Added to `OrganizationEarnings`; expert gets nil | `orgBps` plus `expertBps` |

With `ORGANIZATION` the organisation pays its own person, through its own payroll. Only an `OWNER` or `BILLING_ADMIN` changes the value (`members.payoutRecipient.change`), from the member page or the Payouts page, and each change writes a `PAYOUT_RECIPIENT_CHANGED` audit row. The value is read when a booking's earnings are written and kept on them, so a later change rewrites no sale.

**Which organisation earns.** For a plan an organisation owns, 1:1 or group, that organisation comes first, if the expert is its member. Otherwise it is the expert's oldest active membership at an active host, so an expert's own plans also split with that organisation. A co-host's share has no such fallback: on a plan their organisation does not own it is theirs. No split happens while `ENABLE_HOST_ORGS` is off.

**Example.** A booking listed at ₹1,000.00 (100,000 paise) by a LearnPro Academy expert uses LearnPro's card of 10 % platform, 10 % organisation and 80 % expert. With `SELF`, the platform takes ₹100.00, LearnPro ₹100.00 and the expert ₹800.00. With `ORGANIZATION`, the platform takes ₹100.00, LearnPro ₹900.00 (90,000 paise) and the expert nothing. In the seed, IIT Madras's professors Andrew and Angela Anderson are `ORGANIZATION`, and Arjun Anderson on its external panel is `SELF`.

**Rate-card override.** `OrgMembership.rateCardOverrideId` gives one expert their own split, ahead of every other card ([rate cards](../../finance/50-b2b/03-rate-cards-and-overage.md)). It exists for a split negotiated with one expert. No route or screen writes it, so today it is set only in the database.

**`isIndependent`.** `ExpertProfile.isIndependent` is true while the expert has no `ACTIVE` expert membership at a host. Every membership write recomputes it (`recomputeExpertIsIndependent`), and the expert directory's independent or agency filter reads it. The "hosted by" badge does not: it reads the membership itself.

## Leaving

Removing, suspending, taking the Expert persona away and leaving all pass the same check. Look for what stops it, and what happens to the expert's plans after it.

```mermaid
flowchart TB
  accTitle: An expert's exit
  accDescr: An exit is refused while the expert hosts open bookings on the organisation's plans. Otherwise the membership changes and the plans are archived in one transaction, to be restored on reactivation or from the catalog.
  A["Remove, suspend, drop persona<br/>or leave"] --> B{"Open booking on an<br/>organisation plan?"}
  B -->|"yes"| X["409 EXPERT_HOSTS_SESSIONS,<br/>lists each booking"]
  X --> C["Cancel them or<br/>let them finish"]
  C --> A
  B -->|"no"| D["Change membership and<br/>archive the plans"]
  D --> E{"Suspended?"}
  E -->|"yes"| F["Reactivating restores<br/>those plans"]
  E -->|"no"| G["Restore from Catalog<br/>after they rejoin"]
```

An **open booking** is one on a plan the organisation owns that names this expert, whoever paid:

| It counts                                                                                 | It does not count                               |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------- |
| A session ahead, or one whose room has not reached its end, the host's extension included | A finished booking                              |
| A session released for a move and waiting for its new time                                | A draft webinar or class                        |
| A consultation request still open with no session booked yet                              | A lapsed checkout or request                    |
| A mentorship that is not over and has sessions left to book                               | A voided consultation, which its remedy refunds |
| A class with sessions left to place, or a missed one with neither a make-up nor a refund  | A place on someone else's team as a co-host     |
| A trial that is booked, with its session ahead                                            | A free extra session, even one still ahead      |

The expert leaves by themself from **My pay**, the page about their own arrangement (`LeaveOrganization.tsx`, which My program shares for learners). A refused exit stays on the page and lists what is still open, with a link to each. A person who leaves releases their own seats, but every other obligation still applies ([removing and leaving](../00-foundations/05-organization-lifecycle.md#removing-and-leaving)). There is no handover of a booking to another expert. In an urgent case the organisation cancels first, or asks our support team. A removed membership row is kept, because earnings and audit rows refer to it.

**Clearing the bookings.** The Members page links each booking to its appointment page, where a member with `catalog.manage` (`OWNER`, `MAINTAINER` or `MANAGER`) cancels it, including a webinar, a class, a trial or a booking the learner paid for (`mayCancelForOrg`). The organisation's cancel is never the expert's: the learner is refunded as when the host cancels, nobody gets a strike, and no page or notice names the expert. A cancel is refused from 15 minutes before a session until it ends, on a paid booking while a voided session waits for its verdict, and, for a consultation or mentorship, during an open payment dispute. Each of these holds the expert until it passes.

**A trial** cancelled by the organisation refunds the learner in full whatever the notice, and tells learner and expert once each (`resolveTrialCancelActor`). A member who booked the trial cancels as its learner. An organisation that only pays for a trial, a former or suspended member and a manager of another organisation cannot cancel it. The trial's page opens in the organisation's dashboard for `catalog.manage` holders only, and trials stay out of the organisation's lists. When the learner, the expert and the organisation cancel together, one wins, one refund is made and the others get a 409.

A ban or suspension by our own administrators is a different event: it cancels and refunds by itself.

**Plans leave sale.** The same transaction archives the expert's plans there (`withdrawExpertPlans`). Reactivating a suspended expert restores exactly those plans, and a plan the organisation archived itself stays archived. After a removal, nothing returns by itself: once the expert has rejoined, restore the plans from Catalog, which refuses while the expert is not active (409 `PLAN_EXPERT_NOT_ACTIVE`). Checkout, the request door and the trial door each ask again as they write, and answer `PLAN_ARCHIVED` ("no longer offered") without naming the expert.

**Once out, the expert hosts none of them.** `mayHostSession` is asked wherever a host is admitted: joining, ending, extending, going live, the stage, questions, recording consent and start, reopening, and the room's member list. The plan's own expert must be an active expert member. A co-host or crew member must not be suspended there, and a guest with no membership is admitted as before. An extra session follows its class or mentorship. A trial on the organisation's plan follows the same rule for its room, its reschedule and its cancel, and chat already follows membership. The plans and past bookings still name the expert, who can read them but can no longer approve, allocate, move, cancel or edit ([who the named expert is](../00-foundations/04-roles-and-permissions.md)). Their own plans and their work elsewhere are untouched.

**The sessions stay in the expert's list, and the booking page says why nothing works.** An expert who has left keeps seeing the organisation's webinars and classes that still name them, past and ahead. The booking page then reads "You have left LearnPro." and, while a session is ahead, "Ask them to name someone else for this session." (`organisationLeftByNamedExpert` in `lib/booking/org-actor.ts`, one read on the page and none in the list). A suspended expert has not left and sees no such line.

**Team places** on the organisation's webinar and class plans end on removal. A suspension keeps the place and takes the member out of rooms already open (`suspendTeamPlacesInTx`); the sweep finishes what Stream refused, and reinstating restores the role on the next join.

### Why an expert's sessions come before the expert

**Decided** 22 December 2026 by the owner. **Enforced by** `assertHostsNoSessions` (`lib/enterprise/hosted-sessions.ts`) for the exit and `mayHostSession` for the rooms.

A learner books a plan and its expert together. When the organisation ends the relationship, it deals with the open bookings first, and no role overrides this: an owner's `?force=true` passes the other obligations only.

**Both races are closed.** The removal and the member edit are Serializable, and so is checkout, so when they cross Postgres aborts one and its retry sees the other. The request and trial doors are Read Committed, so they write the membership row (a no-op update): a removal that waited for one then fails to serialise and reads again. A share lock would not do, because the waiting removal would keep the snapshot it took before the booking committed (`__tests__/db/enterprise/expert-offboarding.db.test.ts`).

| Considered                                  | Why not                                                                                  |
| ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Let the expert finish what is booked        | The organisation has ended the relationship and would still have them with its learners  |
| Cancel and refund everything on removal     | One click would move money on many bookings, and tomorrow's session might be wanted      |
| Hand the sessions to another expert         | Nothing can change who delivers a booking, and the learner chose the expert              |
| Filter plans in every list by a live lookup | One Prisma filter cannot compare the plan's expert with the member, twenty readers would |

The archive flag is already read by every list, so plans are archived instead.

**Example.** Suppose Aarav Anderson has a webinar on a LearnPro Academy plan on Thursday 14 January 2027 at 18:00 IST, with seats sold at ₹1,500.00 (150,000 paise). On Monday at 10:00 IST Daniel Anderson, LearnPro's owner, removes Aarav and gets `409 EXPERT_HOSTS_SESSIONS` naming the webinar. Daniel cancels it from its appointment page, every learner is refunded, and the removal then succeeds: Aarav's LearnPro plans leave sale, and his own plans stay on sale.

**Look again when** a booking can change its expert.

## Where in code

| What                      | Where                                                                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Accept and SSO join       | `app/api/organizations/invitations/accept/route.ts`, `lib/sso/jit-membership.ts`, `lib/api/organizations/membership-transitions.ts`                     |
| Guards                    | `lib/enterprise/membership-guards.ts`, `lib/enterprise/role-transitions.ts`                                                                             |
| Open bookings and plans   | `lib/enterprise/hosted-sessions.ts`, `lib/enterprise/expert-plans.ts`, `lib/booking/expert-standing.ts`                                                 |
| Exits                     | `lib/enterprise/member-removal.ts`, `app/api/organizations/[orgId]/members/[memberId]/route.ts`, `app/api/organizations/[orgId]/members/leave/route.ts` |
| Team places               | `lib/collaborators/ending.ts`                                                                                                                           |
| Organisation cancels      | `lib/booking/org-actor.ts`, `lib/booking/cancel-actor.ts`, `lib/trials/cancel-actor.ts`                                                                 |
| Payout routing and splits | `app/api/organizations/[orgId]/expert-payout-routing/route.ts`, `lib/payments/payouts/earnings-service.ts`                                              |

## Deprecated & Superseded Approaches

- **`EXPERT` as an `OrgRole`, and adding one with `POST /members`.** `EXPERT` is a persona and that route answers 405.
- **An in-organisation "apply to deliver" flow** on the membership row. If it returns, give it its own model rather than fields on `OrgMembership`.
- **Forcing past upcoming sessions.** `?force=true` once removed an expert with sessions booked.
- **Only the expert, the learner or staff could cancel a trial**, and trials and rooms ignored the expert's membership. Both now ask.
- **A new membership row on re-invitation.** The removed row is reactivated.
