---
title: Authorization matrices
type: reference
audience: engineers adding or changing a permission
status: live
last-reviewed: 2026-12-24
---

# Authorization matrices

This page answers one question: which matrix answers a permission question, and why there are three. The guards that read them are in [guards and status codes](./README.md).

```mermaid
flowchart TB
  accTitle: The three matrices and what composes them
  accDescr: A request is authenticated first. An organisation route then reads the membership's role and persona, plus the organisation's capabilities. A back-office route reads the platform role against a surface map.
  A["requireApiAuth:<br/>session, ban, operator 2FA"] --> P["Platform role<br/>User.role"]
  A --> O["Organisation route"]
  A --> B["Back-office route"]
  O --> CAP["Capability gates:<br/>canSponsor, canHost, funding"]
  CAP --> M["Organisation matrix:<br/>OrgMembership role and persona"]
  B --> S["Back-office matrix:<br/>User.role on a surface"]
  P --> B
```

| Matrix        | Key                                | Size                               | Source                               | Enforced by                   |
| ------------- | ---------------------------------- | ---------------------------------- | ------------------------------------ | ----------------------------- |
| Platform role | `User.role`                        | 4 values                           | `PlatformRole` in the schema         | `isPrivileged()` in a handler |
| Organisation  | `OrgMembership.role` and `persona` | 6 roles, 59 keys, 2 persona grants | `lib/auth/org-permissions.ts`        | `requireOrgAccess`            |
| Back office   | `User.role` on a surface           | 4 roles, 53 keys                   | `lib/auth/backoffice-permissions.ts` | `requireBackofficeSurface`    |

A route that needs two axes checks both, and neither implies the other. A platform `ADMIN` reaching an organisation endpoint gets a synthetic `OWNER` membership only on `readOnly` gates; every write answers 403 `ADMIN_READ_ONLY`, and admin writes go through the audited `/api/admin/*` routes. Capability gates still apply, so an admin asking for a wallet-only endpoint of an invoiced organisation gets 404.

## 1. Platform role

| Value          | Meaning                                                                          |
| -------------- | -------------------------------------------------------------------------------- |
| `USER`         | The default. Grants nothing beyond the account                                   |
| `ORG_OPERATOR` | May create organisations and owns the workspace home; written with the first one |
| `STAFF`        | Support and moderation: privileged, bounded                                      |
| `ADMIN`        | Answers for the irreversible actions                                             |

It is not a hierarchy. Only `ADMIN` and `STAFF` are privileged (`isPrivileged()`, `isBackofficeRole()`). Whether a person delivers or receives sessions is not a role: it is the persona their `ExpertProfile` and `LearnerProfile` rows give (`personasOf()`), and an operator holds none. `isPrivileged()` answers the coarse question inside a handler. It never guards a back-office route.

## 2. Organisation

What each role may do is on [roles and permissions](../enterprise/00-foundations/04-roles-and-permissions.md): `ORG_PERMISSIONS` maps each key to the roles that hold it, and `ORG_PERSONA_PERMISSIONS` adds `myProgram.read` for persona `LEARNER` and `myArrangement.read` for `EXPERT`. The sidebar, page guards and API routes read the same map, so a tab cannot be shown that its API refuses. `ORG_ROLE_RANK` orders roles for display and picks the landing organisation; it authorises nothing. `members.manage` lets a holder manage the operational roles, and touching an owner, maintainer or billing role also needs `members.role.grant.governance`. Why a matrix beats a rank ladder is on [that page](../enterprise/00-foundations/04-roles-and-permissions.md#why-a-matrix-and-not-a-rank-ladder), and every combination of platform role, persona and organisation role is in [identity and organisation permutations](../onboarding/02-identity-and-org-permutations.md).

## 3. Back office

`ADMIN` and `STAFF` share one route tree, `(backoffice)/[tree]`, so what separates them lives in this map. An admin moves a colleague between the two on the Team page ([changing a role](../authentication/staff-onboarding.md#changing-someones-role)). The policy is stated once at the top of the source file:

- **Staff own support end to end:** tickets, feedback, moderation, appointments and user verification.
- **Staff read every money surface** and, above bounded limits, mutate none of it. A support agent who cannot see a payment cannot answer a billing ticket.
- **Staff read lists on screen, and only an admin takes one as a file.** A download holds thousands of people's details and leaves our control, so `lists.export` is asked on top of the list's own key. One document for one case, such as an invoice PDF, is not a list.
- **Staff read recording metadata, and only an admin plays a recording.** The content belongs to the two people in the session.
- **Admins alone** execute money above the staff limits, own organisation lifecycle and platform configuration, and take destructive user actions. One admin's decision is final on a money action, behind step-up, budgets and the audit log.

A surface is a key. A route that needs a role distinction adds a key. A bare `isPrivileged()` in a route hides its grant from the file that lists every grant.

### Keys both `STAFF` and `ADMIN` hold

| Area                 | Keys                                                                                                                                                                                      |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Support              | `tickets.manage`, `threads.manage`, `feedback.manage`, `moderation.manage`, `supportChat.read`, `supportChat.intervene`                                                                   |
| Bookings and people  | `appointments.manage`, `appointments.liftSeatRemoval`, `classSeries.support`, `users.read`, `users.verify`, `team.read`, `blog.review`, `incidents.read`, `analytics.read`, `opsLog.read` |
| Money and recordings | `payments.read`, `refunds.read`, `disputes.read`, `invoices.read`, `mentorships.read`, `payouts.read`, `referrals.read`, `recordings.read`                                                |
| Bounded money writes | `supportRefunds.executeBounded`, `supportHolds.manage`, `appointments.cancelForPlatform`                                                                                                  |

### Keys only `ADMIN` holds

| Area             | Keys                                                                                                                                                                                                 |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Money and tax    | `payments.manage`, `refunds.manage`, `disputes.manage`, `invoices.manage`, `mentorships.manage`, `payouts.manage`, `referrals.manage`, `approvalPayments.manage`, `classSeries.money`, `tds.read`    |
| People and mail  | `users.moderate`, `recordings.play`, `leads.manage`, `newsletter.manage`, `newsletter.send`, `engineering.escalate`, `lists.export`                                                                  |
| Platform control | `organizations.manage`, `announcements.manage`, `trialPricing.manage`, `discounts.manage`, `systemJobs.manage`, `maintenance.manage`, `videoConfig.manage`, `compliance.manage`, `incidents.declare` |

`erasures.secondCheck` is held by both operator roles, because with one admin somebody else has to give [the second say on a deletion](../compliance/08-requests-from-locked-out-people.md#when-there-is-nothing-to-name). `users.unlinkSso` is too: support does it, and the door also needs [an owner's own support case](../authentication/sso-identity-removal.md).

`team.read` is split from `users.read` because a roster with every operator's 2FA state and last activity is reconnaissance for the door that suspends them. Its changes reuse `users.moderate`, because a second key for "change someone's access" is a second place to get the policy wrong. No route asks `approvalPayments.manage` today.

### Rules the matrix cannot show

| Rule                    | Detail                                                                                                                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where it is enforced    | A route starts with `requireBackofficeSurface(key)` or is a `withOpsAction` door, which calls it and writes the audit row. A refused role gets 403 `FORBIDDEN`                            |
| Reason                  | Every audited door needs a reason of at least 5 characters, except a lead status change (only "lost" needs one) and a newsletter test send                                                |
| Fresh sign-in           | A door opts in with `stepUp`, so check the route; examples are in [step-up](../authentication/sign-in-flows.md#5-step-up-proving-it-again)                                                |
| A second key inside     | Banning, suspending and removing a public review need `users.moderate` inside the `moderation.manage` door                                                                                |
| Staff money limits      | Refunds and platform cancels by staff are bounded per payment and per rolling day (`lib/support/money-policy.ts`, [money remedies](../support/05-money-remedies.md))                      |
| Emails and evidence     | A dispute's evidence, and the buyer's email on its list and detail, need `disputes.manage`; invoices and tax withhold emails from `STAFF`. Other money rows show the email they name      |
| Metrics                 | The per-person rows and self-serve figures go only to a viewer who holds `systemJobs.manage`                                                                                              |
| Audit log               | `STAFF` read only their own rows                                                                                                                                                          |
| Allowlisted money reads | Admin payment and refund reads leave out payer instrument hashes, gateway metadata, failure text and refund-owed notes                                                                    |
| Anonymous reviews       | Staff see the author on the report decision card, labelled "Anonymous to the public". Only the public profile hides them, because moderating an abusive review needs to know who wrote it |

`POST /api/user/consent` is an operator recording their own consent, not a surface: it asks `requireApiAuth` and then `isPrivileged()`. The operator two-factor gate applies before any key ([guards](./README.md#1-api-route-guards)). `__tests__/backoffice/route-surface-gates.test.ts` pins routes to their key and 403, and `raw-role-guards-removed.test.ts` fails if a role-named guard returns. Back-office times print in India time ([the back-office record](../decisions/2026-11-16-train-6-back-office.md)).

## 4. Why three matrices and not one

Privilege here is not one-dimensional. An organisation's finance role outranks its operations role yet must see less of operations, and a platform role has no organisation at all. One combined map would need a column per organisation or a rank that lies.

### Why a session cap is not a fourth matrix

A limit on sessions belongs to a purchased mentorship, not to a plan level. `mentorshipEntitlement()` (`lib/booking/entitlement.ts`) is the one counter. **Rejected:** a session cap per plan level, because a second counter would let the allocator oversell.

### Why not BetterAuth's access control

`lib/auth.ts` does wire the admin plugin's roles (`adminRoles: ["ADMIN", "STAFF"]`, with `staffAc` granting `user: list, get` only), but no matrix uses `hasPermission` as its guard. `staffAc` has no `set-role` because the library's route does not compare the actor's rank with the target's.

| Considered                             | Why not                                                                                                                 |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Statement lists per role               | Denying by leaving things out is invisible in review. A matrix row that does not exist grants nothing                   |
| The plugin's check on organisation use | It knows a role name and no organisation, so `MAINTAINER` of one is the same string as `MAINTAINER` of another          |
| Guarding with `hasPermission`          | It looks a role name up in the `roles` map. Drop that option and every role would resolve against the built-in defaults |

The plugin's endpoints are all in `disabledPaths`, so nothing reachable over HTTP consults its statements.

### Why there is no admin level

**Decided** 8 April 2026. An `AdminLevel` enum (`SUPER_ADMIN`, `ADMIN`, `MODERATOR`) existed and no code read it for a decision, while every admin route treated `ADMIN` as full access. It was dropped, and `ADMIN` and `STAFF` are the two levels.

| Considered                                  | Why not                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------- |
| Implement the three-level matrix            | No current use, and wasted if a real role and permission table comes later |
| Two levels `ADMIN` and `MODERATOR` in place | A third concept beside `User.role`, which already tells the two apart      |
| Keep the unused column                      | It drifts, and every new feature has to decide whether to read it          |

**Look again when** finer permissions become necessary; the answer then is a permission and role table or a policy engine, not a third enum value.

## Where in code

- `lib/auth/org-permissions.ts`, `backoffice-permissions.ts`, `role-ranks.ts`, `personas.ts`, `lib/auth-helpers.ts`, `lib/backoffice/ops-action-log.ts`.
- Tests: `__tests__/enterprise/org-route-matrix-pin.test.ts`, `__tests__/security/admin-plugin-fenced.test.ts`, `__tests__/backoffice/route-surface-gates.test.ts`.

## Deprecated & Superseded Approaches

- **Role-named guards** (ADMIN only, ADMIN or STAFF). Every route asks a matrix key.
- **`AdminLevel`** and its column on `AdminProfile`.
- **Personas in `PlatformRole` and `OrgRole`** (`EXPERT`, `LEARNER`). A persona comes from the profile rows, or from `OrgMembership.persona`.
- **`isOperatorRole`, `OPERATOR_ROLES`, `createOperator`**: now `isBackofficeRole`, `BACKOFFICE_ROLES`, `createBackofficeUser`, so "operator" does not also mean an organisation operator.
- **Organisation rank floors** in routes, replaced by the matrix.
