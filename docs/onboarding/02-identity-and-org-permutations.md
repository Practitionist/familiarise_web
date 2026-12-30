---
title: Identity and organisation permutations
type: explanation
audience: engineers who check or write a role, a persona or a profile
status: live
last-reviewed: 2026-12-24
---

# Identity and organisation permutations

Which kinds of account exist, and how does one gain a side? Four separate facts decide what a signed-in person can do. None implies another, so a check that needs two asks both. What each organisation role may then do is in [roles and permissions](../enterprise/00-foundations/04-roles-and-permissions.md).

## 1. The four axes

Look for who writes each one.

```mermaid
flowchart LR
  accTitle: The four identity axes
  accDescr: The platform role is stored on the user. Personas are the expert and learner profile rows. The organisation role and the persona there are stored on each membership. Each has its own writers.
  S["Sign-up,<br/>org creation,<br/>operator creation"] --> R["Platform role<br/>User.role"]
  P["Onboarding,<br/>add mode,<br/>first booking"] --> X["Personas<br/>profile rows"]
  M["Org creation, invite,<br/>member edit,<br/>SSO join"] --> O["Org role<br/>OrgMembership.role"]
  M --> Q["Persona there<br/>OrgMembership.persona"]
  Q -->|"may create the profile"| X
```

| Axis              | Values                                                                 | Scope            |
| ----------------- | ---------------------------------------------------------------------- | ---------------- |
| Platform role     | `USER`, `ORG_OPERATOR`, `STAFF`, `ADMIN`                               | The account      |
| Persona           | `EXPERT`, `LEARNER`, both or neither                                   | The account      |
| Organisation role | `OWNER`, `MAINTAINER`, `BILLING_ADMIN`, `MANAGER`, `SUPPORT`, `MEMBER` | One organisation |
| Persona there     | `EXPERT`, `LEARNER` or none                                            | One organisation |

## 2. Platform role

`User.role` says only what the account may do on the platform itself.

| Value          | Means                                               | Written by                                                                    |
| -------------- | --------------------------------------------------- | ----------------------------------------------------------------------------- |
| `USER`         | An ordinary account                                 | Every sign-up (the column default)                                            |
| `ORG_OPERATOR` | May create organisations and has the workspace home | Organisation creation that also completes onboarding                          |
| `STAFF`        | Back office                                         | `createBackofficeUser()` ([operators](../authentication/staff-onboarding.md)) |
| `ADMIN`        | Back office, including irreversible actions         | `createBackofficeUser()`                                                      |

An account holds one value. A list of roles was rejected: every check would become a set test, and the back-office session rules would have to reason about mixed sets.

`ORG_OPERATOR` gives no back-office surface, no operator second-factor rule and no role inside any organisation; the `OWNER` membership does that. BetterAuth's `/admin/set-role` is disabled. The Team page moves an operator between `STAFF` and `ADMIN`; no screen gives or takes any other platform role.

**Who may create an organisation** (`POST /api/organizations`): an `ORG_OPERATOR`, an `ADMIN`, or a `USER` who is not yet onboarded and sends the onboarding block. An onboarded `USER` answers 403. Experts and learners join organisations by invitation.

### Why an ordinary account is `USER` and not empty

**Decided** 8 December 2026 by the owner. **Enforced by** the column default and the `PlatformRole` enum.

The BetterAuth admin plugin writes a default role on every sign-up. An empty role was rejected because the plugin would fall back to a string that is not in the enum and break sign-up.

**Example.** Priya signs up and has role `USER` and no profile. Onboarding as a learner adds her `LearnerProfile`, and her session reads `role: "USER"`, `personas: ["LEARNER"]`.

### Why `ORG_OPERATOR` is stored

**Decided** 8 December 2026 by the owner.

Creating a tenant is a right that must exist before the first organisation does. Deriving it from the workspace profile was rejected, because every check would then need a join. The names `ORG_ADMIN` and `ORG_OWNER` were rejected: one reads as a kind of `ADMIN`, the other is already a fact about one organisation.

**Example.** Grace creates her first organisation and becomes `ORG_OPERATOR` in that transaction; her next one passes the stored check.

## 3. Personas come from profiles

A persona is the existence of a profile row, never a role value. `personasOf()` (`lib/auth/personas.ts`) reads the two profile ids, expert first. The session reads them from the profile rows in its one statement; `User` holds no copy.

| Persona   | Created by                                                                                                             |
| --------- | ---------------------------------------------------------------------------------------------------------------------- |
| `EXPERT`  | The expert path, add mode, or an SSO join that takes up a pending `EXPERT` invitation (a placeholder profile)          |
| `LEARNER` | The learner path, the first booking, request or trial (`ensureLearnerProfile`), or a membership with persona `LEARNER` |

- **Both at once** is allowed, and an expert may book another expert.
- **Back-office accounts hold none.** Every profile creator reads the role on its own transaction and refuses with `403 BACKOFFICE_HOLDS_NO_PERSONA` (`lib/profiles/backoffice-persona.ts`), so a support agent cannot handle a case about their own booking.
- **A persona is not permission.** Whether an expert can be booked depends on [verification](./04-verification-lifecycle.md), and checkout has its own self-deal guard.
- **Deleting a profile** is the owner's act, with the refusals below.

| Delete                                                                      | Answer                                                                               |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Either profile with active or upcoming bookings                             | `400 ACTIVE_APPOINTMENTS_BLOCK_DELETE`                                               |
| Expert profile with booking or money history, even if a membership holds it | Deactivated, not deleted; it still counts as the persona and the membership keeps it |
| Expert profile with no history, held by a membership                        | `409 PROFILE_IN_MEMBERSHIP`                                                          |
| Expert profile booked while it is being deleted                             | `409 BOOKING_HISTORY_BLOCKS_DELETE`                                                  |
| Learner profile with payments                                               | `400 MONEY_HISTORY_BLOCKS_DELETE`                                                    |
| Learner profile held by a membership                                        | `409 PROFILE_IN_MEMBERSHIP`                                                          |
| Learner profile with booking requests                                       | `409 BOOKING_HISTORY_BLOCKS_DELETE`                                                  |

**Where a person lands** from `/dashboard` (`resolveDashboardLanding`), first match wins:

1. `ADMIN` and `STAFF`: the back office.
2. `ORG_OPERATOR`: the workspace's default organisation while still an active member of it, else the workspace home, else `/dashboard/organization`.
3. Anyone else: the expert home, then the learner home, then a workspace home they hold, then their highest-ranked organisation, then the wizard.

### Why personas are profile rows and not copies

**Decided** 8 December 2026 by the owner.

The `User` row once copied each profile id, and the copies drifted: an expert with a profile could read as not being one.

| Considered                                        | Why not                                                        |
| ------------------------------------------------- | -------------------------------------------------------------- |
| Persona words in `User.role`                      | One value forces a person who teaches and learns to choose     |
| Keeping the copies with a reconciliation job      | A second source for a fact the database already records        |
| A stored "active persona" or last-used preference | A third source; each persona already has its own dashboard URL |

**Example.** Andrew owns an `ExpertProfile`, so his session says `personas: ["EXPERT"]` with nothing else to keep in step.

## 4. Organisation role and persona there

One person has one `OrgMembership` per organisation: a **role** (what they manage) and at most one **persona** (which side of a session they sit on). The database holds two rules (`prisma/migrations`):

| Rule                                                 | Enforcer                                                             |
| ---------------------------------------------------- | -------------------------------------------------------------------- |
| A `MEMBER` must hold a persona, invitations included | `org_membership_member_has_persona`, `invitation_member_has_persona` |
| The profile link matches the persona, or neither     | `org_membership_persona_matches_profile`                             |

Any role may hold a persona. The organisation's capabilities limit which persona it can give, at invitation, at accept and on a member edit:

| Organisation | Persona `EXPERT`               | Persona `LEARNER`                  |
| ------------ | ------------------------------ | ---------------------------------- |
| Sponsor only | No (`EXPERT_REQUIRES_CANHOST`) | Yes                                |
| Host only    | Yes                            | No (`LEARNER_REQUIRES_CANSPONSOR`) |
| Both         | Yes                            | Yes                                |
| Neither      | Cannot exist                   | Cannot exist                       |

Creating and editing an organisation refuse one with neither capability.

A persona never flips between `EXPERT` and `LEARNER` in place, and nobody assigns themselves a sponsored seat; the rules are in [roles and permissions](../enterprise/00-foundations/04-roles-and-permissions.md#one-person-both-sides). Organisation status matters too: `SUSPENDED` and `DEACTIVATED` refuse new members, while an organisation awaiting verification can still be joined up to a cap ([lifecycle](../enterprise/00-foundations/05-organization-lifecycle.md)).

### Why roles and personas are shaped this way

**Decided** 8 December 2026 by the owner.

| Considered                         | Why not                                                                                 |
| ---------------------------------- | --------------------------------------------------------------------------------------- |
| Only `MEMBER` holds a persona      | An owner who teaches would need a second account                                        |
| Two meanings of "operator"         | A reader would treat `ORG_OPERATOR` as back office; the prefix alone does not stop that |
| Custom roles for each organisation | No organisation has asked for them                                                      |

**Example.** An owner of LearnPro Academy who also teaches there is `OWNER` with persona `EXPERT`, on one account.

### Why the field is called `persona`

**Decided** 8 December 2026 by the owner.

The account and the membership ask the same question, so they share one word and one enum. It is a column with a check, not derived from which profile link is set, which would let one row hold both. `seat` was rejected, because it already means a booking place and a licensed programme place; `side` would have needed an enum of its own.

**Example.** At IIT Madras, which hosts and sponsors, an owner who teaches is `OWNER` with persona `EXPERT`. Giving Priya persona `EXPERT` at Wipro Limited, which only sponsors, answers `400 EXPERT_REQUIRES_CANHOST`.

**Look again when** one person must both learn and teach in the same organisation.

## 5. How an account gains a side

| Path                                  | Writes                                                                              | Guard                                                                                            |
| ------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Wizard submit                         | Date of birth, consent, the flag, the path's profile; never `User.role`             | Own account; path `EXPERT` or `LEARNER`; not back office                                         |
| Organisation creation with onboarding | `ORG_OPERATOR`, the organisation, the `OWNER` membership, the workspace profile     | Not yet onboarded                                                                                |
| [Gate](./01-system-reference.md)      | Date of birth, consent, the flag; no role, no profile                               | Active membership or pending invitation to the verified address                                  |
| Add mode                              | An `ExpertProfile`                                                                  | Onboarded, not back office, no expert profile                                                    |
| Invitation accept                     | The membership with the invitation's role and persona; a `LearnerProfile` if needed | Onboarded, address matches, organisation open. Persona `EXPERT` needs an existing expert profile |
| SSO first sign-in                     | `MEMBER` with persona `LEARNER`, or a pending invitation's role and persona         | [SSO](../authentication/sso.md)                                                                  |

**The two ways in differ for an expert.** Accepting an `EXPERT` invitation without a profile is refused with `NOT_AN_EXPERT`, because an expert identity needs a field, rates, verification and payout details that one click cannot supply. The person opens add mode, then accepts. An SSO sign-in that takes up the same invitation creates a placeholder expert profile instead, unverified and so unlisted. The default join persona is locked to `LEARNER`, so only a pending `EXPERT` invitation reaches that path.

**Example.** Grace is invited to LearnPro Academy, a host, as `MEMBER` with persona `EXPERT`. She is new, so the gate onboards her. Accept answers `NOT_AN_EXPERT`, and the invitation page links her to `/form/onboarding?add=EXPERT`. After submitting it she accepts; her account then holds the expert side and her membership links it.

## 6. What waits for onboarding

An API route that creates or pays for a booking or purchase asks `requireApiAuth({ onboarded: true })`, which answers `403 ONBOARDING_REQUIRED` until the flag is set. An organisation's owner finishes onboarding before paying: the invoice and wallet top-up routes pass the same option to `requireOrgAccess`. Back-office accounts pass. The date of birth is the 18+ check, and a page guard alone covers neither a stale tab nor a direct call.

`fetchWithIdentity` answers the refusal by opening the wizard with the current page as `callbackUrl`; the request and trial dialogs first put the picked time in that address. An organisation may assign a programme place to a member who has not passed the gate, who cannot use it until then.

The wizard and the gate offer **Delete my account**, as Settings does. An unfinished account is [deleted after 30 days](../authentication/sign-in-flows.md#an-account-that-never-verifies-or-never-finishes).

## Where in code

- `lib/auth/personas.ts`, `lib/auth/session-profiles.ts`, `lib/profiles/`
- `lib/api/organizations/membership-transitions.ts` (persona effects), `lib/enterprise/membership-guards.ts`
- `app/api/organizations/route.ts`, `app/api/organizations/invitations/accept/route.ts`, `lib/sso/jit-membership.ts`
- `prisma/schema.prisma`: `PlatformRole`, `Persona`, `OrgRole`
- Tests: `__tests__/enterprise/platform-role-persona-pin.test.ts` refuses a persona read from `User.role`

## Deprecated & Superseded Approaches

- Persona values in `PlatformRole` (the retired expert and learner words) and a workspace value that "books nothing": replaced by profile rows and `ORG_OPERATOR`.
- `EXPERT` and `LEARNER` as organisation roles: replaced by `MEMBER` plus a persona.
- The five profile-id columns on `User`.
- Adding an expert profile flipping the platform role.
