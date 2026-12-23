# ADR: The Membership model becomes OrgMembership, so "membership" is free for a paid plan

- **Status**: Accepted. The owner decided on 2026-12-12.
- **Date**: 2026-12-12
- **Author**: Platform engineering
- **Related**: `docs/decisions/2026-12-08-domain-vocabulary-rename.md`; `docs/decisions/2026-12-11-baseline-drops-maps.md`; `docs/api/wire-change-ledger.md` section 6.20; `.claude/skills/schema/references/ci-migrations.md`

## Context

The `Membership` model is the row that joins a user to an organisation: a role, a status and, for a member, a persona with its one profile link. The product will later sell a paid consumer plan, the kind of thing Swiggy One or Zomato Gold is, and people will call that plan a "membership". Two different things must not share the one word in the schema, in the code or in the support vocabulary.

The cutover is done. `dev` and production are built from `prisma/migrations` by `db-migrate.yml`, both hold only test or reference data and no real users, so a plain rename is safe and no expand-and-contract is needed.

## Decisions

### The model, the table and everything that names it

`model Membership` is `model OrgMembership`. A model has no `@@map`, so the table is renamed the same way, and so is every object Prisma derives from it: the primary key, the five foreign keys and the eight indexes. A future plan model can then be called `Membership` without a name clash in the catalog, because index and constraint names are schema-wide.

| Where                                                                        | Old                                                                                                                                                                              | New                                                                                                                 |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Relation fields on `User`, `Organization`, `ExpertProfile`, `LearnerProfile` | `memberships`                                                                                                                                                                    | `orgMemberships`                                                                                                    |
| Relation field on `ProgramAssignment`                                        | `membership`                                                                                                                                                                     | `orgMembership`                                                                                                     |
| Relation field on `RateCard`                                                 | `membershipOverrides`                                                                                                                                                            | `orgMembershipOverrides`                                                                                            |
| Relation names (Prisma only, no database effect)                             | `LearnerMembership`, `ExpertMembership`, `MembershipRateCardOverride`                                                                                                            | `LearnerOrgMembership`, `ExpertOrgMembership`, `OrgMembershipRateCardOverride`                                      |
| Columns that hold an organisation membership id                              | `ProgramAssignment.membershipId`, `UsageLedgerEntry.membershipId`, `OrgAuditLog.actorMembershipId`, `OrgAuditLog.targetMembershipId`, `OrgDataExportJob.requestedByMembershipId` | `orgMembershipId`, `orgMembershipId`, `actorOrgMembershipId`, `targetOrgMembershipId`, `requestedByOrgMembershipId` |
| Sidecar CHECK constraints                                                    | `membership_persona_matches_profile`, `membership_member_has_persona`                                                                                                            | `org_membership_persona_matches_profile`, `org_membership_member_has_persona`                                       |

`OrgRole` and `Persona` keep their names, and `NotificationCategory.ORG_MEMBERSHIP` and the `orgMembershipAlerts` preference already said "org". No enum was named after the model.

### One contract migration

The change is the folder `20261212020000_rename_membership_to_org_membership_contract`. Its name ends in `_contract` because the history gate (`scripts/ci/check-migrations.ts`) refuses `RENAME` anywhere else. It is wrapped in `BEGIN; SET LOCAL lock_timeout = '3s'; … COMMIT;`, renames the table, the columns and each derived object, and sets row-level security on the renamed table again, which a rename keeps and the test in `__tests__/schema/row-level-security.vt.test.ts` expects to see written. Applied to a throwaway Postgres 17 after the whole history, the gate's diff against `prisma/schema.prisma` is empty and `scripts/ci/check-db-sidecars.ts` passes.

The migration reaches `dev` and production only through `db-migrate.yml`, dispatched with `20261212020000_rename_membership_to_org_membership_contract` as the `migration` input, because the workflow applies a `_contract` folder only when its name is typed.

### Names that follow the model, and names that do not

A name that is the Prisma model, a relation field, a column or a derived database object is renamed, together with every reader of it. A wire key that is the column's name moves with the column and with its callers (section 6.20 of the wire ledger lists each). A key that a handler builds by hand to describe the concept, such as the `membership` object in `GET /api/organizations/[orgId]`, is not a column and is not renamed here.

These are left for a later sweep, because they are user-facing words, URLs, stored keys or helper names and not the model: the visible labels "Membership" and "Membership ended", the route `/api/user/org-memberships` and the `/members` pages, the `membership` keys that handlers build by hand, the `entityRef` strings `membership:<id>` and the `membership` cursor key that the wind-down job stores, the keys of the people data export file, the error codes `MEMBERSHIP_SUSPENDED` and `ORG_MEMBERSHIP_REQUIRED`, helper and file names such as `membership-guards.ts`, `getMembershipCached` and `MembershipGuardError`, and `organizationMemberships` in the session.

## Strings the compiler cannot see

A Prisma `where` or `include` is not checked key by key when its type is a union, so a typo there compiles. These were searched for by hand and changed: the nested `orgMemberships` filters in `app/api/admin/users`, in the group roster route and in `managedAsNamedExpertWhere`; the `_count` selects and the zod schema that parses them; the supersede route's helper, which reads an included row through a loose record type; and the mock keys, mocked delegate names and source-text assertions in the tests. The sidecar `program_assignment_no_active_overlap` names the column in its `EXCLUDE` list, and the rename moves it with the column.

## Deprecated & Superseded Approaches

- **Renaming in two steps (add `OrgMembership`, copy, drop `Membership`)**: not needed. The databases hold only test or reference data, so the rename is one migration.
- **Keeping `membershipId` on `ProgramAssignment` and renaming only the model**: rejected. The word would stay in the column, in the indexes and in every query, and the next author would not know which membership it meant.
- **A `@@map("Membership")` on the new model**: rejected by the rule that a model has no map (`prisma/AGENTS.md`, item 8). It would also keep the old table name in the catalog.
