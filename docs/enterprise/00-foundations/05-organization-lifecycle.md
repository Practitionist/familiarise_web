---
title: Organisation lifecycle
type: reference
audience: engineers changing organisation, membership or programme status
status: live
last-reviewed: 2026-12-24
---

# Organisation lifecycle

Which states an organisation, a membership and a programme can be in, who moves them, and what each state blocks. Contract states are in [contract lifecycle](../30-programs-and-lifecycle/07-contract-lifecycle.md) and seat states in [cycle engine and rollover](../30-programs-and-lifecycle/08-cycle-engine-and-rollover.md). Organisation-funded money is refused today while `PLATFORM_GSTIN` is unset (`assertOrgBillingAvailable`), so the sponsored examples assume it is set.

## Organisation status

Look for what moves an organisation and who does it. A rejection is not a state of its own.

```mermaid
stateDiagram-v2
  accTitle: Organisation status
  accDescr: A new organisation awaits verification. A platform admin verifies, rejects, suspends, reactivates or deactivates it, and an owner's delete can also deactivate it. Deactivated is final.
  [*] --> PENDING_VERIFICATION: create
  PENDING_VERIFICATION --> PENDING_VERIFICATION: REJECT, resubmit
  PENDING_VERIFICATION --> ACTIVE: VERIFY
  ACTIVE --> SUSPENDED: SUSPEND
  SUSPENDED --> ACTIVE: REACTIVATE
  PENDING_VERIFICATION --> DEACTIVATED: DEACTIVATE or soft delete
  ACTIVE --> DEACTIVATED: DEACTIVATE or soft delete
  SUSPENDED --> DEACTIVATED: DEACTIVATE or soft delete
  DEACTIVATED --> [*]
```

The admin door is `POST /api/admin/organizations/[orgId]/verify`. It needs `ADMIN`, a fresh sign-in and a reason of at least five characters, and writes an operator log row beside an `OrgAuditLog` row in the `SYSTEM` category (`VERIFIED`, `VERIFICATION_REJECTED`, `SUSPENDED`, `REACTIVATED` or `DEACTIVATED`) with the reason in its details. A resubmit writes `VERIFICATION_RESUBMITTED`. A missing `action` means `VERIFY`.

| From                   | Allowed actions                  |
| ---------------------- | -------------------------------- |
| `PENDING_VERIFICATION` | `VERIFY`, `REJECT`, `DEACTIVATE` |
| `ACTIVE`               | `SUSPEND`, `DEACTIVATE`          |
| `SUSPENDED`            | `REACTIVATE`, `DEACTIVATE`       |
| `DEACTIVATED`          | none                             |

The move itself is a conditional update in `transitionOrganization` (`lib/enterprise/transitions.ts`), so the database refuses a stale one with `409 ILLEGAL_TRANSITION`. It admits every status allowed for the target, not only the one the request read, so two overlapping actions can both succeed: a `DEACTIVATE` that commits after a `VERIFY` still matches, and the organisation ends deactivated, as a serial order would leave it. `VERIFY` also releases the earnings parked while the sponsor was unverified (`releaseSponsorTrustPark`).

**The admin door checks one kind of money: the licence.** `DEACTIVATE` answers 409 while licence days are unbilled or a licence invoice is still a draft ([how to bill them and close](../30-programs-and-lifecycle/09-ended-places-and-closing.md#before-the-organisation-closes)). Unlike an owner's delete, it does not look for open contracts, wallet balances or issued invoices that aren't paid, so wind those down first. Its unused invoice credit pays its open invoices at once, and staff send back the rest: with ₹6,800.00 of credit and ₹5,000.00 open, ₹1,800.00 ([credit with no next invoice](../../finance/50-b2b/07-credit-on-a-paid-invoice.md#credit-with-no-next-invoice)).

### Why a rejection is a sub-state, not a status

**Enforced by** the verify route, which keeps the status and stamps `verificationReason` and `verificationRejectedAt`.

A `REJECTED` value would force every status switch to handle it, and would lose the reason once the organisation re-entered the queue. The cost is that a caller must read the columns, not the status, to know that an organisation was bounced.

| Considered                           | Why not                                                            |
| ------------------------------------ | ------------------------------------------------------------------ |
| A `REJECTED` and a `RESUBMIT` status | Every switch grows a case, and the reason is lost on the next move |

**Example.** Suppose IIT Madras is new. On 5 January 2027 at 10:00 IST its owner, Charlotte Anderson, has created it, and it waits as `PENDING_VERIFICATION`. An admin finds that the GSTIN does not match the certificate and rejects with that reason. Charlotte corrects the GSTIN (a tax field, so only an `OWNER` can) and resubmits with `POST /api/organizations/[orgId]/verification/resubmit`, which a `MAINTAINER` may also call. The route answers `409 NOTHING_TO_RESUBMIT` unless the organisation is still pending and rejected. It stamps `verificationSubmittedAt` and clears the reason, so the queue sees it as new. `VERIFY` then moves it to `ACTIVE` and clears all three columns. Creation itself sets none of them.

## What each status blocks

"Writes" below means every route marked `requireActive`: member edits and removal, contracts, programmes and seats, purchase orders, billing account and wallet top-up, payouts, rate cards, SSO, webhooks, catalog and consent requests. A member can leave an organisation in any status but `DEACTIVATED`.

| What                                | `PENDING_VERIFICATION`              | `ACTIVE` | `SUSPENDED`                   | `DEACTIVATED` |
| ----------------------------------- | ----------------------------------- | -------- | ----------------------------- | ------------- |
| Open the dashboard and read         | yes                                 | yes      | yes                           | 403           |
| Invite, resend, accept              | yes, capped                         | yes      | 409, and accept answers 403   | 403           |
| Writes                              | 409 `ORG_NOT_VERIFIED`              | yes      | 409 `ORG_NOT_VERIFIED`        | 403           |
| Edit the organisation record        | descriptive, contact and tax fields | yes      | the registered address only   | 403           |
| Add a purchase order                | 409 `ORG_NOT_VERIFIED`              | yes      | if every invoice needs one    | 403           |
| Pay an issued invoice               | yes                                 | yes      | yes                           | 403           |
| Sponsor a booking                   | yes, with the limits below          | yes      | refused `ORG_NOT_OPERATIONAL` | refused       |
| Host attribution and product sales  | no                                  | yes      | no                            | no            |
| Cycle roll and subscription billing | no                                  | yes      | no                            | no            |
| Invoice raised by the platform      | to send a draft                     | yes      | for what the licence owes     | no            |
| Dunning of unpaid invoices          | yes                                 | yes      | yes                           | no            |

The cap on invitations is [below](#joining). A pending sponsor can book before it is verified. Invoice funding then also needs a verified domain and has a ceiling of ₹50,000.00 (5,000,000 paise) of exposure, and a wallet sponsor cannot top up until it is verified. A suspended organisation keeps its reads so that an owner can find and fix the cause.

### What a suspended organisation can still do

It must be able to settle what it owes, so its owner can:

- pay an open invoice by card;
- save the registered address, with the GST state that belongs to it, because no invoice can be issued without one;
- add a purchase order, when the organisation requires one on every invoice. Changing or closing an order stays shut.

Everything else stays shut. **Paying never lifts a suspension our staff made**; only the platform's `REACTIVATE` does. The stop on new bookings for an unpaid invoice (`dunningSuspendedAt`) is another thing: it sits on the invoice, not on the organisation, and ends when that invoice is paid.

**Suspending an organisation changes no membership, contract, programme or seat**, and ends no existing booking. The cycle job skips its seats, so they do not roll until it is reactivated.

**Deactivating one ends the teams of its webinar and class plans.** Every co-host, crew member and open invitation is removed by the platform and told, from both doors, just after the deactivation commits; earnings already made are still paid ([when the organisation closes](../../collaborators/02-permissions-and-roles.md#when-the-organisation-closes)).

## Creating an organisation

`POST /api/organizations` writes everything in one transaction, or nothing.

- **Who.** A `PlatformRole` of `ORG_OPERATOR` or `ADMIN`, or a first-time owner who sends the onboarding fields, which commit with the organisation. Experts and learners join by invitation.
- **Preconditions.** At least one of `canSponsor` or `canHost`; `canHost` needs hosting enabled (`ENABLE_HOST_ORGS`, else `400 HOST_ORGS_GATED`); a sponsoring Indian organisation needs a GST state (`400 GST_STATE_REQUIRED`); the slug must be free (`409 SLUG_TAKEN`); the funding source is `PERSONAL` or `WALLET` (`INVOICE` and `LICENSE` are switched on by the platform; `LICENSE` here answers `403 LICENCE_SET_BY_US`).
- **What it writes.** The organisation as `PENDING_VERIFICATION`, with payment terms of 30 days unless given; a `BillingAccount` if it sponsors (a wallet starts at ₹0.00 with a low-balance alert at ₹2,000.00, 200,000 paise); the creator as `OWNER`; their `OrgWorkspaceProfile`; an audit row and the welcome notices. The creator's `User` row is locked first, so an erased account cannot create one.

The wizard holds everything in the browser until **Launch**, so a person who leaves early writes nothing. Its registered address is optional, but no invoice is issued until an owner adds one ([the registered address](../../finance/50-b2b/04-invoices-purchase-orders-and-dunning.md#the-registered-address)). Look for what a retry skips.

```mermaid
sequenceDiagram
  accTitle: Wizard launch and retry
  accDescr: The wizard creates the organisation and then sends the invitations. A retry in the same page reuses the organisation.
  participant W as Review step
  participant A as API
  W->>A: POST /api/organizations
  A-->>W: organisation id (kept in the page)
  W->>A: POST invitations, in parallel
  A-->>W: result per email
  Note over W,A: A retry skips the create
```

The wizard posts no rate card: the rate-card route requires an `ACTIVE` organisation and a new one is pending. A host is told to set its split under **Payouts**, **Rate cards & routing** once a platform admin approves it, and the standard 10/10/80 split applies until then. A `MEMBER` it invites takes part as a learner, or as an expert when the organisation sponsors nothing. The page keeps the new id in `createdOrgIdRef`, so a retry without a reload skips the create. After a reload the same name gives the same slug, and the create answers `409 SLUG_TAKEN`. The wizard sends 60 days of payment terms when none is chosen.

## Membership status

A membership has its own status, and only `ACTIVE` passes a gate (a suspended member passes a few reads). Look for the single way back from `REMOVED`.

```mermaid
stateDiagram-v2
  accTitle: Membership status
  accDescr: Memberships are created active. Operators suspend and reactivate them, removal or leaving makes them removed, only an invitation brings a removed row back, and erasure is final.
  [*] --> ACTIVE: create, invite accept, SSO join
  ACTIVE --> SUSPENDED: PATCH status
  SUSPENDED --> ACTIVE: PATCH status
  ACTIVE --> REMOVED: removeMember
  SUSPENDED --> REMOVED: removeMember
  REMOVED --> ACTIVE: invite accept
  PENDING --> ACTIVE: invite accept
  ACTIVE --> ERASED: scrubUser
  SUSPENDED --> ERASED: scrubUser
  REMOVED --> ERASED: scrubUser
  ERASED --> [*]
```

Nothing writes `PENDING` today. Older rows may hold it, and only accepting an invitation makes them active (the members PATCH answers `409 PENDING_REQUIRES_ACCEPT`). An operator's or invitee's move is a conditional update on the allowed source statuses (`MEMBER_ALLOWED_FROM`), and also marks the organisation's chats to be re-synced.

### Joining

Joining is invite and accept, or SSO. The members POST answers 405, and bulk import sends learner invitations.

- **Accepting** needs a verified email that matches, a finished onboarding (`403 ONBOARDING_REQUIRED`) and consent to core processing (`403 CONSENT_REQUIRED`, which the page collects inline and records in the accept transaction). An expired link answers `410`. Someone who is already a member keeps their row unchanged. A removed row is reactivated with the invitation's role and persona, which keeps its links to seats and audit rows.
- **SSO** joins as `MEMBER` with the organisation's default persona (`LEARNER`), or with the role and persona of a pending invitation for that email. It never reactivates a removed or suspended row, skips a suspended or deactivated organisation, and stops at 5 active members while the organisation is pending. An account that joined this way sees a consent step on its first dashboard visit.
- **Erasure is final.** The row stays for the financial trail while the identifiers are scrubbed, and live seats are cancelled. An erased person cannot be invited (`MEMBER_ERASED`) and their row is not restored. Accepting, a first SSO sign-in and creating an organisation each lock the `User` row first and refuse once it is erased ([DPDP and privacy](../../compliance/02-dpdp-and-privacy.md)).

Until a domain is verified, active members plus pending invitations may not exceed 5, whatever the organisation's status (`UNVERIFIED_ORG_SEAT_CAP`, `403 DOMAIN_VERIFICATION_REQUIRED`).

### Suspending a member

Suspension is an operator edit, and only on an `ACTIVE` organisation.

| It does                                                                       | It does not                                                       |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Stop new organisation-funded bookings                                         | Close or cancel their seats                                       |
| Keep read and join on sessions already booked                                 | Let them cancel or move a funded one (`403 MEMBERSHIP_SUSPENDED`) |
| Take an expert's plans here off sale, and their team places out of open rooms | Cancel anything that was booked                                   |
| Sign them out, when their email is on a domain the organisation verified      | Affect their account elsewhere                                    |

Operators see an action item that lists the suspended member's upcoming funded sessions, so they can cancel or refund deliberately. Making the member active again restores exactly the plans that the suspension withdrew.

### Removing and leaving

`DELETE` on a member, a PATCH to `REMOVED` and `POST .../members/leave` all run one path (`removeMember`). Read the checks from top to bottom.

```mermaid
flowchart TB
  accTitle: Removal guard
  accDescr: A removal is refused for yourself by the operator doors, for governance rows without an owner, for the last owner, for open obligations without an owner's force, and for hosted sessions always.
  A["Removal or leave"]
  B{"Operator door and<br/>own row, or role<br/>needs an OWNER?"}
  C{"Last active<br/>OWNER?"}
  D{"Obligations open,<br/>not forced by<br/>an OWNER?"}
  E{"Expert still hosts<br/>sessions here?"}
  X1["403 SELF_CHANGE or<br/>ROLE_REQUIRES_OWNER"]
  X2["409 LAST_OWNER"]
  X3["409 MEMBER_HAS_<br/>OBLIGATIONS"]
  X4["409 EXPERT_HOSTS_<br/>SESSIONS"]
  R["REMOVED"]
  A --> B
  B -->|"yes"| X1
  B -->|"no"| C
  C -->|"yes"| X2
  C -->|"no"| D
  D -->|"yes"| X3
  D -->|"no"| E
  E -->|"yes"| X4
  E -->|"no"| R
```

**Obligations** are upcoming sessions tagged to the organisation that they attend, or deliver on a plan of their own, live programme seats, overage in flight, unpaid earnings, pending refunds and open disputes, all for this organisation only. `GET .../members/[memberId]/obligations` shows them before the operator confirms. An `OWNER` may add `?force=true`, after typing the member's email in the dialog; live seats then close at once and the audit row records what was overridden. A person who leaves is not asked about their seats, which are released, but every other obligation still blocks them.

**Hosted sessions are never forced past.** An expert cannot be removed, suspended, lose the persona or leave while they still host open bookings on the organisation's plans: a session ahead or whose room has not ended, a move in progress, a request still holding its time, a paid mentorship or class with sessions left, or a booked trial, whoever paid. The refusal names each booking, and the operator cancels them or lets them finish (`assertHostsNoSessions` in `lib/enterprise/hosted-sessions.ts`). The removal and member edit are Serializable, like checkout, so a booking made at the same moment cannot slip through. What happens to an expert's rooms and plans is in [expert lifecycle](../30-programs-and-lifecycle/03-expert-lifecycle.md).

**What a removal does.** It moves the row to `REMOVED`, takes an expert's plans off sale, ends their team places on the organisation's plans, cancels their live seats and frees the billed seat, signs out an SSO-managed account (not on leaving), and sends a `member.removed` webhook, email and notice. Stream access is revoked after the commit, and a partial revocation is queued for a retry. A free claim of an organisation-only digital product (no product is one today) holds the claimer's membership row until it commits, so it either refuses or completes before the removal. Removing a row that is already removed or erased does nothing.

**Example.** Daniel Anderson is LearnPro's only `OWNER`, so leaving answers `409 LAST_OWNER` until he makes another member an owner. If Aarav Anderson, a LearnPro expert, has a session booked on a LearnPro plan, removing him answers `409 EXPERT_HOSTS_SESSIONS` even with `force=true`.

## Programme status

A programme is created `ACTIVE`. Look for the two final states.

```mermaid
stateDiagram-v2
  accTitle: Programme status
  accDescr: A programme can be paused and resumed. It can be cancelled by an operator, or expired by the end of its contract, and both are final.
  [*] --> ACTIVE: create
  ACTIVE --> PAUSED: PATCH status
  PAUSED --> ACTIVE: PATCH status
  ACTIVE --> CANCELLED: PATCH status
  PAUSED --> CANCELLED: PATCH status
  ACTIVE --> EXPIRED: contract ends
  PAUSED --> EXPIRED: contract ends
  CANCELLED --> [*]
  EXPIRED --> [*]
```

| State       | Effect                                                                                          |
| ----------- | ----------------------------------------------------------------------------------------------- |
| `PAUSED`    | No new seats and no new sponsored bookings. Sessions already booked go ahead                    |
| `CANCELLED` | Live seats move to `CANCELLED` in the same transaction and their billed seats are freed         |
| `EXPIRED`   | The contract ended: live seats close as `CLOSED`. A PATCH to `EXPIRED` does not touch the seats |

- **Contract end** (the expiry job, or an owner's `TERMINATED` or `EXPIRED` edit) expires the programmes and closes their seats in one transaction, so no seat can keep drawing on a dead contract after a crash. Auto-renew and supersede instead move the programmes to the successor contract. No programme can be added to an ended contract. Organisation earnings already hold the rate card and split that applied.
- **Delete** removes only a programme that never had a seat or usage (`409` otherwise); use `CANCELLED` for the rest.
- **Archive** hides a programme from lists and is refused while it has live seats. See [funding and programmes](03-funding-and-programs.md) for the money fields that lock at the first seat.

## Deleting an organisation

`DELETE /api/organizations/[orgId]` needs `org.delete` and runs in one Serializable transaction. Look for which outcome you get.

```mermaid
flowchart TB
  accTitle: Delete outcomes
  accDescr: A delete is refused while money is open, otherwise deactivates an organisation with history and removes only an untouched one.
  A["DELETE"]
  B{"Open contracts, money<br/>or obligations?"}
  C{"Any history, billing<br/>account or digital<br/>product?"}
  X["409 wind down first"]
  S["200 softDeleted<br/>DEACTIVATED"]
  H["204 hard delete"]
  A --> B
  B -->|"yes"| X
  B -->|"no"| C
  C -->|"yes"| S
  C -->|"no"| H
```

- **Refused** while there are draft or active contracts, issued or overdue invoices, purchase orders with money left, unsettled earnings, payouts in flight, a non-zero wallet, unbilled invoice accruals or unsettled overage charges. The message names each.
- **Soft delete** when the organisation has any contract, invoice, purchase order, earnings, payout, tagged payment or billing account, or owns any digital product, even a draft. It becomes `DEACTIVATED` with `deletedAt` set, its contact addresses are cleared, and its name, slug, GSTIN and PAN stay because issued invoices refer to them. Its products stop selling, but buyers keep their downloads.
- **Hard delete** only for an untouched shell, which in practice is a host-only organisation, since one created to sponsor has a billing account. Setup rows go with it and any open calls are ended.

A deactivation and a sale of the organisation's digital product both write the organisation row, so a sale that loses the race is refused or refunded ([digital products](../../digital-products/01-architecture.md)).

A serialisation conflict that outlasts the retries answers `503` with code `P2034`, as the organisation `PATCH` does.

**Example.** Wipro's delete answers `409` for its active contract and open purchase order. IIT Madras is refused for its contract and its wallet balance of ₹14,75,000.00 (147,500,000 paise) as seeded.

## Where in code

| What                     | Where                                                                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Status moves             | `lib/enterprise/transitions.ts`, `lib/enterprise/org-status.ts`                                                                               |
| Verify, resubmit         | `app/api/admin/organizations/[orgId]/verify/route.ts`, `app/api/organizations/[orgId]/verification/resubmit/route.ts`                         |
| Create, edit, delete     | `app/api/organizations/route.ts`, `app/api/organizations/[orgId]/route.ts`, `components/organization/create-wizard/ReviewStep.tsx`            |
| Invite, accept, SSO join | `lib/enterprise/invitations.ts`, `app/api/organizations/invitations/accept/route.ts`, `lib/sso/jit-membership.ts`                             |
| Removal, hosted sessions | `lib/enterprise/member-removal.ts`, `lib/enterprise/hosted-sessions.ts`, `lib/enterprise/membership-guards.ts`                                |
| Contract end             | `jobs/contracts/expire-contracts.ts`, `jobs/contracts/auto-renew-contracts.ts`, `closeContractSeats` in `lib/api/organizations/seat-count.ts` |
| Roles and who may act    | [Roles and permissions](04-roles-and-permissions.md)                                                                                          |

## Deprecated & Superseded Approaches

- **HRIS auto-provisioning and bulk import writing memberships.** Removed; `PENDING` has no writer.
- **Nothing is paid before verification.** A pending sponsor can book, within the limits above.
- **Forcing past an expert's upcoming sessions.** `?force=true` no longer removes an expert who still hosts them.
- **Supersede and auto-renew expiring the programmes.** They move to the successor instead.
- **GitHub Actions workflows for the contract jobs.** The jobs run from the ticker's registry.
