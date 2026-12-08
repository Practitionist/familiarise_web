# ADR: The role split: a platform role, personas from profiles, and an organisation role with a seat

- **Status**: Proposed. This is a design record, and nothing in it is built. The owner set the direction on 7 December 2026 ("option 3": split the dimensions in one pass before launch); the ten choices the direction leaves open are in section 7, each with a recommendation.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: [the domain vocabulary rename](2026-12-08-domain-vocabulary-rename.md), section "Roles" (the type rename that came first); [the three authorization matrices](../authorization/01-authorization-matrices.md); [identity and organisation permutations](../onboarding/02-identity-and-org-permutations.md); [the schema freeze and migration cutover](../prisma/02-schema-freeze-and-migration-cutover.md); the mobile wire-change ledger (open in pull request #3319); issue #3265 (the infrastructure tracker); issue #3156 (the mobile repository).

## Context

The vocabulary rename gave the two role enums honest type names: `UserRole` is now `PlatformRole` and `MemberRole` is now `OrgRole`. It changed no value and no behaviour. Both enums still mix two questions in one column.

`PlatformRole` answers "is this person a platform operator?" (`STAFF`, `ADMIN`), "does this person run organisations?" (`ORG_WORKSPACE`) and "is this person an expert or a learner?" (`CONSULTANT`, `LEARNER`) with a single value per user. A person who is both an expert and a learner has to pick one value, and the code then asks the value in some places and the profile rows in others. `OrgRole` answers "what may this member manage in the organisation?" (`OWNER` to `SUPPORT`) and "does this member deliver or receive sessions here?" (`EXPERT`, `LEARNER`) with a single value per membership, so a manager who also teaches cannot be represented.

The owner's direction is to split the dimensions once, before launch, while every row is seed data:

- `PlatformRole` keeps only platform authority: `STAFF`, `ADMIN` and `ORG_OPERATOR`.
- The expert and learner personas come from the profiles a user holds (`ExpertProfile`, `LearnerProfile`), not from a role value.
- `OrgRole` becomes the organisation's permission ladder, and a new `Membership.seat` with the values `EXPERT` and `LEARNER` says which side of a session the member sits on in that organisation.

This record describes today's model with live counts, the target model field by field, a mapping of every current check to its new check, the migration at the cutover, the test plan, the industry practice it follows, and the decisions left for the owner.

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
4. **Seat checks on the organisation role** (`EXPERT`, `LEARNER` in `OrgRole`): about 45 comparisons in 30 files; section 3.4.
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
3. **A membership cannot hold an operator role and a seat.** `applyMembershipRoleEffects()` clears both profile links for every operator role, and `membership-guards.ts` refuses a move between `LEARNER` and `EXPERT`. The seed writes four `OWNER` rows with a profile link anyway (`prisma/seedFiles/14a-create-organizations.ts`), which is the shape the product actually wants: an owner who also teaches or learns there.
4. **The mirror pointers drift.** Three profile rows are unreachable through `User`, and the session is built from the mirror.

## 2. The target model (planned)

Everything in sections 2 to 5 is planned. Nothing here is on `dev`.

### 2.1 Four questions, four places

| Axis                    | Question it answers                                       | Where it lives                                | Scope            |
| ----------------------- | --------------------------------------------------------- | --------------------------------------------- | ---------------- |
| Platform role           | What may this account do on the platform itself?          | `User.role` (`PlatformRole`)                  | Global           |
| Persona                 | Does this person deliver sessions, receive them, or both? | The `ExpertProfile` and `LearnerProfile` rows | Global, derived  |
| Organisation role       | What may this member manage inside one organisation?      | `Membership.role` (`OrgRole`)                 | One organisation |
| Seat in an organisation | Which side of a session does this member sit on here?     | `Membership.seat` (`Persona`)                 | One organisation |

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
  MEMBER        // the floor: no management grant; must hold a seat
}

model User {
  role PlatformRole @default(USER)
  // expertProfile, learnerProfile, staffProfile, adminProfile and
  // orgWorkspaceProfile stay as back-relations; the five mirror pointer
  // columns are dropped (decision D8).
}

model Membership {
  role             OrgRole
  seat             Persona?  // null for a member who only manages
  learnerProfileId String?   // set exactly when seat = LEARNER
  expertProfileId  String?   // set exactly when seat = EXPERT
  @@index([organizationId, seat, status])
}

model Invitation {
  role OrgRole
  seat Persona?
}

model OrganizationSSOSettings {
  defaultSeatForAutoJoin Persona @default(LEARNER) // the role is always MEMBER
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

`expertProfileId` is the name word 4 of the vocabulary rename gives today's `consultantProfileId` (its pull request 3). `MEMBER` replaces the two seat values of `OrgRole`. `ADMIN`, `STAFF`, `OWNER`, `MAINTAINER`, `BILLING_ADMIN`, `MANAGER` and `SUPPORT` keep their spelling, so every operator check and every matrix key that names them is untouched.

### 2.3 The platform role

`PlatformRole` carries authority over the platform and nothing else.

- **`USER`** is the default written by Better Auth on every sign-up. It grants nothing beyond the account's own data. Decision D1 explains why it is a value and not a null.
- **`ORG_OPERATOR`** is the right to create organisations and to own the workspace home (`OrgWorkspaceProfile`). It is written in the same transaction as the first organisation (`POST /api/organizations`), exactly where `ORG_WORKSPACE` is written today, and an `ADMIN` can grant it through an audited back-office door. It does not make the account a platform operator: it gets no back-office surface, no operator two-factor rule and no `isPrivileged()` pass. It does not imply a role inside any organisation either; the `OWNER` row does that.
- **`STAFF`** and **`ADMIN`** keep their meaning, their two-factor rule, their session-path allowlist (`lib/auth/operator-session-policy.ts`) and the back-office matrix unchanged.

The values are mutually exclusive because a user has one row. The one composition that matters, an organisation operator who also teaches, is expressed by personas, not by a second role value.

### 2.4 Personas come from profiles

A persona is the existence of a profile row.

| Persona   | Held when                                | Created by                                                                                                                                                                                              | Removed                                                                                                                                  |
| --------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `EXPERT`  | An `ExpertProfile` row has the user's id | Onboarding on the expert path; "Become an expert" (`addConsultantIdentity()`, renamed for the persona); an invitation or SSO join with seat `EXPERT` that lazy-creates it (`ensureConsultantProfile()`) | Never deleted: earnings, payouts and reviews reference it. Listing and booking are governed by `verificationStatus`, not by the persona. |
| `LEARNER` | A `LearnerProfile` row has the user's id | Onboarding on the learner path; the first booking (`ensureConsulteeProfile()` in checkout and `request-for-approval`); a seat `LEARNER` join                                                            | Never deleted, for the same reason.                                                                                                      |

The rules that follow from this:

1. **Personas compose.** A user may hold both. Today two accounts do through their mirror pointers, and two more `CONSULTANT` accounts own a learner profile the mirror does not point at.
2. **A persona is not an authorization by itself.** It decides which dashboards a user sees and what they may own. Whether an expert can be booked stays with `verificationStatus` (`lib/booking/` and the explore readers); whether a learner may book a plan stays with checkout's guards, including the self-deal guard in `revalidateInsideLock()`.
3. **The derivation is one function.** A planned `personasOf(user)`, beside `sessionRole()` under `lib/auth/`, returns `["EXPERT", "LEARNER"]` in that fixed order from the two profile ids, and every reader calls it. A test pins that no code compares `user.role` with a persona word (section 5).
4. **Operators hold no persona** (decision D5). `createOperator()` already refuses any address that has an account; the profile creators (onboarding, `ensureConsulteeProfile()`, the seat effects helper) would refuse a `STAFF` or `ADMIN` account.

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

The ladder governs three things: display order, the landing choice in `selectFallbackOrgMembership()` (`lib/labels/org-labels.ts`), and who may grant a rung (today's `OWNER_GATED_ROLES` in `membership-guards.ts`, keyed by `members.role.grant.governance` and `members.role.grant.operational`). What a member may do on each surface stays in the matrix (decision D3), because the finance track still does not fit a line.

The matrix gains a seat dimension for the two member-facing surfaces and keeps every operator grant as it is:

| Surface               | Today              | Planned                  |
| --------------------- | ------------------ | ------------------------ |
| `members.directory`   | All seven roles    | All six roles            |
| `myProgram.read`      | `LEARNER`          | Seat `LEARNER`, any role |
| `myArrangement.read`  | `EXPERT`           | Seat `EXPERT`, any role  |
| The other 56 surfaces | Operator role sets | Unchanged                |

The planned helper signature is `hasOrgPermission(member: { role: OrgRole; seat: Persona | null }, surface)`. It returns true when the role is in `ORG_PERMISSIONS[surface]` or the seat is in `ORG_SEAT_PERMISSIONS[surface]`, a second, sparse map in the same file. `requireOrgAccess()` passes the membership row it already reads. The platform `ADMIN` read-only stub becomes `{ role: "OWNER", seat: null }`, so an admin never sees a learner's "My program" as if it were theirs.

### 2.6 The seat

`Membership.seat` says which side of a session the member sits on in this organisation. Its field name is decision D2; the semantics below hold under either name.

1. **One seat per membership, and at most one membership per organisation.** `@@unique([userId, organizationId])` stays. A person cannot be a learner and an expert in the same organisation, which keeps today's refusal (`ROLE_TRANSITION_BLOCKED`) and the self-dealing guard it protects.
2. **`MEMBER` must hold a seat**; every other rung may hold one or none (decision D4). A `MEMBER` row without a seat would grant nothing.
3. **The seat matches the profile link.** Seat `EXPERT` holds `expertProfileId` and a null `learnerProfileId`; seat `LEARNER` the reverse; no seat holds neither. A planned CHECK constraint in `prisma/sql/check-constraints.sql` enforces both rule 2 and rule 3, so no writer can create a half-linked row.
4. **The capability gates move from the role to the seat.** Seat `EXPERT` needs `Organization.canHost` (`EXPERT_REQUIRES_CANHOST`); seat `LEARNER` needs `canSponsor` (`LEARNER_REQUIRES_CANSPONSOR`). `applyMembershipRoleEffects()` becomes `applyMembershipSeatEffects()` and lazy-creates the matching profile from the seat, not the role.
5. **Changing a seat follows today's rule for changing between `EXPERT` and `LEARNER`.** Adding a seat to a membership that has none, or removing one that has no history, is an edit. A seat with history (bookings, program seats or earnings, `countMemberHistory()`) is changed by removing and re-inviting.
6. **Money follows the seat.** `payoutRecipient` and `exclusiveEngagement` are meaningful only with seat `EXPERT`. Every money reader that filters `role: "EXPERT"` today (`lib/payments/payouts/earnings-service.ts`, `lib/payments/checkout/commit/payment-row.ts`, `app/api/organizations/[orgId]/expert-payout-routing/route.ts`) filters `seat: "EXPERT"` instead, with the same `status` filter.

**Worked example.** IIT Madras is a hybrid organisation (`canSponsor` and `canHost`). Today Charlotte Anderson holds an `OWNER` row that also carries an expert link, a shape only the seed can write. After the split her row is `{ role: OWNER, seat: EXPERT, expertProfileId: <her profile> }`: she manages the organisation and delivers its sessions, the earnings service finds her through `seat: "EXPERT"`, and her `myArrangement.read` comes from the seat. Priya Anderson's Wipro row is `{ role: MEMBER, seat: LEARNER }`; she reads "My program" and nothing else. An attempt to give Priya seat `EXPERT` at Wipro, a sponsor-only organisation, is refused with 400 `EXPERT_REQUIRES_CANHOST` exactly as today.

### 2.7 Session shape

The session is built by Better Auth in `lib/auth.ts`. The cookie cache is off, so every request rebuilds it from the database and a deploy needs no session reset.

| Part of `lib/auth.ts`                    | Today                                                                                                  | Planned                                                                                                                                                                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user.additionalFields.role`             | `defaultValue: "LEARNER"`                                                                              | `defaultValue: "USER"`                                                                                                                                                                                                              |
| `user.additionalFields` profile pointers | `consultantProfileId`, `learnerProfileId`, `staffProfileId`, `adminProfileId`, `orgWorkspaceProfileId` | Removed with the mirror columns (decision D8)                                                                                                                                                                                       |
| `admin({ ... })`                         | `defaultRole: "LEARNER"`, `adminRoles: ["ADMIN", "STAFF"]`, `roles: { ADMIN, STAFF, user }`            | `defaultRole: "USER"`, the same `adminRoles`, `roles: { ADMIN, STAFF, USER, ORG_OPERATOR }` (the plugin throws at load when an admin role is not a key; the two others are keys so a permission lookup never meets an unknown role) |
| `customSession` read                     | One joined `membership.findMany`                                                                       | One joined `user.findUnique` selecting the five profile ids through the back-relations and the active memberships, so the statement count stays at one per request                                                                  |
| `session.user.role`                      | `LEARNER`, `CONSULTANT`, `ORG_WORKSPACE`, `STAFF` or `ADMIN`                                           | `USER`, `ORG_OPERATOR`, `STAFF` or `ADMIN`                                                                                                                                                                                          |
| `session.user.personas`                  | (absent)                                                                                               | `("EXPERT" \| "LEARNER")[]` from `personasOf()`                                                                                                                                                                                     |
| `session.user.*ProfileId`                | Read from the mirror columns                                                                           | The same five keys, read from the profile rows (`expertProfileId` after word 4)                                                                                                                                                     |
| `session.user.organizationMemberships[]` | `role` with seven values                                                                               | `role` with six values and a new `seat` key (`"EXPERT"`, `"LEARNER"` or `null`)                                                                                                                                                     |

`sessionRole()` (`lib/auth/session-role.ts`) keeps parsing with `z.nativeEnum(PlatformRole)`, so a stale value from an old tab parses to `null` and every check treats it as "not permitted". `schemas/user.ts` keeps deriving its zod enum from Prisma. The hand-written `ViewerRoleSchema` in `lib/notifications/receivable.ts` and `MemberRoleSchema` in `lib/labels/org-labels.ts` are replaced by `z.nativeEnum`, because a hand-kept list drifts.

### 2.8 Wire and mobile impact

These rows go into the mobile wire-change ledger in the build pull request. There is no alias: the platform is pre-launch, the same rule as the renames.

| Route or reader                                                         | Old                                                  | New                                                                   | Dir      | Notes                                                                                                              |
| ----------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `GET /api/auth/get-session` and sign-in responses, `user.role`          | `"LEARNER"`                                          | `"USER"`, with `personas: ["LEARNER"]`                                | res      | An onboarded learner is a `USER` with a learner profile.                                                           |
| Sign-up response and a session before onboarding, `user.role`           | `"LEARNER"`                                          | `"USER"`, with `personas: []`                                         | res      | Sign-up creates no profile; onboarding or the first booking creates the learner profile.                           |
| same, `user.role`                                                       | `"CONSULTANT"`                                       | `"USER"`, with `personas: ["EXPERT"]` (or both)                       | res      | Read the persona from `personas`, never from `role`.                                                               |
| same, `user.role`                                                       | `"ORG_WORKSPACE"`                                    | `"ORG_OPERATOR"`                                                      | res      | Personas are reported separately.                                                                                  |
| same, `user.role`                                                       | `"STAFF"`, `"ADMIN"`                                 | unchanged                                                             | res      |                                                                                                                    |
| same, `user.personas`                                                   | (absent)                                             | `["EXPERT", "LEARNER"]`, a subset in that order                       | res      | New key.                                                                                                           |
| same, `user.organizationMemberships[].role`                             | `"EXPERT"`, `"LEARNER"`                              | `"MEMBER"`                                                            | res      | Operator values unchanged.                                                                                         |
| same, `user.organizationMemberships[].seat`                             | (absent)                                             | `"EXPERT"`, `"LEARNER"` or `null`                                     | res      | New key; its name is decision D2.                                                                                  |
| Onboarding submit body and `OnboardingDraft`                            | `role: "CONSULTANT" \| "LEARNER" \| "ORG_WORKSPACE"` | `path: "EXPERT" \| "LEARNER" \| "ORGANISATION"`                       | req      | `ONBOARDING_DRAFT_PAYLOAD_VERSION` (`utils/onboarding-draft.ts`) moves up by one, so a saved draft is quarantined. |
| `GET /api/admin/users`, `role` filter and `role` on each row            | five values                                          | four values, plus a `persona` filter                                  | req, res | Back office only.                                                                                                  |
| `GET /api/user/dashboard-facets`, `role`                                | five values                                          | four values, plus `personas`                                          | res      |                                                                                                                    |
| `GET /api/user/privacy/export`, `role`                                  | five values                                          | four values, plus `personas`                                          | res      | The export's account-type sentence reads both.                                                                     |
| `POST /api/organizations/[orgId]/invitations` body; invitation list     | `role: "EXPERT" \| "LEARNER" \| <operator>`          | `role: <operator> \| "MEMBER"`, `seat: "EXPERT" \| "LEARNER" \| null` | req, res | `seat` is required with `MEMBER`.                                                                                  |
| `PATCH /api/organizations/[orgId]/members/[memberId]` body              | `role`                                               | `role` and `seat`                                                     | req      |                                                                                                                    |
| `GET /api/organizations/[orgId]/members`, `role` filter, `counts`, rows | `role=EXPERT,LEARNER`                                | `seat=EXPERT,LEARNER`; `counts` gains `bySeat`                        | req, res |                                                                                                                    |
| `POST /api/organizations/[orgId]/members/bulk-import`                   | rows join as `LEARNER`                               | rows join as `MEMBER` with seat `LEARNER`                             | n/a      | Same people, new spelling.                                                                                         |
| `GET` and `PUT /api/organizations/[orgId]/sso`                          | `defaultRoleForAutoJoin: "LEARNER"`                  | `defaultSeatForAutoJoin: "LEARNER"`                                   | req, res | The joining role is always `MEMBER`.                                                                               |
| Novu org templates (`lib/novu/templates/org.ts`), `payload.role`        | prints "expert"                                      | prints a label from `roleLabel(role, seat)`                           | n/a      | Owner re-syncs Novu after merge.                                                                                   |
| `/form/onboarding?add=CONSULTANT`                                       | URL                                                  | `?add=EXPERT`                                                         | n/a      | A URL; listed because the mobile web view opens it.                                                                |

Unchanged on the wire: `participants[].role` and `seat.role` on appointment, booking and event JSON (`ParticipantRole`), `initiatorRole`, `uploadedByRole`, `raterRole`, the collaborator roles and Stream. Every account is a plain Stream `user` (`mapRoleToStream()` in `lib/user.ts`), so no Stream object changes. The Sentry `user.role` tag takes the new values; any saved Sentry search that filters on `CONSULTANT` or `LEARNER` is an owner step after merge.

**For the mobile backend that reads the database directly:** the `"UserRole"` type loses `CONSULTANT` and `CONSULTEE` and gains `USER` and `ORG_OPERATOR` (the latter replacing `ORG_WORKSPACE`); `"MemberRole"` loses `EXPERT` and `LEARNER` and gains `MEMBER`; `Membership` and `Invitation` gain a `seat` column; and the `User` profile-pointer columns are dropped. A reader that needs a persona joins the profile table on `userId`.

## 3. Every current check and its new check (planned)

### 3.1 Operator checks: unchanged

The class-1 checks keep their meaning because `STAFF` and `ADMIN` keep their spelling: `isPrivileged()`, `requireBackofficeSurface()` and its 93 route guards, `hasBackofficePermission()`, `resolveBackofficeCapability()`, `requireOperator()` (`lib/auth-guard.ts`), the operator session and account policy, `lib/support/money-policy.ts`, `lib/stream/recording-operator-access.ts`, the maker-checker admin counts in `lib/payments/payouts/`, and the raw SQL in `lib/compliance/databreach-deadline-alerts.ts`. Two things change around them. `isOperatorRole()`, `OPERATOR_ROLES` and `createOperator()` take a back-office name if the owner accepts decision D7. A literal `user.role !== "ADMIN"` that was written to mean "the owner of the data" keeps working, because a `USER` and an `ORG_OPERATOR` are both "not ADMIN".

### 3.2 Persona checks on the platform role

| Site (file and function or component)                                                                                                         | Today                                                                     | Planned                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `lib/auth.ts`, `customSession`                                                                                                                | `role: user.role ?? "LEARNER"`                                            | `role: user.role ?? "USER"`; adds `personas`                                                                                        |
| `lib/dashboard/landing.ts`, `resolveDashboardLanding()`                                                                                       | Home by `role === "LEARNER"` or `"CONSULTANT"` with the matching profile  | Operators first, then `ORG_OPERATOR`, then the first persona in `personasOf()`, then the highest org, then onboarding (decision D9) |
| `lib/dashboard/account-href.ts`                                                                                                               | Expert account page when `role === "CONSULTANT"`                          | When `personas` includes `EXPERT`                                                                                                   |
| `lib/dashboard/go.ts`, the deep-link resolver                                                                                                 | Learner branch on `role === "LEARNER"`                                    | On the `LEARNER` persona                                                                                                            |
| `lib/labels/personal-dashboard.ts`, `userRoleLabel()`                                                                                         | "Expert" or "Learner" from the role                                       | Labels the platform role only; persona labels come from `personas`                                                                  |
| `utils/onboarding-shared.ts`, `canSubmitVerification()`                                                                                       | Expert profile and `role === "CONSULTANT"`                                | Expert profile only (a profile is never deleted, so "a profile that outlived its role" no longer exists)                            |
| `utils/onboarding-shared.ts`, `isFullyOnboarded()`                                                                                            | Profile required for the role's value                                     | `onboardingCompleted` and at least one persona, or an operator profile for `STAFF`/`ADMIN`, or `ORG_OPERATOR`                       |
| `utils/onboarding-shared.ts`, `canAddConsultantIdentity()`                                                                                    | Onboarded `LEARNER` or `ORG_WORKSPACE` without an expert profile          | Onboarded non-operator without the `EXPERT` persona                                                                                 |
| `utils/onboarding.ts`, the onboarding zod union and payload builder                                                                           | Discriminates on `role` literals                                          | Discriminates on `path`                                                                                                             |
| `utils/onboarding-draft.ts`, `OnboardingDraft` schema                                                                                         | `role` literal union                                                      | `path` literal union; payload version bumped                                                                                        |
| `utils/onboarding-server.ts`, `runOnboardingTransaction()` and `upsertProfileByRole()`; `utils/onboarding-shared.ts`, `buildUserUpdateData()` | Writes the role; switches on it                                           | Writes no persona value; switches on `path`; creates the profile                                                                    |
| `utils/onboarding-server.ts`, `addConsultantIdentity()`                                                                                       | Refuses a non-`CONSULTANT` body; flips `LEARNER` to `CONSULTANT`          | Refuses a non-`EXPERT` path; writes no role                                                                                         |
| `utils/onboarding-server.ts`, `maybeSubmitConsultantVerification()`                                                                           | Skips unless `role === CONSULTANT`                                        | Skips unless an expert profile exists                                                                                               |
| `app/form/onboarding/OnboardingWizard.tsx` and `app/form/onboarding/components/PersonalInfoAndRoleForm.tsx`                                   | Role picker; redirect by role                                             | Path picker; redirect by the created profile id                                                                                     |
| `app/api/verification/resubmit/route.ts`                                                                                                      | 403 unless `role === CONSULTANT`, which refuses an `ORG_WORKSPACE` expert | 403 unless an expert profile exists                                                                                                 |
| `app/dashboard/support/[caseKey]/page.tsx`                                                                                                    | Return link by `role` and profile                                         | By `ORG_OPERATOR`, then persona                                                                                                     |
| `app/meetings/[id]/session-info.ts`, last-resort host fallback                                                                                | `isHost = role === "CONSULTANT"` when the call carries no host metadata   | `isHost = false`: a call without host metadata grants no host controls                                                              |
| `app/meetings/[id]/components/EndCallButton.tsx` and `MeetingRoom.tsx`                                                                        | After-call redirect by `role`                                             | By the viewer's side in this call (host to the expert home, participant to the learner home)                                        |
| `hooks/useEvents.ts`                                                                                                                          | Query by the profile that matches `role`                                  | By `personasOf()` order                                                                                                             |
| `components/dashboard/shared/ReferralsPage.tsx`                                                                                               | `isConsultant = role === "CONSULTANT"`                                    | A prop from the dashboard tree that renders it (expert or learner)                                                                  |
| `components/dashboard/shared/OperatorUsersPage.tsx` and `app/api/admin/users/route.ts`                                                        | Filter options are the five roles                                         | Four roles and a persona filter (`expertProfile: { isNot: null }`)                                                                  |
| `lib/backoffice/platform-totals.ts`                                                                                                           | Counts users by role                                                      | Counts expert and learner profiles, joined to onboarded users                                                                       |
| `lib/notifications/receivable.ts`, `ROLE_SWITCHES`, `isExpert()`, `reaches()`                                                                 | Switches by five roles; `booker` means not `ORG_WORKSPACE`                | Switches by four roles plus persona; `booker` means the `LEARNER` persona or role `USER`                                            |
| `lib/support/case-service.ts`, the viewer default                                                                                             | `viewer.role ?? "LEARNER"`                                                | `viewer.role ?? "USER"`                                                                                                             |
| `app/explore/experts/[consultantId]/components/ConsultationPricingToggle.tsx` and `SubscriptionPricingToggle.tsx`                             | Hides booking for `consultant` and `staff`                                | Hides booking for `STAFF` and `ADMIN`, and for the plan's own expert; checkout already admits an expert booking another expert      |

### 3.3 Organisation-operator checks

| Site                                                                                  | Today                                                                                                              | Planned                                                                                                       |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `app/api/organizations/route.ts`, `POST`                                              | Creator must be `ORG_WORKSPACE` or `ADMIN`, or a not-onboarded `LEARNER` with `onboarding`; writes `ORG_WORKSPACE` | Creator must be `ORG_OPERATOR` or `ADMIN`, or a not-onboarded `USER` with `onboarding`; writes `ORG_OPERATOR` |
| `lib/auth-guard.ts`, `requireOnboarded()` (heals a missing workspace profile)         | `role === "ORG_WORKSPACE"`                                                                                         | `role === "ORG_OPERATOR"`                                                                                     |
| `app/dashboard/organization/(switcher)/create/layout.tsx`, `requireUserRole()`        | `"ORG_WORKSPACE"`                                                                                                  | `"ORG_OPERATOR"`                                                                                              |
| `app/dashboard/organization/(switcher)/page.tsx`                                      | Workspace redirect for `ORG_WORKSPACE`                                                                             | For `ORG_OPERATOR`                                                                                            |
| `lib/dashboard/landing.ts`, `readWorkspaceLandingOrgId()`; `account-href.ts`; `go.ts` | `ORG_WORKSPACE`                                                                                                    | `ORG_OPERATOR`                                                                                                |
| `lib/labels/personal-dashboard.ts`, the create-organisation action                    | `ORG_WORKSPACE` without a workspace profile                                                                        | `ORG_OPERATOR` without one                                                                                    |
| `lib/notifications/receivable.ts`                                                     | `ORG_WORKSPACE` switch set                                                                                         | `ORG_OPERATOR` switch set, plus the persona sets the account holds                                            |
| `utils/onboarding-shared.ts`, `utils/onboarding.ts`, `utils/onboarding-draft.ts`      | `ORG_WORKSPACE` literal                                                                                            | The `ORGANISATION` onboarding path                                                                            |

### 3.4 Seat checks on the organisation role

| Site                                                                                                                                                                                                                                                                                                                                           | Today                                                    | Planned                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `lib/auth/org-permissions.ts`, `myProgram.read`, `myArrangement.read`, `ALL_MEMBERS`                                                                                                                                                                                                                                                           | Role sets                                                | Seat sets in `ORG_SEAT_PERMISSIONS`; `ALL_MEMBERS` gains `MEMBER`                  |
| `lib/auth/role-ranks.ts`                                                                                                                                                                                                                                                                                                                       | Seven ranks                                              | Six ranks; `MEMBER` 10                                                             |
| `lib/api/organizations/membership-transitions.ts`, `applyMembershipRoleEffects()`                                                                                                                                                                                                                                                              | Profile links from the role                              | From the seat                                                                      |
| `lib/enterprise/membership-guards.ts`, `PARTICIPANT_ROLES`, the `EXPERT` transition, `countMemberHistory()` use                                                                                                                                                                                                                                | Role values                                              | Seat values                                                                        |
| `lib/enterprise/member-removal.ts`                                                                                                                                                                                                                                                                                                             | `role === "EXPERT"` for the expert exit                  | `seat === "EXPERT"`                                                                |
| `lib/sso/jit-membership.ts` and `app/api/organizations/[orgId]/sso/route.ts`                                                                                                                                                                                                                                                                   | `joinRole` `EXPERT` or `LEARNER`; `JitDefaultRoleSchema` | Role `MEMBER` with `defaultSeatForAutoJoin`                                        |
| `app/api/organizations/[orgId]/invitations/route.ts` and `invitations/accept/route.ts`                                                                                                                                                                                                                                                         | Capability gates on the role                             | On the seat                                                                        |
| `app/api/organizations/[orgId]/members/[memberId]/route.ts`, `members/route.ts`, `bulk-import/route.ts`                                                                                                                                                                                                                                        | Role edits and filters                                   | Role and seat                                                                      |
| `app/api/organizations/[orgId]/expert-payout-routing/route.ts`; `lib/payments/payouts/earnings-service.ts`; `lib/payments/checkout/commit/payment-row.ts`                                                                                                                                                                                      | `role: "EXPERT"`                                         | `seat: "EXPERT"`                                                                   |
| `lib/api/organizations/sponsor-seat.ts`; `app/api/scheduling/request-for-approval/route.ts`; `app/api/trials/route.ts`                                                                                                                                                                                                                         | `membership.role !== "LEARNER"`                          | `membership.seat !== "LEARNER"`                                                    |
| `app/api/scheduling/availability-with-allocation/[consultantId]/route.ts`; `app/api/user/consultants/route.ts`; `lib/data/explore-experts.ts`; `lib/data/explore-organisations.ts`; `app/explore/enterprise/organisations/[orgSlug]/org-reader.ts`; `lib/reviews.ts`; `lib/referrals/attribution.ts`; `app/api/organizations/[orgId]/route.ts` | `role: "EXPERT"` in a membership filter                  | `seat: "EXPERT"`                                                                   |
| `lib/labels/org-labels.ts`, `MemberRoleSchema`, `SelfServiceMemberRoleSchema`, `HostInvitableMemberRoleSchema`, `JitDefaultRoleSchema`, the invitable-roles builder                                                                                                                                                                            | Lists with `EXPERT`, `LEARNER`                           | `z.nativeEnum(OrgRole)` plus a seat schema; the builder offers seats by capability |
| `app/dashboard/organization/[orgId]/page.tsx`, `home/HomePageClient.tsx`, `members/MembersPageClient.tsx`, `members/AddPeopleDialog.tsx`, `programs/page.tsx`, `catalog/page.tsx`; `app/dashboard/org-workspace/[orgWorkspaceId]/home/HomePageClient.tsx`                                                                                      | Role branches                                            | Seat branches for member views; role branches for operator views                   |

### 3.5 Writers

Every writer in section 1.2 changes in the build pull request: sign-up writes `USER`; onboarding writes a profile and no persona value; organisation create writes `ORG_OPERATOR`; `createOperator()` is unchanged; and every membership writer writes a role and a seat together, through the one effects helper, so the planned CHECK constraint cannot be violated by a forgotten field.

### 3.6 Axes this design does not touch

`ParticipantRole` (`CONSULTANT`, `LEARNER` and the collaborator values), `RescheduleInitiatorRole`, `DocumentUploadRole`, `AppointmentFeedbackRole`, `RatingCause` and `EarningRole` record what a person did in one booking, upload, rating or earning. They are facts about an event, not about an account, and they keep their values here; word 4 of the vocabulary rename renames their `CONSULTANT` value.

## 4. Migration at the cutover baseline (planned)

### 4.1 Where the split sits

The split removes enum values and drops columns, so it is a shape change and belongs in step 2 of the cutover ([the freeze plan](../prisma/02-schema-freeze-and-migration-cutover.md), "Land the shape changes"): the last guarded `db push` before `0_baseline` is generated. Postgres has no `ALTER TYPE ... DROP VALUE`, so Prisma recreates each enum type and casts the column; that is free on the baseline path and expensive after launch.

The posture is the repository's pre-launch rule: no backfill, no dual read and no compatibility shim. Every row is seed data, the seed writes the new shape from its first run, and the cutover already reseeds for the UUIDv7 retype. The split rides that same reseed. A row that still holds a removed value makes the enum cast fail and stops the push, which is the intended fail-closed behaviour.

### 4.2 Build order

1. **Word 4 of the vocabulary rename finishes first, minus one value.** Its pull request 4 renames `CONSULTANT` in five enums. It should skip `PlatformRole`, because the split deletes that value; otherwise the mobile app sees `CONSULTANT`, then `EXPERT`, then `USER` in two releases (decision D10).
2. **Pull request A: readers move to personas (no schema change).** Every class-2 site in section 3.2 reads `personasOf()` from the profile pointers that exist today. This removes every reader of the persona values without touching the schema. It changes behaviour only for accounts whose role and profile pointers disagree (an expert who also learns, or a `CONSULTANT` without an expert profile); the three rows the mirror does not reach are fixed by pull request B (decision D8).
3. **Pull request B: the schema split.** The enums, the seat, the dropped mirrors, the CHECK constraint, the session shape, the writers, the class-3 and class-4 sites, the seed and the docs, in one compiler-atomic change. Removing an enum value fails every literal that names it, so this pull request may pass 150 files; its body states the count and the reason, the same exception the renames used.
4. **The owner's step-2 push.** The owner takes the manual `pg_dump`, adds the exact destructive statements from `npm run db:preflight -- --print` to `destructiveStatementsAllowed` in `prisma/sql/known-drift.json` with an expiry, clears the old seed data, runs the push and the sidecars, reseeds with the new seed (the same reseed the UUIDv7 retype needs), and empties the list again. The order matters: the new seed writes `USER` and `MEMBER`, which the old enum types do not have, and the push cannot cast rows that still hold a removed value.

### 4.3 The database statements the push will carry

For review in pull request B, not to run by hand:

- `"UserRole"` recreated with `USER`, `ORG_OPERATOR`, `STAFF`, `ADMIN`, and `users.role` cast to it with default `'USER'`.
- `"MemberRole"` recreated with `OWNER`, `MAINTAINER`, `BILLING_ADMIN`, `MANAGER`, `SUPPORT`, `MEMBER`; `Membership.role`, `Invitation.role` cast.
- A new `"Persona"` type; `Membership.seat`, `Invitation.seat`, `OrganizationSSOSettings.defaultSeatForAutoJoin` added; `defaultRoleForAutoJoin` dropped.
- `OnboardingDraft.role` dropped and `path` added.
- The five `User` mirror columns and their unique indexes dropped (decision D8).
- In `prisma/sql/check-constraints.sql`: the seat and profile-link constraint and the `MEMBER` needs a seat constraint, each written as a `DROP CONSTRAINT IF EXISTS` followed by `ADD CONSTRAINT`, like the rest of the file.

The enum type names keep their database spelling until the baseline drops the `@@map`, as the vocabulary rename decided.

### 4.4 The seed

`prisma/seedFiles/1a-create-users.ts` writes `USER`, `ORG_OPERATOR`, `STAFF` and `ADMIN` and creates profiles for the personas; `14a-create-organizations.ts` writes role and seat together (Charlotte Anderson becomes `OWNER` with seat `EXPERT`); `prisma/seedFiles/validation/impossible-cases.ts` gains the impossible shapes (a `MEMBER` without a seat, seat `EXPERT` with a learner link, an operator with a persona). The seeded cast in `docs/onboarding/02-identity-and-org-permutations.md` and the permutation table in `docs/authorization/01-authorization-matrices.md` are rewritten from the new seed.

### 4.5 Owner steps after the merge of pull request B

The step-2 push and reseed; a Novu sync for the organisation templates that print the role; any Sentry saved search or alert that filters `user.role` on a removed value; and the mobile repository's schema refresh, from the ledger rows in section 2.8.

## 5. Test plan (planned)

Each behaviour gets one pin, through the real reader output where a function serves several callers.

| What                                                                                | Test                                                                                                                                                                                                                                   | Kind          |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| No reader compares `user.role` with a persona word                                  | A source-text pin beside `__tests__/enterprise/org-route-matrix-pin.test.ts` that walks `app`, `lib`, `components`, `hooks`, `utils` and fails on `role === "CONSULTANT"`, `"LEARNER"` or `"EXPERT"` against a user or membership role | Unit          |
| `personasOf()`                                                                      | The four combinations, fed the shape `customSession`'s select returns                                                                                                                                                                  | Unit          |
| Session shape                                                                       | `customSession` output for Charlotte (operator plus expert seat), Priya (learner seat), an admin and a fresh sign-up; asserts `role`, `personas`, `organizationMemberships[].seat`, and one database statement                         | Unit          |
| The org matrix                                                                      | `__tests__/enterprise/org-role-matrix.test.ts` rewritten for six roles and the seat grants                                                                                                                                             | Unit          |
| Landing                                                                             | `__tests__/dashboard/landing-and-go.test.ts` as a table over role, personas and memberships                                                                                                                                            | Unit          |
| Membership transitions                                                              | Seat capability gates, the remove-and-reinvite rule, grant ceilings (`__tests__/enterprise/member-anti-lockout.test.ts`, `wave1-cas-guards.test.ts`)                                                                                   | Unit          |
| Controls send what the routes parse                                                 | Contract tests: the invite dialog, the member edit, the SSO settings and the onboarding path picker, each body parsed by its route's zod schema; `{ role: "MEMBER" }` without a seat is refused                                        | Unit          |
| SSO join                                                                            | `__tests__/sso/jit-membership.test.ts`: role `MEMBER`, seat from the settings                                                                                                                                                          | Unit          |
| Sign-up writes `USER`                                                               | Through `auth.api` against the disposable database (`scripts/dev/db-tier-local.sh`)                                                                                                                                                    | Database tier |
| The CHECK constraints refuse a half-linked membership and a `MEMBER` without a seat | Inserts against the disposable database                                                                                                                                                                                                | Database tier |
| Money readers find experts by seat                                                  | The earnings and payout-routing database tests with an `OWNER` plus seat `EXPERT` row                                                                                                                                                  | Database tier |

A preview pass after the reseed proves what jest cannot: sign in as Charlotte Anderson, Priya Anderson, Daniel Anderson, an account holding both personas, a `STAFF` and an `ADMIN` seed account, and check the landing page, the org sidebar, "My program", "My arrangement", an invitation with a seat, and an SSO join.

## 6. Industry practice

The split follows the role-based access control model NIST formalised and ANSI adopted as INCITS 359: users are assigned roles, roles carry permissions, and a role is scoped to the thing it governs ([NIST CSRC, Role Based Access Control](https://csrc.nist.gov/projects/role-based-access-control)). The same model names static separation of duty, which is the rule behind decision D5: an account that approves money should not also be the account that earns it.

**India first.** Razorpay's Dashboard separates platform identity from the merchant team and gives the team a set of predefined roles that are not a single line: an Owner, an Admin who cannot manage the team, a Finance role that reads and reconciles but cannot refund, an Operations role, and a Support role ([Razorpay Docs, Manage Team](https://razorpay.com/docs/payments/dashboard/account-settings/manage-team)). That is the same shape as our finance track, and the reason the organisation matrix stays a matrix. Razorpay also ties one role to one email address, so a person who needs two roles uses two addresses, which is how decision D5 treats operators. Freshdesk, from Freshworks, keeps the agent type (support agent or field technician, full time or occasional) apart from the agent's roles (Account Administrator, Administrator, Supervisor, Agent) and apart from the ticket scope ([Freshdesk, Add support agents](https://support.freshdesk.com/support/solutions/articles/37591-add-support-agents); [Freshdesk, Manage agent roles](https://support.freshdesk.com/support/solutions/articles/96909-manage-agent-roles)): the type is what the seat is here, and the role is the management ladder.

**GitHub.** An organisation has predefined roles (Owner, Member, Moderator, Billing manager, Security manager and more), the default non-administrative role is Member, and repository access is a separate, scoped axis ([GitHub Docs, Roles in an organization](https://docs.github.com/en/organizations/managing-peoples-access-to-your-organization-with-roles/roles-in-an-organization)). A billing manager manages payment settings without repository access and does not use a paid licence ([GitHub Docs, Adding a billing manager](https://docs.github.com/en/organizations/managing-peoples-access-to-your-organization-with-roles/adding-a-billing-manager-to-your-organization)): management authority and the seat are separate facts.

**Slack.** Workspace Primary Owner, Owners, Admins and Members are the administrative ladder; Admins manage members but cannot see billing ([Slack, Types of roles](https://slack.com/help/articles/360018112273-Types-of-roles-in-Slack)). Guests are a separate account type with their own billing rule, and billing counts active members by type ([Slack, Fair Billing Policy](https://slack.com/help/articles/218915077-Slacks-Fair-Billing-Policy)).

**Linear.** Workspace Owner, Admin, Member and Guest are workspace roles, team owner is a role scoped to one team, and billing counts unsuspended users ([Linear Docs, Members and roles](https://linear.app/docs/members-roles); [Linear Docs, Billing and plans](https://linear.app/docs/billing-and-plans)).

**Better Auth.** The admin plugin writes `defaultRole` (default `user`) on every created user and needs every admin role to be a key in its `roles` map ([Better Auth, Admin plugin](https://better-auth.com/docs/plugins/admin)); this is why decision D1 keeps a default value. Its organization plugin models the per-organisation role on the member row, separate from the user's platform role ([Better Auth, Organization plugin](https://better-auth.com/docs/plugins/organization)); this repository keeps its own `Membership` and matrix and does not install that plugin.

The common pattern across all of them: one platform-level role that only the vendor's own staff hold, a per-tenant management role on the membership, and a per-tenant seat or account type that says what the person uses the product for. None of them encodes "what the person uses the product for" in the platform role, which is what `CONSULTANT` and `LEARNER` do today.

## 7. Open decisions for the owner

Each decision has a recommendation, the alternatives and a worked example.

**D1. How an ordinary account is represented in `PlatformRole`.** Recommendation: a `USER` value and `@default(USER)`. Alternative: a nullable `role` where null means "ordinary". Better Auth's admin plugin writes `defaultRole` on every create and falls back to the string `"user"`, which is not an enum value and breaks sign-up, so a null column means removing the plugin or patching its hook. Example: a sign-up by a new learner writes `role = USER` and no profile; the onboarding learner path then creates her `LearnerProfile`, and the session reports `role: "USER", personas: ["LEARNER"]`.

**D2. The name of the membership field.** Recommendation: `Membership.persona` of type `Persona`, so the organisation-level and the account-level concept share one word. Alternatives: `seat`, the working name in the direction; or `side`. "Seat" already means a booking place (`seat.role` on appointment JSON, `lib/booking/participants.ts`) and a licensed program place (`LICENSED_SEAT`, `PER_SEAT`, `programs.seat.period`), so a mobile reader would meet `seat.role` and `organizationMemberships[].seat` with different meanings. Example: under `seat`, Priya's session carries `organizationMemberships[0].seat = "LEARNER"` beside an appointment whose `seat.role = "LEARNER"`; under `persona`, the two read differently.

**D3. Whether the organisation ladder authorises.** Recommendation: the ladder orders, lands and caps grants; the matrix keeps authorising, with the sparse seat map added. Alternative: authorise by rank (`rank >= MANAGER`). The ladder cannot express the finance track: `BILLING_ADMIN` (70) outranks `MANAGER` (60) yet must not read the operations feed, and `MAINTAINER` (80) outranks `BILLING_ADMIN` yet holds no money write. Example: a `MAINTAINER` at Wipro asks to approve a payout batch; a rank rule would allow it, the matrix (`payouts.approve` is `OWNER` and `BILLING_ADMIN`) refuses it, as today.

**D4. Which roles may hold a seat.** Recommendation: every rung may hold at most one seat, `MEMBER` must hold one, and the capability gates apply to the seat. Alternative: only `MEMBER` holds a seat, as today's one-role model. A second question needs a ruling with it: an operator with seat `LEARNER` who holds `programs.assign` could assign a sponsored program seat to themselves; the recommendation is to refuse self-assignment, which is a new access rule. Example: Daniel Anderson owns LearnPro Academy and teaches there; his row becomes `OWNER` with seat `EXPERT`. Under the alternative he would need a second account.

**D5. Who may hold personas.** Recommendation: any non-operator account may hold both personas, and an expert may book another expert (checkout already allows it; the two pricing toggles hide it); `STAFF` and `ADMIN` hold none. Alternatives: let operators hold personas as today (one `STAFF` seed account holds a learner profile); or forbid experts from booking. Example: a support agent who is also a learner could open, in the back office, the refund case on their own booking; with no persona on operator accounts the conflict cannot arise, and the agent books from a personal account.

**D6. Whether `ORG_OPERATOR` is stored or derived.** Recommendation: stored, as directed, because it is the one platform-level right (creating a tenant) that must exist before any organisation does. Alternative: derive it from an `OrgWorkspaceProfile` row, which would make `PlatformRole` only `USER`, `STAFF` and `ADMIN`. Example: a not-yet-onboarded account that sends `onboarding` to `POST /api/organizations` becomes `ORG_OPERATOR` in the same transaction as its first organisation; the next organisation it creates passes the stored check without a join.

**D7. The word "operator".** Recommendation: keep `ORG_OPERATOR` and rename the platform-staff helpers in pull request B (`isOperatorRole()` to `isBackofficeRole()`, `OPERATOR_ROLES` to `BACKOFFICE_ROLES`, `createOperator()` to `createBackofficeUser()`). Alternative: keep both meanings and rely on the prefix. Example: with both meanings alive, `isOperatorRole("ORG_OPERATOR")` returns false; a later reader who "fixes" it to true would send every organisation owner through the back-office session allowlist, refusing their Google sign-in.

**D8. The `User` profile-pointer mirrors.** Recommendation: drop all five in pull request B, read the profile ids through the back-relations in the one `customSession` statement, and keep the session keys. Alternative: keep the mirrors and add a reconciliation. The mirror is what drifted (three profile rows are unreachable today), the freeze plan already lists "single-direction foreign keys" as a pre-launch change, and a JavaScript reconciler for a database-local fact is banned by AGENTS.md section 1.3. Example: Andrew Anderson's expert profile exists and his session says he has none; without the mirror his session reads the profile row and reports `personas: ["EXPERT"]`.

**D9. Where an account with both personas lands.** Recommendation: fixed order, expert home first, the order `resolvePersonalDashboardHref()` already uses, with the switcher for the other. Alternatives: a stored `User.preferredPersona`; or the last persona used, kept in a cookie. Example: a learner who becomes an expert lands on the expert home from then on, which is what the `LEARNER` to `CONSULTANT` flip in `addConsultantIdentity()` does today.

**D10. Delivery.** Recommendation: word 4's last pull request skips `PlatformRole`; pull request A moves readers to personas now; pull request B carries the schema in the step-2 window. Alternative: one pull request for all of it, larger and later. Example: under the recommendation the mobile app sees `user.role` change once, from `"CONSULTANT"` to `"USER"` plus `personas`; renaming the value in word 4 first would make it change twice.

## Deprecated & Superseded Approaches

### What the split replaces, and the leftovers to delete

- **Personas as platform-role values.** `CONSULTANT` and `LEARNER` in `PlatformRole` force a person who teaches and learns to pick one value, and the code then reads the role in some places and the profile in others. They are replaced by personas derived from profile rows. After pull request B, no code should compare `user.role` with a persona word; the leftovers to delete are the `LEARNER` to `CONSULTANT` flip in `addConsultantIdentity()`, the role conjunct in `canSubmitVerification()`, the role branches in `resolveDashboardLanding()`, `account-href.ts` and `go.ts`, and the `?add=CONSULTANT` URL.
- **`ORG_WORKSPACE` as a product shape.** It was described as "manages organisations, books nothing", yet four of the five accounts that own organisations do not hold it. It is replaced by `ORG_OPERATOR`, which grants only the right to create organisations and the workspace home. Every `ORG_WORKSPACE` literal and the `booker` rule in `lib/notifications/receivable.ts` that excludes it go.
- **Seat values in `OrgRole`.** `EXPERT` and `LEARNER` as roles meant a member could not both manage and deliver, and `applyMembershipRoleEffects()` had to clear profile links for every operator role. They are replaced by the ladder plus a seat. `PARTICIPANT_ROLES`, `JitDefaultRoleSchema`, `defaultRoleForAutoJoin` and the hand-kept `MemberRoleSchema` and `ViewerRoleSchema` lists are deleted in the same pull request.
- **The `User` profile-pointer mirrors**, if decision D8 is accepted. Every `user.consultantProfileId`-style read becomes a read of the profile through its back-relation or of the session key, and the five Better Auth `additionalFields` entries are removed.

### Alternatives considered and rejected

- **A role array per user or per membership.** Better Auth allows comma-separated roles, so a user could be `CONSULTANT,LEARNER`. Every check would become a set test, a platform role would no longer be one value with one meaning, and the two-factor and session-path rules that key on "is this an operator" would have to reason about mixed sets. Personas and seats carry the composition instead, each on its own axis.
- **Keeping personas in `PlatformRole` with a secondary list of extra personas.** It keeps the old primary value as the landing hint and adds a column for the rest. It is a second source of truth for the same fact the profile rows already record, and the counts in section 1.4 show the existing two sources disagreeing.
- **A nullable platform role.** Section 7, D1: Better Auth's admin plugin writes a default role on every create.
- **Better Auth's organization plugin.** It models exactly this axis, but installing it would add a second membership table beside `Membership`, which every money, booking and SSO reader joins, and its permission checks would bypass the matrix and `OpsActionLog`, the same reason the admin plugin's HTTP surface is disabled.
- **Authorising organisation surfaces by rank.** Section 7, D3: the finance track does not fit a line.
- **Several seats on one membership, or one membership per seat.** Either would let one person be a sponsored learner and a paid expert in the same organisation, which is the self-dealing shape `ROLE_TRANSITION_BLOCKED` exists to prevent, and it would make `ProgramAssignment` attribution ambiguous.
- **Per-organisation custom roles**, as GitHub Enterprise Cloud and Razorpay offer. No organisation has asked for one, and AGENTS.md section 1.2 forbids building for a flow nobody uses; the matrix can gain a role later without changing the axes.
- **Deriving `ORG_OPERATOR` from the workspace profile.** Section 7, D6.
- **Naming the new platform value `ORG_ADMIN` or `ORG_OWNER`.** `ORG_ADMIN` reads as a kind of `ADMIN`, the platform's most powerful value, in every log line and grep; `ORG_OWNER` collides with `OrgRole.OWNER`, which is a fact about one organisation and is held by accounts that are not organisation operators. The organisation enum was renamed once already (`ADMIN` to `MAINTAINER`, `CONSULTANT` to `EXPERT`) to keep the two namespaces disjoint, and the new value keeps that rule.
- **Deriving the seat from which profile link is set, with no seat column.** The pair of nullable links can encode the same three states, but every reader would test two columns to answer one question, the index on `(organizationId, role, status)` could not serve a seat filter, and a write that sets both links would be a silent fourth state. One `seat` column with a CHECK constraint against the links makes the fourth state impossible.
- **An "active persona" switch stored on the session.** Some marketplaces let a user toggle between buyer and seller mode and remember the mode server-side. Here every persona has its own dashboard tree keyed by the profile id in the URL, so the URL already says which persona the user is acting as; a stored mode would be a third source for the same fact.
- **Keeping the mirror pointers with a reconciler.** Section 7, D8, and AGENTS.md section 1.3.
- **A staged expand-and-contract with dual reads.** Pre-launch, with seed data only, a dual-read window is the kind of shim AGENTS.md section 1.2 forbids; the split lands once, in the step-2 window, with the reseed.
