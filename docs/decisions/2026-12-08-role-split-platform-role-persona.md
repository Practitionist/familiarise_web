# ADR: The role split: a platform role, personas from profiles, and an organisation role with a persona

- **Status**: Accepted by the owner on 8 December 2026: all ten decisions in section 8 as recommended. Pull request A (readers) is on `dev`; pull request B (the schema split) is built on `feat/cutover-baseline` and goes live with the cutover. Section 5.4 records where B's build differs from this text, and the owner settled its open points on 9 December 2026 (section 5.5).
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: [the domain vocabulary rename](2026-12-08-domain-vocabulary-rename.md), section "Roles" (the type rename that came first); [the three authorization matrices](../authorization/01-authorization-matrices.md); [identity and organisation permutations](../onboarding/02-identity-and-org-permutations.md); [the schema freeze and migration cutover](../prisma/02-schema-freeze-and-migration-cutover.md); [the mobile wire-change ledger](../api/wire-change-ledger.md); issue #3265 (the infrastructure tracker); issue #3156 (the mobile repository).

## Context

The vocabulary rename gave the two role enums honest type names: `UserRole` is now `PlatformRole` and `MemberRole` is now `OrgRole`. It changed no value and no behaviour. Both enums still mix two questions in one column.

`PlatformRole` answers "is this person a platform operator?" (`STAFF`, `ADMIN`), "does this person run organisations?" (`ORG_WORKSPACE`) and "is this person an expert or a learner?" (`CONSULTANT`, `LEARNER`) with a single value per user. A person who is both an expert and a learner has to pick one value, and the code then asks the value in some places and the profile rows in others. `OrgRole` answers "what may this member manage in the organisation?" (`OWNER` to `SUPPORT`) and "does this member deliver or receive sessions here?" (`EXPERT`, `LEARNER`) with a single value per membership, so a manager who also teaches cannot be represented.

The owner set the direction on 7 December 2026 ("option 3": split the dimensions in one pass before launch, while every row is seed data) and accepted the design on 8 December:

- `PlatformRole` keeps only platform authority: `USER` (the default), `ORG_OPERATOR`, `STAFF` and `ADMIN`.
- The expert and learner personas come from the profiles a user holds (`ExpertProfile`, `LearnerProfile`), not from a role value.
- `OrgRole` becomes the organisation's ladder of management roles, and a new `Membership.persona` with the values `EXPERT` and `LEARNER` says which side of a session the member sits on in that organisation.

This record describes today's model with live counts, the target model field by field, a mapping of every current check to its new check, the migration at the cutover, the implementation order, the test plan, the industry practice it follows, and the ten decisions.

## 1. Today's model

### 1.1 The values and what each one means

| Enum (database type)          | Value           | Stored as    | What the code treats it as                                                                    |
| ----------------------------- | --------------- | ------------ | --------------------------------------------------------------------------------------------- |
| `PlatformRole` (`"UserRole"`) | `LEARNER`       | `CONSULTEE`  | The default for every sign-up; a person who books sessions                                    |
|                               | `CONSULTANT`    | `CONSULTANT` | A person who delivers sessions                                                                |
|                               | `ORG_WORKSPACE` | same         | A person who creates and runs organisations and books nothing                                 |
|                               | `STAFF`         | same         | Support and moderation; a privileged operator with bounded money writes                       |
|                               | `ADMIN`         | same         | The operator who executes irreversible actions                                                |
| `OrgRole` (`"MemberRole"`)    | `OWNER`         | same         | Full control of one organisation                                                              |
|                               | `MAINTAINER`    | same         | Governance below the owner (members, programs, settings), no money writes                     |
|                               | `BILLING_ADMIN` | same         | The finance track: invoices, purchase orders, payouts, webhooks                               |
|                               | `MANAGER`       | same         | Day-to-day operations, read-only money                                                        |
|                               | `SUPPORT`       | same         | Operations reads for level-1 and level-2 triage                                               |
|                               | `EXPERT`        | same         | Delivers sessions for the organisation; the membership links an expert profile                |
|                               | `LEARNER`       | same         | Receives sessions through the organisation's programs; the membership links a learner profile |

`User.role` is `PlatformRole @default(LEARNER)`. `OnboardingDraft.role` is a nullable `PlatformRole` that records the step-0 choice. `Membership.role`, `Invitation.role` and `OrganizationSSOSettings.defaultRoleForAutoJoin` (default `LEARNER`) are `OrgRole`.

Five profile tables sit beside the role, each pointed at twice: the profile carries a unique `userId`, and `User` carries a mirror pointer (`consultantProfileId`, `learnerProfileId`, `staffProfileId`, `adminProfileId`, `orgWorkspaceProfileId`). `Membership` carries its own `learnerProfileId` and `consultantProfileId`, set by `applyMembershipRoleEffects()` (`lib/api/organizations/membership-transitions.ts`) for the `LEARNER` and `EXPERT` roles and cleared for every operator role.

`ORG_ROLE_RANK` (`lib/auth/role-ranks.ts`) orders the organisation roles (`OWNER` 100, `MAINTAINER` 80, `BILLING_ADMIN` 70, `MANAGER` 60, `EXPERT` 40, `SUPPORT` 30, `LEARNER` 20). It is display order and landing choice only. Authorization reads the matrix `ORG_PERMISSIONS` (`lib/auth/org-permissions.ts`), because the finance track does not fit a line: `BILLING_ADMIN` outranks `MANAGER` and must still see less of operations.

### 1.2 Where each value is assigned

| Value                | Written by (file and function)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LEARNER` (platform) | Every sign-up: `user.additionalFields.role.defaultValue` and `admin({ defaultRole: "LEARNER" })` in `lib/auth.ts`. Onboarding confirms it in `runOnboardingTransaction()` (`utils/onboarding-server.ts`), which writes `buildUserUpdateData()` (`utils/onboarding-shared.ts`) through `claimOnboardingCompletion()` (`utils/onboarding-completion.ts`).                                                                                                                                                                                         |
| `CONSULTANT`         | First onboarding on the expert branch, the same `runOnboardingTransaction()` write; and `addConsultantIdentity()` (`utils/onboarding-server.ts`), which flips `LEARNER` to `CONSULTANT` when a learner adds an expert profile, but leaves `ORG_WORKSPACE` unchanged.                                                                                                                                                                                                                                                                            |
| `ORG_WORKSPACE`      | `POST /api/organizations` (`app/api/organizations/route.ts`), inside the create transaction, through `claimOnboardingCompletion()` with `role: "ORG_WORKSPACE"` when a not-yet-onboarded account creates its first organisation.                                                                                                                                                                                                                                                                                                                |
| `STAFF`, `ADMIN`     | `createOperator()` (`lib/auth/operators.ts`), called by `POST /api/admin/team/members` and `scripts/bootstrap-admin.ts`. Better Auth's `/admin/set-role` is in `disabledPaths`, so no HTTP door changes a platform role.                                                                                                                                                                                                                                                                                                                        |
| `OrgRole`, any value | `POST /api/organizations` (the creator's `OWNER` row); invitation create, `app/api/organizations/[orgId]/invitations/route.ts`; invitation accept, `app/api/organizations/invitations/accept/route.ts`; member edit, `app/api/organizations/[orgId]/members/[memberId]/route.ts` through the guards in `lib/enterprise/membership-guards.ts`; bulk import, `app/api/organizations/[orgId]/members/bulk-import/route.ts` (always `LEARNER`); SSO just-in-time join, `lib/sso/jit-membership.ts` (always `LEARNER`, from `JitDefaultRoleSchema`). |

### 1.3 Where each value is checked

A source search on `dev` (non-test code under `app`, `lib`, `components`, `actions`, `hooks`, `utils`, `schemas`, `scripts`, excluding the seed) finds about 500 role comparisons in 219 files. They fall into five classes:

1. **Operator checks** (`STAFF`, `ADMIN`): about 245 comparisons in 133 files, plus 93 route guards that call `requireBackofficeSurface()`. They go through `isPrivileged()` (`lib/auth-helpers.ts`), `isOperatorRole()` (`lib/auth/operator-session-policy.ts`), `hasBackofficePermission()` (`lib/auth/backoffice-permissions.ts`), `resolveBackofficeCapability()` (`lib/backoffice/capability.ts`) and literal `role === "ADMIN"` tests.
2. **Persona checks on the platform role** (`CONSULTANT`, `LEARNER`): about 60 comparisons in 25 files; listed one by one in section 3.2.
3. **Organisation-operator checks** (`ORG_WORKSPACE`): 15 comparisons in 12 files; section 3.3.
4. **Persona checks on the organisation role** (`EXPERT`, `LEARNER` in `OrgRole`): about 45 comparisons in 30 files; section 3.4.
5. **Event-scoped roles** that share the words but are a different axis: `ParticipantRole`, `RescheduleInitiatorRole`, `DocumentUploadRole`, `AppointmentFeedbackRole`, `RatingCause`, `EarningRole` and the collaborator roles. They record which side a person took in one booking, upload or payout, and this design leaves them alone (section 3.6).

### 1.4 Live counts

Read-only queries on the shared database on 8 December 2026. The database still stores the learner value as `CONSULTEE` (`@map`).

**Users by platform role and the profile pointers they carry**

| `User.role`     | Users  | Expert pointer | Learner pointer | Both personas | Staff | Admin | Workspace | No profile |
| --------------- | ------ | -------------- | --------------- | ------------- | ----- | ----- | --------- | ---------- |
| `CONSULTEE`     | 50     | 0              | 41              | 0             | 0     | 0     | 0         | 9          |
| `CONSULTANT`    | 37     | 34             | 2               | 2             | 0     | 0     | 0         | 3          |
| `STAFF`         | 4      | 0              | 1               | 0             | 4     | 0     | 0         | 0          |
| `ADMIN`         | 3      | 0              | 0               | 0             | 0     | 3     | 1         | 0          |
| `ORG_WORKSPACE` | 1      | 1              | 0               | 0             | 0     | 0     | 1         | 0          |
| **Total**       | **95** |                |                 |               |       |       |           |            |

Profile rows: 36 expert, 46 learner, 4 staff, 3 admin, 2 workspace. Three profile rows have no matching `User` pointer (one expert row, two learner rows); for example the seeded Andrew Anderson owns an `ExpertProfile` and holds an `EXPERT` membership at IIT Madras, yet his `User.consultantProfileId` is null, so the session says he is not an expert. Four learner profiles belong to `CONSULTANT` accounts, one to a `STAFF` account, and one expert profile to the `ORG_WORKSPACE` account.

**Memberships by organisation role**

| `Membership.role` | Active | Removed | Expert link on the row | Learner link on the row | No link |
| ----------------- | ------ | ------- | ---------------------- | ----------------------- | ------- |
| `OWNER`           | 11     | 0       | 3                      | 1                       | 7       |
| `MAINTAINER`      | 5      | 0       | 0                      | 0                       | 5       |
| `BILLING_ADMIN`   | 5      | 0       | 0                      | 0                       | 5       |
| `MANAGER`         | 5      | 0       | 0                      | 0                       | 5       |
| `SUPPORT`         | 5      | 0       | 0                      | 0                       | 5       |
| `EXPERT`          | 11     | 0       | 11                     | 0                       | 0       |
| `LEARNER`         | 7      | 10      | 0                      | 17                      | 0       |

34 users hold an active membership and 9 of them hold more than one. Active memberships by the holder's platform role: `CONSULTANT` accounts hold 3 `OWNER`, 5 `MAINTAINER`, 5 `BILLING_ADMIN`, 5 `MANAGER`, 5 `SUPPORT`, 11 `EXPERT` and 1 `LEARNER`; `CONSULTEE` accounts hold 6 `LEARNER` and 1 `OWNER`; the single `ORG_WORKSPACE` account holds 7 `OWNER`.

The queries, for re-running:

```sql
SELECT role::text, count(*),
  count(*) FILTER (WHERE "consultantProfileId" IS NOT NULL) AS expert_ptr,
  count(*) FILTER (WHERE "consulteeProfileId" IS NOT NULL) AS learner_ptr
FROM public.users GROUP BY role;

SELECT m.role::text, m.status::text, count(*),
  count(*) FILTER (WHERE m."consultantProfileId" IS NOT NULL) AS expert_link,
  count(*) FILTER (WHERE m."consulteeProfileId" IS NOT NULL) AS learner_link
FROM public."Membership" m GROUP BY 1, 2;

SELECT count(*) FILTER (WHERE u."consultantProfileId" IS DISTINCT FROM p.id)
FROM public."ConsultantProfile" p JOIN public.users u ON u.id = p."userId";
```

### 1.5 What the counts show

Four facts follow from the counts and the code.

1. **Running an organisation is not what `ORG_WORKSPACE` means in practice.** One user in 95 holds it, while five users hold the eleven owner memberships: four of them are `CONSULTANT` or `LEARNER` accounts. Samantha Anderson owns Wipro Limited as a `LEARNER`, and Daniel Anderson owns LearnPro Academy as a `CONSULTANT`.
2. **Several readers already derive the persona from the profile.** The newsletter audience (`roleWhere()` in `lib/newsletter/service.ts`) tests `consultantProfile: { isNot: null }`; `isExpert()` in `lib/notifications/receivable.ts` accepts either the role or the profile; the personal-dashboard guard (`lib/auth/personal-dashboard-access.ts`) compares profile ids; and `GET /api/dashboard/consultant/[consultantId]` dropped its `role === "CONSULTANT"` conjunct because it excluded an organisation expert. The role value and the profiles disagree in exactly the cases these readers were fixed for.
3. **A membership cannot hold an operator role and a persona.** `applyMembershipRoleEffects()` clears both profile links for every operator role, and `membership-guards.ts` refuses a move between `LEARNER` and `EXPERT`. The seed writes four `OWNER` rows with a profile link anyway (`prisma/seedFiles/14a-create-organizations.ts`), which is the shape the product actually wants: an owner who also teaches or learns there.
4. **The mirror pointers drift.** Three profile rows are unreachable through `User`, and the session is built from the mirror.

## 2. The target model

Everything in sections 2 to 6 is decided and not built; section 5 says which pull request builds each part.

### 2.1 Four questions, four places

| Axis                       | Question it answers                                       | Where it lives                                | Scope            |
| -------------------------- | --------------------------------------------------------- | --------------------------------------------- | ---------------- |
| Platform role              | What may this account do on the platform itself?          | `User.role` (`PlatformRole`)                  | Global           |
| Persona                    | Does this person deliver sessions, receive them, or both? | The `ExpertProfile` and `LearnerProfile` rows | Global, derived  |
| Organisation role          | What may this member manage inside one organisation?      | `Membership.role` (`OrgRole`)                 | One organisation |
| Persona in an organisation | Which side of a session does this member sit on here?     | `Membership.persona` (`Persona`)              | One organisation |

No axis implies another. A check that needs two axes asks both.

### 2.2 The exact enums and fields

```prisma
enum PlatformRole {
  USER          // every account that is not a platform operator
  ORG_OPERATOR  // may create organisations; owns an OrgWorkspaceProfile
  STAFF
  ADMIN
}

enum Persona {
  EXPERT
  LEARNER
}

enum OrgRole {
  OWNER
  MAINTAINER
  BILLING_ADMIN
  MANAGER
  SUPPORT
  MEMBER        // the floor: no management grant; must hold a persona
}

model User {
  role PlatformRole @default(USER)
  // expertProfile, learnerProfile, staffProfile, adminProfile and
  // orgWorkspaceProfile stay as back-relations; the five mirror pointer
  // columns are dropped (D8).
}

model Membership {
  role             OrgRole
  persona          Persona?  // null for a member who only manages
  learnerProfileId String?   // set exactly when persona = LEARNER
  expertProfileId  String?   // set exactly when persona = EXPERT
  @@index([organizationId, persona, status])
}

model Invitation {
  role    OrgRole
  persona Persona?
}

model OrganizationSSOSettings {
  defaultPersonaForAutoJoin Persona @default(LEARNER) // the role is always MEMBER
}

model OnboardingDraft {
  path OnboardingPath? // replaces role
}

enum OnboardingPath {
  EXPERT
  LEARNER
  ORGANISATION
}
```

`expertProfileId` is the name word 4 of the vocabulary rename gives today's `consultantProfileId` (its pull request 3). `MEMBER` replaces the two persona values of `OrgRole`. `ADMIN`, `STAFF`, `OWNER`, `MAINTAINER`, `BILLING_ADMIN`, `MANAGER` and `SUPPORT` keep their spelling, so every operator check and every matrix key that names them is untouched. One enum, `Persona`, serves both the account-level persona list on the session and the membership field (D2).

### 2.3 The platform role

`PlatformRole` carries authority over the platform and nothing else.

- **`USER`** is the default written by Better Auth on every sign-up (D1). It grants nothing beyond the account's own data.
- **`ORG_OPERATOR`** is the right to create organisations and to own the workspace home (`OrgWorkspaceProfile`). It is stored (D6) and written in the same transaction as the user's first organisation (`POST /api/organizations`), exactly where `ORG_WORKSPACE` is written today; an `ADMIN` can grant it through an audited back-office door (issue #3350). It does not make the account a platform operator: it gets no back-office surface, no operator two-factor rule and no `isPrivileged()` pass. It does not imply a role inside any organisation either; the `OWNER` row does that.
- **`STAFF`** and **`ADMIN`** keep their meaning, their two-factor rule, their session-path allowlist (`lib/auth/operator-session-policy.ts`) and the back-office matrix unchanged. The helpers that test for them take back-office names (D7): `isOperatorRole()` becomes `isBackofficeRole()`, `OPERATOR_ROLES` becomes `BACKOFFICE_ROLES`, and `createOperator()` becomes `createBackofficeUser()`, so "operator" no longer means two things.

The values are mutually exclusive because a user has one row. The one composition that matters, an organisation operator who also teaches, is expressed by personas, not by a second role value.

### 2.4 Personas come from profiles

A persona is the existence of a profile row.

| Persona   | Held when                                | Created by                                                                                                                                                                                                 | Removed                                                                                                                                  |
| --------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `EXPERT`  | An `ExpertProfile` row has the user's id | Onboarding on the expert path; "Become an expert" (`addConsultantIdentity()`, renamed for the persona); an invitation or SSO join with persona `EXPERT` that lazy-creates it (`ensureConsultantProfile()`) | Never deleted: earnings, payouts and reviews reference it. Listing and booking are governed by `verificationStatus`, not by the persona. |
| `LEARNER` | A `LearnerProfile` row has the user's id | Onboarding on the learner path; the first booking (`ensureConsulteeProfile()` in checkout and `request-for-approval`); a persona `LEARNER` join                                                            | Never deleted, for the same reason.                                                                                                      |

The rules that follow from this (D5):

1. **Personas compose.** Any account that is not `STAFF` or `ADMIN` may hold both, and an expert may book another expert; checkout already admits it, and only the two pricing toggles hide it today. Two accounts hold both through their mirror pointers now, and two more `CONSULTANT` accounts own a learner profile the mirror does not point at.
2. **Back-office accounts hold no persona.** `STAFF` and `ADMIN` accounts own no expert or learner profile. `createOperator()` already refuses any address that has an account. Each profile creator refuses a `STAFF` or `ADMIN` account with a check of its own: onboarding, `ensureConsulteeProfile()`, `ensureConsultantProfile()` and the membership persona effects helper each read the account's role in the transaction that would create the profile, and refuse before the write. A support agent who wants to learn books from a personal account. The refusal is built in pull request B (section 5.3).
3. **A persona is not an authorization by itself.** It decides which dashboards a user sees and what they may own. Whether an expert can be booked stays with `verificationStatus` (`lib/booking/` and the explore readers); whether a learner may book a plan stays with checkout's guards, including the self-deal guard in `revalidateInsideLock()`.
4. **The derivation is one function.** `personasOf(user)`, beside `sessionRole()` under `lib/auth/`, returns `["EXPERT", "LEARNER"]` in that fixed order from the two profile ids, and every reader calls it. A test pins that no code compares `user.role` with a persona word (section 6).
5. **Landing order puts the expert home first** (D9): an account holding both personas lands on its expert home, the order `resolvePersonalDashboardHref()` already uses, and reaches the other through the switcher. No preference column and no cookie record a choice.

### 2.5 The organisation role ladder and the permission matrix

`OrgRole` becomes a ladder of management authority with `MEMBER` at the bottom:

| Rung            | Rank | Who may grant it             |
| --------------- | ---- | ---------------------------- |
| `OWNER`         | 100  | An `OWNER`                   |
| `MAINTAINER`    | 80   | An `OWNER`                   |
| `BILLING_ADMIN` | 70   | An `OWNER`                   |
| `MANAGER`       | 60   | An `OWNER` or a `MAINTAINER` |
| `SUPPORT`       | 30   | An `OWNER` or a `MAINTAINER` |
| `MEMBER`        | 10   | An `OWNER` or a `MAINTAINER` |

The ladder orders and grants; it does not authorise (D3). It governs display order, the landing choice in `selectFallbackOrgMembership()` (`lib/labels/org-labels.ts`), and who may grant a rung (today's `OWNER_GATED_ROLES` in `membership-guards.ts`, keyed by `members.role.grant.governance` and `members.role.grant.operational`). What a member may do on each surface stays in the matrix, because the finance track does not fit a line: `BILLING_ADMIN` (70) outranks `MANAGER` (60) yet must not read the operations feed, and `MAINTAINER` (80) outranks `BILLING_ADMIN` yet holds no money write.

The matrix gains a persona dimension for the two member-facing surfaces and keeps every operator grant as it is:

| Surface               | Today              | Decided                     |
| --------------------- | ------------------ | --------------------------- |
| `members.directory`   | All seven roles    | All six roles               |
| `myProgram.read`      | `LEARNER`          | Persona `LEARNER`, any role |
| `myArrangement.read`  | `EXPERT`           | Persona `EXPERT`, any role  |
| The other 56 surfaces | Operator role sets | Unchanged                   |

The helper signature becomes `hasOrgPermission(member: { role: OrgRole; persona: Persona | null }, surface)`. It returns true when the role is in `ORG_PERMISSIONS[surface]` or the persona is in `ORG_PERSONA_PERMISSIONS[surface]`, a second, sparse map in the same file. `requireOrgAccess()` passes the membership row it already reads. The platform `ADMIN` read-only stub becomes `{ role: "OWNER", persona: null }`, so an admin never sees a learner's "My program" as if it were theirs.

### 2.6 The persona on a membership

`Membership.persona` says which side of a session the member sits on in this organisation (D4).

1. **At most one persona per membership, and at most one membership per organisation.** `@@unique([userId, organizationId])` stays. A person cannot be a learner and an expert in the same organisation, which keeps today's refusal (`ROLE_TRANSITION_BLOCKED`) and the self-dealing guard it protects.
2. **Any rung may hold one persona; `MEMBER` must hold one.** A `MEMBER` row without a persona would grant nothing.
3. **The persona matches the profile link.** Persona `EXPERT` holds `expertProfileId` and a null `learnerProfileId`; persona `LEARNER` the reverse; no persona holds neither. A CHECK constraint in `prisma/sql/check-constraints.sql` enforces rules 2 and 3, so no writer can create a half-linked row.
4. **The capability gates move from the role to the persona.** Persona `EXPERT` needs `Organization.canHost` (`EXPERT_REQUIRES_CANHOST`); persona `LEARNER` needs `canSponsor` (`LEARNER_REQUIRES_CANSPONSOR`). `applyMembershipRoleEffects()` becomes `applyMembershipPersonaEffects()` and lazy-creates the matching profile from the persona, not the role.
5. **An operator may not assign themselves a sponsored program seat.** A member who holds `programs.assign` and persona `LEARNER` is refused when the assignee is their own membership; another operator assigns it. This is a new access rule, enforced in `app/api/organizations/[orgId]/programs/[programId]/assignments/route.ts` and pinned by a test.
6. **Changing a persona follows today's rule for changing between `EXPERT` and `LEARNER`.** Adding a persona to a membership that has none, or removing one that has no history, is an edit. A persona with history (bookings, program seats or earnings, `countMemberHistory()`) is changed by removing and re-inviting.
7. **Money follows the persona.** `payoutRecipient` and `exclusiveEngagement` are meaningful only with persona `EXPERT`. Every money reader that filters `role: "EXPERT"` today (`lib/payments/payouts/earnings-service.ts`, `lib/payments/checkout/commit/payment-row.ts`, `app/api/organizations/[orgId]/expert-payout-routing/route.ts`) filters `persona: "EXPERT"` instead, with the same `status` filter.

**Worked example.** IIT Madras is a hybrid organisation (`canSponsor` and `canHost`). Today Charlotte Anderson holds an `OWNER` row that also carries an expert link, a shape only the seed can write. After the split her row is `{ role: OWNER, persona: EXPERT, expertProfileId: <her profile> }`: she manages the organisation and delivers its sessions, the earnings service finds her through `persona: "EXPERT"`, and her `myArrangement.read` comes from the persona. Priya Anderson's Wipro row is `{ role: MEMBER, persona: LEARNER }`; she reads "My program" and nothing else. An attempt to give Priya persona `EXPERT` at Wipro, a sponsor-only organisation, is refused with 400 `EXPERT_REQUIRES_CANHOST` exactly as today. Samantha Anderson, who owns Wipro and learns there, becomes `{ role: OWNER, persona: LEARNER }`; if she tries to assign herself a seat in a Wipro program, the route refuses it under rule 5.

### 2.7 Session shape

The session is built by Better Auth in `lib/auth.ts`. The cookie cache is off, so every request rebuilds it from the database and a deploy needs no session reset.

| Part of `lib/auth.ts`                    | Today                                                                                                  | Decided                                                                                                                                                                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user.additionalFields.role`             | `defaultValue: "LEARNER"`                                                                              | `defaultValue: "USER"`                                                                                                                                                                                                              |
| `user.additionalFields` profile pointers | `consultantProfileId`, `learnerProfileId`, `staffProfileId`, `adminProfileId`, `orgWorkspaceProfileId` | Removed with the mirror columns (D8)                                                                                                                                                                                                |
| `admin({ ... })`                         | `defaultRole: "LEARNER"`, `adminRoles: ["ADMIN", "STAFF"]`, `roles: { ADMIN, STAFF, user }`            | `defaultRole: "USER"`, the same `adminRoles`, `roles: { ADMIN, STAFF, USER, ORG_OPERATOR }` (the plugin throws at load when an admin role is not a key; the two others are keys so a permission lookup never meets an unknown role) |
| `customSession` read                     | One joined `membership.findMany`                                                                       | One joined `user.findUnique` selecting the five profile ids through the back-relations and the active memberships, so the statement count stays at one per request                                                                  |
| `session.user.role`                      | `LEARNER`, `CONSULTANT`, `ORG_WORKSPACE`, `STAFF` or `ADMIN`                                           | `USER`, `ORG_OPERATOR`, `STAFF` or `ADMIN`                                                                                                                                                                                          |
| `session.user.personas`                  | (absent)                                                                                               | `("EXPERT" \| "LEARNER")[]` from `personasOf()`                                                                                                                                                                                     |
| `session.user.*ProfileId`                | Read from the mirror columns                                                                           | The same five keys, read from the profile rows (`expertProfileId` after word 4)                                                                                                                                                     |
| `session.user.organizationMemberships[]` | `role` with seven values                                                                               | `role` with six values and a new `persona` key (`"EXPERT"`, `"LEARNER"` or `null`)                                                                                                                                                  |

`sessionRole()` (`lib/auth/session-role.ts`) keeps parsing with `z.nativeEnum(PlatformRole)`, so a stale value from an old tab parses to `null` and every check treats it as "not permitted". `schemas/user.ts` keeps deriving its zod enum from Prisma. The hand-written `ViewerRoleSchema` in `lib/notifications/receivable.ts` and `MemberRoleSchema` in `lib/labels/org-labels.ts` are replaced by `z.nativeEnum`, because a hand-kept list drifts.

### 2.8 Wire and mobile impact

Each pull request adds its rows to [the mobile wire-change ledger](../api/wire-change-ledger.md) when it merges; until then the ledger lists the split under section 7, "Pending". There is no alias: the platform is pre-launch, the same rule as the renames. The readers-only pull request adds only the `user.personas` key; every other row lands with the cutover schema pull request (section 5).

| Route or reader                                                         | Old                                                  | New                                                                      | Dir      | Notes                                                                                                              |
| ----------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `GET /api/auth/get-session` and sign-in responses, `user.role`          | `"LEARNER"`                                          | `"USER"`, with `personas: ["LEARNER"]`                                   | res      | An onboarded learner is a `USER` with a learner profile.                                                           |
| Sign-up response and a session before onboarding, `user.role`           | `"LEARNER"`                                          | `"USER"`, with `personas: []`                                            | res      | Sign-up creates no profile; onboarding or the first booking creates the learner profile.                           |
| same, `user.role`                                                       | `"CONSULTANT"`                                       | `"USER"`, with `personas: ["EXPERT"]` (or both)                          | res      | Read the persona from `personas`, never from `role`.                                                               |
| same, `user.role`                                                       | `"ORG_WORKSPACE"`                                    | `"ORG_OPERATOR"`                                                         | res      | Personas are reported separately.                                                                                  |
| same, `user.role`                                                       | `"STAFF"`, `"ADMIN"`                                 | unchanged                                                                | res      |                                                                                                                    |
| same, `user.personas`                                                   | (absent)                                             | `["EXPERT", "LEARNER"]`, a subset in that order                          | res      | New key, added by the readers-only pull request.                                                                   |
| same, `user.organizationMemberships[].role`                             | `"EXPERT"`, `"LEARNER"`                              | `"MEMBER"`                                                               | res      | Operator values unchanged.                                                                                         |
| same, `user.organizationMemberships[].persona`                          | (absent)                                             | `"EXPERT"`, `"LEARNER"` or `null`                                        | res      | New key.                                                                                                           |
| Onboarding submit body and `OnboardingDraft`                            | `role: "CONSULTANT" \| "LEARNER" \| "ORG_WORKSPACE"` | `path: "EXPERT" \| "LEARNER" \| "ORGANISATION"`                          | req      | `ONBOARDING_DRAFT_PAYLOAD_VERSION` (`utils/onboarding-draft.ts`) moves up by one, so a saved draft is quarantined. |
| `GET /api/admin/users`, `role` filter and `role` on each row            | five values                                          | four values, plus a `persona` filter                                     | req, res | Back office only.                                                                                                  |
| `GET /api/user/dashboard-facets`, `role`                                | five values                                          | four values, plus `personas`                                             | res      |                                                                                                                    |
| `GET /api/user/privacy/export`, `role`                                  | five values                                          | four values, plus `personas`                                             | res      | The export's account-type sentence reads both.                                                                     |
| `POST /api/organizations/[orgId]/invitations` body; invitation list     | `role: "EXPERT" \| "LEARNER" \| <operator>`          | `role: <operator> \| "MEMBER"`, `persona: "EXPERT" \| "LEARNER" \| null` | req, res | `persona` is required with `MEMBER`.                                                                               |
| `PATCH /api/organizations/[orgId]/members/[memberId]` body              | `role`                                               | `role` and `persona`                                                     | req      |                                                                                                                    |
| `GET /api/organizations/[orgId]/members`, `role` filter, `counts`, rows | `role=EXPERT,LEARNER`                                | `persona=EXPERT,LEARNER`; `counts` gains `byPersona`                     | req, res |                                                                                                                    |
| `POST /api/organizations/[orgId]/members/bulk-import`                   | rows join as `LEARNER`                               | rows join as `MEMBER` with persona `LEARNER`                             | n/a      | Same people, new spelling.                                                                                         |
| `GET` and `PUT /api/organizations/[orgId]/sso`                          | `defaultRoleForAutoJoin: "LEARNER"`                  | `defaultPersonaForAutoJoin: "LEARNER"`                                   | req, res | The joining role is always `MEMBER`.                                                                               |
| Novu org templates (`lib/novu/templates/org.ts`), `payload.role`        | prints "expert"                                      | prints a label from `roleLabel(role, persona)`                           | n/a      | Owner re-syncs Novu after merge.                                                                                   |
| `/form/onboarding?add=CONSULTANT`                                       | URL                                                  | `?add=EXPERT`                                                            | n/a      | A URL; listed because the mobile web view opens it.                                                                |

Unchanged on the wire: `participants[].role` and `seat.role` on appointment, booking and event JSON (`ParticipantRole`), `initiatorRole`, `uploadedByRole`, `raterRole`, the collaborator roles and Stream. Every account is a plain Stream `user` (`mapRoleToStream()` in `lib/user.ts`), so no Stream object changes. The Sentry `user.role` tag takes the new values; any saved Sentry search that filters on `CONSULTANT` or `LEARNER` is an owner step after merge.

**For the mobile backend that reads the database directly:** after the cutover the enum types carry their real names (`"PlatformRole"` with `USER`, `ORG_OPERATOR`, `STAFF`, `ADMIN`; `"OrgRole"` with `MEMBER` in place of `EXPERT` and `LEARNER`; a new `"Persona"`); `Membership` and `Invitation` gain a `persona` column; and the `User` profile-pointer columns are gone. A reader that needs a persona joins the profile table on `userId`.

## 3. Every current check and its new check

### 3.1 Operator checks: unchanged in meaning

The class-1 checks keep their meaning because `STAFF` and `ADMIN` keep their spelling: `isPrivileged()`, `requireBackofficeSurface()` and its 93 route guards, `hasBackofficePermission()`, `resolveBackofficeCapability()`, `requireOperator()` (`lib/auth-guard.ts`), the operator session and account policy, `lib/support/money-policy.ts`, `lib/stream/recording-operator-access.ts`, the maker-checker admin counts in `lib/payments/payouts/`, and the raw SQL in `lib/compliance/databreach-deadline-alerts.ts`. Two things change around them. `isOperatorRole()`, `OPERATOR_ROLES` and `createOperator()` take their back-office names (D7). A literal `user.role !== "ADMIN"` that was written to mean "the owner of the data" keeps working, because a `USER` and an `ORG_OPERATOR` are both "not ADMIN".

### 3.2 Persona checks on the platform role

The last column names the pull request that changes each site (section 5): **A** is the readers-only pull request, **B** the cutover schema pull request.

| Site (file and function or component)                                                                                                         | Today                                                                     | Decided                                                                                                                                       | PR  |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --- |
| `lib/auth.ts`, `customSession`                                                                                                                | No `personas` key; `role: user.role ?? "LEARNER"`                         | Adds `personas` (A); `role: user.role ?? "USER"` (B)                                                                                          | A+B |
| `lib/dashboard/landing.ts`, `resolveDashboardLanding()`                                                                                       | Home by `role === "LEARNER"` or `"CONSULTANT"` with the matching profile  | Operators first, then the workspace, then the first persona in `personasOf()`, then the highest org, then onboarding (D9)                     | A   |
| `lib/dashboard/account-href.ts`                                                                                                               | Expert account page when `role === "CONSULTANT"`                          | When `personas` includes `EXPERT`                                                                                                             | A   |
| `lib/dashboard/go.ts`, the deep-link resolver                                                                                                 | Learner branch on `role === "LEARNER"`                                    | On the `LEARNER` persona                                                                                                                      | A   |
| `lib/labels/personal-dashboard.ts`, `userRoleLabel()`                                                                                         | "Expert" or "Learner" from the role                                       | Persona labels from `personas` (A); labels the platform role only (B)                                                                         | A+B |
| `utils/onboarding-shared.ts`, `canSubmitVerification()`                                                                                       | Expert profile and `role === "CONSULTANT"`                                | Expert profile only (a profile is never deleted, so "a profile that outlived its role" no longer exists)                                      | A   |
| `utils/onboarding-shared.ts`, `isFullyOnboarded()`                                                                                            | Profile required for the role's value                                     | Onboarded through a persona: a profile, or a membership persona for an invite-gate member; or a staff or admin profile, or the workspace role | B   |
| `utils/onboarding-shared.ts`, `canAddConsultantIdentity()`                                                                                    | Onboarded `LEARNER` or `ORG_WORKSPACE` without an expert profile          | Onboarded non-back-office account without the `EXPERT` persona                                                                                | A   |
| `utils/onboarding.ts`, the onboarding zod union and payload builder                                                                           | Discriminates on `role` literals                                          | Discriminates on `path`                                                                                                                       | B   |
| `utils/onboarding-draft.ts`, `OnboardingDraft` schema                                                                                         | `role` literal union                                                      | `path` literal union; payload version bumped                                                                                                  | B   |
| `utils/onboarding-server.ts`, `runOnboardingTransaction()` and `upsertProfileByRole()`; `utils/onboarding-shared.ts`, `buildUserUpdateData()` | Writes the role; switches on it                                           | Writes no persona value; switches on `path`; creates the profile                                                                              | B   |
| `utils/onboarding-server.ts`, `addConsultantIdentity()`                                                                                       | Refuses a non-`CONSULTANT` body; flips `LEARNER` to `CONSULTANT`          | Refuses a non-`EXPERT` path; writes no role                                                                                                   | B   |
| `utils/onboarding-server.ts`, `maybeSubmitConsultantVerification()`                                                                           | Skips unless `role === CONSULTANT`                                        | Skips unless an expert profile exists                                                                                                         | A   |
| `app/form/onboarding/OnboardingWizard.tsx` and `app/form/onboarding/components/PersonalInfoAndRoleForm.tsx`                                   | Role picker; redirect by role                                             | Path picker; redirect by the created profile id                                                                                               | B   |
| `app/api/verification/resubmit/route.ts`                                                                                                      | 403 unless `role === CONSULTANT`, which refuses an `ORG_WORKSPACE` expert | 403 unless an expert profile exists                                                                                                           | A   |
| `app/dashboard/support/[caseKey]/page.tsx`                                                                                                    | Return link by `role` and profile                                         | By the workspace role, then persona                                                                                                           | A   |
| `app/meetings/[id]/session-info.ts`, last-resort host fallback                                                                                | `isHost = role === "CONSULTANT"` when the call carries no host metadata   | `isHost = false`: a call without host metadata grants no host controls                                                                        | A   |
| `app/meetings/[id]/components/EndCallButton.tsx` and `MeetingRoom.tsx`                                                                        | After-call redirect by `role`                                             | By the viewer's side in this call (host to the expert home, participant to the learner home)                                                  | A   |
| `hooks/useEvents.ts`                                                                                                                          | Query by the profile that matches `role`                                  | By `personasOf()` order                                                                                                                       | A   |
| `components/dashboard/shared/ReferralsPage.tsx`                                                                                               | `isConsultant = role === "CONSULTANT"`                                    | A prop from the dashboard tree that renders it (expert or learner)                                                                            | A   |
| `components/dashboard/shared/OperatorUsersPage.tsx` and `app/api/admin/users/route.ts`                                                        | Filter options are the five roles                                         | A persona filter (`expertProfile: { isNot: null }`) is added (A); the role options become four values (B)                                     | A+B |
| `lib/backoffice/platform-totals.ts`                                                                                                           | Counts users by role                                                      | Counts expert and learner profiles, joined to onboarded users                                                                                 | A   |
| `lib/notifications/receivable.ts`, `ROLE_SWITCHES`, `isExpert()`, `reaches()`                                                                 | Switches by five roles; `isExpert` accepts the role or the profile        | `isExpert` reads the persona only (A); switches by four roles plus persona, and `booker` means the `LEARNER` persona or `USER` (B)            | A+B |
| `lib/support/case-service.ts`, the viewer default                                                                                             | `viewer.role ?? "LEARNER"`                                                | `viewer.role ?? "USER"`                                                                                                                       | B   |
| `app/explore/experts/[consultantId]/components/ConsultationPricingToggle.tsx` and `SubscriptionPricingToggle.tsx`                             | Hides booking for `consultant` and `staff`                                | Hides booking for `STAFF` and `ADMIN`, and for the plan's own expert (D5)                                                                     | A   |

### 3.3 Organisation-operator checks (pull request B)

| Site                                                                                  | Today                                                                                                              | Decided                                                                                                       |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `app/api/organizations/route.ts`, `POST`                                              | Creator must be `ORG_WORKSPACE` or `ADMIN`, or a not-onboarded `LEARNER` with `onboarding`; writes `ORG_WORKSPACE` | Creator must be `ORG_OPERATOR` or `ADMIN`, or a not-onboarded `USER` with `onboarding`; writes `ORG_OPERATOR` |
| `lib/auth-guard.ts`, `requireOnboarded()` (heals a missing workspace profile)         | `role === "ORG_WORKSPACE"`                                                                                         | `role === "ORG_OPERATOR"`                                                                                     |
| `app/dashboard/organization/(switcher)/create/layout.tsx`, `requireUserRole()`        | `"ORG_WORKSPACE"`                                                                                                  | `"ORG_OPERATOR"`                                                                                              |
| `app/dashboard/organization/(switcher)/page.tsx`                                      | Workspace redirect for `ORG_WORKSPACE`                                                                             | For `ORG_OPERATOR`                                                                                            |
| `lib/dashboard/landing.ts`, `readWorkspaceLandingOrgId()`; `account-href.ts`; `go.ts` | `ORG_WORKSPACE`                                                                                                    | `ORG_OPERATOR`                                                                                                |
| `lib/labels/personal-dashboard.ts`, the create-organisation action                    | `ORG_WORKSPACE` without a workspace profile                                                                        | `ORG_OPERATOR` without one                                                                                    |
| `lib/notifications/receivable.ts`                                                     | `ORG_WORKSPACE` switch set                                                                                         | `ORG_OPERATOR` switch set, plus the persona sets the account holds                                            |
| `utils/onboarding-shared.ts`, `utils/onboarding.ts`, `utils/onboarding-draft.ts`      | `ORG_WORKSPACE` literal                                                                                            | The `ORGANISATION` onboarding path                                                                            |

### 3.4 Persona checks on the organisation role (pull request B)

| Site                                                                                                                                                                                                                                                                                                                                           | Today                                                    | Decided                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `lib/auth/org-permissions.ts`, `myProgram.read`, `myArrangement.read`, `ALL_MEMBERS`                                                                                                                                                                                                                                                           | Role sets                                                | Persona sets in `ORG_PERSONA_PERMISSIONS`; `ALL_MEMBERS` gains `MEMBER`                  |
| `lib/auth/role-ranks.ts`                                                                                                                                                                                                                                                                                                                       | Seven ranks                                              | Six ranks; `MEMBER` 10                                                                   |
| `lib/api/organizations/membership-transitions.ts`, `applyMembershipRoleEffects()`                                                                                                                                                                                                                                                              | Profile links from the role                              | From the persona                                                                         |
| `lib/enterprise/membership-guards.ts`, `PARTICIPANT_ROLES`, the `EXPERT` transition, `countMemberHistory()` use                                                                                                                                                                                                                                | Role values                                              | Persona values                                                                           |
| `lib/enterprise/member-removal.ts`                                                                                                                                                                                                                                                                                                             | `role === "EXPERT"` for the expert exit                  | `persona === "EXPERT"`                                                                   |
| `lib/sso/jit-membership.ts` and `app/api/organizations/[orgId]/sso/route.ts`                                                                                                                                                                                                                                                                   | `joinRole` `EXPERT` or `LEARNER`; `JitDefaultRoleSchema` | Role `MEMBER` with `defaultPersonaForAutoJoin`                                           |
| `app/api/organizations/[orgId]/invitations/route.ts` and `invitations/accept/route.ts`                                                                                                                                                                                                                                                         | Capability gates on the role                             | On the persona                                                                           |
| `app/api/organizations/[orgId]/members/[memberId]/route.ts`, `members/route.ts`, `bulk-import/route.ts`                                                                                                                                                                                                                                        | Role edits and filters                                   | Role and persona                                                                         |
| `app/api/organizations/[orgId]/programs/[programId]/assignments/route.ts`                                                                                                                                                                                                                                                                      | No self-assignment check                                 | Refuses an assigner whose own membership is the assignee (section 2.6, rule 5)           |
| `app/api/organizations/[orgId]/expert-payout-routing/route.ts`; `lib/payments/payouts/earnings-service.ts`; `lib/payments/checkout/commit/payment-row.ts`                                                                                                                                                                                      | `role: "EXPERT"`                                         | `persona: "EXPERT"`                                                                      |
| `lib/api/organizations/sponsor-seat.ts`; `app/api/scheduling/request-for-approval/route.ts`; `app/api/trials/route.ts`                                                                                                                                                                                                                         | `membership.role !== "LEARNER"`                          | `membership.persona !== "LEARNER"`                                                       |
| `app/api/scheduling/availability-with-allocation/[consultantId]/route.ts`; `app/api/user/consultants/route.ts`; `lib/data/explore-experts.ts`; `lib/data/explore-organisations.ts`; `app/explore/enterprise/organisations/[orgSlug]/org-reader.ts`; `lib/reviews.ts`; `lib/referrals/attribution.ts`; `app/api/organizations/[orgId]/route.ts` | `role: "EXPERT"` in a membership filter                  | `persona: "EXPERT"`                                                                      |
| `lib/labels/org-labels.ts`, `MemberRoleSchema`, `SelfServiceMemberRoleSchema`, `HostInvitableMemberRoleSchema`, `JitDefaultRoleSchema`, the invitable-roles builder                                                                                                                                                                            | Lists with `EXPERT`, `LEARNER`                           | `z.nativeEnum(OrgRole)` plus a persona schema; the builder offers personas by capability |
| `app/dashboard/organization/[orgId]/page.tsx`, `home/HomePageClient.tsx`, `members/MembersPageClient.tsx`, `members/AddPeopleDialog.tsx`, `programs/page.tsx`, `catalog/page.tsx`; `app/dashboard/org-workspace/[orgWorkspaceId]/home/HomePageClient.tsx`                                                                                      | Role branches                                            | Persona branches for member views; role branches for operator views                      |

### 3.5 Writers (pull request B)

Every writer in section 1.2 changes in the cutover schema pull request: sign-up writes `USER`; onboarding writes a profile and no persona value; organisation create writes `ORG_OPERATOR`; `createBackofficeUser()` (today `createOperator()`) is otherwise unchanged; and every membership writer writes a role and a persona together, through the one effects helper, so the CHECK constraint cannot be violated by a forgotten field.

### 3.6 Axes this design does not touch

`ParticipantRole` (`CONSULTANT`, `LEARNER` and the collaborator values), `RescheduleInitiatorRole`, `DocumentUploadRole`, `AppointmentFeedbackRole`, `RatingCause` and `EarningRole` record what a person did in one booking, upload, rating or earning. They are facts about an event, not about an account, and they keep their values here; word 4 of the vocabulary rename renames their `CONSULTANT` value. The booking word "seat" (`seat.role`, `lib/booking/participants.ts`) and the licensed program seat (`LICENSED_SEAT`, `PER_SEAT`, `programs.seat.period`) keep their meaning, which is why the membership field is not called `seat`.

## 4. Migration at the cutover baseline

### 4.1 Where the split sits

The split removes enum values and drops columns, so it is a shape change and lands in step 2 of the cutover ([the freeze plan](../prisma/02-schema-freeze-and-migration-cutover.md), "Land the shape changes on the integration branch"). Pull request B squash-merges, after review and CI, into the long-lived `feat/cutover-baseline` branch, whose previews and tests run against a throwaway or local Postgres 17, never against a shared project. Nothing is pushed to any project before the cutover: there is no `db push` window and no `known-drift.json` allowlist entry for the split.

`0_baseline` is then generated from `prisma/schema.prisma` with `migrate diff --from-empty` (step 3), so it creates the new enum types and columns directly: no enum type is recreated, no column is cast, and no row is mapped from an old value to a new one. Postgres's missing `ALTER TYPE ... DROP VALUE` does not arise, because no database holding the old values is migrated.

The posture is the repository's pre-launch rule: no backfill, no dual read and no compatibility shim. Today's project holds seed and QA data only, so nothing is carried across: production starts empty and today's project is rebuilt.

### 4.2 How the split reaches each database

The owner runs both steps, in the order the freeze plan and `.claude/skills/schema/references/runbook-cutover.md` give. **Superseded in part on 2026-12-11:** production is today's project, wiped and rebuilt, and dev is `familiarise-e2e`, reset and seeded, dev first ([decision record](./2026-12-11-production-is-todays-project.md)). The two bullets below describe the plan of 8 December.

- **Production (step 6).** A new company-owned Supabase project in Mumbai on the Pro plan, built by `npx prisma migrate deploy` from the history. It starts empty. It is never seeded with the synthetic seed; the reference data it needs at launch (for example the TDS rate table or the platform cancellation policy) is an owner decision recorded in the launch tracker. The role split adds no reference data of its own: production's first `ADMIN` comes from `scripts/bootstrap-admin.ts`, every other account signs up as `USER`, and personas and memberships are created by use.
- **Dev and previews (step 7).** Today's project is rebuilt from the same history: the owner takes a manual `pg_dump` and proves it restores, resets the schema, runs `npx prisma migrate deploy`, and runs the guarded seed (`npm run db:seed` with `SEED_TARGET_CONFIRM` set to that project's host). This is the only reseed, and the seed writes the new shape (section 4.4).

### 4.3 What the baseline carries for the split

For review in pull request B and in `0_baseline`, not to run by hand:

- The enum types under their real names, because the baseline drops the rename C `@@map`s: `"PlatformRole"` with `USER`, `ORG_OPERATOR`, `STAFF`, `ADMIN` and `users.role` defaulting to `'USER'`; `"OrgRole"` with `OWNER`, `MAINTAINER`, `BILLING_ADMIN`, `MANAGER`, `SUPPORT`, `MEMBER`; `"Persona"`; `"OnboardingPath"`.
- `Membership.persona`, `Invitation.persona` and `OrganizationSSOSettings.defaultPersonaForAutoJoin`; no `defaultRoleForAutoJoin`, no `OnboardingDraft.role`, and none of the five `User` mirror columns or their unique indexes (D8).
- In `prisma/sql/check-constraints.sql`, folded into the hand-written sidecar migration that follows `0_baseline` (step 4): the persona and profile-link constraint and the `MEMBER` needs a persona constraint, each written as a `DROP CONSTRAINT IF EXISTS` followed by `ADD CONSTRAINT`, like the rest of the file.

### 4.4 The seed

`prisma/seedFiles/1a-create-users.ts` writes `USER`, `ORG_OPERATOR`, `STAFF` and `ADMIN` and creates profiles for the personas; `14a-create-organizations.ts` writes role and persona together (Charlotte Anderson becomes `OWNER` with persona `EXPERT`); `prisma/seedFiles/validation/impossible-cases.ts` gains the impossible shapes (a `MEMBER` without a persona, persona `EXPERT` with a learner link, a back-office account with a persona). The seeded cast in `docs/onboarding/02-identity-and-org-permutations.md` and the permutation table in `docs/authorization/01-authorization-matrices.md` are rewritten from the new seed.

### 4.5 Owner steps after the cutover

Steps 6 and 7 of the cutover (section 4.2); a Novu sync for the organisation templates that print the role; any Sentry saved search or alert that filters `user.role` on a removed value; and the mobile repository's schema refresh, from the ledger rows in section 2.8.

## 5. Implementation order

The split lands in three steps (D10). Each pull request is branched from `dev` after the one before merges.

### 5.1 Word 4 of the vocabulary rename skips `PlatformRole`

Word 4's last pull request renames the `CONSULTANT` value in `ParticipantRole`, `RescheduleInitiatorRole`, `DocumentUploadRole` and `RatingCause`, and leaves `PlatformRole.CONSULTANT` alone, because the cutover schema pull request deletes it. The mobile app then sees `user.role` change once, from `"CONSULTANT"` to `"USER"` plus `personas`, instead of twice.

### 5.2 Pull request A: readers move to personas (now, no schema change)

**What it changes.** Every site marked **A** or **A+B** in section 3.2, and nothing else:

- a new `personasOf()` beside `sessionRole()` under `lib/auth/`, reading the profile ids the session carries today;
- `customSession` in `lib/auth.ts` adds the `personas` key (additive; the only wire change, one ledger row);
- the landing, account and deep-link resolvers (`lib/dashboard/landing.ts`, `account-href.ts`, `go.ts`) choose the personal home from `personasOf()`, expert first;
- the onboarding predicates `canSubmitVerification()` and `canAddConsultantIdentity()` in `utils/onboarding-shared.ts`, and `maybeSubmitConsultantVerification()` in `utils/onboarding-server.ts`, test the expert profile instead of the role value;
- `app/api/verification/resubmit/route.ts`, `app/dashboard/support/[caseKey]/page.tsx`, the meeting host fallback (`app/meetings/[id]/session-info.ts`) and the after-call redirect (`EndCallButton.tsx`, `MeetingRoom.tsx`), `hooks/useEvents.ts`, `components/dashboard/shared/ReferralsPage.tsx` and its callers, the two pricing toggles under `app/explore/experts/[consultantId]/components/`;
- the back-office reads: `lib/backoffice/platform-totals.ts` counts profiles, and `app/api/admin/users/route.ts` with `components/dashboard/shared/OperatorUsersPage.tsx` gains a `persona` filter (an additive query parameter);
- `isExpert()` in `lib/notifications/receivable.ts` reads the persona only;
- the source-text pin from section 6 for platform-role persona words, and one test per changed behaviour.

**What it does not change.** No schema, no sidecar and no stored value. Writers keep writing today's role values (`addConsultantIdentity()` still flips `LEARNER` to `CONSULTANT`), the onboarding body and draft keep their `role` discriminant, and every `ORG_WORKSPACE` literal and every organisation-role check stays, because they need the enum changes. After it merges, nothing reads `CONSULTANT` or `LEARNER` from `User.role` except the writers and the onboarding body.

**Size.** About 25 source files and 15 test files, well under 150. It is behaviour-preserving for every account whose role and profile pointers agree. `personasOf()` reads the profile ids the session takes from the `User` mirror columns, so an account whose profile row has no mirror pointer (three rows today, including Andrew Anderson's expert profile) gets a `personas` value and a resolver home without that persona until pull request B drops the mirrors (D8). It changes behaviour, as decided, for an expert who also learns (now shown both homes, expert first), for an `ORG_WORKSPACE` account that holds an expert profile (now allowed to resubmit verification), for a meeting with no host metadata (no host controls), and for an expert browsing another expert's plans (now offered booking).

**Not verified by jest.** A preview pass as the two-persona seed account and as the `ORG_WORKSPACE` seed account, checking the landing page, the switcher and verification resubmit.

### 5.3 Pull request B: the cutover schema split (into the integration branch)

**What it changes.** The enums and fields in section 2.2; the session shape in section 2.7; every site marked **B** or **A+B** in section 3.2; all of sections 3.3, 3.4 and 3.5; the back-office helper renames (D7); the dropped mirrors (D8); the CHECK constraint; the program self-assignment refusal; the back-office persona refusal in each profile creator (section 2.4, rule 2); the seed; the ledger rows; and the docs that describe today's roles (`docs/authorization/`, `docs/onboarding/02-identity-and-org-permutations.md`, the enterprise and support skills).

**Onboarding is decided here, not in A.** `isFullyOnboarded()` (`utils/onboarding-shared.ts`) stays unchanged in the readers-only pull request (#3329), as the owner decided on 8 December 2026: the section 3.2 rule would send every invite-gate member back to the wizard, because the gate finishes onboarding with no profile. The owner's 9 December decision (section 5.5) supersedes the plan to decide onboarding with the new `Membership.persona`: `isFullyOnboarded()` keeps the completion flag. The persona pin's allowlist entry for `utils/onboarding-shared.ts` is removed with this pull request.

**Size and timing.** Removing an enum value fails every literal that names it, so this pull request is compiler-atomic and may pass 150 files; its body states the count and the reason, the same exception the renames used. It squash-merges into `feat/cutover-baseline` in step 2 of the cutover and reaches the databases only through `0_baseline`, in the order section 4.2 gives.

### 5.4 What pull request B built, where it differs from the text above

- **`hasOrgPermission()`** takes `{ role, persona? }`. A caller that passes only a role is refused every persona-granted surface, which is the safe direction; the two persona surfaces (`myProgram.read`, `myArrangement.read`) are read only through a membership row or `useOrgRole()`, which carry the persona.
- **`isFullyOnboarded()`** stays on the completion flag, with the staff profile checked for a `STAFF` account (section 5.5, decision 1). Every completion writes its profile in the same transaction as the flag.
- **The members list** keeps `counts` by role and adds a sibling `personaCounts`, because `counts` is a record keyed by role.
- **The just-in-time persona** stays locked to `LEARNER` (`JitDefaultPersonaSchema`), as the role was.
- **The org email and Novu payloads** carry a label from `memberRoleLabel(role, persona)` in their existing `role` fields, so no template changes.
- **A profile with no money history** can still be hard-deleted by its owner, unless a membership holds it as its persona (section 5.5, decision 2).
- **The organisation admin door to `ORG_OPERATOR`** (an `ADMIN` granting the platform role from the back office, with an audit row) is not built here; it is the follow-up issue #3350, part of #3265.

### 5.5 The owner's decisions on 9 December 2026

1. **Onboarding stays on the completion flag.** `isFullyOnboarded()` returns true once `onboardingCompleted` is set, and for a `STAFF` account only when the staff profile exists too. This supersedes the 9 December note that would have decided it from the membership persona, because that rule sends two kinds of invitee back to the wizard in a loop: a `MANAGER` or `SUPPORT` invitee, who holds no persona at all, and any invitee between the invite gate and accept, who holds no membership yet. Example: Rahul is invited to Wipro as `SUPPORT`; the gate sets his flag, and he lands on the Wipro home instead of the wizard.
2. **A profile a membership holds is not deleted.** Both membership profile links are `onDelete: Restrict`. The owner's delete routes (`DELETE /api/user/consultants/[id]` and `DELETE /api/user/consultees/[id]`) count the memberships that hold the profile first and answer 409 with code `PROFILE_IN_MEMBERSHIP` ("remove the membership persona first"); a delete that loses a race to a new membership hits the foreign key and gets the same answer. Deleting the whole account still cascades through the membership and the profile together. Example: Priya learns at Wipro as `MEMBER` with persona `LEARNER`; her learner-profile delete is refused until she leaves Wipro or an operator changes her persona.
3. **A `MEMBER` invitation names its persona in the database.** The sidecar CHECK `invitation_member_has_persona` on `invitations` mirrors `membership_member_has_persona`, so an invite that would mint a persona-less `MEMBER` row is refused at write time, not at accept. The versioned-migration cutover (#3287) carries it with the other CHECKs.
4. **Calls 4 to 9 are accepted as built:** the single-sign-on just-in-time persona stays `LEARNER`; the persona is optional in permission checks; the persona counts sit under `personaCounts`; the email and Novu payloads carry the role label; the sign-in and sign-up responses drop the profile-id keys (ledger section 6.8); and the `ADMIN` door to `ORG_OPERATOR` is the follow-up issue #3350.

## 6. Test plan

Each behaviour gets one pin, through the real reader output where a function serves several callers.

| What                                                                                   | Test                                                                                                                                                                                                                                          | Kind          | PR  |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | --- |
| No reader compares `user.role` with a persona word                                     | A source-text pin beside `__tests__/enterprise/org-route-matrix-pin.test.ts` that walks `app`, `lib`, `components`, `hooks`, `utils` and fails on `role === "CONSULTANT"` or `"LEARNER"` against a user role; B widens it to membership roles | Unit          | A   |
| `personasOf()`                                                                         | The four combinations, fed the shape `customSession`'s select returns                                                                                                                                                                         | Unit          | A   |
| Landing                                                                                | `__tests__/dashboard/landing-and-go.test.ts` as a table over role, personas and memberships                                                                                                                                                   | Unit          | A   |
| Session shape                                                                          | `customSession` output for Charlotte (owner with persona `EXPERT`), Priya (member with persona `LEARNER`), an admin and a fresh sign-up; asserts `role`, `personas`, `organizationMemberships[].persona`, and one database statement          | Unit          | B   |
| The org matrix                                                                         | `__tests__/enterprise/org-role-matrix.test.ts` rewritten for six roles and the persona grants                                                                                                                                                 | Unit          | B   |
| Membership transitions                                                                 | Persona capability gates, the remove-and-reinvite rule, grant ceilings (`__tests__/enterprise/member-anti-lockout.test.ts`, `wave1-cas-guards.test.ts`)                                                                                       | Unit          | B   |
| Program self-assignment                                                                | An operator with persona `LEARNER` assigning their own membership is refused; another operator succeeds                                                                                                                                       | Unit          | B   |
| Back-office accounts hold no persona                                                   | Onboarding, `ensureConsulteeProfile()`, `ensureConsultantProfile()` and the membership persona effects helper each refuse a `STAFF` and an `ADMIN` account, and create the profile for a `USER`                                               | Unit          | B   |
| Controls send what the routes parse                                                    | Contract tests: the invite dialog, the member edit, the SSO settings and the onboarding path picker, each body parsed by its route's zod schema; `{ role: "MEMBER" }` without a persona is refused                                            | Unit          | B   |
| SSO join                                                                               | `__tests__/sso/jit-membership.test.ts`: role `MEMBER`, persona from the settings                                                                                                                                                              | Unit          | B   |
| Sign-up writes `USER`                                                                  | Through `auth.api` against the disposable database (`scripts/dev/db-tier-local.sh`)                                                                                                                                                           | Database tier | B   |
| The CHECK constraints refuse a half-linked membership and a `MEMBER` without a persona | Inserts against the disposable database                                                                                                                                                                                                       | Database tier | B   |
| Money readers find experts by persona                                                  | The earnings and payout-routing database tests with an `OWNER` plus persona `EXPERT` row                                                                                                                                                      | Database tier | B   |

A pass on the rebuilt dev project after step 7 proves what jest cannot: sign in as Charlotte Anderson, Priya Anderson, Samantha Anderson, Daniel Anderson, an account holding both personas, a `STAFF` and an `ADMIN` seed account, and check the landing page, the org sidebar, "My program", "My arrangement", an invitation with a persona, a program self-assignment refusal, and an SSO join.

## 7. Industry practice

The split follows the role-based access control model NIST formalised and ANSI adopted as INCITS 359: users are assigned roles, roles carry permissions, and a role is scoped to the thing it governs ([NIST CSRC, Role Based Access Control](https://csrc.nist.gov/projects/role-based-access-control)). The same model names static separation of duty, which is the rule behind D5: an account that approves money should not also be the account that earns it.

**India first.** Razorpay's Dashboard separates platform identity from the merchant team and gives the team a set of predefined roles that are not a single line: an Owner, an Admin who cannot manage the team, a Finance role that reads and reconciles but cannot refund, an Operations role, and a Support role ([Razorpay Docs, Manage Team](https://razorpay.com/docs/payments/dashboard/account-settings/manage-team)). That is the same shape as our finance track, and the reason the organisation matrix stays a matrix. Razorpay also ties one role to one email address, so a person who needs two roles uses two addresses, which is how D5 treats back-office accounts. Freshdesk, from Freshworks, keeps the agent type (support agent or field technician, full time or occasional) apart from the agent's roles (Account Administrator, Administrator, Supervisor, Agent) and apart from the ticket scope ([Freshdesk, Add support agents](https://support.freshdesk.com/support/solutions/articles/37591-add-support-agents); [Freshdesk, Manage agent roles](https://support.freshdesk.com/support/solutions/articles/96909-manage-agent-roles)): the type is what the membership persona is here, and the role is the management ladder.

**GitHub.** An organisation has predefined roles (Owner, Member, Moderator, Billing manager, Security manager and more), the default non-administrative role is Member, and repository access is a separate, scoped axis ([GitHub Docs, Roles in an organization](https://docs.github.com/en/organizations/managing-peoples-access-to-your-organization-with-roles/roles-in-an-organization)). A billing manager manages payment settings without repository access and does not use a paid licence ([GitHub Docs, Adding a billing manager](https://docs.github.com/en/organizations/managing-peoples-access-to-your-organization-with-roles/adding-a-billing-manager-to-your-organization)): management authority and what a person uses the product for are separate facts.

**Slack.** Workspace Primary Owner, Owners, Admins and Members are the administrative ladder; Admins manage members but cannot see billing ([Slack, Types of roles](https://slack.com/help/articles/360018112273-Types-of-roles-in-Slack)). Guests are a separate account type with their own billing rule, and billing counts active members by type ([Slack, Fair Billing Policy](https://slack.com/help/articles/218915077-Slacks-Fair-Billing-Policy)).

**Linear.** Workspace Owner, Admin, Member and Guest are workspace roles, team owner is a role scoped to one team, and billing counts unsuspended users ([Linear Docs, Members and roles](https://linear.app/docs/members-roles); [Linear Docs, Billing and plans](https://linear.app/docs/billing-and-plans)).

**Better Auth.** The admin plugin writes `defaultRole` (default `user`) on every created user and needs every admin role to be a key in its `roles` map ([Better Auth, Admin plugin](https://better-auth.com/docs/plugins/admin)); this is why D1 keeps a default value. Its organization plugin models the per-organisation role on the member row, separate from the user's platform role ([Better Auth, Organization plugin](https://better-auth.com/docs/plugins/organization)); this repository keeps its own `Membership` and matrix and does not install that plugin.

The common pattern across all of them: one platform-level role that only the vendor's own staff hold, a per-tenant management role on the membership, and a per-tenant account type that says what the person uses the product for. None of them encodes "what the person uses the product for" in the platform role, which is what `CONSULTANT` and `LEARNER` do today.

## 8. Decisions

The owner accepted all ten on 8 December 2026. The alternatives each one rejected are in "Deprecated & Superseded Approaches".

**D1. An ordinary account is `USER`.** `PlatformRole` has a `USER` value and `User.role` defaults to it. Better Auth's admin plugin writes `defaultRole` on every create, so the column always holds a value. Example: a sign-up by a new learner writes `role = USER` and no profile; the onboarding learner path then creates her `LearnerProfile`, and the session reports `role: "USER", personas: ["LEARNER"]`.

**D2. The membership field is `persona`, of type `Persona`.** The organisation-level and the account-level concept share one word and one enum. Example: Priya's session carries `organizationMemberships[0].persona = "LEARNER"`, which a mobile reader cannot confuse with the `seat.role = "LEARNER"` on her appointment JSON.

**D3. The ladder orders and grants; the matrix authorises.** `ORG_ROLE_RANK` orders the roles, picks the landing organisation and caps who may grant which rung; `ORG_PERMISSIONS` and `ORG_PERSONA_PERMISSIONS` answer every surface question. Example: a `MAINTAINER` at Wipro asks to approve a payout batch; the matrix (`payouts.approve` is `OWNER` and `BILLING_ADMIN`) refuses it, as today, although `MAINTAINER` outranks `BILLING_ADMIN`.

**D4. Any rung may hold one persona, and `MEMBER` must.** The capability gates apply to the persona, and an operator who assigns themselves a sponsored program seat is refused. Example: Daniel Anderson owns LearnPro Academy and teaches there; his row is `OWNER` with persona `EXPERT`. Samantha Anderson owns Wipro and learns there; she cannot assign herself a Wipro program seat, and her maintainer can.

**D5. Personas compose; back-office accounts hold none.** Any account that is not `STAFF` or `ADMIN` may hold both personas, and an expert may book another expert. Example: a support agent cannot open, in the back office, the refund case on their own booking, because a `STAFF` account owns no learner profile and so holds no booking.

**D6. `ORG_OPERATOR` is stored.** It is written in the same transaction as the user's first organisation, because it is the one platform-level right (creating a tenant) that must exist before any organisation does. Example: a not-yet-onboarded account that sends `onboarding` to `POST /api/organizations` becomes `ORG_OPERATOR` in the transaction that creates its first organisation; its next organisation passes the stored check without a join.

**D7. The back-office helpers are renamed.** `isOperatorRole()` becomes `isBackofficeRole()`, `OPERATOR_ROLES` becomes `BACKOFFICE_ROLES`, and `createOperator()` becomes `createBackofficeUser()`, in the cutover schema pull request. Example: with both meanings alive, `isOperatorRole("ORG_OPERATOR")` would return false, and a later reader who "fixed" it to true would send every organisation owner through the back-office session allowlist, refusing their Google sign-in.

**D8. The five `User` profile-id copies are dropped.** The session reads the profile ids through the back-relations in its one statement and keeps the same keys. Example: Andrew Anderson's expert profile exists while his session says he has none; without the copy his session reads the profile row and reports `personas: ["EXPERT"]`.

**D9. Landing puts the expert home first.** An account with both personas lands on its expert home and reaches the learner home through the switcher, the order `resolvePersonalDashboardHref()` already uses. Example: a learner who becomes an expert lands on the expert home from then on, which is also what the `LEARNER` to `CONSULTANT` flip does today.

**D10. Delivery is in three steps.** Word 4's last pull request skips `PlatformRole`, the readers-only pull request goes in now, and the schema pull request lands in the cutover baseline, and today's project is reseeded as dev (section 5). Example: the mobile app sees `user.role` change once, from `"CONSULTANT"` to `"USER"` plus `personas`.

## Deprecated & Superseded Approaches

### What the split replaces, and the leftovers to delete

- **Personas as platform-role values.** `CONSULTANT` and `LEARNER` in `PlatformRole` force a person who teaches and learns to pick one value, and the code then reads the role in some places and the profile in others. They are replaced by personas derived from profile rows. After the cutover schema pull request, no code compares `user.role` with a persona word; the leftovers to delete are the `LEARNER` to `CONSULTANT` flip in `addConsultantIdentity()`, the role conjunct in `canSubmitVerification()`, the role branches in `resolveDashboardLanding()`, `account-href.ts` and `go.ts`, and the `?add=CONSULTANT` URL.
- **`ORG_WORKSPACE` as a product shape.** It was described as "manages organisations, books nothing", yet four of the five accounts that own organisations do not hold it. It is replaced by `ORG_OPERATOR`, which grants only the right to create organisations and the workspace home. Every `ORG_WORKSPACE` literal and the `booker` rule in `lib/notifications/receivable.ts` that excludes it go.
- **Persona values in `OrgRole`.** `EXPERT` and `LEARNER` as roles meant a member could not both manage and deliver, and `applyMembershipRoleEffects()` had to clear profile links for every operator role. They are replaced by the ladder plus `Membership.persona`. `PARTICIPANT_ROLES`, `JitDefaultRoleSchema`, `defaultRoleForAutoJoin` and the hand-kept `MemberRoleSchema` and `ViewerRoleSchema` lists are deleted in the same pull request.
- **The `User` profile-id copies.** Every `user.consultantProfileId`-style read becomes a read of the profile through its back-relation or of the session key, and the five Better Auth `additionalFields` entries are removed.
- **"Operator" meaning platform staff.** `isOperatorRole()`, `OPERATOR_ROLES` and `createOperator()` go; their back-office names replace them.

### Alternatives considered and rejected

- **A nullable platform role (rejected by D1).** Null would mean "ordinary account", but Better Auth's admin plugin writes `defaultRole` on every create and falls back to the string `"user"`, which is not an enum value and breaks sign-up; a null column would mean removing the plugin or patching its hook.
- **Calling the membership field `seat` or `side` (rejected by D2).** "Seat" was the working name in the direction, but it already means a booking place (`seat.role` on appointment JSON) and a licensed program place (`LICENSED_SEAT`, `PER_SEAT`, `programs.seat.period`); "side" names no existing concept and would need its own enum.
- **Authorising organisation surfaces by rank (rejected by D3).** A rule such as `rank >= MANAGER` cannot express the finance track.
- **Only `MEMBER` holds a persona (rejected by D4).** That is today's one-role model in a new spelling: an owner who teaches would need a second account. Allowing operators to assign themselves sponsored seats was rejected with it, as self-dealing on the organisation's money.
- **Letting back-office accounts hold personas, or forbidding experts from booking (rejected by D5).** The first lets a support agent handle a case about their own booking; the second contradicts checkout, which already admits an expert booking another expert.
- **Deriving `ORG_OPERATOR` from the workspace profile (rejected by D6).** It would leave `PlatformRole` as `USER`, `STAFF` and `ADMIN`, but the right to create a tenant must exist before the first organisation, and every check would need a join.
- **Keeping both meanings of "operator" (rejected by D7).** The prefix alone does not stop a reader from treating `ORG_OPERATOR` as a back-office role.
- **Keeping the profile-id copies with a reconciler (rejected by D8).** The copies are what drifted, the freeze plan lists single-direction foreign keys as a pre-launch change, and AGENTS.md section 1.3 bans a JavaScript reconciler for a database-local fact.
- **A stored preferred persona, a last-used cookie, or an "active persona" mode (rejected by D9).** Each is a third source for a fact the URL already carries, because every persona has its own dashboard tree keyed by the profile id.
- **One pull request for the whole split (rejected by D10).** It would be larger and later, and renaming `PlatformRole.CONSULTANT` in word 4 first would change the mobile contract twice.
- **A role array per user or per membership.** Better Auth allows comma-separated roles, so a user could be `CONSULTANT,LEARNER`. Every check would become a set test, and the two-factor and session-path rules that key on "is this a back-office account" would have to reason about mixed sets.
- **Keeping personas in `PlatformRole` with a secondary list of extra personas.** It is a second source of truth for the fact the profile rows already record, and section 1.4 shows the existing two sources disagreeing.
- **Better Auth's organization plugin.** It models this axis, but it would add a second membership table beside `Membership`, which every money, booking and SSO reader joins, and its permission checks would bypass the matrix and `OpsActionLog`.
- **Several personas on one membership, or one membership per persona.** Either would let one person be a sponsored learner and a paid expert in the same organisation, the self-dealing shape `ROLE_TRANSITION_BLOCKED` exists to prevent, and would make `ProgramAssignment` attribution ambiguous.
- **Per-organisation custom roles**, as GitHub Enterprise Cloud and Razorpay offer. No organisation has asked for one, and AGENTS.md section 1.2 forbids building for a flow nobody uses.
- **Naming the new platform value `ORG_ADMIN` or `ORG_OWNER`.** `ORG_ADMIN` reads as a kind of `ADMIN`; `ORG_OWNER` collides with `OrgRole.OWNER`, a fact about one organisation held by accounts that are not organisation operators.
- **Deriving the membership persona from which profile link is set, with no column.** Every reader would test two columns for one question, no index could serve the filter, and a write setting both links would be a silent fourth state; one column with a CHECK constraint makes that state impossible.
- **A staged expand-and-contract with dual reads.** Pre-launch, with seed data only, a dual-read window is the kind of shim AGENTS.md section 1.2 forbids; the split lands once, in the cutover baseline. The readers-only pull request is not that: it reads the profiles, which are already the truth, and adds no second read.
- **Landing the split with a guarded `db push` on the shared project (superseded on 8 December 2026).** An earlier draft of this record had the owner recreate the enum types on today's project through the destructive-statement allowlist, clear the seed data and reseed in place. The rewritten freeze plan builds production empty with `migrate deploy` and rebuilds today's project as dev, so the split needs no push, no cast and no clearing.
