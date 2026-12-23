# ADR: The cutover baseline drops every rename map, so the database uses the Prisma names

- **Status**: Accepted. The owner decided on 2026-12-11 to keep the stored text of `VideoResolution` and drop every other map, including the snake_case table maps.
- **Date**: 2026-12-11
- **Author**: Platform engineering
- **Related**: `docs/decisions/2026-12-08-domain-vocabulary-rename.md`; `docs/decisions/2026-12-07-money-fields-paise-suffix.md`; `docs/decisions/2026-12-09-baseline-accepted-structural.md`; `docs/api/wire-change-ledger.md` section 6.17; tracker #3265

## Context

Before the cutover the renames moved Prisma names and left the database alone: a model kept its table through `@@map`, a field kept its column through `@map`, and an enum value kept its stored text. That let every rename ship with no DDL against the shared database. The cost was two vocabularies, one in TypeScript and one in raw SQL, the sidecars and the Postgres console.

The database is rebuilt empty at the cutover and `migrate deploy` creates it from the schema, so nothing needs the old names to survive. A map left in the schema would also teach the next author that a name may differ from its column.

## Decisions

### Every table, enum type, column and renamed enum value takes its Prisma name

The schema loses 133 maps:

| Kind                       | Removed | Examples                                                                         |
| -------------------------- | ------- | -------------------------------------------------------------------------------- |
| Tables, renames B, C and D | 19      | `ConsultantProfile` becomes `ExpertProfile`, `Subscription` becomes `Mentorship` |
| Tables, legacy spellings   | 26      | `users` becomes `User`, `accounts` becomes `Account`                             |
| Enum types                 | 7       | `UserRole` becomes `PlatformRole`, `RequestStatus` becomes `AppointmentStatus`   |
| Columns                    | 69      | `consultantProfileId` becomes `expertProfileId`, `price` becomes `pricePaise`    |
| Enum values                | 12      | `CONSULTEE` becomes `LEARNER`, `SUBSCRIPTION` becomes `MENTORSHIP`               |

Every index, unique and foreign-key name that Prisma derives follows, 357 quoted identifiers in all. A constraint a sidecar names itself (`consultant_payout_amounts_nonnegative`, `FailedEmail_active_outbox_idx`) keeps its name, because renaming it would change no behaviour.

### Fourteen enum values keep a `@map`

`VideoResolution` stores `480p`, `720p` and `1080p`, and `MeetingEndReason` stores eleven lowercase labels such as `call_ended`. These are stored text that a raw read returns, pinned by `__tests__/db/baseline-accepted-enums.db.test.ts`, and not renames. The invariant is `__tests__/schema/baseline-no-maps.vt.test.ts`: no `@@map`, and a `@map` only on an enum value whose text is not an upper-case name.

### Every statement that names an old database name follows

The compiler cannot see a name inside SQL. The raw SQL in `lib/`, `app/`, `scripts/` and `jobs/`, the nine sidecars, and the DB-tier fixtures were rewritten, and three names the rules could not see were fixed by hand:

- `scripts/appointments/expire-stale-requests.ts` built the column name `"subscriptionId"` in JavaScript for `Prisma.raw`, and the approved-unallocated expiry arm would have stopped expiring. It now builds `"mentorshipId"`.
- The same file passed `Prisma.sql\`p.amount\``with no table to resolve it against. It now passes`p."amountPaise"`.
- `lib/payments/checkout/handlers/subscription.ts` matched the unique violation by the column name Postgres reports, `renewedFromSubscriptionId`. It now matches `renewedFromMentorshipId`, so a double renewal still answers 409 and not 500.

### Left as they are

The stored and wire keys that are not database names: the audit `targetKind` values (`ConsultantPayout`, `Subscription`), the `SystemEvent.context` JSON keys, Redis keys, Novu workflow ids and job names. A stored value that spells an old word is read by code that looks rows up by it, and changing it is a data change, not a rename.

### What the mobile backend does

`familiarise_mobile` reads this database through its own generated client. It regenerates `backend/prisma/schema.prisma` from the web schema in the same window, or adds inverse maps for the Prisma names it keeps, re-copies `check-constraints.sql`, and moves every literal it compares (`'CONSULTEE'`, `'CONSULTANT'`, `'SUBSCRIPTION'`) to the new value. The old-to-new pairs are in `docs/api/wire-change-ledger.md`.

## Consequences

- A table, column or enum type in raw SQL is its Prisma name. `prisma/AGENTS.md` rules 7 and 8 say so.
- The `demand` analytics view renames its output column to `expertProfileId`. `CREATE OR REPLACE VIEW` cannot rename a column on a database that holds the old view, so this works on a from-empty build, which is the cutover. A saved console query against `demand."consultantProfileId"` breaks.
- The merge order matters: this change merges last into `feat/cutover-baseline`, after UUIDv7, because it rewrites SQL that those changes also touch, and only with the owner's go-ahead.
- A Prisma upgrade before the cutover can change how Prisma truncates a derived name over 63 characters; the nine such names here were derived by Prisma itself.

## Deprecated & Superseded Approaches

- **Keeping the maps and renaming at the migration.** Rejected: the migration would then carry 300 renames of derived names written by hand, and the schema would say one thing while the first database said another.
- **Dropping only the rename maps and keeping `users` and `accounts`.** Rejected: "there is no snake_case" means the database names equal the Prisma names, and the SQL rewrite costs the same.
- **Dropping the stored-text maps too.** Rejected: the stored value would become `P480` and `CALL_ENDED`, which changes accepted decisions and the text a raw read returns.
- **A `@map` per renamed field, until a later cleanup.** Superseded: `prisma/AGENTS.md` rules 7 and 8 told authors to keep the old column until the cutover; they now say there is no map.
