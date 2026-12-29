---
title: Roles and permissions
type: reference
audience: engineers changing an organisation route, page or membership rule
status: live
last-reviewed: 2026-12-24
---

# Roles and permissions

Who may do what inside an organisation. A membership carries one **role** (`OrgRole`, six values) and at most one **persona** (`Persona`, `EXPERT` or `LEARNER`). The role decides what a person may do as an operator. The persona says which side of a session they sit on. Which role, persona and capability combinations can be invited is in [identity and organisation permutations](../../onboarding/02-identity-and-org-permutations.md).

## The six roles and the two personas

| Role            | Meaning                                                                        |
| --------------- | ------------------------------------------------------------------------------ |
| `OWNER`         | Everything, including the money, identity and deletion writes                  |
| `MAINTAINER`    | Governance below the owner: people, programmes and settings, but no money      |
| `BILLING_ADMIN` | The finance team: invoices, wallet, purchase orders, payouts and webhooks      |
| `MANAGER`       | Operations: delivery work, seats and reads, with read-only billing             |
| `SUPPORT`       | Triage reads across the organisation, with no money figures                    |
| `MEMBER`        | The floor. No management grant, and the database requires it to hold a persona |

`MAINTAINER` and `MEMBER` avoid a clash with `PlatformRole`, which has its own `ADMIN`. The display order in `ORG_ROLE_RANK` (`lib/auth/role-ranks.ts`) is `OWNER` 100, `MAINTAINER` 80, `BILLING_ADMIN` 70, `MANAGER` 60, `SUPPORT` 30, `MEMBER` 10. It only picks the most operator-like organisation to land a person on. It authorises nothing.

A persona is stored on the membership and links one profile. The database enforces both halves: `org_membership_persona_matches_profile` (an `EXPERT` row has an `ExpertProfile` and no `LearnerProfile`, and the reverse) and `org_membership_member_has_persona` (a `MEMBER` has a persona). Invitations carry the second rule too (`invitation_member_has_persona`). Any role may hold a persona: at Wipro, Samantha Anderson is an `OWNER` with the `LEARNER` persona, and at LearnPro Academy, Daniel Anderson is an `OWNER` with the `EXPERT` persona.

### Why every gate reads OrgMembership

**Enforced by** `requireOrgAccess` (`lib/auth-helpers.ts`), which reads `OrgMembership` and nothing else. BetterAuth's organization plugin is not mounted, so there is no `member` table beside it. SSO just-in-time joins write `OrgMembership` directly (`lib/sso/jit-membership.ts`).

The row carries a typed role, a status with a lifecycle, the persona with its profile link, and payout settings. A free-text role would turn a typo into a silent authorisation bug, and it cannot say suspended, removed or erased. Erasure under DPDP also needs a row that survives when the identifiers are scrubbed, so the financial trail stays.

| Considered                                           | Why not                                                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Gate on BetterAuth's `member` table and its `role`   | A free-text role, no `SUSPENDED`, `REMOVED` or `ERASED`, and erasure would have to delete the row |
| Add status, profile and payout columns to that table | The library's migrations own it, so a plugin upgrade could clobber governance columns             |

**Look again when** BetterAuth's member model grows typed roles and a lifecycle with suspension and an erasure tombstone.

### Why the model is OrgMembership

**Decided** 12 December 2026 by the owner. **Enforced by** the schema names and by `prisma/AGENTS.md`, which also forbids a `@@map` on a model.

The product will later sell a paid consumer plan that people will call a membership. The row that joins a person to an organisation must not share that word in the schema, the code or support. So the model, table, keys, indexes, `orgMembershipId` columns and the two persona CHECKs all say "org membership". It was one `_contract` migration, because the history gate refuses `RENAME` anywhere else, and such a folder applies only from a hand-started run that names it. The databases held only test data, so no expand-and-contract step was needed.

| Considered                                            | Why not                                                              |
| ----------------------------------------------------- | -------------------------------------------------------------------- |
| Add `OrgMembership`, copy the rows, drop `Membership` | No real data to protect, so one rename is enough                     |
| Rename the model but keep `membershipId` columns      | The ambiguous word would stay in every index and query               |
| `@@map("Membership")` on the new model                | A model has no map, and the old table name would stay in the catalog |

Names that are not the model kept the word: visible labels such as "Membership ended", the `/api/user/org-memberships` route and the `/members` pages, the `membership` object that `GET /api/organizations/[orgId]` builds by hand, the `membership:<id>` email references, the `membership` cursor key that `jobs/stream/wind-down-deactivated-orgs.ts` stores, error codes such as `MEMBERSHIP_SUSPENDED` and `ORG_MEMBERSHIP_REQUIRED`, and helper names. `OrgRole`, `Persona` and `NotificationCategory.ORG_MEMBERSHIP` already said "org". A Prisma `where` or `include` typed as a union is not checked key by key, so a rename like this must search those strings by hand.

## How a request is authorised

Every handler under `app/api/organizations/**` names a key from the matrix in `lib/auth/org-permissions.ts`. The sidebar, page guards and buttons read the same map through `useOrgRole().can`, so a tab does not show what its API then refuses. `__tests__/enterprise/org-route-matrix-pin.test.ts` fails on a rank comparison, or on a handler with no key and no allow-listed reason (self-service handlers such as accept, leave and own consent).

Read the gate from top to bottom. Every refusal stops there.

```mermaid
flowchart TB
  accTitle: requireOrgAccess gate order
  accDescr: A request passes session, organisation, capability, platform admin, membership and permission checks in that order, and each check has its own refusal.
  S["Session<br/>(401, 2FA; 409 if the page<br/>was for another user)"]
  O["Organisation exists<br/>(404)"]
  C["DEACTIVATED 403<br/>requireActive 409<br/>capability or funding 404"]
  A{"Platform<br/>ADMIN?"}
  R["readOnly gate: OWNER stub<br/>else 403 ADMIN_READ_ONLY"]
  M["Membership exists<br/>and is ACTIVE (403)"]
  P["Role or persona holds<br/>the key (403)"]
  OK["Allowed"]
  S --> O --> C --> A
  A -->|"yes"| R
  A -->|"no"| M --> P --> OK
```

- A missing key answers `Forbidden — your role does not grant <key>`. A list of keys means any one of them is enough.
- A suspended member passes only a gate marked `allowSuspended` that names no key. Otherwise the answer is `Membership is suspended`.
- `requireActive` answers `409 ORG_NOT_VERIFIED` for any status but `ACTIVE`, a `SUSPENDED` organisation included.
- A platform `ADMIN` reads organisations through a synthetic `OWNER` membership with id `__admin_stub_<userId>`, and writes only through the audited `/api/admin/*` doors. Platform `STAFF` has no shortcut here.
- Capability and funding gates (`canSponsor`, `canHost`, `requiresPO`, `fundingSource`) describe the organisation, so they stay outside the matrix.

**Example.** Olivia Anderson is a Wipro `MEMBER` with the `LEARNER` persona. The member directory answers her (`members.directory`), but the member list answers `403 Forbidden — your role does not grant members.read`.

### Why a matrix and not a rank ladder

**Enforced by** the pin test above, which also fixes the role sets that the retired rank gates resolved to.

Privilege is not one-dimensional. There is an operations track (`MANAGER`, `SUPPORT`) and a finance track (`BILLING_ADMIN`). `BILLING_ADMIN` (70) outranks `MANAGER` (60) yet sees less of operations, and `MAINTAINER` (80) outranks `BILLING_ADMIN` yet holds no money write. A comparison of ranks cannot say either.

| Considered                        | Why not                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------ |
| Rank floors (`MANAGER` or higher) | Admitted `BILLING_ADMIN` to operations surfaces and could not give `SUPPORT` its own reads |

## The permission matrix

The table mirrors `ORG_PERMISSIONS` key for key. Change the code first, then the row. A tick means the role holds the key. A tick is necessary but not always sufficient, because a route may also need a capability, an `ACTIVE` organisation or a fresh sign-in.

| Key                                   | Owner | Maintainer | Billing admin | Manager | Support | Member | What it gates                                                               |
| ------------------------------------- | :---: | :--------: | :-----------: | :-----: | :-----: | :----: | --------------------------------------------------------------------------- |
| `members.directory`                   |   ✓   |     ✓      |       ✓       |    ✓    |    ✓    |   ✓    | Names, avatars and role labels of active members                            |
| `members.read`                        |   ✓   |     ✓      |       —       |    ✓    |    ✓    |   —    | The member list and another member's detail                                 |
| `members.manage`                      |   ✓   |     ✓      |       —       |    —    |    —    |   —    | Change a role, persona, status or label; remove; read obligations           |
| `members.role.grant.operational`      |   ✓   |     ✓      |       —       |    —    |    —    |   —    | No code reads it; `members.manage` covers `MANAGER`, `SUPPORT`, `MEMBER`    |
| `members.role.grant.governance`       |   ✓   |     —      |       —       |    —    |    —    |   —    | Touch or grant `OWNER`, `MAINTAINER` or `BILLING_ADMIN`                     |
| `members.payoutRecipient.change`      |   ✓   |     —      |       ✓       |    —    |    —    |   —    | Where an expert's organisation share is paid                                |
| `members.remove.force`                |   ✓   |     —      |       —       |    —    |    —    |   —    | Remove past open obligations, never past hosted sessions                    |
| `invitations.manage`                  |   ✓   |     ✓      |       —       |    —    |    —    |   —    | List, send, resend, revoke and bulk-import invitations                      |
| `audit.read`                          |   ✓   |     ✓      |       ✓       |    ✓    |    ✓    |   —    | The Activity log, then filtered by the two keys below                       |
| `audit.read.ops`                      |   ✓   |     ✓      |       —       |    ✓    |    ✓    |   —    | Rows that are not money rows                                                |
| `audit.read.money`                    |   ✓   |     ✓      |       ✓       |    —    |    —    |   —    | Money rows                                                                  |
| `activity.read`                       |   ✓   |     ✓      |       —       |    ✓    |    —    |   —    | The home activity feed                                                      |
| `consent.read`                        |   ✓   |     ✓      |       —       |    ✓    |    —    |   —    | Other members' consent records (everyone reads their own)                   |
| `consent.requestWithdrawal`           |   ✓   |     ✓      |       —       |    ✓    |    —    |   —    | Record a withdrawal request; only the member grants or withdraws            |
| `settings.manage`                     |   ✓   |     ✓      |       —       |    —    |    —    |   —    | Settings, descriptive fields, branding assets, reading the refund policy    |
| `settings.ownerFields`                |   ✓   |     —      |       —       |    —    |    —    |   —    | Every field of the organisation record                                      |
| `settings.cancellationPolicy.publish` |   ✓   |     —      |       —       |    —    |    —    |   —    | Publish the organisation's cancellation policy                              |
| `settings.verification.resubmit`      |   ✓   |     ✓      |       —       |    —    |    —    |   —    | Resubmit after a rejected verification                                      |
| `org.delete`                          |   ✓   |     —      |       —       |    —    |    —    |   —    | Delete the organisation                                                     |
| `identity.read`                       |   ✓   |     ✓      |       —       |    —    |    —    |   —    | Read domain claims and SSO settings, never secrets                          |
| `identity.manage`                     |   ✓   |     —      |       —       |    —    |    —    |   —    | Claim, verify and release domains; write SSO (OIDC) settings                |
| `messaging.read`                      |   ✓   |     ✓      |       —       |    ✓    |    —    |   —    | The organisation's chat roster and call metadata                            |
| `contracts.read`                      |   ✓   |     ✓      |       ✓       |    —    |    —    |   —    | Read contracts                                                              |
| `contracts.manage`                    |   ✓   |     —      |       —       |    —    |    —    |   —    | Create, edit, end and supersede contracts                                   |
| `catalog.manage`                      |   ✓   |     ✓      |       —       |    ✓    |    —    |   —    | Offerings, digital products and collaborations of the organisation          |
| `materials.manage.orgPlan`            |   ✓   |     ✓      |       —       |    ✓    |    —    |   —    | Materials on organisation-owned plans only                                  |
| `programs.read`                       |   ✓   |     ✓      |       ✓       |    ✓    |    —    |   —    | Every programme with seats and spend (others see their own seats)           |
| `programs.assign`                     |   ✓   |     ✓      |       —       |    ✓    |    —    |   —    | Assign and unassign seats                                                   |
| `programs.manage`                     |   ✓   |     ✓      |       —       |    —    |    —    |   —    | Create, edit, pause, cancel, archive, delete and supersede programmes       |
| `programs.seat.period`                |   ✓   |     ✓      |       —       |    —    |    —    |   —    | Change a seat's period, which re-arms sponsored spend                       |
| `purchaseOrders.read`                 |   ✓   |     ✓      |       ✓       |    ✓    |    —    |   —    | Read purchase orders                                                        |
| `purchaseOrders.manage`               |   ✓   |     —      |       ✓       |    —    |    —    |   —    | Create, edit and delete purchase orders                                     |
| `billing.read`                        |   ✓   |     ✓      |       ✓       |    ✓    |    —    |   —    | Billing, invoices and their export, credit notes, wallet                    |
| `billing.manage`                      |   ✓   |     —      |       ✓       |    —    |    —    |   —    | Top up, pay or cancel a draft, billing email, terms, lower the credit limit |
| `billing.fundingSource.switch`        |   ✓   |     —      |       ✓       |    —    |    —    |   —    | Switch which rail checkout charges                                          |
| `payouts.read`                        |   ✓   |     ✓      |       ✓       |    —    |    —    |   —    | Earnings, payout batches and export, rate cards, payout account             |
| `payouts.manage`                      |   ✓   |     —      |       ✓       |    —    |    —    |   —    | Create or cancel a payout batch; write rate cards                           |
| `payouts.approve`                     |   ✓   |     —      |       ✓       |    —    |    —    |   —    | Approve a payout batch                                                      |
| `payouts.account.manage`              |   ✓   |     —      |       —       |    —    |    —    |   —    | Link, change or freeze the payout bank account                              |
| `reimbursements.read`                 |   ✓   |     ✓      |       ✓       |    ✓    |    —    |   —    | Reimbursements and their export                                             |
| `disputes.read`                       |   ✓   |     ✓      |       ✓       |    ✓    |    —    |   —    | Payment disputes                                                            |
| `integrations.manage`                 |   ✓   |     —      |       ✓       |    —    |    —    |   —    | Outbound webhooks, except member-data events                                |
| `webhooks.subscribe.memberEvents`     |   ✓   |     —      |       —       |    —    |    —    |   —    | Endpoints that carry member data                                            |
| `webhooks.rotateSecret`               |   ✓   |     —      |       —       |    —    |    —    |   —    | Rotate a signing secret                                                     |
| `webhooks.delete`                     |   ✓   |     —      |       —       |    —    |    —    |   —    | Delete an endpoint                                                          |
| `dataExports.people`                  |   ✓   |     ✓      |       —       |    —    |    —    |   —    | The people data bundle and the audit CSV                                    |
| `dataExports.finance`                 |   ✓   |     —      |       ✓       |    —    |    —    |   —    | The finance data bundle                                                     |
| `operations.read`                     |   ✓   |     ✓      |       —       |    ✓    |    ✓    |   —    | All appointments, analytics, materials, Library Everyone, support threads   |
| `supportRequests.org`                 |   ✓   |     ✓      |       ✓       |    ✓    |    ✓    |   —    | Raise and read support requests about the organisation                      |
| `supportCases.operations.manage`      |   ✓   |     ✓      |       —       |    ✓    |    ✓    |   —    | See and answer the organisation's operations cases                          |
| `supportCases.billing.manage`         |   ✓   |     ✓      |       ✓       |    —    |    —    |   —    | See and answer the organisation's billing cases                             |
| `quality.read`                        |   ✓   |     ✓      |       —       |    ✓    |    ✓    |   —    | Aggregated satisfaction over the organisation's sessions                    |
| `appointments.actForOrg.reschedule`   |   ✓   |     ✓      |       —       |    ✓    |    —    |   —    | Ask to move an organisation-funded booking                                  |
| `appointments.actForOrg.cancel`       |   ✓   |     ✓      |       —       |    —    |    —    |   —    | Cancel one, which refunds money                                             |
| `appointments.allocate`               |   ✓   |     ✓      |       —       |    —    |    —    |   —    | Set the times of an organisation-funded booking                             |
| `appointments.allocate.calendarRead`  |   ✓   |     ✓      |       —       |    —    |    —    |   —    | Read a member expert's free times for allocation                            |
| `memberContent.delete`                |   —   |     —      |       —       |    —    |    —    |   —    | Nobody. Takedowns are platform staff's                                      |
| `appointments.unscheduled.read`       |   ✓   |     ✓      |       —       |    ✓    |    —    |   —    | Bookings paid for but not yet given a time                                  |

The persona grants are separate and apply on any role. `ORG_PERSONA_PERMISSIONS` lists the only two, and no role holds them.

| Key                  | Persona   | What it gates                                                                                                                                             |
| -------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `myProgram.read`     | `LEARNER` | The My program page and its navigation item (also needs `canSponsor`)                                                                                     |
| `myArrangement.read` | `EXPERT`  | The My pay navigation item (also needs `canHost`). The page admits anyone who delivers for the organisation: this persona or an expert profile on the row |

`SUPPORT` holds `operations.read`, `quality.read` and `audit.read.ops` but no billing or payout key, so it can triage without a money figure. `quality.read` is its own key, so widening `operations.read` cannot widen it by accident.

## Rules that the keys do not show

### Editing the organisation record

`PATCH /api/organizations/[orgId]` gates field by field, because one row mixes identity, branding, billing, tax and capability fields. A refused field answers `403 FIELD_RBAC_FORBIDDEN` and names it.

| Key                    | Fields it opens                                                                                                                               |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `settings.ownerFields` | Every field: slug, `canSponsor`, `canHost`, `gstin`, `pan`, `gstStateCode`, `requiresPO`, policies, `isPublic`                                |
| `settings.manage`      | `name`, `description`, `industry`, `website`, `sizeBucket`, `primaryColor`, `secondaryColor`, `supportContactEmail`, `escalationContactEmail` |
| `billing.manage`       | `billingEmail`, `paymentTermsDays`                                                                                                            |

Logos and banners go through the branding asset route, not this one. An organisation that is not `ACTIVE` may change only descriptive, contact and tax verification fields, and a `SUSPENDED` one nothing. A capability change also needs `expectedVersion`, and a stale value answers `409 VERSION_CONFLICT`.

### Billing changes a tenant cannot make

`billing.manage` may lower a credit limit but never raise or remove it (`CREDIT_LIMIT_PLATFORM_ONLY`), and `billing.fundingSource.switch` moves only to `PERSONAL` or `WALLET`, because only the platform switches `INVOICE` or `LICENSE` on (`INVOICE_FUNDING_PLATFORM_ONLY`, `LICENCE_SET_BY_US`). Nothing may be open on the old way ([what blocks a change](03-funding-and-programs.md#what-blocks-a-change)).

### Who may grant, change or remove a role

A `MAINTAINER` manages `MANAGER`, `SUPPORT` and `MEMBER` rows. Anything that touches an `OWNER`, `MAINTAINER` or `BILLING_ADMIN` row, or grants one of those roles, needs an `OWNER`, for role changes, status changes, removal and invitations alike. The refusal is `403 ROLE_REQUIRES_OWNER` (`assertActorMayManage` in `lib/enterprise/membership-guards.ts`), and the members page hides the options.

- Nobody changes their own role or status, or removes themselves through the operator doors (`403 SELF_CHANGE`). Leaving is a separate door.
- The last `ACTIVE` `OWNER` cannot be demoted, suspended, removed or leave (`409 LAST_OWNER`). There is no ownership transfer, so an owner who wants to go first makes another member an owner. `__tests__/enterprise/member-anti-lockout.test.ts` pins this.
- The organisation must be `ACTIVE` for a role, persona, status or label edit and for a removal.
- A role edit and a status edit run Serializable with a retry, so two owners demoting each other cannot both succeed.
- Invitations are narrowed with `MemberRoleSchema` (`lib/labels/org-labels.ts`). The invitation table is the application's own and stores role and persona.

The creation wizard offers `OWNER`, `MAINTAINER`, `BILLING_ADMIN`, `MANAGER` and `MEMBER` (which joins as a learner, or as an expert where the organisation sponsors nothing). `SUPPORT`, and the `EXPERT` persona on a sponsor, are offered from the dashboard's Members page.

### One person, both sides

Platform profiles are per person and not exclusive: one account can hold an `ExpertProfile` and a `LearnerProfile`. `PlatformRole` (`USER`, `ORG_OPERATOR`, `STAFF`, `ADMIN`) is a different thing. It decides who may create an organisation and who reaches the back office, and no membership role is derived from it. A `STAFF` or `ADMIN` account cannot be given a profile.

| Setup                                                           | Allowed? | Why                                                                                                  |
| --------------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------- |
| Both profiles on one account                                    | Yes      | Profiles are independent                                                                             |
| Expert in one organisation and learner in another               | Yes      | Each organisation has its own membership row                                                         |
| Expert and learner inside the same organisation                 | No       | One row per person per organisation and one persona. Both would blur seat attribution and self-deals |
| An operator role with a `LEARNER` persona                       | Yes      | Organisation money funds `LEARNER` memberships whatever the role, and nobody assigns their own seat  |
| A member without the `LEARNER` persona using organisation money | No       | `checkAssignee` refuses it (`SPONSOR_SEAT_ROLE` at checkout)                                         |

**The persona never flips in place.** A change from `EXPERT` to `LEARNER` or back is refused (`409 ROLE_TRANSITION_BLOCKED`, `isBlockedPersonaTransition` in `lib/enterprise/role-transitions.ts`). Remove the member and invite them again, which writes the matching profile link and a clean audit trail. A persona can be added to a row that has none. Removing one is refused (`REMOVE_AND_REINVITE`) once the member has bookings, seats, deliveries or earnings there. The role can change freely.

**Who may create an identity.** Creating a profile needs the person's own action; an operator acting on someone else needs the identity to exist already. Accepting a `LEARNER` invitation creates the `LearnerProfile` on the spot. Accepting an `EXPERT` invitation refuses with `NOT_AN_EXPERT` when there is no `ExpertProfile`, because an expert identity carries domain, rates, verification and payout prerequisites that a click cannot supply. Adding the `EXPERT` persona by editing a member refuses the same way. SSO just-in-time joining is the exception: it creates the profile that the claimed invitation or default persona needs, an expert one included.

**Self-booking.** Because the profiles are independent, a learner in a sponsoring organisation might own a plan and book it with the organisation's money, paying themselves. Checkout refuses any booking of the buyer's own plan, inside the lock and for every funding path (`assertNotSelfBooking`, called by `revalidateInsideLock`). An `ACTIVE` membership with `isExclusive` also blocks bookings of that expert's independent plans; see [why the B2B and B2C sides stay open to each other](01-overview.md#why-the-b2b-and-b2c-sides-stay-open-to-each-other).

## What an organisation may reach

Records fall into three classes, and each has its own rule.

| Class                       | Records                                                                                   | Rule                                                                                                                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Organisation-owned          | Catalog, programmes, contracts, purchase orders, billing, payouts, settings, integrations | The matrix decides every create, read, update, delete and special verb                                                                                                                        |
| Member-owned content        | Messages, support chats, a member's uploads and recordings                                | No organisation role changes or deletes it. Oversight is metadata only. One exception: `catalog.manage` may rename or delete a recording of a webinar or class on the organisation's own plan |
| Members' bookings and seats | Appointments, occurrences and programme seats                                             | Only named, audited verbs, shown behind an "Acting for <Org>" banner                                                                                                                          |

**Act-for-org verbs** reach only 1:1 and mentorship bookings that the organisation's own money funds (`resolveOrgActor` in `lib/booking/org-actor.ts`). A webinar or class seat is refused: the booking carries the host's id, and moving it would change every attendee's seat. Each cancel or reschedule request writes an audit row in the `MEMBER` category in the same transaction (`APPOINTMENT_CANCELLED_FOR_ORG`, `APPOINTMENT_RESCHEDULE_REQUESTED_FOR_ORG`).

**Allocating times** is the other write. `POST /api/organizations/[orgId]/appointments/[appointmentId]/allocate` needs `appointments.allocate`, an organisation-funded 1:1 or mentorship that the expert has already approved, no earlier allocation, and an expert who has not left. It writes `APPOINTMENT_ALLOCATED_FOR_ORG`. A second key, `appointments.allocate.calendarRead`, lets the operator read a member expert's calendar, and a named learner must be an active member of the same organisation before their busy times are read.

**Owning the plan is a separate ground.** `catalog.manage` in the organisation that owns a plan lets its holder cancel any booking on it, trials and group events included, whoever paid; the learner is refunded in full (`mayCancelForOrg`). Paying for a trial on somebody else's plan gives no right over it.

**The named expert of an organisation plan** acts as its expert only while an `ACTIVE` member there with the `EXPERT` persona (`isNamedExpertOfPlan`, `resolveEventHostActor`). Without that, they are refused editing the plan and its materials, re-timing and class moves, hosting its rooms, and cancelling its events. On 1:1 and mentorship plans they are also refused approve, decline, withdraw-approval, remind, allocation, the expert side of a reschedule, the session drop and the cancel. Each door answers as it would to any non-host (`NOT_ACTIVE_ORG_EXPERT` on the plan edit routes). An expert's personal plan has no organisation, so no organisation key reaches it. Each organisation change to materials writes a `PLAN_MATERIAL_*` row in the `CATALOG` category that targets the delivering expert, and the editor shows the expert who changed each file, with a removed file kept in the list and struck through. A change to where an expert is paid writes its own `PAYOUT_RECIPIENT_CHANGED` row in the `PAYOUT` category.

### Payout approval needs a second person

An organisation payout batch is paid only after someone with `payouts.approve` approves it, and the person who created it cannot while another active holder exists (`403 PAYOUT_SECOND_APPROVER_REQUIRED`). A sole approver types the organisation's slug as `confirmSelfApproval`, and the audit row records `selfApproved`. When the payout takes the organisation above ₹50,000.00 (5,000,000 paise), counting approved payouts not paid yet and those paid in the last 30 days, or was created within seven days of a payout account change, a Familiarise admin must also co-approve, and the batch stays `PENDING` until then. The states are in [organisation payouts](../../finance/40-payouts/05-org-payouts-and-clawbacks.md#approval-and-states), and the co-approval rule in [when Familiarise also approves](../../finance/40-payouts/08-familiarise-check-on-organisation-payouts.md).

**Example.** Daniel Anderson is LearnPro's only approver. On 15 January 2027 at 11:00 IST he creates a batch of ₹6,400.00 (640,000 paise) and approves it by typing `learnpro-academy`.

### Money the platform controls

Organisation roles never touch credit extension, invoice issue or void, bank receipts, overage settlement, payout holds or refunds. Those are `ADMIN` back-office doors with a fresh sign-in, a typed reason and an audit row; see the [admin money doors](../50-operations/01-api-reference.md#platform-admin-money-doors) and the [money HLD](../../start-here/02-money-system-hld.md#14-admin-money-doors).

### Data that leaves, and what the audit shows

- **Exports.** Invoice, payout and reimbursement exports are gated by the matching read key, and the audit CSV by `dataExports.people`. The data-protection bundles are split by kind, `PEOPLE` and `FINANCE`, so each role exports only what its dashboard shows. An old `FULL` job needs both keys, and nobody can request a new one.
- **Webhooks.** Only an `OWNER` may subscribe an endpoint to `member.*` or `program.assigned`, edit one that already carries them (repointing its URL would reroute member data), or read and replay their deliveries.
- **Audit rows.** Money rows are the `CONTRACT`, `WALLET`, `INVOICE`, `PAYOUT` and `WEBHOOK` categories, plus `RATE_CARD_BUMPED`. Everything else is an operations row. A draft invoice's generation row also needs `billing.manage`. Billing-account edits, funding switches, purchase-order edits and reimbursement exports are `INVOICE` rows, so a credit limit is invisible to an operations-only reader.
- **Pay details.** The member list returns `payoutRecipient` only to `payouts.read`. The detail route also returns it, and the rate-card override, to the member themselves.
- **Drafts.** Draft invoices are visible only with `billing.manage`, in the list, detail, PDF and CSV.

## Where a person lands

`app/dashboard/organization/[orgId]/page.tsx` redirects from the bare organisation URL. A person's own pages are read-only: a learner cannot assign a seat to themselves and an expert cannot change their own payout recipient.

| Who                                                  | Lands on                 |
| ---------------------------------------------------- | ------------------------ |
| Any management role, or a platform `ADMIN`           | `/home`                  |
| `MEMBER` with `LEARNER` in a sponsoring organisation | `/my-program`            |
| `MEMBER` with `EXPERT` in a hosting organisation     | `/compensation`          |
| `MEMBER` whose organisation lacks that capability    | `/appointments`          |
| A suspended member                                   | `/appointments`          |
| Any other status, or no membership                   | Their personal dashboard |

The compensation page shows the split that applies to that expert (their override, else the organisation default, else the platform default) and, when there is no override and `RATE_CARD_SCOPED_RESOLUTION` is on, the narrower plan and contract cards that could apply to their bookings. It never shows another expert's card. The page-by-page view of these keys is in [dashboard pages](../30-programs-and-lifecycle/04-dashboard-pages.md).

## Which rows a list returns

Endpoints with a personal-or-organisation toggle turn `?orgScope=` into one `Scope` with `resolveOrgScope` (`lib/api/scope/parse.ts`) before they query.

```mermaid
flowchart TB
  accTitle: resolveOrgScope
  accDescr: An absent scope is personal, all is for platform staff or self-scoped routes, and an organisation id gives the whole organisation only to operations readers.
  Q["?orgScope="]
  P{"absent, mine,<br/>personal?"}
  A{"all?"}
  W{"ADMIN, STAFF or a<br/>self-scoped route?"}
  M{"Active membership,<br/>not deactivated?"}
  R{"Holds<br/>operations.read?"}
  PS["personal"]
  AL["all"]
  F["403"]
  O["org"]
  OM["orgMember:<br/>own rows only"]
  Q --> P
  P -->|"yes"| PS
  P -->|"no"| A
  A -->|"yes"| W
  A -->|"no"| M
  W -->|"yes"| AL
  W -->|"no"| F
  M -->|"no"| F
  M -->|"yes"| R
  R -->|"yes"| O
  R -->|"no"| OM
```

- A member without `operations.read` (`BILLING_ADMIN`, `MEMBER`) is downgraded to their own rows, not refused, so a learner can still open the organisation view. The server builds `orgMember`; nobody can ask for it by name.
- A `PENDING_VERIFICATION` or `SUSPENDED` organisation stays readable. A `DEACTIVATED` one answers `403 ORG_DEACTIVATED`, because its memberships outlive it.
- A route already locked to the caller's own data opts in with `allowAllForOwner`, so `all` there means "my rows in every organisation".

| Scope       | `scopeToWhereOrgId` result                                                |
| ----------- | ------------------------------------------------------------------------- |
| `personal`  | `{ organizationId: null }`                                                |
| `org`       | `{ organizationId: orgId }`                                               |
| `orgMember` | `{ organizationId: orgId }`, and the route narrows the rows to the caller |
| `all`       | no filter                                                                 |

**A row's organisation tag is not a permission.** An organisation-scoped result needs both a non-null organisation on the row and an explicit organisation scope on the read. A booking's tag is written once, at checkout. An expert's side is split differently: their personal work is every booking on a plan no organisation hosts, whatever the buyer's tag says (`scopeToPlanHostWhere`). A booking list that receives no `orgScope` shows personal rows to everyone except `ADMIN` and `STAFF`, who see all (`bookingListOrgFilter` in `lib/api/scope/caller-scope.ts`). Each list helper ends in `assertNeverScope`, so a new scope kind fails to compile instead of falling through to "everything".

**Example.** Olivia passes Wipro's id as `orgScope` and gets only her own rows there. Samantha, an `OWNER`, gets all of Wipro's.

## Where in code

| What                             | Where                                                                        |
| -------------------------------- | ---------------------------------------------------------------------------- |
| Matrix and persona grants        | `lib/auth/org-permissions.ts`; display order `lib/auth/role-ranks.ts`        |
| Route gate                       | `requireOrgAccess` and `resolveEventHostActor` in `lib/auth-helpers.ts`      |
| Role, status and removal guards  | `lib/enterprise/membership-guards.ts`, `lib/enterprise/role-transitions.ts`  |
| Seat eligibility                 | `checkAssignee` in `lib/api/organizations/sponsor-seat.ts`                   |
| Audit filtering and draft access | `lib/enterprise/audit-visibility.ts`, `lib/enterprise/invoice-visibility.ts` |
| Acting for the organisation      | `lib/booking/org-actor.ts`, `lib/booking/cancel-actor.ts`                    |
| Scope                            | `lib/api/scope/parse.ts`, `lib/api/scope/caller-scope.ts`                    |
| Membership states                | [Organisation lifecycle](05-organization-lifecycle.md)                       |
| Expert paths                     | [Expert lifecycle](../30-programs-and-lifecycle/03-expert-lifecycle.md)      |

## Deprecated & Superseded Approaches

- **Seven roles, with `EXPERT` and `LEARNER` among them.** They are personas now. `OrgRole` has six values, and no alias or `ORG_*` mapping is accepted.
- **Rank helpers and the rank ladder as authorisation.** Replaced by the matrix. `ORG_ROLE_RANK` orders for display only.
- **The `Membership` model and BetterAuth's `member` table.** `OrgMembership` is the only row. `OrgMembership.betterAuthMemberId`, SCIM with `externalScimId`, HRIS provisioning and SAML are gone.
- **`POST /members` as a direct add.** It answers 405; people join by invitation or SSO.
- **An in-organisation "apply to deliver" flow** on the membership row. It went with the persona split.
