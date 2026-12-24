---
title: Organization lifecycle
band: 00-foundations
audience: sde2
status: live
last-reviewed: 2026-06-05
---

# Organization lifecycle

Three models carry their own lifecycle state machine in the enterprise
layer: `Organization`, `Contract`, and `Program`. Each is driven by a
Prisma enum and guarded by explicit allowed-transition tables in the
API.

## `OrgStatus` state machine

```prisma
enum OrgStatus {
  PENDING_VERIFICATION
  ACTIVE
  SUSPENDED
  DEACTIVATED
}
```

```mermaid
stateDiagram-v2
  [*] --> PENDING_VERIFICATION: org created
  PENDING_VERIFICATION --> PENDING_VERIFICATION: REJECT (admin) / resubmit (OWNER·MAINTAINER)
  PENDING_VERIFICATION --> ACTIVE: VERIFY
  PENDING_VERIFICATION --> DEACTIVATED: DEACTIVATE
  ACTIVE --> SUSPENDED: SUSPEND
  SUSPENDED --> ACTIVE: REACTIVATE
  ACTIVE --> DEACTIVATED: DEACTIVATE
  SUSPENDED --> DEACTIVATED: DEACTIVATE
  DEACTIVATED --> [*]: terminal
```

Transitions are gated by `POST /api/admin/organizations/[orgId]/verify`
(`app/api/admin/organizations/[orgId]/verify/route.ts`). The route
accepts `action: VERIFY | REJECT | SUSPEND | REACTIVATE | DEACTIVATE`, where a
missing action or an empty `{}` body defaults to `VERIFY` so legacy callers keep
their old behaviour. The route enforces the allowed-action table below; read each
row as the set of actions permitted from a given starting status, and note that
`DEACTIVATED` is terminal and admits none. The route runs at the default READ COMMITTED isolation (it does not opt in to Serializable); what keeps two admins from clobbering each other is the compare-and-swap `WHERE` on the organisation's status (`transitionOrganization` in `lib/enterprise/transitions.ts`). That `WHERE` admits every source status `ORG_ALLOWED_FROM` lists for the target, not only the status the request read, so a concurrent action matches zero rows and answers 409 (`ILLEGAL_TRANSITION`) only when the action that committed first left the organisation in a status that is no longer an allowed source for its target. Two overlapping actions can therefore both succeed: a `DEACTIVATE` that commits after a `VERIFY`, `SUSPEND` or `REACTIVATE` still matches, because `ACTIVE` and `SUSPENDED` are both allowed sources of `DEACTIVATED`, and the organisation ends `DEACTIVATED`, as a serial order of the two would leave it. A `REJECT` is guarded on `PENDING_VERIFICATION` alone. A deactivation that lands before an organisation-owned digital product sale takes its product lock means that sale gets no entitlement ([Digital products](../../digital-products/01-architecture.md)).

| From                   | Allowed actions                  |
| ---------------------- | -------------------------------- |
| `PENDING_VERIFICATION` | `VERIFY`, `REJECT`, `DEACTIVATE` |
| `ACTIVE`               | `SUSPEND`, `DEACTIVATE`          |
| `SUSPENDED`            | `REACTIVATE`, `DEACTIVATE`       |
| `DEACTIVATED`          | none — terminal                  |

Every action through this route emits an `OrgAuditLog` row in the `SYSTEM`
category. `VERIFY` emits `AUDIT_ACTIONS.SYSTEM.VERIFIED`, `SUSPEND` emits
`SUSPENDED`, `REACTIVATE` emits `REACTIVATED`, `DEACTIVATE` emits `DEACTIVATED`, and
`REJECT` emits `VERIFICATION_REJECTED`. The sibling action
`VERIFICATION_RESUBMITTED` is not emitted here; it is emitted by the separate
resubmit route described next.

### Verification reject → resubmit loop

`REJECT` is **not a status move** — it's a sub-state of
`PENDING_VERIFICATION` (#779 §A). The admin must supply a `reason`; the
route stamps `Organization.verificationReason` + `verificationRejectedAt`
and leaves `status = PENDING_VERIFICATION`. The OWNER/MAINTAINER then fixes
the issue and calls
`POST /api/organizations/[orgId]/verification/resubmit` (MAINTAINER+),
which only succeeds when the org is still `PENDING_VERIFICATION` **and**
`verificationRejectedAt` is non-null (otherwise `409 NOTHING_TO_RESUBMIT`).
Resubmit bumps `verificationSubmittedAt` and clears
`verificationReason` + `verificationRejectedAt`, so the admin queue picks
it up fresh. `VERIFY` clears the same sub-state on the way to `ACTIVE`.
There is **no** `RESUBMIT` enum value — the loop is carried entirely by
the three nullable timestamp/reason columns.

#### Walkthrough: IIT Madras fails verification, fixes its GSTIN, resubmits

Concrete trace of the reject→resubmit loop using the seeded hybrid org
(`iit-madras`). Every stamp below is a column on `Organization`, not a status
move:

1. IIT submits for verification — `status = PENDING_VERIFICATION`,
   `verificationSubmittedAt` stamped.
2. A platform admin spots a typo in the GSTIN (`33AAACT5678M1Z9` mistyped) and
   calls the verify route with `action: REJECT` + a `reason`. The route stamps
   `verificationReason` + `verificationRejectedAt` and **leaves**
   `status = PENDING_VERIFICATION` — REJECT is a sub-state, not a transition.
3. IIT's OWNER (the dean) or a MAINTAINER fixes the GSTIN via
   `PATCH /api/organizations/[orgId]` (tax fields are OWNER-only; GSTIN is one
   of them) and calls
   `POST /api/organizations/[orgId]/verification/resubmit` (MAINTAINER+).
   The resubmit only succeeds because the org is still
   `PENDING_VERIFICATION` **and** `verificationRejectedAt` is non-null;
   otherwise it would 409 `NOTHING_TO_RESUBMIT`.
4. Resubmit bumps `verificationSubmittedAt`, clears `verificationReason` +
   `verificationRejectedAt` — the admin queue picks it up fresh.
5. Admin calls `action: VERIFY` → `status = ACTIVE`, the same sub-state
   columns cleared on the way through. Now IIT's WALLET top-ups and
   `CREDIT_POOL` bookings can flow.

The whole loop is carried by three nullable timestamp/reason columns and
**zero** new enum values — there is no `RESUBMIT` `OrgStatus`. That's the
design choice the next section unpacks.

## What each status allows

`PENDING_VERIFICATION` is the default on org creation. In this status the org owner
can configure settings, set up the `BillingAccount`, invite members, and sketch
contracts, and `requireOrgAccess` still lets members in. Payments and payouts are
not intended to flow until an admin flips the status to `ACTIVE`. The matching
constant in code is `OPERATIONAL_ORG_STATUSES` in `lib/enterprise/org-status.ts`,
which counts `PENDING_VERIFICATION` and `ACTIVE` as the statuses where the org
exists and may transact.

`ACTIVE` is the only status in which every feature is live, and it is the sole
member of `BILLABLE_ORG_STATUSES`.

`SUSPENDED` leaves the org record accessible but expects each caller to enforce its
own read-only guards, and the suspension reason is captured in the
`OrgAuditLog.details.reason` field. A suspended org keeps dashboard read access so
an OWNER can resolve the suspension cause, but it cannot onboard new members.

`DEACTIVATED` is terminal: `requireOrgAccess` rejects every caller with a
`403 "Organization has been deactivated"`. The row is retained for audit, and
admins use this status instead of `DELETE` whenever the org has any contracts,
invoices, purchase orders, or earnings.

## `MemberStatus` state machine

The `Organization` status above governs the org as a whole; each individual
`OrgMembership` carries its own `MemberStatus`, which governs whether that one member's
role is live. The enum has five values — `PENDING`, `ACTIVE`, `SUSPENDED`,
`REMOVED`, and `ERASED` — and `requireOrgAccess` admits a caller only when their
membership is `ACTIVE`.

```prisma
enum MemberStatus {
  PENDING
  ACTIVE
  SUSPENDED
  REMOVED
  ERASED
}
```

```mermaid
stateDiagram-v2
  [*] --> PENDING: HRIS auto-provision / pre-#1854 bulk import
  [*] --> ACTIVE: invite accepted / SSO auto-join
  PENDING --> ACTIVE: invitation accepted
  REMOVED --> ACTIVE: new invitation accepted
  ACTIVE --> SUSPENDED: operator suspend
  SUSPENDED --> ACTIVE: operator reactivate
  ACTIVE --> REMOVED: operator remove
  SUSPENDED --> REMOVED: operator remove
  REMOVED --> ERASED: DPDP erasure pipeline
  ACTIVE --> ERASED: DPDP erasure pipeline
  SUSPENDED --> ERASED: DPDP erasure pipeline
  ERASED --> [*]
```

A membership is born in one of two states. The ordinary invite-accept flow and the
SSO auto-join flow both create the row directly in `ACTIVE`, so the role is live
immediately. The rarer `PENDING` entry exists for HRIS auto-provisioning, where a
directory sync stages the member ahead of activation, and for rows that bulk
import created before #1854, when it still wrote memberships directly. Since
#1854 joining is invite and accept only: the members POST answers 405, bulk
import sends LEARNER invitations, and accepting an invitation is the one door
into `ACTIVE` for a `PENDING` row. The members PATCH refuses `PENDING` to
`ACTIVE` with `PENDING_REQUIRES_ACCEPT`.

The transition from `ACTIVE` to `SUSPENDED` is triggered by an operator suspending
the member. The reverse, `SUSPENDED` back to `ACTIVE`, is an
operator reactivation. While suspended, the member's role is inert and the API
returns a 403. An expert who still hosts open bookings on the organization's plans
cannot be suspended (`409 EXPERT_HOSTS_SESSIONS`). The suspension takes their plans
there off sale, and the reactivation puts those plans back.

The transition to `REMOVED` is triggered by an operator removing the member, and it
can be reached from either `ACTIVE` or `SUSPENDED`. DELETE and a PATCH to
`REMOVED` share one removal path (`lib/enterprise/member-removal.ts`), which
refuses a non-OWNER with `MEMBER_HAS_OBLIGATIONS` while the member has upcoming
org sessions, live program seats or money still moving at this organization,
and lets an OWNER force the removal. Nobody forces past sessions an expert still
hosts on the organization's plans (`EXPERT_HOSTS_SESSIONS`, `lib/enterprise/hosted-sessions.ts`).
Removing a member mid-cycle is what cascades
the member's `ACTIVE` program assignments to `CANCELLED` (see the
`AssignmentStatus` section below). A free claim of an organisation-only digital
product holds the claimer's `ACTIVE` membership row until it commits, so a removal
either refuses the claim (`403 ORG_MEMBERSHIP_REQUIRED`) or waits for it and
leaves its entitlement; the removal's Serializable retry absorbs that wait.

`REMOVED` is not terminal. The row is kept for the audit trail, and accepting a
new invitation reactivates the same row to `ACTIVE` with the invited role, which
keeps its downstream foreign keys intact. That acceptance is the only way out of
`REMOVED`: the members PATCH refuses any move out of it
(`REMOVED_REQUIRES_REINVITE`), and SSO JIT leaves an existing `REMOVED` or
`ERASED` row alone. An `ERASED` person cannot be invited again (`MEMBER_ERASED` at invite
time), and the accept route refuses an `ERASED` row as well.

The transition to `ERASED` is triggered by the DPDP §12 erasure pipeline when a user
exercises their right to erasure. It can be reached from `ACTIVE`, `SUSPENDED`, or
`REMOVED`, and like `REMOVED` it keeps the row for financial-trail integrity while
scrubbing the user identifiers to pseudonymous values (the partner timestamp is
`User.erasedAt`). A person cannot come back through a request already under way:
accepting an invitation, a first SSO sign-in and creating an organisation each
lock the person's `User` row first and refuse once it is erased
([DPDP and privacy](../../compliance/02-dpdp-and-privacy.md)).

## Deletion

`DELETE /api/organizations/[orgId]` (`app/api/organizations/[orgId]/route.ts`)
is owner-only and runs in one Serializable transaction with three outcomes:

- **Refused (`409`)** while live obligations remain: draft or active
  contracts, unpaid invoices, open purchase orders, unsettled earnings,
  in-flight payouts, a non-zero wallet, unbilled invoice accruals or
  unsettled overage charges (`assertNoLiveOrgObligations`).
- **Soft-deleted (`200 { softDeleted: true }`)** when the org has settled
  money history (any contract, invoice, purchase order, earnings, payout or
  billing account) or owns any digital product, draft or free ones
  included: the org moves to `DEACTIVATED` with `deletedAt` set and its
  contact fields scrubbed. Its products stop selling through
  `sellingOwnerWhere()`, and buyers keep downloading and playing them,
  because those routes check only the purchase.
- **Hard-deleted (`204`)** only for a money-untouched shell that owns no
  digital product.

A serialization conflict that outlasts the retries answers `503` with
code `P2034`; the organisation `PATCH` route does the same (it retries a
serialization failure, then answers `503`). This is not a compliance rule — it's an audit-trail
guarantee.

## Organization creation

`POST /api/organizations` (`app/api/organizations/route.ts`) runs a
single Prisma transaction that:

1. Validates a unique lower-case slug.
2. Creates the `Organization` with `status = PENDING_VERIFICATION`. The
   id is generated upfront (`newId()`, a UUIDv7) so the `BillingAccount` can
   reference it in the same tx; the group-hierarchy columns
   (`parentOrganizationId` / `rootOrganizationId`) are left `null` —
   they're schema-only and inert in v1 (see
   [hierarchy](06-hierarchy.md)).
3. If `canSponsor=true`, creates the `BillingAccount` with the chosen
   `fundingSource`. `walletBalancePaise = 0` is set when the source is
   `WALLET`, and `null` otherwise.
4. Creates an `OWNER` `OrgMembership` row.
5. Upserts an `OrgWorkspaceProfile` for the creator (one row per user who
   operates an org, shared across multiple orgs) and stamps
   `User.orgWorkspaceProfileId`. The response body includes
   `orgWorkspaceProfileId` so the client can land the user on
   `/dashboard/org-workspace/:id/home` without a follow-up fetch.
6. Writes the first `OrgAuditLog` row (category `MEMBER`, action
   `MEMBER_ADDED`).

If `canSponsor || canHost` is false the request is rejected at the Zod
boundary.

### Wizard flow: commit-on-review

The UI wizard at `components/organization/create-wizard/` **defers the
POST to the final Review step's "Launch" action**. Earlier steps
accumulate state in local React state only — dropping out before
Review leaves zero rows in the database. This avoids orphan
`Organization` records from users who bail mid-setup.

The Billing step also takes the registered address. It is optional here, but
no invoice is issued until an owner adds it on Settings › Billing
([the registered address](../../finance/50-b2b/04-invoices-purchase-orders-and-dunning.md#the-registered-address)).

```mermaid
sequenceDiagram
    participant U as User
    participant W as Wizard (client state)
    participant API as POST /api/organizations
    participant R as ReviewStep

    U->>W: Fill Org Info (name, capability, email)
    Note over W: state only — no API call
    U->>W: Fill Billing / Revenue Rates
    Note over W: state only — no API call
    U->>W: Fill Invites
    Note over W: state only — no API call
    U->>R: Review + edit pass
    U->>R: Launch Organization
    R->>API: POST / (create + BillingAccount + OWNER)
    API-->>R: { organization: {...} }
    opt Rate-card fields
        R->>API: POST /[orgId]/rate-cards (bps)
    end
    opt Invitees staged
        R->>API: POST /[orgId]/invitations (parallel)
    end
    R->>U: Redirect /dashboard/organization/[orgId]/home
```

If `Launch` fails after the create POST succeeded but before the rate-card
POST or the invitations land, `ReviewStep` keeps the new organization id in
`createdOrgIdRef`, so a retry within the same mount skips the create call and
reuses that org. A page reload loses the id, and the retry is not guaranteed
idempotent.

## `Contract` lifecycle

```prisma
enum ContractStatus {
  DRAFT
  ACTIVE
  EXPIRED
  TERMINATED
}
```

This doc is the state-machine **overview**. The deep contract mechanics
(supersession terms math, lock fields, cron internals) live in
[contract-lifecycle](../30-programs-and-lifecycle/07-contract-lifecycle.md).

```mermaid
stateDiagram-v2
  [*] --> DRAFT
  DRAFT --> ACTIVE: sign (signedAt)
  DRAFT --> [*]: delete (DRAFT only)
  ACTIVE --> EXPIRED: effectiveTo passes (cron) / RENEWAL supersede
  ACTIVE --> TERMINATED: OWNER end-early / AMENDMENT supersede
  ACTIVE --> ACTIVE: autoRenew cron mints successor (this row → EXPIRED)
  EXPIRED --> [*]
  TERMINATED --> [*]
```

- `DRAFT` → `ACTIVE` via `PATCH /api/organizations/[orgId]/contracts/[contractId]`
  (OWNER only). The handler sets `signedAt = now()` and flips the status.
  `autoRenew` is a safe forward-looking toggle and stays editable on an
  ACTIVE contract; the money/term fields (`effectiveFrom/To`,
  `paymentTermsDays`, `rateCardId`, `billingAccountId`) lock once the
  contract leaves DRAFT or starts billing (`LOCKED_CONTRACT_FIELDS` in
  `lib/enterprise/config-lock.ts`).
- `ACTIVE` → `EXPIRED` when `effectiveTo` passes, set by the
  `jobs/contracts/expire-contracts.ts` cron
  (`.github/workflows/expire-contracts.yml`). Earnings already snapshot
  their `rateCardId` + bps so in-flight settlement isn't affected.
- `ACTIVE` → `TERMINATED` is an OWNER-initiated **end-early** (PATCH
  `status=TERMINATED`). Programs attached to a terminated/expired contract
  can't accept new bookings (`POST /programs` refuses to attach to a
  TERMINATED/EXPIRED contract).

**Auto-renew.** When `autoRenew=true` and `effectiveTo` passes, the
`jobs/contracts/auto-renew-contracts.ts` cron
(`.github/workflows/auto-renew-contracts.yml`) renews instead of letting
expiry run: it claims the row by stamping `autoRenewedAt` (the claim
doubles as a distributed lock — idempotent across replicas), mints a
`RENEWAL` successor (same org / billing account / terms, fresh period),
and flips the old row to `EXPIRED` with the supersession chain set. So an
auto-renewing contract never reaches `expire-contracts` with anything left
to do.

**Supersession chain.** Contracts are immutable once in use, so changing
terms means minting a successor and retiring the old row, recorded via:

- `supersededByContractId` (`@unique`) — old row points forward to the new
- `supersededAt` — when the chain was cut
- `supersessionReason: AMENDMENT | RENEWAL | TERMINATION_REPLACEMENT`

`POST /api/organizations/[orgId]/contracts/[contractId]/supersede` (OWNER)
mints the successor and re-points the programs onto it (so the cycle engine
keeps rolling their assignments), while invoices stay on the old
contract — the money trail rides the term that billed it. The route accepts
`reason: AMENDMENT | RENEWAL`: AMENDMENT cuts over now and retires the old
row → `TERMINATED`; RENEWAL chains off the old `effectiveTo` and retires it
→ `EXPIRED`. `TERMINATION_REPLACEMENT` is enum-reserved but not yet a
supersede-route option. The `@unique` on `supersededByContractId` is the
double-run backstop. Full term-math: see
[contract-lifecycle](../30-programs-and-lifecycle/07-contract-lifecycle.md).

**EXPIRED / TERMINATED cascade.** Retiring a contract (whether via the cron
or an end-early PATCH) takes its dependents down **in the same
transaction**, so nothing is left drawing on a dead contract:

- the contract's `ACTIVE` programs → `EXPIRED`
- their still-`ACTIVE` assignments → `CLOSED` (the cron also pins
  `periodEnd = now`)

`DELETE /api/organizations/[orgId]/contracts/[contractId]` is only
permitted on `DRAFT` contracts; anything else must transition to
`TERMINATED`.

Each transition emits an `OrgAuditLog` entry in the `CONTRACT` category
via `AUDIT_ACTIONS.CONTRACT.{CONTRACT_CREATED, CONTRACT_SIGNED,
CONTRACT_TERMINATED, CONTRACT_EXPIRED, CONTRACT_SUPERSEDED}`.

## `Program` lifecycle

```prisma
enum ProgramStatus {
  ACTIVE
  PAUSED
  EXPIRED
  CANCELLED
}
```

```mermaid
stateDiagram-v2
  [*] --> ACTIVE
  ACTIVE --> PAUSED: pause (no new assignments/bookings)
  PAUSED --> ACTIVE: resume
  ACTIVE --> EXPIRED: contract effectiveTo passes (cron)
  ACTIVE --> CANCELLED: delete (no assignments) / terminal
  PAUSED --> CANCELLED
  EXPIRED --> [*]
  CANCELLED --> [*]
```

- `PAUSED` stops new `ProgramAssignment`s and new bookings against
  existing assignments. Existing sessions already in-flight are not
  cancelled.
- `EXPIRED` is driven by the contract `effectiveTo` cascade — the
  `expire-contracts` / `auto-renew-contracts` crons flip ACTIVE programs
  to EXPIRED in the same transaction that retires the contract (see the
  Contract section above).
- `CANCELLED` is a terminal state set by
  `DELETE /api/organizations/[orgId]/programs/[programId]` (MAINTAINER)
  when there are no assignments. If assignments exist, the route flips
  to `CANCELLED` status rather than hard-deleting.

A program with `configLockedAt` set is never hard-deleted (financial
history rides on it); `archivedAt` is the soft-delete that hides it from
active lists. See [funding-and-programs](03-funding-and-programs.md).

`POST /api/organizations/[orgId]/programs/[programId]/assignments`
only accepts assignments when `program.status = ACTIVE`.

## `AssignmentStatus` lifecycle (summary)

Each `ProgramAssignment` carries its own status (#779 §A — previously
inferred from `periodEnd` vs now). At a glance:

```prisma
enum AssignmentStatus {
  ACTIVE
  ROLLED
  PAUSED
  CLOSED
  CANCELLED
}
```

```mermaid
stateDiagram-v2
  [*] --> ACTIVE: assignment created (stamps Program.configLockedAt on first)
  ACTIVE --> ROLLED: cycle advanced — successor minted
  ACTIVE --> PAUSED: org-suspend cascade froze it
  PAUSED --> ACTIVE: org reactivated
  ACTIVE --> CLOSED: governing contract expired / terminated
  ACTIVE --> CANCELLED: member removed mid-cycle
  ROLLED --> [*]
  CLOSED --> [*]
  CANCELLED --> [*]
```

- `ROLLED` — the nightly cycle engine advanced the period: it minted a
  fresh `ACTIVE` successor (zeroed `engagementsUsed`/`consumedPaise`) and
  pointed the closing row at it via `rolledToAssignmentId` (`@unique`) +
  `rolledAt` (the idempotency gate).
- `CLOSED` — the contract went `EXPIRED`/`TERMINATED` and the cascade
  closed the assignment (no successor).
- `PAUSED` / `CANCELLED` — org-suspension freeze and mid-cycle member
  removal, respectively.

The roll-vs-close decision, period math, and rollover chain are detailed in
[cycle-engine-and-rollover](../30-programs-and-lifecycle/08-cycle-engine-and-rollover.md)
(`lib/enterprise/cycle-engine.ts` + `jobs/billing/advance-program-cycles.ts`).

## Design decisions & trade-offs

Three choices in this doc share one principle — _don't mutate a row whose
history something else depends on; mint a new row and chain._

- **REJECT is a sub-state, not an `OrgStatus`.** Adding a `REJECTED` enum
  value would force every status `switch` to handle it and would lose the
  reason/timestamp once the org re-entered the queue. Instead three nullable
  columns (`verificationReason` / `verificationRejectedAt` /
  `verificationSubmittedAt`) overlay `PENDING_VERIFICATION` (#779 §A). Cost:
  callers must read the columns, not just the status, to know an org was
  bounced.
- **Supersede contracts, don't edit them.** A contract's money/term fields
  lock once it leaves DRAFT (`LOCKED_CONTRACT_FIELDS`). Amending terms mints a
  fresh `Contract` and points the old row forward via
  `supersededByContractId` (`@unique`) — because in-flight earnings and
  invoices snapshot the term that billed them, and a retroactive edit would
  rewrite settled money. The `@unique` on the forward pointer is also the
  double-run backstop (a racing supersede can't fork the chain). The same
  immutable shape governs `RateCard` bumps and `Program` config (#779 §A,
  CRUD completeness landed in `e454d429`). Cost: reading a contract's full
  history means walking the chain, not reading one row.
- **Cascade on terminate runs in the same transaction.** When a contract goes
  `EXPIRED`/`TERMINATED`, its `ACTIVE` programs → `EXPIRED` and their
  still-`ACTIVE` assignments → `CLOSED` **inside the one tx** (the cron also
  pins `periodEnd = now`). If the cascade were a follow-up job, a crash
  between steps would leave an assignment still drawing on a dead contract — a
  _zombie assignment_, the exact bug the cycle engine + cascade work killed
  (#779 §A/§B, `52a6d37f`). Cost: a larger transaction holding
  more row locks — acceptable because termination is rare and operator-driven.

## Related docs

The [organization-types](02-organization-types.md) doc explains how capability
flips also gate status mutations, since an org cannot disable `canSponsor` while it
still holds a non-zero wallet balance. The
[sso-and-authentication](../20-iam-and-security/01-sso-and-authentication.md) doc
covers SSO enforcement for `PENDING_VERIFICATION` orgs, and
[programs](../30-programs-and-lifecycle/02-programs.md) describes the program subtypes
that sit behind this lifecycle.
