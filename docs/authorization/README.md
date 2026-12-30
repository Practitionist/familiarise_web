---
title: Authorization guards
type: reference
audience: engineers adding a route or a page
status: live
last-reviewed: 2026-12-28
---

# Authorization

This folder answers **what a signed-in user may do**. This page answers one question: which guard a route or page uses, and what it answers. Who the user is (sessions, sign-in, 2FA, SSO) is in [authentication](../authentication/README.md).

| Page                                                                      | Read it for                                                         |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| This page                                                                 | Guards, their order and their status codes                          |
| [Authorization matrices](./01-authorization-matrices.md)                  | Which role or surface grants what, and why there are three          |
| [Acting on someone else's record](./02-acting-on-someone-elses-record.md) | What staff, an admin or an organisation may do to another's records |

Permissions come from three matrices: the platform role (`User.role`: `USER`, `ORG_OPERATOR`, `STAFF`, `ADMIN`), the organisation membership (`OrgMembership.role`, in `lib/auth/org-permissions.ts`) and the back-office surfaces (`lib/auth/backoffice-permissions.ts`). Only `ADMIN` and `STAFF` are privileged (`isPrivileged()`). `ORG_ROLE_RANK` is display order only and never decides access.

## 1. API route guards

Each guard in `lib/auth-helpers.ts` returns `{ session }` or `{ error }`. Return the error unchanged.

| Guard                                                | Admits                                                                    | Refuses with                                       |
| ---------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------- |
| `requireApiAuth({ expectUser? })`                    | A live, unbanned session; an operator needs 2FA                           | 503, 401, 403, 428, 409                            |
| `requireApiSession()`                                | The same without the 2FA gate, for the session probe and one product read | 503, 401, 403                                      |
| `requireBackofficeSurface(surface, { expectUser? })` | A role that holds `surface`                                               | 503, 401, 403, 428, then 403 `FORBIDDEN`, then 409 |
| `requireOrgAccess(organizationId, opts)`             | A member holding the permission (section 2)                               | See section 2                                      |
| `authorizeEventAccess(session, type, id, method)`    | A party to the event, or a privileged user                                | 403, or `null` to continue                         |
| `resolveEventHostActor(session, type, id)`           | Who acts for the host: `staff`, `expert`, `host-org` or `null`            | The caller decides                                 |
| `isPrivileged(role)`, `checkOwnership(...)`          | Booleans for a branch inside a handler                                    | The caller decides                                 |

`requireBackofficeSurface` and `requireOrgAccess` call `requireApiAuth` first. The middleware only checks that a session cookie is there, so every handler calls a guard itself: `__tests__/security/every-route-has-a-guard.test.ts` follows each exported handler and fails on one that reaches none, unless its list names the handler with the reason it needs none. A back-office route names a **surface**, never a role. On a group event a collaborator is admitted for `GET` only.

**Operator 2FA gate.** A `STAFF` or `ADMIN` session with no authenticator gets 428 `TWO_FACTOR_REQUIRED` with `X-Auth-Action: enroll-2fa`. A route that calls `getSession()` directly and checks the role inline gets `null` for such a session and answers 401, so it fails closed. Designated QA operators are the one exception, off production only ([staff onboarding](../authentication/staff-onboarding.md#9-two-factor-policy-seeds-and-qa-operators)).

Two more guards sit on top for some writes:

- **Step-up.** `requireFreshSession(auth)` answers 403 `REAUTH_REQUIRED` unless the session was proven in the last 15 minutes. Back-office doors opt in with `withOpsAction(..., { stepUp })`. Check the route ([examples](../authentication/sign-in-flows.md#5-step-up-proving-it-again)).
- **Identity.** `expectUser: true` answers 409 `IDENTITY_CHANGED` when the tab was rendered for another user ([how tabs stay honest](../authentication/redirects-and-navigation.md#4-how-tabs-stay-honest)).

## 2. `requireOrgAccess`

```ts
requireOrgAccess(organizationId, {
  permission?: OrgSurface | readonly OrgSurface[], // any of; omitted = any active member
  canSponsor?: true,
  canHost?: true,
  fundingSource?: FundingSource,
  requireActive?: true,
  allowSuspended?: true, // no effect when combined with `permission`
  readOnly?: true, // the only gates a platform ADMIN passes
  expectUser?: true,
});
```

Look for where the answer is 404 and where 403.

```mermaid
flowchart TD
  accTitle: Order of checks in requireOrgAccess
  accDescr: Authentication comes first, then the organisation must exist and not be deactivated, then capability gates answer 404 or 409, then a platform admin passes read-only gates only, then membership and permission are checked.
  A["requireApiAuth"] --> O{"Organisation exists?"}
  O -- no --> E404["404"]
  O -- yes --> D{"Deactivated?"}
  D -- yes --> E403D["403"]
  D -- no --> RA{"requireActive and<br/>not ACTIVE?"}
  RA -- yes --> E409["409 ORG_NOT_VERIFIED"]
  RA -- no --> CAP{"canSponsor, canHost or<br/>fundingSource missing?"}
  CAP -- yes --> E404C["404"]
  CAP -- no --> ADM{"Platform ADMIN?"}
  ADM -- "yes, readOnly gate" --> OK["admitted as OWNER stub"]
  ADM -- "yes, other gate" --> E403A["403 ADMIN_READ_ONLY"]
  ADM -- no --> M{"Active member<br/>with permission?"}
  M -- no --> E403M["403"]
  M -- yes --> OK
```

| Refusal                  | Why it has that status                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------ |
| 404 on a capability gate | A host-only organisation has no sponsor API, so "not found" is the honest answer                 |
| 409 `ORG_NOT_VERIFIED`   | Allowed later, once a platform admin verifies the organisation                                   |
| 403 `ADMIN_READ_ONLY`    | Admin writes go through the audited `/api/admin/*` doors, not the organisation's own routes      |
| 403 on membership        | No membership, a status other than `ACTIVE` (unless `allowSuspended`), or a role without the key |
| 503 with `Retry-After`   | A schema read failed mid-deploy (`P2022`); retry                                                 |

The `OWNER` stub a platform admin gets (`__admin_stub_<userId>`) exists on `readOnly` gates only, meaning GET handlers and the organisation's server pages. `__tests__/enterprise/admin-stub-read-only.test.ts` fails a `readOnly` gate outside a GET handler. `__tests__/enterprise/org-route-matrix-pin.test.ts` fails an organisation route with no matrix key or a rank check: there is no rank comparator and no owner-only wrapper, so an owner-only route names an OWNER-only key. Every organisation-route consent read names a `dataFiduciary`, this organisation's `org:<id>` or the platform's, because another organisation's rows would reveal a member's other memberships (`__tests__/enterprise/consent-fiduciary-scope.test.ts`).

## 3. Page guards

`lib/auth-guard.ts` guards redirect instead of returning a status.

| Guard                                | Sends away to                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `requireAuth()`                      | Sign-in: no session, or suspended                                                                            |
| `requireOnboarded()`                 | As above; a customer not finished goes to `/onboarding/gate` (invitee or member) or `/form/onboarding`       |
| `requireUserRole(roles)`             | `/dashboard`                                                                                                 |
| `requireOperator()`                  | `/auth/two-factor/setup` until 2FA is enrolled                                                               |
| `requireOperatorAwaitingTwoFactor()` | `/dashboard` once enrolled: the setup page's own guard, and the only exemption                               |
| `requireBackofficePage(gate, tree)`  | `/dashboard`, or the tree's own landing                                                                      |
| `requireNotOnboarded()`              | The wizard's guard: invitees to the gate; operators and finished users to `/dashboard`, except `?add=EXPERT` |

A lookup that did not complete throws to the error boundary, which retries, instead of redirecting. Every `(backoffice)/[tree]` page calls `requireBackofficePage` itself, because layouts do not re-run on client navigation and a hidden sidebar link is not access control.

## 4. Status codes

| Status | Meaning                                                                               |
| ------ | ------------------------------------------------------------------------------------- |
| 401    | No session, or an expired one                                                         |
| 403    | Signed in but not allowed (role, membership, suspended account), or `REAUTH_REQUIRED` |
| 404    | The resource, or the capability for this organisation, does not exist                 |
| 409    | `ORG_NOT_VERIFIED`, or `IDENTITY_CHANGED`                                             |
| 428    | An operator must enrol 2FA first                                                      |
| 503    | Session lookup or schema read did not complete; retry after `Retry-After`             |

A 503 is never "signed out": the client retries and keeps the session. Error codes and their copy are in [errors](../authentication/errors.md). The operator route decision matrix is in [auth helpers](../api/auth-helpers.md), and what each organisation role sees is in [roles and permissions](../enterprise/00-foundations/04-roles-and-permissions.md).

## Where in code

- `lib/auth-helpers.ts`, `lib/auth-guard.ts`, `lib/auth/step-up.ts`.
- `lib/auth/org-permissions.ts`, `backoffice-permissions.ts`, `role-ranks.ts`, `lib/enterprise/membership-guards.ts`.

## Deprecated & Superseded Approaches

- **Asking a route for a role by name**: back-office routes name a surface.
- **Rank ladders** that compare one organisation role with another: replaced by the permission matrix.
