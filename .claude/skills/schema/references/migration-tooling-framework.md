# Migration tooling: a portable framework

This is the generic recipe for shipping versioned SQL migrations safely from a
pull request to a live database. It assumes PostgreSQL, an ORM that writes plain
SQL migration folders (Prisma Migrate here), GitHub Actions, and a host that
builds the application from a branch. Nothing in it depends on a particular host
or database provider. This repository's wiring (Netlify, Supabase, the file
paths) is in `ci-migrations.md`; the decision record behind it is
`docs/decisions/2026-12-08-migration-cutover-tooling.md`.

The framework has four parts:

| Part                   | When it runs                         | What it stops                                                                                   |
| ---------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------- |
| The history gate       | CI, on every pull request and push   | A migration that is not atomic, is destructive outside a contract, or disagrees with the schema |
| The build check        | The host's build, before the build   | Code going live ahead of the schema it needs                                                    |
| The migration workflow | By hand, per database, with approval | Contract migrations applied by accident, and migrations applied without a rebuild               |
| Expand and contract    | How every change is written          | Any instant at which running code and the live schema disagree                                  |

## 1. Expand and contract, and what `_contract` means

Code and schema are deployed separately, so for a while the old release and the
new release both run against the same database. Every schema change must
therefore work with both. Changes fall into two kinds:

- An **expand** migration only adds. It creates a table, adds a nullable column
  or a column with a default, adds an index, relaxes a rule (`DROP NOT NULL`).
  Code that does not know about the addition keeps working. Expand migrations
  are safe to apply as soon as they merge, **before** the code that uses them.
- A **contract** migration removes or narrows. It drops a table, column,
  default, constraint or index, renames anything, changes a column's type, or
  adds `NOT NULL`. Code that still uses the old shape breaks. A contract is safe
  only **after** every running copy of the code has stopped using what it
  removes: every host, every queued job, every instance that could still be
  serving the previous release.

So contracts run separately and later. A contract migration's folder name ends
in `_contract`, for example `20270115090000_drop_customer_full_name_contract`.
The suffix is the contract between the author and the tooling:

- **The history gate** refuses every destructive statement in a folder without
  the suffix. An ordinary folder is therefore provably expand-only.
- **The migration workflow** applies expand folders on any run, but applies
  pending `_contract` folders only when the person running it types every one of
  their names. The migration tool applies everything pending in one go, so
  naming one contract while another is pending would apply both; the workflow
  refuses that.
- **The build check** treats a pending contract like any other pending
  migration: production waits for it. That is why a contract never ships in the
  same pull request as the code change that makes it safe (step 3 below).

### Worked example: renaming a column in three deploys

Rename `customer.full_name` to `customer.display_name` while the site stays up.

**Deploy 1, expand.** A pull request with an ordinary migration folder,
`20270110090000_add_customer_display_name`:

```sql
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "customer" ADD COLUMN "display_name" text;
COMMIT;
```

The same pull request changes the code to write **both** columns on every
insert and update, and still read `full_name`. After it merges, the migration
workflow applies the folder, then the build goes live. A batched backfill job
(not the migration; one big `UPDATE` holds locks and bloats the log) copies
`full_name` into `display_name` for existing rows, in chunks, restartably.

**Deploy 2, switch reads.** The code reads `display_name` and keeps writing
both. Rolling back to deploy 1 still works, because both columns stay current.
If `full_name` is required with no default, this deploy also relaxes it with an
ordinary migration, `ALTER TABLE "customer" ALTER COLUMN "full_name" DROP NOT NULL;`,
and the schema marks the field optional. The gate allows `DROP NOT NULL` as an
expand step, and deploy 3 depends on it: once the code stops writing
`full_name`, a required column would reject every insert, and Prisma disables
`create` on a model whose required field without a default is `@ignore`d.

**Deploy 3, contract**, in two pull requests:

1. **Stop using the old column.** The code stops writing `full_name` (already
   nullable since deploy 2), and the ORM stops knowing about it (with Prisma, mark the field `@ignore`; the
   client stops selecting it and `migrate diff` proposes no drop). No migration.
   Deploy it everywhere and wait until nothing older is running: drained
   queues, no stale instances, the hot standby rebuilt.
2. **Drop it.** A pull request removes the field from the schema and adds
   `20270120090000_drop_customer_full_name_contract`:

   ```sql
   BEGIN;
   SET LOCAL lock_timeout = '3s';
   ALTER TABLE "customer" DROP COLUMN "full_name";
   ALTER TABLE "customer" ALTER COLUMN "display_name" SET NOT NULL;
   COMMIT;
   ```

   After it merges, the build check holds production until the contract is
   applied. The owner runs the migration workflow and types the folder name,
   approves it, and the workflow applies the drop and fires the rebuild. This
   is safe because the code that is live already ignores the column.

`SET NOT NULL` sits in the contract because, before deploy 2, older code could
still insert a row without the new column.

## 2. The history gate (CI)

One script reads every migration file and fails the job on any of these:

**Shape (atomicity).** Every file is one transaction:

```sql
BEGIN;
SET LOCAL lock_timeout = '3s';
-- statements
COMMIT;
```

Some migration tools commit each statement on its own (Prisma 7.10 does), so a
file that fails halfway leaves half its changes behind unless it is wrapped.
`SET LOCAL` only takes effect inside a transaction, and a plain `SET` leaks into
later files in the same run, so the gate refuses a session-level `SET`,
`RESET` or `set_config(…, false)`. The lock timeout makes a statement that would
queue behind a long transaction fail fast instead of blocking the site. The one
exception is `CREATE INDEX CONCURRENTLY`, which cannot run in a transaction:
such a file holds only that statement, unwrapped. If it fails it can leave an
`INVALID` index (a unique one still rejects conflicting writes), which must be
dropped before the retry.

**Destructive DDL outside a `_contract` folder.**

| Class                             | Examples                                                                                                  |
| --------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `DROP`                            | a table, column, type, default, constraint, index, trigger, view, function, policy                        |
| `RENAME`                          | a column, table, constraint, index, type, or enum value                                                   |
| Type change                       | `ALTER COLUMN … TYPE`; narrowing cannot be told from the text                                             |
| `SET NOT NULL`                    | on a column or a domain                                                                                   |
| Required column without a default | `ADD COLUMN … NOT NULL` with no `DEFAULT` or `GENERATED`                                                  |
| `TRUNCATE`                        | removes rows                                                                                              |
| Dynamic SQL in a `DO` block       | `EXECUTE` hides the statement from the gate                                                               |
| Unbounded row change              | a `DELETE` or `UPDATE` with no `WHERE` of its own, in a CTE or a `DO` block too; any `MERGE` with either  |
| Public grant                      | `GRANT … TO` a role the public API uses, or to `PUBLIC`                                                   |
| Disabled guard                    | `DISABLE TRIGGER`, `DISABLE ROW LEVEL SECURITY`, `ENABLE REPLICA TRIGGER`, `SET session_replication_role` |

Three readings keep the gate usable:

- `DROP NOT NULL` is an expand step: it relaxes a rule.
- A file that drops an object and creates the same name again is replacing it
  (the idempotent shape of a constraint or trigger migration). Only real DDL
  counts as the re-creation, never a comment or a string.
- Function bodies are not classified, because they run only when called; a
  `DO` block runs at once, so its body is. Only its executable words count:
  string literals (including `E''` escapes and nested dollar strings) and
  comments are blanked first, so `RAISE EXCEPTION '… drop the invalid index …'`
  is not a `DROP`, while a real `ALTER TABLE … DROP COLUMN` beside it still is.

**Reviewed exceptions.** A JSON list of `{ migration, statement, reason }`,
validated by a schema, lets a provably safe destructive statement through (a
widening type change such as `varchar(40)` to `text`). An entry that matches no
statement fails the gate, so the list never goes stale.

**Trigger functions pin `search_path`.** A `CREATE FUNCTION … RETURNS trigger`
must say `SET search_path = …`, so it never resolves a name through the
caller's path.

**History against the base.** A new folder sorts after the base branch's newest
one, and no folder the base already has is edited or deleted. The migration
tool's own status command misses both. On a pull request the base is the target
branch; on a push it is the previous tip; a base that is not a commit fails the
gate, and so does a CI run that gives no base.

**Lock risk.** A linter that knows the database's locks (Squawk, for Postgres)
reads the migration files a pull request adds and refuses a statement that scans
or rewrites a table under a lock. The baseline is exempt, because it builds an
empty database. The linter's rules about compatibility (`DROP`, `RENAME`) are
turned off: the gate owns them, and only the gate knows the `_contract` suffix.

**History against the schema.** The ORM diffs "the database the history
builds" against "the schema file" on a throwaway shadow database (always a
local container, because the diff wipes it). Give it a fixed name of its own
and refuse any other, and refuse a run whose primary URL has that name:
comparing hosts is not enough, because one server has several loopback names.
Anything but the objects the schema
language cannot express means a migration is missing.

**What it cannot see.** A tightened `CHECK` predicate or a tightened guard
function body is a re-creation under the same name. Review reads those.

## 3. The build check and the preview policy

Before the host builds, a read-only status command (`prisma migrate status`)
asks the target database whether any migration is pending or failed. Its exit
code means "pending", "failed" and "unreachable" alike, so the check reads the
printed output, pinned by tests to the tool's version.

What happens next depends on which kind of build it is:

| Build                            | Pending or failed migration | Why                                                                                                                                                                                                                                   |
| -------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Production                       | Refuse                      | Real users would hit code that reads a column the database lacks.                                                                                                                                                                     |
| The integration branch (`dev`)   | Refuse                      | It is the shared environment the team tests on; it must match its database.                                                                                                                                                           |
| A pull request preview           | Warn loudly, then build     | A pull request's own migration is applied only after it merges, so refusing would block every migration PR from ever being previewed. Expand migrations are additive, so only the pages that read the new schema fail on the preview. |
| Unknown or missing build context | Refuse                      | Fail closed.                                                                                                                                                                                                                          |

Run the check unconditionally in the build command, and make it refuse a
checkout without the tool's lock file, so a missing history can never switch it
off.

## 4. The migration workflow

The rule: a merge that changes the migration history starts the migration
run, and the run waits for one human approval per database before it touches
anything; a destructive (contract) step is started by hand and named. So the
workflow has two triggers, a push to a deploy branch that changes the
migrations folder, and a hand start (`workflow_dispatch`) whose one input names
the pending contract folders. It has two jobs:

1. **Preflight, with no environment.** Refuse unless the migration history
   exists; pick the target from the branch it runs on (`prod` is production,
   `dev` is development); refuse any other branch. On a push, end the run when
   a contract folder was added since the last commit a run migrated (the head
   of the last run whose migrate job succeeded), with a notice naming it and
   the input for the hand start: an automatic run has no input, so the gate
   would refuse it after an approval that achieves nothing. Reading from the
   last migrated commit, not from the previous push, also catches a contract
   whose own run did not apply it. On a push, also end the run when the range
   holds no migration change, so the workflow needs no path filter. Because
   this job has no
   environment, a refused or ended run creates and touches nothing.
2. **Migrate, in the picked environment.** Then, in order:
   1. Check the database URL belongs to this environment: an environment secret
      falls back to a repository secret of the same name, so a missing one
      would silently reach another database. Parse the URL and compare the
      project it names with an identifier set as an environment variable (the
      provider's project id); a text search also matches a password.
   2. Install with install scripts disabled, so no dependency code runs with the
      database secret in the environment.
   3. Run the gate: only a pending-only history proceeds, and pending contracts
      only when every one is named.
   4. Apply the migrations.
   5. Run the status command again; it must be clean.
   6. Assert the hand-written database objects exist.
   7. Fire the host's build hook for this branch, so the build that the build
      check refused starts again.
   8. On failure, notify a person. Never retry on its own: re-running a
      half-applied migration can make it worse.

Settings: `contents: read`, one concurrency group per database with
`cancel-in-progress: false`, and a timeout. A run waiting for approval holds the
group, and only the newest run queued behind it is kept; that is safe because
each run applies everything pending at its own commit, which includes the
cancelled runs' folders.

## 5. Approvals: environments, or hand starts only

**Recommended: one environment per database.** Each environment has:

- the owner, or a small group, as **required reviewers**;
- a **deployment-branch rule** allowing only its branch;
- its own database URL and build-hook secrets, under the same names, plus the
  identifier variable used by step 2.1.

Every run waits for approval and leaves an audit record (who approved which run,
against which database). A run from any other branch gets no secrets. On
GitHub Free, Pro and Team, required reviewers exist only on public
repositories; a private repository needs GitHub Enterprise.

**Alternative: hand starts only, no environments.** Drop the push trigger
first: without a required reviewer it would apply every merge unattended. Keep
the secrets at the
repository level (one pair per database, for example `PROD_DATABASE_URL` and
`DEV_DATABASE_URL`, picked by branch in the preflight job) and drop the
`environment:` line.

- **When to choose it.** A solo founder, who would only be approving their own
  runs; or a private repository on GitHub Free, where required reviewers are not
  available.
- **The trade-off.** There is no approval step: anyone with write access can
  dispatch, and the only record is the run log. The typed `_contract` names are
  then the only deliberate act before a destructive change. Move to
  environments as soon as a second person can merge or the repository allows
  them.

## 6. Ordering, end to end

```mermaid
sequenceDiagram
  participant PR as Pull request
  participant CI as CI
  participant B as Branch (dev or prod)
  participant H as Host build
  participant W as Migration workflow
  participant DB as Database
  PR->>CI: history gate
  PR->>B: merge
  B->>H: build starts
  H->>DB: status (read-only)
  DB-->>H: pending
  H-->>H: build refused
  B->>W: push starts the run (owner approves)
  W->>DB: gate, deploy, status, object check
  W->>H: build hook
  H->>DB: status: up to date
  H-->>H: build and publish
```

## 7. Adopting it in another repository

1. Copy the gate, the status check and the workflow; keep their tests, and
   re-pin the status strings to your migration tool's version.
2. Point the gate at your migrations folder and schema file, and give CI a
   throwaway Postgres for the shadow diff.
3. Guard the build command on the lock file, and map your host's build-context
   variable to the preview policy in section 3.
4. Create the environments (or choose the hand-starts-only alternative) and their
   secrets: the database URL, the build hook, and the identifier variable.
5. Write the first migration as the baseline of the existing schema, wrapped
   like every other file. If the database also carries hand-applied SQL the
   schema file cannot express (CHECKs, triggers, views, grants), convert it as
   section 8 describes.
6. Re-run a rehearsal on a throwaway database on every migration-tool upgrade:
   deploy from empty, a pending-only status, a failed migration and its
   recovery, an unreachable database.

## 8. Converting hand-applied SQL into the first migrations

A schema managed by `db push` usually has a folder of SQL applied by hand beside
it. Every statement in that folder must land in exactly one migration, or a
database built from the history comes up without it. Do the inventory early and
keep it true in CI, so cutover day is a render rather than an audit.

1. **Place by statement, not by file or by chunk.** Split each file the way the
   gate does: on a `;` outside quotes and dollar-quoted bodies. A chunk boundary
   in the old applier can hide two statements that belong to different domains.
2. **Name each statement's owner.** Use the table for an `ALTER TABLE`, an index
   or trigger `ON` a table, and an `UPDATE`; the view's own name; the function's
   name; the extension's name; the schema for a schema-wide grant. A `DROP` of an
   index belongs to the table its re-create builds, so the drop and the create
   land in the same migration and the gate reads them as a replacement.
3. **Group owners into a few domain migrations** after the baseline: grants
   first, then extensions, then functions other SQL calls, then one migration
   per domain, then views. Name them so they sort after the baseline and before
   any timestamp (`0_baseline_01_…`): in byte order `2027…` sorts before
   `2_…`.
4. **Fold additive rollout files into the baseline** when the schema file
   already declares their objects, and keep statements that need owner rights or
   must precede traffic (a database time zone) as owner steps, not migrations.
5. **Render and gate the result in CI.** Wrap each rendered file, drop comments
   outside function bodies, and run the history gate over it with no exceptions.
   On the CI database, run each file inside a transaction and roll it back, to
   prove the SQL executes.
6. **Fail CI on anything unplaced.** A new file, or a statement whose owner no
   migration claims, fails the test that checks the plan, so a sidecar added
   before the cutover arrives with its place in the history.

## Deprecated & Superseded Approaches

- **One migration concatenating every hand-applied file.** One failure blocks
  every guard, and hundreds of unrelated statements land in a single review.
  Replaced by the domain migrations in section 8.
- **One object per migration for the converted set.** It is the right rule for
  changes after the cutover, but for objects that already exist and are
  reviewed it only adds deploy round trips.
- **Placing by the old applier's chunks.** A chunk can hold two statements from
  different domains, which splits a drop from its re-create. Section 8 places
  by statement.
- **A hand start for every run.** Starting each run by hand after every merge
  added a step that a push trigger and the required reviewer make redundant;
  the hand start remains for contract folders and reruns.
- **Classifying a `DO` body as raw text.** Words inside a `RAISE` message or a
  comment were read as DDL, so an index-validity check that told the operator to
  "drop the invalid index" failed the gate. The gate now blanks literals and
  comments first (section 2).
