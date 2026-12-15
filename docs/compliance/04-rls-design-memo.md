# Row-level security

> **Last reviewed:** 2026-12-11

**Status: built, and live from the migration cutover.** The migration history
turns on row-level security (RLS) for every table, with no policy. The database in
use before the cutover does not have it.

## 1. What it does

Postgres row-level security decides, table by table, which rows a database role may
see. A table with RLS on and no policy shows a role no rows at all, unless the role
owns the table or is marked to bypass RLS.

Three roles matter here:

| Role                       | Who uses it                                                               | With RLS on and no policy                                        |
| -------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `postgres`                 | The application, through `DATABASE_URL`, and every migration              | Reads and writes as before: it owns every table and bypasses RLS |
| `service_role`             | Server code that calls Supabase with the secret key (file storage only)   | Reads and writes as before: it bypasses RLS                      |
| `anon` and `authenticated` | Anyone holding the publishable key, through Supabase's Data API over HTTP | Read nothing and write nothing                                   |

## 2. Why it is there

It is the second of two locks on the Data API. The publishable key is public by
design, and it opens an HTTP interface to every table in `public` that `anon` is
allowed to read.

1. **The grants.** `0_baseline_01_data_api_lockdown` revokes every right `anon` and
   `authenticated` hold on `public`, and the default rights on future tables. A
   request is refused with "permission denied".
2. **Row-level security.** If a grant comes back, by a click in the dashboard or a
   migration that names the wrong role, RLS still returns no rows.

**Worked example.** Someone runs `GRANT SELECT ON "Payment" TO anon` while
debugging. Without RLS, every payment is readable on the internet from that moment.
With RLS, a request for `/rest/v1/Payment` answers an empty list.

It does not protect against a leaked database password or secret key: both belong
to roles that bypass RLS. Authorization between users stays in the application
(`requireApiAuth`, `requireOrgAccess` and `lib/auth/org-permissions.ts`).

## 3. How it is built and enforced

| Rule                                                        | Enforcer                                                                                 |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Every table in `public` has RLS on                          | `prisma/migrations/0_baseline_13_row_level_security`, generated from the schema          |
| A new table cannot ship without it                          | `__tests__/schema/row-level-security.test.ts`, on every pull request                     |
| RLS is not forced on the owner, and no policy opens a table | `rowSecurityCheck` in `scripts/db/rehearsal-9-checks.ts`, run by the database tier in CI |
| A role holding a grant still reads no row                   | `__tests__/db/rehearsal-9-checks.db.test.ts`                                             |

- **Join tables and Prisma's own table count.** A many-to-many relation makes a
  table such as `_TopicToClassPlan`, and Prisma records applied migrations in
  `_prisma_migrations`. Both sit in `public`, so both have RLS on.
- **The `demand` view opens no way round it.** A view normally reads with its
  owner's rights, and the owner bypasses RLS. `demand` is created with
  `security_invoker = true`, so it reads with its caller's rights.
- **RLS is never forced.** `FORCE ROW LEVEL SECURITY` would apply it to the owner as
  well, and the application would read nothing.

**To add a table after the cutover**, put
`ALTER TABLE "<name>" ENABLE ROW LEVEL SECURITY;` in the migration that creates it.

## 4. When a policy would be needed

Only when a browser reads a table directly, through Supabase Realtime or the Data
API. Nothing does today. That change would need policies, and a token Supabase
accepts: sessions come from Better Auth, so Supabase's `auth.jwt()` would not know
the user. It is a design of its own, and not a line in a migration.

## Deprecated & Superseded Approaches

- **Leaving RLS off until a SOC 2 audit** (the June 2026 memo). It said that RLS
  without policies would lock the application out. That holds for a role that is
  neither the owner nor marked to bypass RLS, and the application connects as
  neither.
- **A policy per table for `service_role` and `authenticated`.** `service_role`
  bypasses RLS and needs no policy, and no client signs in as `authenticated`.
