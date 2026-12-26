---
title: Organisation types
type: explanation
band: 00-foundations
audience: sde1
status: live
last-reviewed: 2026-12-24
---

# Organisation types

An organisation's type is two booleans on the `Organization` row. `canSponsor` means it pays for its members' bookings. `canHost` means experts earn through it. `deriveCapabilityKind()` in `lib/labels/org-labels.ts` turns the pair into the label a screen shows. It is for display only and gates nothing.

## The four combinations

| `canSponsor` | `canHost` | Kind      | What the organisation has                                                                 | Seeded example                              |
| ------------ | --------- | --------- | ----------------------------------------------------------------------------------------- | ------------------------------------------- |
| true         | false     | `SPONSOR` | A billing account, and so contracts, programmes and invoices                              | Wipro Limited                               |
| false        | true      | `HOST`    | Experts, rate cards, a payout account and earnings                                        | LearnPro Academy, Arjun Anderson's Coaching |
| true         | true      | `HYBRID`  | Both, independently                                                                       | IIT Madras                                  |
| false        | false     | `INERT`   | Nothing. Creating it, or switching to it, is refused by the routes (not by the database). | none                                        |

A new organisation sponsors and does not host unless the request says otherwise.

## What each one switches on

- A route that needs a capability answers 404 when the organisation lacks it (`requireOrgAccess`).
- An invitation or role change can give the `EXPERT` persona only at a host and the `LEARNER` persona only at a sponsor (`EXPERT_REQUIRES_CANHOST`, `LEARNER_REQUIRES_CANSPONSOR`).
- Checkout refuses organisation funding when `canSponsor` is false (`ORG_CANNOT_SPONSOR`).
- Hosting also needs the deployment flag `ENABLE_HOST_ORGS`. While it is off, nobody can create a host or switch hosting on (`HOST_ORGS_GATED`), and no expert's sale is split with a host.

A hybrid does not have two settlement paths that could disagree. One booking is one `Payment` and one journal: the sponsor's rail is debited, and the host share is credited from the host's rate card. When Rachel Anderson books Benjamin Anderson on IIT Madras's account, IIT Madras pays from its wallet and earns its host share back in the same journal ([worked example](../../finance/50-b2b/05-worked-examples.md#example-1-iit-madras-tops-up-and-a-student-books-wallet-rail)).

## Switching a capability

Only an `OWNER` of an `ACTIVE` organisation can switch one, with `PATCH /api/organizations/[orgId]`. A platform admin cannot do it from here. Look for what has to be wound down first.

```mermaid
flowchart TD
  accTitle: Switching a capability
  accDescr: The change needs an active organisation, the deployment or tax condition for turning something on, an owner with a current version, and at least one capability left. Turning one off is refused while its obligations are open.
  P["PATCH with<br/>expectedVersion"] --> A{"ACTIVE, and able to<br/>turn it on?"}
  A -->|"no"| X1["409 or 400"]
  A -->|"yes"| B{"OWNER, and version<br/>current?"}
  B -->|"no"| X2["403 or 409"]
  B -->|"yes"| C{"Would both<br/>be off?"}
  C -->|"yes"| X3["409"]
  C -->|"no"| S{"Sponsor off: balance,<br/>invoice or live seat?"}
  S -->|"yes"| X4["409 wind down"]
  S -->|"no"| H{"Host off: experts,<br/>payouts or earnings?"}
  H -->|"yes"| X5["409 wind down"]
  H -->|"no"| W["Saved and audited"]
```

The checks run inside one Serializable transaction, so an invoice or seat created at the same moment cannot slip past them.

| Change              | Refused while                                                                                                                                                                                                             | Code                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Turn sponsoring on  | An organisation in the `IN` region has no GST state on file and the request gives no state or GSTIN                                                                                                                       | `GST_STATE_REQUIRED` (400)                                           |
| Turn hosting on     | `ENABLE_HOST_ORGS` is off                                                                                                                                                                                                 | `HOST_ORGS_GATED` (400)                                              |
| Turn sponsoring off | The wallet holds money, an invoice is `ISSUED` or `OVERDUE`, or an `ACTIVE` seat has not reached its end date                                                                                                             | `CANSPONSOR_WINDDOWN_REQUIRED` (409, the wallet case without a code) |
| Turn hosting off    | A member with the `EXPERT` persona is `ACTIVE` or `PENDING`, an organisation payout is `PENDING`, `APPROVED` or `PROCESSING`, or an earnings row is still owed (`PENDING_TRUST`, `PENDING`, `HELD`, `READY` or `BATCHED`) | `CANHOST_WINDDOWN_REQUIRED` (409)                                    |

Three consequences are not obvious:

- A `PAID` or `REFUNDED` earnings row is settled and does not block turning hosting off.
- Draft invoices and accruals not yet invoiced do not block turning sponsoring off. The monthly rollup does not read `canSponsor`, so the accruals are still invoiced.
- Turning sponsoring on does not create a billing account. Only organisation creation does. Without one, checkout treats the organisation as `PERSONAL` and it cannot hold a contract.

## Why two booleans and not an enum

**Enforced by** the two columns and the "at least one" check in the create and update routes.

Whether an organisation buys and whether it sells are separate questions. Checkout asks only the first and settlement only the second.

| Considered                        | Why not                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| One `OrganizationKind` enum       | "Does it buy?" must name two values, `HYBRID` is a special case everywhere, and a new capability re-audits every `switch` |
| A `capabilitiesExtra` JSON column | A typed column can be queried and checked; a JSON flag cannot                                                             |

The price is that two columns can both be false, which an enum could not express, so every write path has to check.

**Example.** IIT Madras needs no `HYBRID` value: its wallet checkout reads `canSponsor`, its professors' earnings read `canHost`, and neither code path knows about the other.

**Look again when** a third capability is real. It would be a third boolean.

## Directory type is a different thing

The public organisation pages show `OrgBrandingProfile.directoryType` (`EXPERT_NETWORK`, `CONSULTING_AGENCY`, `LEARNING_INSTITUTION` and so on) when it is stored, and no label when it is empty. An owner or maintainer picks it when creating the organisation or in Settings, General: college or institute, coaching academy, company, or group of experts. `Organization.kind` (`OrgKind`: `AGENCY`, `ENTERPRISE`, `SOLO_PRACTICE`) is a second, nullable classification that no route or seed writes. Neither one grants or gates anything.

## Where in code

- `lib/labels/org-labels.ts` (`deriveCapabilityKind`, labels and badge classes)
- `app/api/organizations/route.ts`, `app/api/organizations/[orgId]/route.ts`, `app/api/organizations/[orgId]/invitations/route.ts`
- `lib/auth-helpers.ts`, `lib/enterprise/membership-guards.ts`, `lib/enterprise/feature-flag.ts`
- `app/explore/enterprise/organisations/`

## Deprecated & Superseded Approaches

Delete any `OrganizationKind` enum (`BUYER`, `PROVIDER`, `HYBRID`), `OrganizationProfile` model or profile id in place of `organizationId`, `capabilitiesExtra` field, or group hierarchy (`parentOrganizationId`, `rootOrganizationId`), which was removed from the schema.
