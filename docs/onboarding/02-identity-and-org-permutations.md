---
title: Identity and organisation permutations
band: onboarding
audience: sde1
status: live
last-reviewed: 2026-12-09
---

# Identity and organisation permutations

Four independent facts decide what a signed-in person can do on the platform, and most onboarding defects come from a combination nobody wrote down. This document names the four axes, lists every combination the code allows or refuses with the code that decides it, and lists every path that writes one of them. The design is [the role split record](../decisions/2026-12-08-role-split-platform-role-persona.md).

## The four axes

The table below defines the axes and where each is stored. No axis implies another; a check that needs two asks both.

| Axis                       | Values                                                                 | Stored on                                                      | Set by                                                                                                                                                  |
| -------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Platform role              | `USER` (the default), `ORG_OPERATOR`, `STAFF`, `ADMIN`                 | `User.role`, one value per account                             | Sign-up writes `USER`; `POST /api/organizations` writes `ORG_OPERATOR` with the first organisation; `createBackofficeUser()` writes `STAFF` and `ADMIN` |
| Persona                    | `EXPERT`, `LEARNER`, both or neither                                   | The `ExpertProfile` and `LearnerProfile` rows, keyed by userId | The onboarding path, the add mode, the first booking (`ensureConsulteeProfile`) and a membership persona (`applyMembershipPersonaEffects`)              |
| Organisation role          | `OWNER`, `MAINTAINER`, `BILLING_ADMIN`, `MANAGER`, `SUPPORT`, `MEMBER` | `OrgMembership.role`, one per (user, organisation)             | Organisation create (the `OWNER` row), invitation accept, member edit, SSO just-in-time join                                                            |
| Persona in an organisation | `EXPERT`, `LEARNER` or none                                            | `OrgMembership.persona`, with the matching profile link        | The same writers, through `applyMembershipPersonaEffects()`                                                                                             |

`personasOf()` (`lib/auth/personas.ts`) derives the session's `personas` from the two profile ids, expert first, and `session.user.organizationMemberships[]` carries each membership's `role` and `persona`. A `STAFF` or `ADMIN` account holds no persona: every profile creator reads the account's role on its own transaction and refuses with `BACKOFFICE_HOLDS_NO_PERSONA` before the write (`lib/profiles/backoffice-persona.ts`).

## Organisation role × persona

Any rung may hold one persona, and `MEMBER` must hold one. Two CHECK constraints in `prisma/sql/check-constraints.sql` enforce it: `org_membership_member_has_persona` refuses a `MEMBER` row without a persona, and `org_membership_persona_matches_profile` refuses a row whose profile link does not match its persona.

| Organisation role                                            | No persona                                            | Persona `EXPERT`                                                                      | Persona `LEARNER`                                                                                    |
| ------------------------------------------------------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `OWNER`, `MAINTAINER`, `BILLING_ADMIN`, `MANAGER`, `SUPPORT` | A manager only; both profile links are null           | Manages and delivers here, for example an owner who teaches; links the expert profile | Manages and learns here; links the learner profile. Cannot assign themselves a program seat (`SELF`) |
| `MEMBER`                                                     | Refused by the CHECK and by `MEMBER_REQUIRES_PERSONA` | Delivers sessions here                                                                | The usual B2B learner                                                                                |

The persona gates follow the organisation's capability: `EXPERT` needs `canHost` (`EXPERT_REQUIRES_CANHOST`) and `LEARNER` needs `canSponsor` (`LEARNER_REQUIRES_CANSPONSOR`), at invitation issue, at accept and on a member edit. A persona never switches between `EXPERT` and `LEARNER` in place, and a persona with history here (bookings, seats or earnings, `countMemberHistory()`) is changed by removing and re-inviting (`lib/enterprise/membership-guards.ts`).

## Organisation capability × persona

The table below shows which personas an organisation can give; operator rungs are allowed on every organisation.

| Capability   | Persona `EXPERT`               | Persona `LEARNER`                  |
| ------------ | ------------------------------ | ---------------------------------- |
| Sponsor only | No — `EXPERT_REQUIRES_CANHOST` | Yes                                |
| Host only    | Yes                            | No — `LEARNER_REQUIRES_CANSPONSOR` |
| Both         | Yes                            | Yes                                |
| Neither      | No                             | No                                 |

## Organisation status × what a member can do

An organisation is created `PENDING_VERIFICATION` and an admin moves it through `VERIFY` / `REJECT` / `SUSPEND` / `REACTIVATE` / `DEACTIVATE` with a CAS on the current status (`app/api/admin/organizations/[orgId]/verify/route.ts`). `PENDING_VERIFICATION` gates SSO, invoiced billing and bulk invites, and caps INVOICE-funded checkout at the credit limit; it does not block invitation accept. `SUSPENDED` and `DEACTIVATED` block accept (`isOnboardingBlocked`).

## Entry paths that change identity

The table below lists every path that writes a platform role, a profile or a membership persona, so a new path can be checked against it.

| Path                                     | Writes                                                                                                                         | Guard                                                                                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `processOnboardingData` (wizard submit)  | DOB, consent, `onboardingCompleted`, then the chosen path's profile; never `User.role`                                         | Self only; CAS claim first; the path is `EXPERT` or `LEARNER`; a `STAFF` or `ADMIN` account is refused before the profile write                   |
| `POST /api/organizations` + `onboarding` | `role = ORG_OPERATOR`, DOB, consent, organisation, `OWNER` membership, `OrgWorkspaceProfile` — one tx                          | Not yet onboarded `USER` or `ORG_OPERATOR` only; CAS claim first; lost claim → 409 `ALREADY_ONBOARDED`                                            |
| Onboarding gate (`/onboarding/gate`)     | DOB, consent, `onboardingCompleted`; never a role or a profile                                                                 | Active membership or pending invitation to the verified email; DOB 18+; CAS claim                                                                 |
| `addConsultantIdentity` (add mode)       | A new `ExpertProfile`; never `User.role`, never another profile                                                                | Self only; `canAddConsultantIdentity` (onboarded, not back office, no expert persona); the user-row lock refuses a second concurrent add          |
| Invitation accept                        | `OrgMembership` with the invitation's role and persona; lazily a `LearnerProfile` for persona `LEARNER`                        | Onboarded caller only (`403 ONBOARDING_REQUIRED` → gate), email match, org not blocked, `NOT_A_CONSULTANT` for persona `EXPERT` without a profile |
| SSO just-in-time join                    | `OrgMembership` as `MEMBER` with `defaultPersonaForAutoJoin` (locked to `LEARNER`), or a pending invitation's role and persona | Approved provider, verified domain claim, IdP claim checks (`lib/sso/idp-claims.ts`)                                                              |

`isFullyOnboarded()` (`utils/onboarding-shared.ts`) reads the completion flag, and the staff profile for a `STAFF` account: every completion writes its profile in the same transaction as the flag, and the invite gate completes onboarding with no profile.

## Known gaps

The capability re-check at accept time now runs inside the accept transaction for the persona. A profile with no money history can be hard-deleted by its owner, but not while a membership holds it as its persona: both membership profile links are `Restrict`, and the delete routes answer 409 `PROFILE_IN_MEMBERSHIP` until the persona is removed. Deleting the whole account cascades through both. A `MEMBER` invitation must name its persona, enforced by the `invitation_member_has_persona` CHECK.

## Deprecated & Superseded Approaches

- **Personas as platform-role values (`CONSULTANT`, `LEARNER`) and `ORG_OPERATOR`.** One value per account forced a person who teaches and learns to pick one. Replaced by the profile rows and `ORG_OPERATOR`; the add mode no longer flips the role, and `?add=EXPERT` is `?add=EXPERT`.
- **`EXPERT` and `LEARNER` as organisation roles.** A member could not both manage and deliver. Replaced by `MEMBER` plus `OrgMembership.persona`.
- **The five `User` profile-id columns.** They drifted from the profile rows; the session reads the rows in its one statement.
- **`STAFF` / `ADMIN` wizard branches and `POST /api/user/staff`.** Removed; `createBackofficeUser()` is the only writer.
