---
type: explanation
audience: engineer
status: live
last-reviewed: 2026-12-12
---

# Giving a schema pull request its own database: the options and what each costs

A deploy preview reads the `familiarise-dev` Supabase project. A pull request that adds a migration folder cannot show its screen there, because the folder is applied to that project only after the merge. This page records the research into the ways to give such a pull request a database of its own, and what each would cost. It is the reasoning behind the owner's rule of 12 December 2026 that a schema pull request is checked on a database built from its own migrations; the rule's decision record is added by the open pull request "docs(schema): a schema PR is one unit and its UI is checked on a database built from its own migrations".

Every vendor figure below was read from the vendor's own page on 12 December 2026 and names the page. Prices and limits change, so re-read the page before spending money on the strength of a number here. Where a page did not say what a claim needed, the claim is marked "not stated" and is not used.

## 1. The options

| Option                                                  | What a preview reads                                      | Extra cost                                              | Verdict for this repository                                                                                                       |
| ------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| The shared dev project (today's default for previews)   | `familiarise-dev`, which lacks the pull request's columns | None                                                    | Fails for the one case that matters: a schema pull request. Fine for every pull request without a migration.                      |
| A throwaway or local Postgres 17 built from the history | A database on the engineer's machine or in CI             | None                                                    | In use: CI's `build` job, and the owner's local check. It shows a screen to a person only on the owner's machine.                 |
| Supabase preview branches                               | A branch of the dev project, built per pull request       | About $0.01344 per branch-hour, on Pro only             | The planned answer at the Pro upgrade; see section 2, and the design with exact API calls in the same open pull request.          |
| Neon branch per preview                                 | A copy-on-write branch of a Neon project                  | Per CU-hour of compute, plus branches past the first 10 | Not a fit: the database and its Storage stay on Supabase, and a second Postgres vendor would add a platform without removing one. |
| A schema per pull request inside one database           | `pr_<n>` schema in `familiarise-dev`                      | None                                                    | Not workable without code changes; see section 4.                                                                                 |

## 2. Supabase branching

What the vendor's pages say, on 12 December 2026:

- **Plan.** The pricing page lists branching as not included on the Free plan and, on Pro and above, as "$0.01344 per branch, per hour". The branching guide itself does not name a plan.
- **Cost.** "A branch running on the default Micro Compute size starts at $0.01344 per hour." There is no fixed fee. Usage by preview branches counts toward the plan's quota, "Compute Credits don't apply to Branching Compute", and "Branches are not covered by the Spend Cap" (branching usage page). So the Spend Cap cannot stop a runaway branch bill.
- **Deletion.** "Preview branches are ephemeral and best suited for focused testing. They are automatically deleted when a PR is merged or closed." Persistent branches "aren't automatically deleted" (branching guide). That sentence belongs to the GitHub integration; a branch made some other way, such as through the Management API, is not shown to behave the same, so a design must delete its own branches.
- **Start state.** A branch is "data-less by default" and is seeded once, when it is created, from `supabase/seed.sql` (or the dashboard's "include data" option).
- **Where migrations come from.** With the GitHub integration, the repository must have a committed `supabase/` directory, created by `supabase init`, with migrations in `supabase/migrations`, config in `supabase/config.toml` and the seed in `supabase/seed.sql`; "Branching applies only committed migration files." This repository keeps its history in `prisma/migrations`, tracked by Prisma's `_prisma_migrations` table, and has no `supabase/migrations`. A Supabase-native branch would therefore not build this schema by itself. The workaround in the design is to create the branch through the Management API and run `prisma migrate deploy` on it.
- **Pausing.** The troubleshooting guide says "If someone paused the branch, it doesn't accept connections" and gives "Restore branch" or `supabase branches unpause <branch-name>`. A Supabase knowledge-base article says persistent branches "run on dedicated compute instances that do not support pausing". **No page read says a preview branch pauses by itself after an idle period**, and none gives an idle period, so this page does not claim one. The design therefore treats every open branch as billing continuously.
- **Hosting integrations.** The Vercel integration "points each Vercel preview deployment at its Supabase preview branch". The page names no other host and says only that branching "works with hosting providers that support preview deployments". Netlify is the host here, so pointing a deploy preview at its branch is a custom step: the design writes branch-scoped environment values through Netlify's API. A value set from the build's shell never reaches the functions at runtime; only values set through the Netlify UI, CLI or API carry the Functions scope (Netlify, "Environment variables overview").

### The cost table

All rows are one branch on the default Micro compute at $0.01344 per hour, which the pricing and branching usage pages give. The arithmetic is hours times that rate, rounded to the cent.

| Pattern                                                   | Hours | Cost per month or per branch |
| --------------------------------------------------------- | ----: | ---------------------------: |
| One branch for a working day                              |     8 |                        $0.11 |
| One branch for a day                                      |    24 |                        $0.32 |
| One branch for the 7-day cap the design uses              |   168 |                        $2.26 |
| One branch that never stops, in a 30-day month            |   720 |                        $9.68 |
| One branch that never stops, in an average 730-hour month |   730 |                        $9.81 |
| Five branches that never stop, 730 hours                  |   730 |                       $49.06 |

Worked example. Suppose three schema pull requests are open and each stays open for four days, which is 96 hours. Three branches cost 3 × 96 × $0.01344 = $3.87. The owner reads each branch's screen on a Monday and merges on Tuesday. Under the design, which is **planned and not built**, the close workflow deletes the branch when the pull request closes, so the bill stops with the pull request; nothing here may be assumed to delete an API-created branch automatically (section 5). If one of those pull requests is forgotten for a whole month, that single branch costs $9.81, and the Spend Cap will not stop it. That is why the design deletes a branch when its pull request closes, sweeps any branch older than 7 days, and lists open branches in the daily digest.

## 3. Neon

- A Neon branch is "a copy-on-write clone of your data", and writes are stored as deltas, so the parent is unaffected (Neon, "Branching").
- Neon documents a GitHub Actions workflow that creates a branch for each pull request and deletes it when the pull request closes, and a Vercel integration that, when "automated preview branching" is on, creates a branch for each Git branch that gets a preview deployment (Neon, "Branching with GitHub Actions" and "Vercel integration").
- A branch can carry an expiry: "Create branches with TTL by setting an expiration date."
- Pricing, from the pricing page: the Launch plan lists 10 branches per project, then $1.50 per branch-month prorated hourly (the page's own approximation is about $0.002 per branch-hour), and compute at $0.106 per CU-hour. Compute suspends after 5 minutes of inactivity, which Launch can disable. The Free plan lists 10 branches and 100 CU-hours per project. The table's branch price is per month; the hourly figure is the page's approximation, not a stated rate.

Neon is cheaper per idle branch because compute scales to zero. It is still not a fit, because a Neon branch is a copy of a Neon project, and this application's database is a Supabase project whose Storage buckets and dashboard the operators already use.

## 4. A schema per pull request

The idea is one Postgres database, `familiarise-dev`, with a `pr_123` schema per pull request holding that pull request's tables. It costs nothing, and it does not work here without code changes, for three reasons that can be read in the repository.

1. **Every function pins `search_path` to `public, pg_temp`.** Every function in the history ends `SET search_path = public, pg_temp`, and `scripts/ci/check-migrations.ts` enforces it. The guard triggers (`ledger_txn_balanced`, `payment_legs_sum_to_amount` and the rest) and `uuidv7()` would read the `public` tables, not the pull request's schema, so they would guard the wrong rows.
2. **The application ignores the connection setting that selects a schema.** `lib/prisma.ts` builds `new PrismaPg(pool, { disposeExternalPool: true })` with no `schema` option, and `utcPoolConfig` in `lib/db/utc-session.ts` keeps only an allowlist of URL fields, so a `?schema=pr_123` in the URL is dropped. Prisma's driver-adapter documentation does name a `schema` option on the adapter, so the change is possible, but it is a code change in the database client.
3. **The object check and the migrations assume `public`.** `scripts/ci/check-db-sidecars.ts` reads the catalog of `public`, and `0_baseline_01_data_api_lockdown` revokes in `public`. A second schema would escape both.

It would also put every open pull request's tables beside the live dev data, which is the sharing the rule exists to end.

## 5. What this page could not verify

- Whether a preview branch pauses by itself when idle (no page read says so).
- What schema a branch created through the Management API, with no Git link, starts with. The design assumes empty and settles it with one branch by hand on the first day of Pro.
- Whether Supabase deletes an API-created branch when its pull request closes.
- Whether the Pro requirement is stated in the branching guide: it is not; the pricing page is the source.

## Related

- `docs/deployment/db-split-plan.md`: the two-project decision this page's options sit beside.
- `docs/start-here/12-how-the-database-is-built-and-changed.md`: how a migration reaches each database.
- `docs/deployment/database-environment-facts.md`: the Supabase, Netlify and GitHub facts that apply to every option.
- `.claude/skills/billing-guardrails/references/supabase.md`: what the owner must confirm before any paid Supabase line is switched on.

## Deprecated & Superseded Approaches

- **"Branching: not recommended here."** `.claude/skills/schema/references/supabase.md` and "Two projects, not branching" in `db-split-plan.md` were written when the repository had no versioned migrations, so no database could be built per pull request. They stay right for persistent branches and for any branch of the production project, which would put a pull request's code next to production's data. They are superseded for preview branches only.
- **A branch of the production project.** Never: a preview's code would run beside real data.
- **Applying a pull request's migration to `familiarise-dev` so its preview works.** A shared database cannot carry every open pull request's migration, and a migration that never merges stays applied.
