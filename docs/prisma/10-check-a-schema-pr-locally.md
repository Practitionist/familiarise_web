# Check a schema pull request's UI locally

This is a how-to for the owner. A pull request that adds a folder under `prisma/migrations` is checked on a database built from that pull request's own migrations before it merges, never on the dev project, which does not have the migration until after the merge. The rule and its reasons are in [the decision record](../decisions/2026-12-12-schema-pr-is-one-unit-checked-on-its-own-database.md). Until the Supabase Pro upgrade at go-live, the database is Postgres 17 on this Mac. At Pro it becomes a Supabase preview branch ([design](11-preview-branches-design.md)).

CI's Build job already builds a throwaway database from the same migrations ([record](../decisions/2026-12-12-ci-build-on-a-throwaway-database.md)); this check adds a person looking at the screen.

What this proves: the migrations apply to an empty database, every object they declare is present (`scripts/ci/check-db-sidecars.ts` runs for you), and the screens render and work on the seed data. What it does not prove: behaviour on live data, the Supabase transaction pooler, Supabase roles, or any money flow, because `.env` keeps its vendor keys. Do not run a payment or payout against this database.

## Steps

1. **Start Postgres 17.** With Homebrew: `brew services start postgresql@17`. Check it answers: `/opt/homebrew/opt/postgresql@17/bin/psql -h localhost -d postgres -c 'select 1'`. The commands below use `postgresql://$(whoami)@localhost:5432/postgres`, which is Homebrew's default superuser with no password; change the user, password and port to match your install.

2. **Check out the pull request in its own worktree**, with the shared `node_modules` (root `AGENTS.md`, section 3), and merge `dev` in first, so the pull request's migration folder sorts after `dev`'s newest and the check runs against what will merge:

   ```sh
   cd ~/Desktop/familiarise_web
   git fetch origin
   git worktree add --detach ~/Desktop/fw-check-<number> origin/dev
   cd ~/Desktop/fw-check-<number>
   ln -s ~/Desktop/familiarise_web/node_modules node_modules
   gh pr checkout <number> --detach
   git merge origin/dev
   ```

3. **Generate the Prisma client for the pull request's schema.** `npx prisma generate` in a worktree rewrites the client the main checkout shares, so run it under the heavy lock and regenerate from the main checkout when you finish (step 8):

   ```sh
   /usr/bin/lockf -t 1800 /tmp/fw-heavy.lock node_modules/.bin/prisma generate
   ```

4. **Build the database.** From the worktree:

   ```sh
   export DIRECT_URL="postgresql://$(whoami)@localhost:5432/postgres"
   npm run db:schema-pr-local
   ```

   The script creates a new database named after the branch (`fw_pr_<branch>`; pass a name after `--` to choose one), sets its time zone to UTC, runs `prisma migrate deploy` and `scripts/ci/check-db-sidecars.ts`, then prints the commands for the next steps. It refuses any server that is not `localhost`, `127.0.0.1` or `::1`, which is the guard `npm run db:migrate:dev` uses, and it refuses a database name that already exists. It never seeds and never starts the app.

5. **Seed it.** Run the lines the script printed. They look like this, with your database name:

   ```sh
   export DIRECT_URL='postgresql://<you>@localhost:5432/fw_pr_<branch>'
   export DATABASE_URL="$DIRECT_URL"
   SEED_TARGET_CONFIRM=localhost npm run db:seed:small
   ```

   The seed refuses to run unless `SEED_TARGET_CONFIRM` names the host in `DATABASE_URL`, so a wrong `DATABASE_URL` stops here. The shell value of `DATABASE_URL` wins over `.env`; check it before you run: `echo "$DATABASE_URL"` must end in the new database name.

6. **Run the app and look.** In the same shell, `npm run dev`, then open the screens the pull request changes. Write what you saw, one line per screen, as a comment on the pull request.

7. **Merge, or send it back.** Nothing was applied to a shared database, so a rejected pull request needs no undo. The merge starts `db-migrate.yml` on `dev`, and the run applies the folder once the owner approves it. A merge that adds a `_contract` folder is the exception: that run ends at preflight with a notice and asks for no approval, and the owner starts DB Migrate by hand on `dev` with every pending `_contract` folder named in the `migration` input.

8. **Clean up.**

   ```sh
   dropdb -h localhost fw_pr_<branch>
   unset DIRECT_URL DATABASE_URL SEED_TARGET_CONFIRM
   cd ~/Desktop/familiarise_web && /usr/bin/lockf -t 1800 /tmp/fw-heavy.lock node_modules/.bin/prisma generate
   git worktree remove ~/Desktop/fw-check-<number>
   ```

## If it fails

- **"DIRECT_URL is not a database on localhost ... refusing"**: `DIRECT_URL` still names a Supabase project, from `.env` or an earlier shell. Export the local URL of step 4 and run again.
- **"database ... already exists"**: you built this branch before. Drop it (`dropdb`) or pass another name.
- **`migrate deploy` fails halfway**: drop the database and fix the migration; do not re-run `migrate deploy` against it hoping it passes (`.claude/skills/schema/references/runbook-cutover.md`, "When a migration fails").
- **`check-db-sidecars` fails on the time zone**: the role you connect as sets its own zone (`ALTER ROLE ... SET timezone`); reset it with `ALTER ROLE <role> RESET timezone`.

## Deprecated & Superseded Approaches

- **Merge the pull request, run `db-migrate.yml`, then look at the preview.** The only way to see a schema pull request's screen before this check existed. It put the migration on the dev project before anyone had seen the UI, and Prisma Migrate cannot undo it.
- **`prisma db push` from the pull request's checkout.** Banned since the cutover; it also writes to whichever database `.env` names.
