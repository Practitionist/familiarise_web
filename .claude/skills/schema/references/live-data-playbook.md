# The live-data playbook

This is the answer to one question: what would each schema change we have made, or plan to make, look like if the database held real customers' data? It sits beside `change-catalog.md` (what a statement costs) and `expand-contract.md` (the multi-deploy shapes). Those two say how to change a live schema in general. This file takes each concrete change from this repository's pre-launch train and puts two answers next to each other: **Here**, where every row is seed data and the database can be rebuilt, and **With live data**, where it cannot.

The file is written to be lifted into another company. Sections 1 to 17 name this repository's changes as worked examples, but every "With live data" paragraph assumes only PostgreSQL 12 or later, Prisma, and a host that can run a script. Section 18 is the only part that is specific to this repository: it says which shortcuts were taken because the data is mock, so that nobody copies one of them onto production by accident.

**The maps.** The "Here." paragraphs that name `@map` or `@@map` describe `dev` before the cutover baseline. The baseline removes every map except the 14 stored-text enum values (`docs/decisions/2026-12-11-baseline-drops-maps.md`), so the table, column and enum type names in a statement are the Prisma names.

**The marker.** A section that opens with "**Not yet rehearsed: post-launch.**" describes a live-data procedure that has been run only as SQL on a throwaway PostgreSQL, never against a restore of production-sized data and never as a rollout through the application. It has had no owner rehearsal. Re-review it and rehearse it before the first live-data change after launch. The follow-up is #3333 (Rehearse the post-launch live-data procedures). Sections without the marker (entries 4, 9.1, 11, 12, 14 and 16) describe a recipe this repository has already run or applied: relation and constraint renames that need no data change, the `uuidv7()` sidecar, `NOT VALID` constraints and concurrent indexes in the sidecars, sidecar function replacement, and cache key versions.

Examples use the seeded cast. Hannah Anderson is an expert and Charlotte Brown is a learner (`prisma/seedFiles/1a-create-users.ts` draws both names). The pairing, the price and the times are illustrative, because the seed creates none of them. Times are India Standard Time (IST, UTC+5:30) unless a zone is named. Amounts are in rupees and paise.

Every SQL statement in this file that is marked "tested" was run on 8 December 2026 against a throwaway PostgreSQL 17.11 cluster on a laptop (never against the shared project), with a UTC session. Lock modes were read from `pg_locks` inside the transaction. Rewrite behaviour was read from `pg_class.relfilenode` before and after. Anything not marked tested is taken from the PostgreSQL manual, cited in Sources.

## 1. What changes when the data is real

Mock data allows four shortcuts: drop and recreate, run the migration against an empty table, accept an outage, and skip the backfill. None of them is available once a customer's payment, booking or payout row exists. Before any entry below, six things have to be true.

| Precondition                                    | Why                                                                                                                                                                                                                      | What enforces it here                                                                                                                                                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A backup that has been restored once            | A contract step, a failed swap or a bad backfill has no way back otherwise. A backup nobody has restored is a hope.                                                                                                      | Owner-run `pg_dump` and a scratch restore (`runbook-cutover.md`, step 2). The plan limits are in `supabase.md`: the Free plan takes no automatic backups.                                                                               |
| `lock_timeout` on every statement that locks    | PostgreSQL grants locks in first-in, first-out order, so one `ACCESS EXCLUSIVE` request that waits behind a long transaction stalls every later query on the table, reads included.                                      | `BEGIN; SET LOCAL lock_timeout = '3s';` at the top of each file. The migration DDL gate that checks this is **(planned)**, part of the cutover tooling. Today `scripts/db/apply-sidecars.ts` wraps each sidecar statement the same way. |
| Both code versions work against every state     | A rolling deploy, a queued job and a webhook retry all run yesterday's code against today's schema (`SKILL.md`, doctrine).                                                                                               | Review, and the `_contract` folder rule **(planned)**.                                                                                                                                                                                  |
| The session is UTC                              | `@prisma/adapter-pg` carries no offset, so a non-UTC session shifts every instant. Entry 8 shows a 5.5 hour shift measured in a test.                                                                                    | `prisma/sql/database-settings.sql`, `lib/db/utc-session.ts`, and the check in `scripts/ci/check-db-sidecars.ts`.                                                                                                                        |
| DDL and backfills use a session-mode connection | The transaction pooler has no session-level `SET` and no session advisory locks.                                                                                                                                         | `DIRECT_URL` is the session pooler (`this-repo.md`, `supabase.md`). A backfill is a script a person or CI runs, never a serverless function, because functions here time out in tens of seconds.                                        |
| A way to stop writers for a few minutes         | A few steps cannot be made safe for old and new code together: the id swap (entry 9), an enum type rename (entry 5) and a unit change that is not mirrored. Those need a window in which the application refuses writes. | The maintenance phases below.                                                                                                                                                                                                           |

### The window lever

The platform's maintenance state is a row in Postgres, mirrored to Redis for the edge. Every enforcing layer reads it within 15 seconds (`MAINTENANCE_CACHE_MS` in `lib/maintenance-keys.ts`). DEGRADED denies the selected booking and money writes with 503 and holds the financial cron jobs. OFFLINE denies every non-exempt API with 503 and holds every guarded cron job (`docs/maintenance/02-degraded-vs-offline.md`). The checklist to follow before publishing either is `docs/maintenance/05-pre-maintenance-checklist.md`.

Admission is not cancellation. A request admitted a second before the phase changed finishes under the old rules. So a window starts later than the moment the operator publishes it. If Hannah's operator publishes OFFLINE at 02:00:00 IST, DDL starts after 02:00:15 plus the longest request that can be in flight, not at 02:00:01. The window ends when the operator publishes OFF and the same 15 seconds have passed. The money gate and the System Jobs pre-check read the window uncached, so they stop at once.

> **Not yet rehearsed: post-launch.** Re-review and rehearse before the first live-data change after launch (#3333).

OFFLINE is not a writer drain, and a check that nothing is writing is not a fence. The edge exempts some routes (`EXEMPT_PREFIXES` in `lib/maintenance-edge.ts`: `/api/webhooks/`, `/api/stream/webhooks`, `/api/health`, `/api/auth/` and the maintenance control), and `docs/maintenance/04-webhook-behavior.md` says inbound webhooks are strictly exempt from DEGRADED and OFFLINE. So a Razorpay payment webhook can still write a payment while the phase is OFFLINE. A `pg_stat_activity` check that lists no active writer proves nothing about the next connection: in the test it showed 0 active app sessions, and a fresh connection inserted a row straight afterwards. A step that must have no writer (the id swap in entry 9, and the final backfill of entry 6, because a sign-up writes `User.role` through the exempt `/api/auth/`) needs a fence that stays up from before the last pass until the new build is serving.

**What the codebase supports, and what it does not.** No fence exists for the exempt write routes. There is no maintenance flag that makes a webhook return `503` with `Retry-After`: `WRITE_BLOCKED_IN_DEGRADED` and the OFFLINE gate cover only non-exempt routes, and the webhook routes were exempted on purpose so payments keep landing. What exists is incidental. `isDbHealthy()` in `lib/webhooks/event-log.ts` is a read (`prisma.user.findFirst`), so it keeps passing while writes are refused, and the behaviour document says Stream, Resend and Stripe return a 5xx when their write fails and Razorpay returns `503` on an unhealthy pre-flight. Razorpay's response to a refused write after a passing pre-flight is not verified here; rehearse it on a preview before relying on it. Vendor retry windows differ: Razorpay retries with backoff for 24 hours and then disables the endpoint, and Stream makes up to five attempts within 15 seconds and then stops, so a fence that lasts minutes drops Stream's deliveries and relies on the repository's own catch-up for them, which this file has not verified. Keep every window under the 15 minutes that document asks for.

**The fence to use, in two layers.**

1. **A database fence, which exists today and was probed.** Make every new session of the application's role read-only, then end the sessions that are already open:

```sql
-- Raise the fence BEFORE draining in-flight work.
ALTER ROLE app_role SET default_transaction_read_only = on;
-- Give in-flight transactions a few seconds to finish, then end what is left, so the pooler reopens read-only sessions.
SELECT pg_terminate_backend(pid) FROM pg_stat_activity
 WHERE usename = 'app_role' AND pid <> pg_backend_pid();
-- ... final passes, swap, and the new build serving ...
ALTER ROLE app_role RESET default_transaction_read_only;   -- lift: affects NEW sessions only
-- Then recycle every connection that was opened while the fence was up (see the next paragraph).
SELECT pg_terminate_backend(pid) FROM pg_stat_activity
 WHERE usename = 'app_role' AND pid <> pg_backend_pid();
```

The test showed each part. A fresh connection's insert failed with `25006` (read-only transaction), so the next webhook cannot slip a row in, and the vendor gets a failure and redelivers. A session opened before the fence kept writing until it was terminated, so the terminate step is not optional (a pooler keeps server connections open, which is the same case). The role's own migration session can still write by opening its transaction `READ WRITE`. The fence is lifted with `RESET`, and the next fresh connection wrote again. This is a backstop that no route can forget, but it makes handlers fail with a 5xx and not a deliberate `503`, and it is a setting on a role: confirm that the application role and the migration role on the target project may be altered this way before the day, because Supabase's managed roles are not verified here. 2. **An application fence, which does not exist and is a prerequisite to build** if a deliberate `503` with `Retry-After` is wanted: every write entry point, the exempt webhooks included, checks one published flag and answers `503` with a `Retry-After` header, so a vendor redelivers on a clean signal. Until it is built, rely on layer 1 and accept 5xx responses. This file lists it as **(planned)** and does not describe it as present.

**The order inside a window.** Raise the fence, then drain: wait a few seconds, end the remaining sessions of the role, and publish OFFLINE for the interactive routes and jobs. Run the final passes and the swap with the fence still up. Deploy the new build and wait until it is serving. Only then lift the fence, which is three steps and not one:

1. `RESET` the role setting. It changes new sessions only.
2. **Recycle every connection that was opened under the fence.** A pooler (Supavisor) and each application pool keep server connections open, and any that reconnected during the window carry the read-only default for as long as they live. End those backends again, restart or redeploy the application instances so their own pools reopen, and let the pooler reopen its server connections. In the test, a session opened while the fence was up kept failing writes after `RESET` while a fresh connection wrote normally, so a check from a fresh connection can pass while a pooled one still returns `25006`.
3. **Verify writes through the application pool, not a fresh connection**, with a harmless write made by the new build itself (choose that write before the day; this file does not assume one exists), and only then reopen traffic: publish OFF and let the webhook senders' redeliveries land.

A window is a cost, not a default. Use it only for the steps this file names. Everything else is expand and contract with no downtime.

## 2. Renaming a model or table

> **Not yet rehearsed: post-launch.** Re-review and rehearse before the first live-data change after launch (#3333).

**Here.** A renamed model keeps its table through `@@map("<old table>")`. Examples on `dev`: `ConsulteeProfile` is `LearnerProfile`, `Subscription` is `Mentorship`, `SubscriptionPlan` is `MentorshipPlan`, `FailedEmail` is `EmailOutbox`, and `NewsletterSubscriber` is `NewsletterMailingListMember`. The database does not change. A schema-to-schema `prisma migrate diff` between `dev` and the branch prints an empty migration, so no `db push` ships with the rename. Raw SQL, the sidecars in `prisma/sql/` and every `@@map` string keep the old name, because the shared database still has it. The maps are removed at the cutover, when a new project is built from a baseline that uses the real names (`docs/decisions/2026-12-08-domain-vocabulary-rename.md`). The data is disposable, so nothing has to run `ALTER TABLE … RENAME`.

**With live data.** There are two honest end states, and the first is often the right one.

1. **Keep the map for good.** No DDL, no lock, no risk. The price is a permanent difference between the code name and the table name, which every raw SQL reader, report and the mobile backend sees. That backend serves some routes straight from the database through its own pinned copy of the schema (`docs/decisions/2026-12-08-schema-audit-live-bugs.md`, section 5), so a real rename is also a change to a second codebase.
2. **Rename for real, with a view left behind.** Three deploys, as in `expand-contract.md`:
   1. Rename the Prisma model with `@@map` to the old table and deploy. No DDL.
   2. Run one migration that renames the table and leaves an updatable view under the old name, in one transaction so there is no instant without the old name. Old instances keep working through the view.
   3. Deploy the code that no longer has the `@@map`. After at least one retention window (a day is the floor, a week costs nothing), drop the view.

```sql
-- Tested. Step 2 of the live-data rename of FailedEmail to EmailOutbox.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "FailedEmail" RENAME TO "EmailOutbox";
CREATE VIEW "FailedEmail" AS SELECT * FROM "EmailOutbox";
COMMIT;
-- Old code still works: SELECT, INSERT (the table's defaults apply),
-- UPDATE and INSERT … RETURNING all went through the view in the test.

-- Step 3, a week later, after the old code is gone everywhere:
DROP VIEW "FailedEmail";
```

**Lock.** `RENAME` takes `ACCESS EXCLUSIVE` on the table (read from `pg_locks` in the test; the manual says every form of `ALTER TABLE` takes it unless noted). The manual adds that a rename has "no effect on the stored data", so the lock is held for milliseconds, which is why `lock_timeout` matters more than the statement. `CREATE VIEW` takes no lock on the table beyond an ordinary read.

**What the view does not carry.** Indexes and constraints keep their old names after a table rename, so a name such as `FailedEmail_active_outbox_idx` stays. Privileges are per object, so grant the view what the table granted. Every PL/pgSQL body in `prisma/sql/` that spells the old name is resolved when it runs, so replace each such function with `CREATE OR REPLACE FUNCTION` inside the same transaction as the rename. Search first: `rg -n '"FailedEmail"' prisma/sql lib scripts`.

**Rollback.** Before step 3, reverse the transaction (drop the view, rename back) and revert the code. After the view is dropped there is no rollback, only a forward fix.

## 3. Renaming a field or column, including foreign keys

> **Not yet rehearsed: post-launch.** Re-review and rehearse before the first live-data change after launch (#3333).

**Here.** A renamed field keeps its column through `@map("<old column>")`. Examples: `Payment.amountPaise` is `@map("amount")`, `BillingAccount.walletBalancePaise` is `@map("walletBalance")`, and the four `learnerProfileId` foreign keys (on `User`, `Membership`, `ConsultantReview` and `Trial`) are `@map("consulteeProfileId")`. Raw queries alias the old column to the new field name (`u."consulteeProfileId" AS "learnerProfileId"` in `lib/digital-products/review-reminders.ts`). The default index and foreign-key names that Prisma derives from the column keep the old column name through the map, so the schema diff stays empty.

**With live data.** `@map` alone is the first step and may be the last. If the column must really change, a column has no view-style alias, so the shape is the five movements of `expand-contract.md` with a database-side mirror so that no writer can put the two columns out of step. The sequence for `Payment.amount` becoming `Payment.amountPaise`:

1. **Expand (deploy 1).** Add the new column, nullable, with no default. Add a `BEFORE INSERT OR UPDATE` trigger that keeps the two equal, whichever one the writer sets. Old code writes only `amount`. New code writes only `amountPaise`. Also re-create every trigger declared `UPDATE OF` the old column so it names both columns. In the test, a constraint trigger declared `UPDATE OF "amount"` did **not** fire when an update set only `amountPaise`, even though the mirror changed `amount`; declared `UPDATE OF "amount", "amountPaise"` it fired. For `Payment` that trigger is `payment_amount_vs_legs`, the money backstop, so it is replaced in this same transaction.

```sql
-- Tested: old code (writes amount only) and new code (writes amountPaise only)
-- both leave the two columns equal. The NOT NULL on amount is checked after the
-- BEFORE trigger has filled it.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "Payment" ADD COLUMN "amountPaise" bigint;
CREATE OR REPLACE FUNCTION payment_amount_mirror() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."amountPaise" := COALESCE(NEW."amountPaise", NEW."amount");
    NEW."amount"      := COALESCE(NEW."amount", NEW."amountPaise");
  ELSIF NEW."amount" IS DISTINCT FROM OLD."amount" THEN
    NEW."amountPaise" := NEW."amount";
  ELSIF NEW."amountPaise" IS DISTINCT FROM OLD."amountPaise" THEN
    NEW."amount" := NEW."amountPaise";
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_amount_mirror
  BEFORE INSERT OR UPDATE ON "Payment"
  FOR EACH ROW EXECUTE FUNCTION payment_amount_mirror();
-- The money backstop must also fire when only the new column is in the SET list
-- (an UPDATE OF "amount" trigger does not fire for a column a BEFORE trigger changed).
-- Constraint triggers have no OR REPLACE, so drop and create sit in this transaction.
DROP TRIGGER IF EXISTS payment_amount_vs_legs ON "Payment";
CREATE CONSTRAINT TRIGGER payment_amount_vs_legs
  AFTER INSERT OR UPDATE OF "amount", "amountPaise" ON "Payment"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_payment_legs_on_payment_update();
COMMIT;
```

2. **Backfill.** Copy `amount` into `amountPaise` in batches, as in `expand-contract.md`. Charlotte's ₹1,180 payment (₹1,000 plus 18 % GST) is `118000` in both columns when the backfill reaches it. Verify with the equality query, not only the null count: `SELECT count(*) FROM "Payment" WHERE "amount" IS DISTINCT FROM "amountPaise"` must return 0.
3. **Switch reads (deploy 2).** Code reads the new column and still writes both through the trigger. Reverting is a deploy, nothing else.
4. **Stop using the old column (deploy 3).** Remove it from the schema's writers, mark it `@ignore`, and wait until nothing older runs (queued jobs and webhook retries included).
5. **Contract (deploy 4).** In one transaction: re-create every sidecar object that names the old column, drop the mirror trigger and function, then drop the old column. For `Payment.amount` that means the money backstops. The constraint trigger `payment_amount_vs_legs` fires `AFTER INSERT OR UPDATE OF "amount" ON "Payment"` today (it names both columns from the expand step until now, and names only `"amountPaise"` after this one), and the helper `assert_payment_legs_ok` reads `"amount"` (`prisma/sql/payment-legs-triggers.sql`). PostgreSQL has no `CREATE OR REPLACE` for a constraint trigger, so the file runs `DROP TRIGGER IF EXISTS` and then `CREATE CONSTRAINT TRIGGER`, and both must sit inside the same `BEGIN … COMMIT` or writers pass unchecked in the gap (`sidecars-as-migrations.md`).

**A foreign-key column** follows the same steps and adds three. Build an index on the new column concurrently before the cut (entry 12), so a parent delete never scans the child. Add the new constraint `NOT VALID` and validate it (entry 11). In the contract transaction, drop the old constraint with the old column.

**Lock.** `ADD COLUMN` and `RENAME COLUMN` take `ACCESS EXCLUSIVE` for microseconds (read from `pg_locks`). `CREATE TRIGGER` takes `SHARE ROW EXCLUSIVE`, which blocks writes but not reads, so `lock_timeout` applies to it too.

**Rollback.** Until step 5, stop reading the new column and the old one is still true. The mirror is what makes that real. After step 5, forward only.

**Mobile.** A database-level column rename also breaks any other service that reads the table directly. The mobile backend must sync its schema copy before step 5.

## 4. Renaming relation fields, relation names, indexes and constraints

**Here.** A relation field has no column. `User.consulteeProfile` became `learnerProfile` and the relation name `ConsulteeMembership` became `LearnerMembership` with no DDL at all. Indexes and foreign-key constraints that Prisma names from a table or column keep their old names through the maps.

**With live data.** A relation field or relation name is a code change only: deploy it. An index or constraint rename is metadata, and no application code names an index, but check the sidecars and raw SQL for `ON CONFLICT ON CONSTRAINT` and index names first. When the maps are finally removed, `prisma migrate diff` proposes a rename for each default-named index and foreign key. Review those in the generated SQL and keep them as renames, never as drop and create.

**Lock.** `ALTER INDEX … RENAME` took `SHARE UPDATE EXCLUSIVE` on the index in the test. `ALTER TABLE … RENAME CONSTRAINT` took `ACCESS EXCLUSIVE` on the table, so it needs the same `lock_timeout` as any other table rename. (`change-catalog.md` lists both as `ACCESS EXCLUSIVE`; the index form is lighter.)

**Rollback.** Rename back, in one statement.

## 5. Renaming an enum type

> **Not yet rehearsed: post-launch.** Re-review and rehearse before the first live-data change after launch (#3333).

**Here.** `PlatformRole` keeps the database type `UserRole` with `@@map("UserRole")`, and `OrgRole` keeps `MemberRole`. Raw SQL casts such as `::"UserRole"` keep the database name. The schema diff is empty.

**With live data.** `ALTER TYPE … RENAME TO` is metadata only: columns reference the type by object identity and the statement took no table lock in the test. The hazard is every query that names the type. Prisma sends enum parameters cast to the mapped name, and the repository's raw SQL does too. An old instance running after the rename fails every such query. PostgreSQL has no view-style alias for a type, so there is no expand step to hide behind. The choices are:

1. **Keep the map for good.** This is what to do unless the database name matters to someone.
2. **Rename inside a window.** Publish OFFLINE, wait out the convergence time (section 1), run the rename and the sidecar rewrites in one transaction, deploy the build without the `@@map`, then lift the phase. Every sidecar function whose body casts to the old name is replaced in the same transaction, and every partial index whose predicate names the old type is rebuilt (entry 12).

**Rollback.** Before the lift, rename back and redeploy the old build.

## 6. Renaming an enum value

> **Not yet rehearsed: post-launch.** Re-review and rehearse before the first live-data change after launch (#3333).

**Here.** `LEARNER @map("CONSULTEE")` appears in four enums (`ParticipantRole`, `AppointmentFeedbackRole`, `RescheduleInitiatorRole`, `DocumentUploadRole`); `PlatformRole` lost the value in the role split, which the baseline builds from empty. The stored value stays `CONSULTEE`, the client and the wire say `LEARNER`, and raw SQL such as `role = 'CONSULTEE'` in `lib/booking/dispute-freeze.ts` compares the stored value. `__tests__/schema/learner-role-value.test.ts` pins that each of the four enums names `LEARNER`, stores `CONSULTEE` and has no `CONSULTEE` member in the client. The read direction bites too: a raw `SELECT` returns the stored label, so comparing it with a Prisma read of the same column never matches. `MeetingEndReason` stores `call_ended` for `CALL_ENDED`, and the outcome sweep's room fence maps the raw label back with `endReasonFromStored` before it compares (`__tests__/schema/baseline-accepted-structural.test.ts` pins every label).

**With live data.** `ALTER TYPE … RENAME VALUE` is instant and takes no table lock (tested), but it changes the stored spelling for old and new code at once, so an old instance writing `'CONSULTEE'` fails with an invalid-value error. PostgreSQL has no way to remove a value, so a real value change is a sequence:

1. **Expand.** `ALTER TYPE "UserRole" ADD VALUE 'LEARNER'` (the database name of `PlatformRole`, because of its `@@map`; SQL always uses the mapped name). The new value cannot be used until the transaction that added it commits (manual), so this is its own migration file. It takes no table lock (tested).
2. **Dual-read, then dual-write.** First deploy code that reads both (`role IN ('CONSULTEE','LEARNER')`), and wait until no instance that reads only the old value is running. Only then deploy code that writes the new value.
3. **Backfill.** Update each column in batches, with the old value in the `WHERE` so a concurrent writer is never overwritten. Once the last writer of the old value is drained, run the backfill again and check that no row holds the old value. Six columns hold the five enums here (`User.role` and `OnboardingDraft.role` share one).
4. **Switch reads** to the new value only. Rebuild every partial index or `CHECK` whose predicate names the old label (entry 12 and entry 11).
5. **Contract.** Usually never: the old label stays in the type, unused. Removing it means recreating the type under `ACCESS EXCLUSIVE` for every table that uses it (`prisma-mechanics.md`), which is rarely worth it.

If the whole point is the spelling in code and on the wire, `@map` on the value is the cheap permanent answer, and it is what ran here.

Two places also store the value outside the enum column. Entry 15 covers JSON payloads, and entry 17 covers old mobile builds that compare the JSON string.

**Rollback.** The test is not whether the forward backfill started but whether any writer has written the new value. Step 2 starts writing it, so from step 2 on a row may hold it: a probe showed an old-only reader seeing 2 of 3 rows after one new-value write with no backfill at all. So after ANY new-value write, reverse in this order: stop the writers of the new value, keep the dual readers, run the reverse backfill in batches (`SET role = 'CONSULTEE' WHERE role = 'LEARNER'`, with the new value in the `WHERE`), verify that `SELECT count(*) FROM "users" WHERE role = 'LEARNER'` and the same for every column that holds the enum returns 0, and only then revert the readers to the old value. After that reverse backfill the old-only reader saw all 3 rows in the probe. The added label cannot be removed, which is harmless.

## 7. Money fields

> **Not yet rehearsed: post-launch.** Re-review and rehearse before the first live-data change after launch (#3333).

### 7.1 The `Paise` renames

**Here.** Thirty fields were renamed to end in `Paise`, in five groups, and each keeps its column through `@map` (`docs/decisions/2026-12-07-money-fields-paise-suffix.md`). They were already `BigInt` paise columns, so this is a rename and nothing else: ₹1,180 was `118000` before and after. Groups 1, 2a, 2b, 3 and 5 are on `dev` (`Payment`, the referral fields, plan prices and the discount cap, `BillingAccount`). Group 4 (earnings, payouts and tax records) is on the cutover baseline branch, built with no `@map` because the baseline database is empty (`docs/decisions/2026-12-11-baseline-earnings-and-payout-paise.md`). The JSON wire keys were renamed end to end with no alias, except vendor payloads (Razorpay's own `amount` field, Novu payload keys).

**With live data.** Each field is entry 3, with five money-specific additions.

- **The invariants name the old column.** Until the contract step the sidecar triggers and checks keep checking the old column, which the mirror keeps equal. Re-create them on the new column inside the contract transaction.
- **One column at a time, never a unit change in the same step.** A rename and a change from rupees to paise in one release is how a screen prints a value 100 times too large.
- **Verify with totals.** Before the cut, `SELECT sum("amount"), sum("amountPaise") FROM "Payment"` must be equal, and so must a per-day grouping. The ledger is unaffected because it already stores its own paise entries.
- **Keep both columns declared** in `prisma/schema.prisma` and in the result map in `lib/prisma-extensions.ts` while they coexist. `__tests__/lib/prisma-money-extension.test.ts` fails when a `BigInt` column is missing from that map, so an `@ignore` applied too early is caught.
- **Stored requests need a reader, not a rewrite.** Group 5 renamed the billing-account request key `creditLimit` to `creditLimitPaise`. A live request with the old key is refused with 400. A second-approver proposal stored under the old key is read under the new one when it is approved, by `renamedBodyKeys` on `withOpsAction` in `lib/backoffice/ops-action-log.ts`. An audit row stored with the old key still prints its change. The reverse is not handled: a build from before the rename ignores the new key, so after a rollback every proposal younger than 24 hours is rejected or re-proposed (`docs/deployment/emergency-failback-runbook.md`, section 5). With live data that rollback rule is permanent, not a pre-launch footnote.

### 7.2 Integer rupees to `BigInt` paise

**Here.** One field is a real type and unit change. `CreditPoolConfig.creditBudgetPerCycle` is an `Int` holding whole rupees, and it becomes `creditBudgetPaise BigInt` at the cutover. A `@map` would mislabel the stored unit, so the decision record leaves it for the rebuild, where the table is simply created with the new column.

**With live data.** Do not use `ALTER COLUMN … TYPE bigint`. It rewrites the table under `ACCESS EXCLUSIVE` (`change-catalog.md`), and it does not fix the unit. Use a mirror that multiplies and divides. It must refuse a paise value that is not a whole number of rupees, because the old column cannot hold it.

```sql
-- Tested. Old code writes rupees, new code writes paise, the two stay equal.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "CreditPoolConfig" ADD COLUMN "creditBudgetPaise" bigint;
CREATE OR REPLACE FUNCTION credit_budget_mirror() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW."creditBudgetPaise" IS DISTINCT FROM OLD."creditBudgetPaise" THEN
    IF NEW."creditBudgetPaise" IS NOT NULL THEN
      IF NEW."creditBudgetPaise" % 100 <> 0 THEN
        RAISE EXCEPTION 'creditBudgetPaise % is not whole rupees', NEW."creditBudgetPaise";
      END IF;
      NEW."creditBudgetPerCycle" := (NEW."creditBudgetPaise" / 100)::int;
      RETURN NEW;
    END IF;
  END IF;
  NEW."creditBudgetPaise" := NEW."creditBudgetPerCycle"::bigint * 100;
  RETURN NEW;
END $$;
CREATE TRIGGER credit_budget_mirror BEFORE INSERT OR UPDATE ON "CreditPoolConfig"
  FOR EACH ROW EXECUTE FUNCTION credit_budget_mirror();
COMMIT;
```

A program with a ₹5,000 budget has `creditBudgetPerCycle = 5000` and `creditBudgetPaise = 500000`. Verify the backfill with `"creditBudgetPaise" = "creditBudgetPerCycle"::bigint * 100`. The risky step is switching the readers (`lib/payments/billing/overage-preview.ts`, `lib/enterprise/config-lock.ts`, `lib/api/organizations/program-helpers.ts`, `schemas/organizations.ts` and the program routes). Today each of them multiplies by 100 itself. Moving a reader changes the unit it expects, so move one reader per deploy and delete its `* 100` in the same change. The `CHECK ("creditBudgetPerCycle" > 0)` in `prisma/sql/check-constraints.sql` is re-created on the new column in the contract transaction.

**Rollback.** Before the contract, stop reading the paise column. The mirror keeps the rupees column true.

## 8. Plain `timestamp` to `timestamptz(3)`, and true dates to `date`

> **Not yet rehearsed: post-launch.** Re-review and rehearse before the first live-data change after launch (#3333).

**Here.** The decision is that every plain `timestamp` column becomes `timestamptz(3)`, the bare `timestamptz` columns move to `(3)`, true calendar values become `@db.Date`, the database stays UTC and IST is applied at the edges. The current schema still has a few hundred plain `timestamp(3)` columns next to several hundred `timestamptz` ones. The conversion is part of the cutover baseline: the database is rebuilt from the schema, so no `ALTER COLUMN` runs. A schema test that refuses any plain `timestamp` is **(planned)**.

**With live data.** There are three routes. Choose by table size and by whether writers can pause.

**Route A: in place.** One statement per column, under `ACCESS EXCLUSIVE`.

```sql
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '120s';  -- just above the time measured on a restore
ALTER TABLE "invitations"
  ALTER COLUMN "expiresAt" TYPE timestamptz(3) USING "expiresAt" AT TIME ZONE 'UTC';
COMMIT;
```

What the test showed on 17.11 with a UTC session:

| Statement                                                   | Table rewritten | Index rebuilt |
| ----------------------------------------------------------- | --------------- | ------------- |
| `timestamp(3)` to `timestamptz(3)`, with or without `USING` | yes             | yes           |
| `timestamp(3)` to `timestamptz` (precision 6)               | **no**          | yes           |
| `timestamptz` to `timestamptz(3)`                           | yes             | yes           |

The second row matches the PostgreSQL 12 release note: changing between `timestamp` and `timestamptz` avoids a rewrite when the session time zone is UTC, because the two are binary compatible there. Landing on `(3)` loses that in the test: the table was rewritten. So an in-place conversion to `(3)` always rewrites the table, and the manual says the indexes are rebuilt too. The statement holds `ACCESS EXCLUSIVE` for the whole rewrite, so every read and write on the table waits. `lock_timeout` only limits how long the statement waits to get the lock; it does not bound the rewrite once it has the lock. Measure the rewrite time on a restore of production, never assume it. Run it in a window, set a `statement_timeout` just above the measured time so a surprise cancels the statement instead of blocking the table, and agree who cancels it by hand if it runs long. Use it only on a table small enough for that to be comfortable.

Always write `USING col AT TIME ZONE 'UTC'`. Without it the cast uses the session's zone. In the test, `10:00:00.123` stored as a plain timestamp became `04:30:00.123+00` after a conversion in an `Asia/Kolkata` session, which is a 5.5 hour shift. With the `USING` clause the same conversion gave `10:00:00.123+00` in either session. The cast rounds, it does not truncate: `'…10:00:00.1236+00'::timestamptz(3)` is `10:00:00.124`.

**Route B: a shadow column, for large tables.** No long lock.

1. Add `startsAt_tz timestamptz(3)`, nullable, and a `BEFORE INSERT OR UPDATE` trigger that sets it from `"startsAt" AT TIME ZONE 'UTC'` whenever `startsAt` changes. Old code keeps writing the old column.
2. Backfill in batches with the same expression. Verify that no row has a null shadow and no row differs (`("startsAt" AT TIME ZONE 'UTC') IS DISTINCT FROM "startsAt_tz"`). Both counts were 0 in the test.
3. Build the new column's indexes concurrently (entry 12). Prove it can be `NOT NULL` with a `CHECK … NOT VALID` and `VALIDATE` (entry 11), so the swap does not scan.
4. Find every object that depends on the old column before the swap, and recreate each one in the same transaction. `DROP COLUMN` silently drops a `CHECK` and a partial index that name the column (both were dropped in the test), and it refuses to run while an exclusion constraint depends on the column unless `CASCADE` is given, which then drops the constraint. List them first, for example `SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = '"AppointmentOccurrence"'::regclass AND pg_get_constraintdef(oid) LIKE '%"startsAt"%'`, and add views, `UPDATE OF` triggers and sidecar function bodies by search. `occurrence_no_confirmed_overlap` is the example that matters: it is an exclusion constraint over `startsAt` and `endsAt` (that column is already `timestamptz`, so it would not be converted, but a plain column under such a constraint would be). An exclusion constraint cannot be added `NOT VALID` or promoted from a prebuilt index, so its rebuild runs inside the window under `ACCESS EXCLUSIVE` for the time its index takes: measure it on a restore, and if that is too long keep Route A's single statement for that table instead.
5. Swap in one short transaction: drop the trigger, drop the old column (which drops its index), rename the shadow over it, rename the new index into the old index's name, set `NOT NULL`. In the test the result had the original column name and type `timestamp with time zone`.

Reads keep working across the swap in a UTC session, because the adapter turns a plain timestamp and a `timestamptz` into the same instant. That is why the UTC guard in section 1 is a precondition and not a nicety. A view or sidecar that reads the column (the `demand` view in `prisma/sql/analytics-views.sql`) must be dropped and re-created in the same transaction (`sidecars-as-migrations.md`, rule 3).

**Route C: true dates become `date`.** A date of birth or a purchase-order day is a calendar value, not an instant. Decide each column's rule by reading the writer, because the right conversion depends on how the stored instant was built. A receipt day written from a capture instant kept its UTC day: a capture at 02:00 IST on 8 December 2026 is 20:30 UTC on 7 December, so the row said 7 December (`docs/decisions/2026-12-08-schema-audit-live-bugs.md`, section 3). The writer is now fixed. Gateway rows written before the fix need a repair that recomputes the day from the instant the capture was settled, before any type change. `OrganizationInvoiceReceipt` has no instant of its own: its columns are `invoiceId`, `method`, `reference`, `receivedOn`, `recordedById` and `createdAt`. The source is `OrganizationInvoice.paidAt`, which `settleOrgInvoicePaid` writes from the same `paidAt` value that `applyOrgInvoiceCapture` turned into the receipt's day, and the receipt's `reference` is the invoice's `providerPaymentId` (`lib/payments/billing/org-invoice-settlement.ts`). A bank transfer must be left alone: its `receivedOn` is the day the operator typed, while its invoice's `paidAt` is only the time it was recorded. So the predicate selects `method = 'GATEWAY'` with no `recordedById`. The day goes through the epoch, as `istDayOf` does, so the statement reads the same on a plain or a `timestamptz` `paidAt`.

```sql
-- Tested on mock rows: the gateway receipt moved from 7 to 8 December 2026, the bank transfer kept its typed day.
-- Run in batches (add AND r.id > $last ORDER BY r.id LIMIT n through a subselect); it is safe to repeat.
UPDATE "OrganizationInvoiceReceipt" r
SET "receivedOn" = (to_timestamp(extract(epoch FROM i."paidAt")) AT TIME ZONE 'Asia/Kolkata')::date
FROM "OrganizationInvoice" i
WHERE i.id = r."invoiceId"
  AND r.method = 'GATEWAY' AND r."recordedById" IS NULL
  AND i."providerPaymentId" = r.reference AND i."paidAt" IS NOT NULL
  AND r."receivedOn" IS DISTINCT FROM
      (to_timestamp(extract(epoch FROM i."paidAt")) AT TIME ZONE 'Asia/Kolkata')::date;
```

The test used one gateway receipt for a capture at 02:00 IST on 8 December 2026 (stored `paidAt` 2026-12-07 20:30 UTC, stored day 2026-12-07) and one bank transfer typed as 2026-12-05. A receipt written after the writer fix already has the IST day, so the `IS DISTINCT FROM` predicate skips it. Two columns that look like dates, `ConsumerInvoice.supplyDate` and `TDSRecord.form26QFilingDate`, would shift by a day if cast as they are written today (issue #3178 audit), so each one gets its writer changed first.

**Readers that must not care.** Raw SQL that names a calendar day goes through the epoch, as `istDayOf` in `lib/backoffice/job-run-metrics.ts` does, so it reads the same on either column type. `lib/db/exact-keyset.ts` exists only because `timestamptz` holds microseconds; at `(3)` it is dead code and is deleted with the conversion.

**Rollback.** Route A: none after commit except restore, so rehearse it. Route B: before the swap, drop the shadow column. After the swap, keep the old column as `startsAt_old` for a retention window instead of dropping it, but know what that buys: it does not see writes made after the swap, so reversing is two renames **plus** a reconciliation, either a reverse mirror trigger that keeps `startsAt_old` current for the window or a copy of the new values back before the renames. Without one of those, rollback means restore.

## 9. Text cuid ids to `uuid` version 7

> **Not yet rehearsed: post-launch.** Re-review and rehearse before the first live-data change after launch (#3333).

**Here.** Every model is `String @id` on a `text` column, 84 with `@default(cuid())` and 83 with `@default(uuid())` (random version 4), and no column uses `@db.Uuid`. The owner decided on 8 December 2026 on option A: PostgreSQL 17 on the Mumbai projects (production is today's project, upgraded from 15 to 17 while empty; dev is `familiarise-e2e`), every id `String @id @default(uuid(7)) @db.Uuid` generated by Prisma, Better Auth with `advanced.database.generateId: "uuid"`, a small `uuidv7()` function in `public` for raw SQL inserts until Supabase offers PostgreSQL 18 (which has it built in), and a sweep of every random version 4 row-id mint to version 7. Random version 4 stays only for secrets and tokens, because a version 7 id reveals its creation time. The ids cannot be cast, so the old rows are not converted: the project is **reseeded** and the column type comes from the baseline. That is the choice this repository made because every row is seed data.

**With live data you cannot cast.** In the test, `'cm4k2x9a00001abcd'::uuid` failed with `invalid input syntax for type uuid`, and retyping a referenced key with a child still holding text failed with `foreign key constraint cannot be implemented`. A cuid is not a uuid. There are three real options, in order of risk.

**Option 1: keep the text ids and use version 7 only for new rows.** Change the default and nothing else. No migration, no lock, no window. New rows get ordered ids and a mix of formats lives in each column. The cost is that the column stays 36 characters of text (against 16 bytes), every index and foreign key stays large, and the code must accept both formats everywhere. Format-agnostic code is on `dev` (`docs/decisions/2026-12-08-id-format-agnostic-code.md`): one shared id rule in `schemas/common/id.ts` (`isId`, `idSchema`) that accepts a uuid of any version or a cuid, an exact-match back-office search where it used `contains`, a 400 for a malformed id on a public route, and raw SQL with the `::text` casts removed. This is the answer when nobody needs the smaller indexes.

**Option 2: a mapping table, shadow columns, and a swap inside a window.** The only route to a native `uuid` column with live rows. Tested end to end on two tables:

```sql
-- Expand: shadow uuid columns and a permanent old-to-new map.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "Expert"  ADD COLUMN id_new uuid;
ALTER TABLE "Booking" ADD COLUMN id_new uuid, ADD COLUMN "expertId_new" uuid;
CREATE TABLE "IdMap" ("table" text NOT NULL, "oldId" text NOT NULL,
                      "newId" uuid NOT NULL, PRIMARY KEY ("table","oldId"));
COMMIT;

-- FIRST PASS, in batches, with writers still running. The new id carries the row's own createdAt,
-- so ids sort like the rows.
UPDATE "Expert"  SET id_new = uuidv7_at("createdAt") WHERE id_new IS NULL;
UPDATE "Booking" SET id_new = uuidv7_at("createdAt") WHERE id_new IS NULL;
UPDATE "Booking" b SET "expertId_new" = e.id_new
  FROM "Expert" e WHERE b."expertId" = e.id AND b."expertId_new" IS NULL;
-- This pass leaves two gaps that only the final passes below close: a row inserted after it has
-- id_new IS NULL, and a booking moved to another expert keeps a stale "expertId_new".
```

`uuidv7_at(ts)` is a small helper (PostgreSQL 17 has no `uuidv7()`; the test confirmed `function uuidv7() does not exist`). It overlays the 48-bit millisecond timestamp on a random uuid and sets the version bits:

```sql
CREATE FUNCTION uuidv7_at(ts timestamptz) RETURNS uuid LANGUAGE sql VOLATILE
SET search_path = public, pg_temp AS $$
  SELECT encode(set_bit(set_bit(
    overlay(uuid_send(gen_random_uuid())
      PLACING substring(int8send((extract(epoch FROM ts) * 1000)::bigint) FROM 3) FROM 1 FOR 6),
    52, 1), 53, 1), 'hex')::uuid $$;
```

The test produced `01a25518-8500-74eb-…` for 10:00 UTC on 8 December 2026: the version nibble is `7` and the embedded time reads back as `10:00:00`. The swap then runs in one transaction inside a window:

```sql
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "Booking" DROP CONSTRAINT "Booking_expertId_fkey";
-- Retain the old columns for the rollback window (renamed, not dropped).
ALTER TABLE "Expert"  DROP CONSTRAINT "Expert_pkey";
ALTER TABLE "Expert"  RENAME COLUMN id TO id_old;
ALTER TABLE "Expert"  RENAME COLUMN id_new TO id;
ALTER TABLE "Expert"  ADD PRIMARY KEY (id);
ALTER TABLE "Booking" DROP CONSTRAINT "Booking_pkey";
ALTER TABLE "Booking" RENAME COLUMN id TO id_old;
ALTER TABLE "Booking" RENAME COLUMN id_new TO id;
ALTER TABLE "Booking" ADD PRIMARY KEY (id);
ALTER TABLE "Booking" RENAME COLUMN "expertId" TO "expertId_old";
ALTER TABLE "Booking" RENAME COLUMN "expertId_new" TO "expertId";
ALTER TABLE "Booking" ALTER COLUMN "expertId" SET NOT NULL;
-- The retained columns keep the NOT NULL they had, so a new-build insert that supplies only the
-- uuid would fail with 23502. A row created after the swap has no old id: make them nullable.
ALTER TABLE "Expert"  ALTER COLUMN id_old DROP NOT NULL;
ALTER TABLE "Booking" ALTER COLUMN id_old DROP NOT NULL, ALTER COLUMN "expertId_old" DROP NOT NULL;
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_expertId_fkey"
  FOREIGN KEY ("expertId") REFERENCES "Expert"(id) NOT VALID;
COMMIT;
ALTER TABLE "Booking" VALIDATE CONSTRAINT "Booking_expertId_fkey";  -- online, after the window
```

**The final passes run once the fence is up and the writers are gone** (section 1), and **in this order**, because each pass depends on the one before it. Run them for every table, then verify, then swap.

```sql
-- 1. Fill the missing primary-key shadows: a row inserted after the first pass has id_new IS NULL.
UPDATE "Expert"  SET id_new = uuidv7_at("createdAt") WHERE id_new IS NULL;
UPDATE "Booking" SET id_new = uuidv7_at("createdAt") WHERE id_new IS NULL;
-- 2. Reconcile the foreign-key shadows against the now-complete parent shadows: catches both a
--    late row and a booking moved to another expert after its first backfill.
UPDATE "Booking" b SET "expertId_new" = e.id_new
  FROM "Expert" e WHERE b."expertId" = e.id AND b."expertId_new" IS DISTINCT FROM e.id_new;
-- 3. Populate the map (idempotent), then verify coverage.
INSERT INTO "IdMap" SELECT 'Expert',  id, id_new FROM "Expert"  ON CONFLICT ("table","oldId") DO NOTHING;
INSERT INTO "IdMap" SELECT 'Booking', id, id_new FROM "Booking" ON CONFLICT ("table","oldId") DO NOTHING;
```

The order is not cosmetic. In the test, running the map insert first failed on a late row with `null value in column "newId"` (`23502`), because that row's `id_new` was still null. In the order above the map insert succeeded, no row lacked a primary-key shadow, no foreign-key shadow was stale, and coverage was 0 missing.

These refinements make it survivable at the real scale of 185 models:

- **Build the keys before the window.** `ADD PRIMARY KEY (id_new)` builds an index under `ACCESS EXCLUSIVE`. Instead run `CREATE UNIQUE INDEX CONCURRENTLY` on the shadow column first, then in the window use `ADD CONSTRAINT … PRIMARY KEY USING INDEX …` after `SET NOT NULL`. That form worked in the test and does not build anything in the window. Prove `NOT NULL` with a validated `CHECK` first (entry 11).
- **Keep the old columns until you are sure, and make them nullable.** Rename them to `id_old` and `"expertId_old"` inside the swap instead of dropping them, so reversing is a second transaction of renames. A renamed primary-key column keeps its `NOT NULL`, and the old foreign-key column may have one too, so the new build's insert, which supplies only the uuid, fails with `23502` (reproduced). The swap therefore runs `DROP NOT NULL` on every retained old id and every required old foreign-key column. The alternative, keeping them populated during the window, was rejected: a row created after the swap has no old id to put there, and inventing one would make the rollback map lie. They double the width of the tables until the contract. They are only a rollback path for the instant of the swap: they do not see rows written afterwards, a row created after the swap has a null old id (checked), and so rolling back later needs a reverse mapping and reconciliation, or a restore.
- **Prove the map and the shadows before the swap.** With the final passes done, `SELECT count(*) FROM "Booking" b LEFT JOIN "IdMap" m ON m."table" = 'Booking' AND m."oldId" = b.id WHERE m."oldId" IS NULL OR m."newId" IS DISTINCT FROM b.id_new` must be 0, `SELECT count(*) FROM "Booking" WHERE id_new IS NULL` must be 0, and `SELECT count(*) FROM "Booking" b JOIN "Expert" e ON e.id = b."expertId" WHERE b."expertId_new" IS DISTINCT FROM e.id_new` must be 0, for every table and every foreign key. A stale shadow would attach a booking to the wrong expert, and the `NOT VALID` foreign key would not notice.
- **Generate the statements.** Every foreign key to a changed key is dropped and re-added, so produce the list from `pg_constraint` rather than by hand, and rehearse the whole swap on a restored copy of production to get the window length.

**The map is permanent, because ids leave the database.** New ids break anything that stored an old one:

- **Vendors.** Stream channel ids are derived from user ids (`getDmChannelId` in `lib/stream-utils.ts`). Its own comment records that an earlier id change orphaned history behind a new empty channel. Razorpay `notes`, Novu subscriber ids, Sentry user ids and every emailed link hold old ids as well.
- **JSON columns.** Any `Json` payload that embeds an id (notification payloads, audit snapshots) is rewritten with the map or read through it (entry 15).
- **URLs.** A bookmarked or emailed link with a cuid must still resolve, so the old-id lookup goes through `IdMap` for the life of the links.

**Option 3: convert only new tables.** Cheapest, and it leaves two worlds. Rarely the answer.

**Lock.** The swap holds `ACCESS EXCLUSIVE` on every table it touches in one transaction, so it is a window by construction. Dropping a foreign key and adding one `NOT VALID` take `ACCESS EXCLUSIVE` and `SHARE ROW EXCLUSIVE` on both tables (tested). Validation afterwards takes only `SHARE UPDATE EXCLUSIVE` on the child and `ROW SHARE` on the parent.

**Rollback.** Inside the transaction, abort. After commit but before the window ends, reverse with the old columns still present. Once new rows have been written under the new ids, going back needs a reverse map and a reconciliation of everything written since, which is why the rehearsal on a restore is mandatory. After the contract, restore.

### 9.1 A database function the new code calls: the `uuidv7()` sidecar

**The change.** PostgreSQL 17 has no `uuidv7()`. Three raw SQL inserts mint their own ids because Prisma's client-side default never sees them: the Razorpay parked capture, the digital product review and the session-end access log. They call `uuidv7()` with no cast. The function is a sidecar, `public.uuidv7()`, defined in `prisma/sql/uuidv7.sql` on `dev`. It builds a version 7 uuid from `clock_timestamp()` over the bytes of `gen_random_uuid()`, pins `SET search_path = public, pg_temp` like every sidecar function, and was registered with the sidecar replay before the cutover; today it is the migration `0_baseline_03_uuidv7`. On PostgreSQL 18 the built-in in `pg_catalog` is searched before `public`, so the shim is shadowed and then dropped.

**Order: function first, code second.** This is the general rule for any database object that new code calls: the database leads. Applying the function is additive and old code never calls it, so it can go in before the deploy with no window. Creating the function takes no lock on any table (`CREATE OR REPLACE FUNCTION` took none in the lock test of entry 14), but that claim covers the function only; the replay the owner ran at the time re-applied every sidecar and was not that cheap; after the cutover the same change is one migration holding the function alone. The code that calls it ships only after the function is verified on the target database. The release schema gate does not protect this order, because it checks tables, columns, enum types and enum values and ignores sidecar objects (`this-repo.md`). `scripts/ci/check-db-sidecars.ts` asserts that sidecar functions exist, and that check has to be read before the deploy, not after.

**Live rows.** None is touched. Existing ids stay as they are, and only new inserts use the function.

**The owner command (before the cutover).** The sidecar replay, run by the owner and never by an agent, **from a checkout that contains the `uuidv7()` sidecar file**. It was deleted on 12 December 2026; today the function is `prisma/migrations/0_baseline_03_uuidv7`, and a change to it is a migration. `dev` has it now, so a current checkout does. The rule is the same for any sidecar added later: a checkout or worktree older than the merge replays what it has and still exits 0 without installing the function, so a green run proves nothing. Confirm that `prisma/sql/uuidv7.sql` exists in the checkout before running. To replay only that one file, with none of the constraint or trigger statements, the applier took a `--uuidv7` flag. It replays every sidecar file idempotently, which also means the constraints, indexes and triggers: those statements do take table locks (a constraint trigger takes `SHARE ROW EXCLUSIVE`, entry 14), and the replay is atomic per file, not overall: `scripts/db/apply-sidecars.ts` loops over the files and `applySidecarStatements` runs each file in its own transaction with `SET LOCAL lock_timeout = '3s'`. If a later file cannot get a lock in time, or exceeds the client query timeout on the shared pooler (`this-repo.md`, "When the sidecar step times out"), the files before it have already committed and are not rolled back. Rerun the whole command, because every file is idempotent. So run it when writes are quiet. The owner ran the replay on 8 December 2026 from the branch that carried the file, and `SELECT uuidv7()` succeeded on the target database (owner-reported).

**The release check** is that `SELECT uuidv7()` succeeds on the target database, run before the code that calls it deploys. Neither the exit code of a run nor a message that the earlier files applied is evidence about the function: after any failed or partial run, only this query says whether it is there.

**Further read-only verification**, from any session that may read:

```sql
SELECT uuidv7() AS id,
       substring(uuidv7()::text FROM 15 FOR 1) AS version_nibble;   -- the nibble is 7
SELECT proname, proconfig FROM pg_proc
 WHERE proname = 'uuidv7' AND pronamespace = 'public'::regnamespace; -- {"search_path=public, pg_temp"}
```

Then `npx tsx -r dotenv/config scripts/ci/check-db-sidecars.ts` reports every sidecar object present, functions included.

**Failure mode if the order is reversed.** The code deploys first and the three inserts fail with `42883 function uuidv7() does not exist`. The parked capture is on the Razorpay webhook path, so the request fails and Razorpay retries it. The retry succeeds once the function exists. The review insert fails for the learner who submitted it. The session-end log is best-effort and only reports to Sentry. No row is half-written, because each insert is one statement. The repair is the owner command above, then the retries land.

**Rollback.** Revert the code, which puts the three inserts back on `gen_random_uuid()`. Do not expect a failed replay to have undone anything: files that committed before the failure stay applied. Leave the function: it is harmless when nothing calls it, and `DROP FUNCTION public.uuidv7()` is the only step needed if it must go.

**In the cutover baseline.** The function is folded into the sidecar migration (one object, idempotent `CREATE OR REPLACE FUNCTION`), so a project built from the history has it before its first insert. The three inserts need no edit when the column becomes `uuid`, because they are uncast. An `INSERT` stores a `uuid` into a `text` column through the assignment cast and into a `uuid` column directly, whereas `uuidv7()::text` into a `uuid` column fails. After PostgreSQL 18 the shim is dropped.

**Rehearsal evidence**, reported by the pull request's builder and not re-run here: the sidecars applied twice (idempotent) on a throwaway local PostgreSQL 17; the function returned version 7 on 100,000 distinct values with the variant bits right; and an uncast `uuidv7()` insert worked into both a `text` and a `uuid` id column. The database tier of CI applies the sidecars and runs the same checks. The id test in entry 9 built the same kind of uuid from a timestamp on a throwaway PostgreSQL 17.11 and read version nibble 7.

### 9.2 Invitation: a version 7 id and a separate random token

> **Not yet rehearsed: post-launch.** Re-review and rehearse before the first live-data change after launch (#3333).

**Today.** `Invitation.id` is the accept token. `lib/enterprise/invitations.ts` mints `id: crypto.randomUUID()` (a random version 4) and the accept link is `/organizations/invite/<id>`. Two readers resolve it, and both look up the row by id only. `GET /api/invitations/preview` first checks `isId(token)` and then reads `where: { id: token }`. `POST /api/organizations/invitations/accept` takes `invitationId` from the link, reads `where: { id: invitationId }`, and then claims the row with an `updateMany` on that id. So the id is a bearer secret as well as a row id. A version 7 id shows its creation time and its neighbours are narrower, so one value cannot be both. The owner decided on 8 December 2026 that, at the cutover baseline, `Invitation` gets a version 7 id and a separate random `token` column used in the accept link **(planned)**.

**Here.** The baseline declares both columns on an empty table. No invitation exists that has to keep working.

**With live data.** (The Prisma model is `Invitation` but its table is `invitations`, through `@@map("invitations")`, so every statement below names `"invitations"`. The simulation used a mock table called `Invitation`.) Every invitation already emailed carries an old id in its link, and that link has to keep working until the invitation expires. Two orderings fail, and both were reproduced on a throwaway PostgreSQL 17.11 (the negative controls N1 and N2 in the table below):

- **Writers before readers.** A new writer emails a random-token link while an old reader can still serve preview or accept. The old lookup is by id only, so it finds 0 rows and the invitee is told the link is invalid. During a rolling deploy the old and new instances run together, so this window exists unless every reader accepts both formats before any writer mints a token.
- **The check before the backfill.** With `CHECK ("token" IS NOT NULL) NOT VALID` installed first, accepting a legacy invitation whose token is still null fails, because the accept claim updates the row and the check is evaluated on every updated row. The same update succeeds once the row is backfilled. A check also cannot be a fence for rows nobody has updated yet.

The order that avoids both is three deploys around one backfill, with the constraint last.

1. **Expand.** Add `token text`, nullable, and a unique index on it built concurrently (entry 12). A unique index allows many nulls, so existing rows are fine. Backfill nothing yet.
2. **Deploy 1: every reader and every link builder is token-aware.** This is the step the rest depends on, so it carries a checklist. A reader must accept both formats, and nothing may rebuild a link from the row id, because after deploy 2 the dual reader deliberately refuses the id of a row that has a token. The lookup becomes `WHERE token = $1 OR (token IS NULL AND id = $1)`, the second branch limited to null-token rows so that a new row's version 7 id can never act as a token. Preview's `isId(token)` check must also accept the random token's format (32 random bytes, url-safe, which is not an id). Roll it out completely first: no instance, queued job or hot-standby build that does only an id lookup may still be able to serve preview or accept (`docs/deployment/emergency-failback-runbook.md` covers the standby). Nothing mints a token yet, so this deploy changes no email. The checklist, from a search of `app`, `lib`, `components` and `hooks` for every place that builds, carries or returns an invitation link or its id:

   | Place                                                                                                                         | Today                                                                                      | Deploy 1 change                                                                                                                                                  |
   | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `GET /api/invitations/preview`                                                                                                | `isId(token)`, then `where: { id: token }`                                                 | dual lookup; accept the token format                                                                                                                             |
   | `POST /api/organizations/invitations/accept`, lookup                                                                          | `where: { id: invitationId }`                                                              | dual lookup; claim by the **resolved** row's id                                                                                                                  |
   | accept, `ONBOARDING_REQUIRED` response (`gateHref`)                                                                           | callback built from `inv.id`                                                               | build the callback from the **presented** value (`invitationId` from the body), so the invitee returns to the link they opened                                   |
   | accept, audit, webhook and notification payloads                                                                              | `invitationId: inv.id`                                                                     | none: a row id is an identifier, not a link                                                                                                                      |
   | `lib/enterprise/invitations.ts`, the `inviteUrl` for the bell, the email and the Novu payload, on both first send and re-send | `/organizations/invite/${record.id}`                                                       | build from one helper that returns `token ?? id`, so a legacy row keeps an id link and a row with a token gets the token link; switches to the token in deploy 2 |
   | the Members page "Copy link" (`MemberInvitationsPanel.tsx`)                                                                   | builds the URL in the browser from the row id                                              | stop building it: show a server-provided, token-aware `inviteUrl` from the same helper, returned by the organisation's invitation list route                     |
   | `GET /api/organizations/[orgId]/invitations` (list)                                                                           | returns `id` and no link                                                                   | add the server-built `inviteUrl` for the admin who can already copy the link today                                                                               |
   | `GET /api/organizations/[orgId]/invitations/[invitationId]` (detail)                                                          | returns the whole row                                                                      | none, but note that the row now includes `token`, which is an admin-only secret; keep it admin-only                                                              |
   | `GET /api/user/pending-invites`                                                                                               | returns `invitationId` (the row id)                                                        | if any client uses it as the link or as the accept body, return the token too and use that; the web onboarding form reads only the organisation name and role    |
   | the invite page (`app/organizations/invite/[token]/page.tsx`) and `OnboardingWizard.tsx`                                      | carry the value from the URL through preview, the onboarding callbacks and the accept body | verify they keep the presented value and never substitute an id                                                                                                  |
   | rows already staged: bells, emails and Novu payloads with an id link                                                          | id links                                                                                   | nothing to change: those links resolve through the dual reader, and after the backfill every id equals its token                                                 |
   | the mobile repository's invitation screens                                                                                    | not inspected here                                                                         | check before deploy 2 whether it builds or accepts invitation links                                                                                              |

   Nothing else reads an invitation by link: `lib/sso/jit-membership.ts` finds by email and status, the expiry sweep in `lib/auth/cleanup-auth-tokens.ts` updates by status and date, and `POST .../members/bulk-import` returns the row id as an admin handle.

3. **Deploy 2: writers mint tokens.** Only now do new invitations get a random token, a version 7 id and a link built from the token. A token link can only reach a reader from deploy 1.
4. **Drain the old writers, then backfill every row.** Wait until no instance or job older than deploy 2 can create an invitation. Invitations are created only by the organisation invitation routes and bulk import, which OFFLINE refuses (it denies every non-exempt API), so no fence on the exempt routes is needed here; the final read in step 5 is what catches a straggler. Then, in batches with the predicate repeated, `UPDATE "invitations" SET token = id WHERE token IS NULL`. Every status gets a token (pending, expired, accepted, cancelled), so every link already in an inbox resolves and the column can be required. Reusing the old id is safe because it was already the secret.
5. **Verify zero nulls over the whole table, then add the constraint.** `SELECT count(*) FROM "invitations" WHERE token IS NULL` returns 0 with no status filter. Only then add `CHECK ("token" IS NOT NULL) NOT VALID`, run `VALIDATE CONSTRAINT` (which fails if a straggler slipped a null row in between, in which case backfill again and validate again), `SET NOT NULL` (which skips its scan because the check is validated), and drop the check (entry 11).
6. **Deploy 3: readers go token-only.** Remove the id branch. Every old link still resolves, because its token equals its old id. Old rows keep their ids. A row whose token equals its id keeps that id as a live secret until the invitation is accepted or expires; only rows created from deploy 2 on have a version 7 id that is not a secret.

**Why the check goes last (the alternative was considered).** The other way to make the fence safe is for transitional code to fill `token` on every update of a legacy row before the check exists. That needs every path that updates an invitation (accept, expiry, cancel, resend) to carry the fill, and one missed path fails a user's accept at the constraint. Draining, backfilling and verifying first means the constraint is installed on a table with no null row and no writer that can make one, so it can only reject a real bug.

**Lock.** `ADD COLUMN` takes `ACCESS EXCLUSIVE` for microseconds, the unique build takes `SHARE UPDATE EXCLUSIVE`, and the `NOT VALID` check takes `ACCESS EXCLUSIVE` for an instant with no scan (entries 3, 11 and 12). No table rewrite.

**Rollback, by phase.** The writers of deploy 2 omit the token on insert, so a revert is only safe if the database will accept that. Work backwards from where the rollout got to, and always put the readers back to dual before anything else.

| Rollout reached                     | Rollback                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expand only                         | Drop the index and the column. Nothing reads them.                                                                                                                                                                                                                                                                                 |
| Deploy 1 (readers dual)             | Revert the readers freely: no token row exists yet.                                                                                                                                                                                                                                                                                |
| Deploy 2, before the backfill       | Revert the writers alone. The readers stay dual, so rows that already have a random token keep resolving, and the old writers create null-token rows that the dual readers resolve by id and the backfill later closes.                                                                                                            |
| The check or `NOT NULL` is in place | **Drop `NOT NULL` (and the check, if it is still there) before the old writers run again**: `ALTER TABLE "invitations" ALTER COLUMN token DROP NOT NULL`. Otherwise the old writer's next insert fails with `23502 null value in column "token" violates not-null constraint`, which is reproduced below. Then revert the writers. |
| Deploy 3 (readers token-only)       | **Restore the dual readers first.** Then drop `NOT NULL`, then revert the writers, in that order. A token-only reader cannot resolve a null-token row an old writer creates.                                                                                                                                                       |

Two rules hold in every phase. Never null, regenerate or rewrite an issued token: the link is in an inbox. And never revert the readers to id-only while any row holds a token other than its id, because those links would stop resolving; if that is unavoidable, cancel and re-send those invitations and say so in the change. The column and its unique index are harmless to leave in place.

**The sequence run as SQL.** The four actors were simulated on a throwaway PostgreSQL 17.11: an old reader (id only), a dual reader, an old writer (null token, link is the id), and a new writer (random token). At each step every link ever emailed was resolved with every reader generation that is live at that step, and legacy and new-token links were accepted. The onboarding callback, the Copy link and every rollback phase were run too. 36 checks passed, 0 failed, and no write failed anywhere except where a negative control expects it.

| Step                                                    | Readers live          | Writers live   | What was checked, all passing                                                                                                                |
| ------------------------------------------------------- | --------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| S0 legacy world                                         | old                   | old            | every issued link resolves (legacy pending, accepted, expired)                                                                               |
| S1 expand                                               | old                   | old            | the column and unique index do not disturb old readers or writers                                                                            |
| S2 deploy 1 rolling                                     | old and dual          | old            | every link resolves under both readers; accepting a legacy link works through the old and the dual accept                                    |
| S3 deploy 1 complete                                    | dual                  | old            | a row an old writer creates with a null token resolves through the id branch                                                                 |
| S4 deploy 2 rolling                                     | dual                  | old and new    | a new random-token link resolves; a null-token legacy row accepts with no check present; a version 7 row id is not usable as a token         |
| S4 onboarding callback                                  | dual                  | old and new    | a callback built from the presented token resolves; one built from the row id of a token row does not (negative)                             |
| S4 Copy link                                            | dual                  | old and new    | the server-built `coalesce(token, id)` link resolves for a token row and for a legacy row; the browser-built row-id link does not (negative) |
| Rollback after deploy 2, before backfill                | dual                  | old (reverted) | an old writer inserts a null-token row; every issued link still resolves                                                                     |
| S5 drain, backfill, check                               | dual                  | new            | zero null tokens over every status; after the check is installed a backfilled legacy row still accepts and a new row still inserts           |
| S6 validate, `NOT NULL`                                 | dual                  | new            | every link still resolves                                                                                                                    |
| S7 deploy 3                                             | token only            | new            | every link, old and new, resolves by token; a new link accepts                                                                               |
| R1 revert writers while `NOT NULL` is active (negative) | token only            | old (reverted) | the old writer's insert fails with `23502`                                                                                                   |
| R2 dual readers restored first                          | dual                  | new            | every link resolves                                                                                                                          |
| R3 `NOT NULL` dropped, then writers reverted            | dual                  | old            | the old writer's insert succeeds; every link resolves; a snapshot comparison shows no issued token was nulled or rewritten                   |
| R4 rolled forward again                                 | dual, then token only | new            | backfill and `NOT NULL` again; every link resolves under both reader generations                                                             |
| N1 writers before readers (negative)                    | old                   | new            | an old reader finds 0 rows for a random-token link                                                                                           |
| N2 check before backfill (negative)                     | dual                  | old            | accepting a null-token legacy row is refused by the check, and succeeds once backfilled                                                      |

## 10. Dropping dead columns and models

> **Not yet rehearsed: post-launch.** Re-review and rehearse before the first live-data change after launch (#3333).

**Here.** The schema audit decisions drop what no one reads: the replay-resale model `RecordingPurchase` and 14 listing columns on `Recording`, 11 dead tax columns on `ConsultantProfile` (including the cleartext `panNumber`), the 22 `currency` columns on INR-only models, `lutValidUntil` and others. They land in the cutover baseline, so the new database simply has no such object. The audit also records two freeze-list drops that were wrong and are **kept**.

**With live data.** Dropping is three separate releases, never one (`change-catalog.md`, "Removing things").

1. **Stop reading.** Deploy. Confirm with a search of code, raw SQL, the sidecars, reports and the mobile backend's copy of the schema.
2. **Stop writing, then mark `@ignore`** so the regenerated client no longer selects the column. A column dropped while a deployed client still lists it fails every read of that model with `P2022` (`expand-contract.md`, "The Prisma Client contract rule"). Wait for the retention window, because a queued job or retried webhook can still carry the old shape.
3. **Drop** in its own contract migration, after a backup.

What is different about live data is what the column holds. A column of personal data such as `panNumber` is nulled in batches (`UPDATE … SET "panNumber" = NULL WHERE "panNumber" IS NOT NULL`, restartable) before it is dropped, and the backups that still hold it have a retention period that is part of the decision (`/compliance`). A model that holds money or tax records is archived (`CREATE TABLE … AS SELECT`, or a dump) and kept until compliance says the retention period has passed. Dropping `RecordingPurchase` with real purchases in it would discard receipts. Before dropping a table, drop the foreign keys that point at it, in the same transaction.

**Lock.** `DROP COLUMN` takes `ACCESS EXCLUSIVE` for microseconds and did not rewrite the table in the test (the column is only hidden; the space is reclaimed later). `DROP TABLE` takes `ACCESS EXCLUSIVE` and cannot be undone.

**Rollback.** None after step 3. That is why step 2 waits.

## 11. Adding `NOT NULL`, `CHECK`, foreign key and unique constraints

**Here.** The sidecars add a constraint `NOT VALID` and validate it straight away in the same file, because the tables are small or empty (for example `occurrence_confirmed_requires_consultant_chk` in `prisma/sql/check-constraints.sql`). The audit's accepted items go the same way into the baseline: checks for basis points between 0 and 10,000, money at or above zero, end after start, new foreign keys, `Cascade` becoming `Restrict`, one default payout account per expert, and length limits. The baseline builds an empty database, so nothing is validated against old rows.

**With live data.** Two statements, in two transactions, so that the expensive half runs under a weak lock. All of this was read from `pg_locks` in the test.

| Statement                                               | Lock                                                             | Scans the table |
| ------------------------------------------------------- | ---------------------------------------------------------------- | --------------- |
| `ADD CONSTRAINT … CHECK (…) NOT VALID`                  | `ACCESS EXCLUSIVE` on the table, for an instant                  | no              |
| `ALTER TABLE … VALIDATE CONSTRAINT …`                   | `SHARE UPDATE EXCLUSIVE` on the table                            | yes             |
| `ADD CONSTRAINT … FOREIGN KEY … NOT VALID`              | `SHARE ROW EXCLUSIVE` on **both** tables                         | no              |
| `VALIDATE CONSTRAINT` on that foreign key               | `SHARE UPDATE EXCLUSIVE` on the child, `ROW SHARE` on the parent | yes             |
| `ALTER COLUMN … SET NOT NULL`, no proving check         | `ACCESS EXCLUSIVE`                                               | yes             |
| `ALTER COLUMN … SET NOT NULL`, with a validated `CHECK` | `ACCESS EXCLUSIVE`, for an instant                               | no              |

The manual says a `NOT VALID` constraint is still enforced for new inserts and updates and that validation "acquires only a `SHARE UPDATE EXCLUSIVE` lock". It also says `SET NOT NULL` skips the scan "if a valid `CHECK` constraint exists … which proves no `NULL` can exist". The test showed both sides with `client_min_messages = debug1`: with a validated check the server said "existing constraints on column … are sufficient to prove that it does not contain nulls", and without one it said `verifying table`.

```sql
-- A basis-points check on a live table, in two transactions.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "LicensedSeatConfig"
  ADD CONSTRAINT seat_overage_surcharge_bps_range CHECK ("overageSurchargeBps" BETWEEN 0 AND 10000) NOT VALID;
COMMIT;
-- later, outside any window:
ALTER TABLE "LicensedSeatConfig" VALIDATE CONSTRAINT seat_overage_surcharge_bps_range;
```

If the validate fails, the offending rows are still there and the constraint still guards new writes, so repair the data and validate again. Do not drop the constraint to make the error go away. Deleting duplicates inside a migration is how the wrong row is lost: find each group deliberately. For two default payout accounts for Hannah, a person decides which one stays, then the partial unique index is built concurrently (entry 12).

A `NOT NULL` also has a deploy-order rule: every deployed writer must already populate the column, or the first request from an old instance fails at the constraint.

**Replacing a foreign key** (for example `Cascade` to `Restrict`): in one transaction, drop the old constraint and add the new one `NOT VALID`, so there is no instant without a guard. Validate afterwards. Index the child column first.

**Length limits.** `text` to `varchar(16)` rewrote the table in the test, and widening `varchar(16)` to `varchar(32)` did not. On a live table prefer `CHECK (length("col") <= 16) NOT VALID` plus `VALIDATE`, and treat the type change as a later cleanup.

**Enforcer after the cutover.** `CHECK` constraints and triggers are invisible to `prisma migrate diff`, so `scripts/ci/check-db-sidecars.ts` asserts that each one exists.

**Rollback.** `DROP CONSTRAINT`. It is instant, but the guard is gone from that moment and writes admitted in the gap may stop the constraint from validating again (`change-catalog.md`).

## 12. Index changes

**Here.** Indexes come from the schema through `db push`, which builds each under a `SHARE` lock that blocks writes. The partial and unique-with-predicate indexes live in `prisma/sql/*.sql` and are replayed. The audit accepts dropping 47 redundant indexes and adding 6 missing ones, as part of the baseline.

**With live data.** Every build on a populated table is `CREATE INDEX CONCURRENTLY`, in its own migration file with that single statement, outside a transaction. The manual says it "cannot" run in a transaction block, and the test returned `CREATE INDEX CONCURRENTLY cannot run inside a transaction block`. It takes `SHARE UPDATE EXCLUSIVE`, so reads and writes continue (confirmed in `pg_locks`). It also waits for every transaction that could still use the table. In the test a build sat in a lock wait on a virtual transaction id while another session held a transaction open. A long analytics query can therefore stall it, and a short `lock_timeout` turns that stall into an error.

`prisma/sql/support-auto-close-progress.sql` is the one sidecar already written this way. It adds a nullable column in a short wrapped transaction, builds the index concurrently outside any transaction with `SET lock_timeout = '5s'`, then raises an error unless `pg_index` reports it valid and ready.

A failed build leaves an `INVALID` index that still costs write throughput. A failed unique build also keeps rejecting conflicting writes (the manual says so, and the test left `big_k_uq` invalid after `Key (k)=(3) is duplicated`). So the recipe is always:

1. Run the concurrent build.
2. Check `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid`.
3. If invalid, `DROP INDEX CONCURRENTLY` it and rebuild. A later `CREATE INDEX IF NOT EXISTS` silently skips the invalid one.

To replace an index, including a partial index whose predicate must change (a predicate cannot be altered), build the new one first, confirm it is valid, then drop the old one with `DROP INDEX CONCURRENTLY`. Before dropping a "redundant" index, read `pg_stat_user_indexes.idx_scan` across a full business cycle. A unique constraint is built as a unique index concurrently and promoted with `ADD CONSTRAINT … UNIQUE USING INDEX` (`change-catalog.md`); a primary key promotes the same way (tested).

**Rollback.** Drop the new index concurrently. Dropping an old index is reversible only by a rebuild, which on a large table is the time you did not have during the incident.

## 13. Outbox table renames, and the status enum unification

> **Not yet rehearsed: post-launch.** Re-review and rehearse before the first live-data change after launch (#3333).

**Here.** Five tables became `<Thing>Outbox` (`EmailOutbox`, `EmailBatchOutbox`, `WebhookOutbox`, `StreamRevocationOutbox`, `VendorErasureOutbox`), each with `@@map` to its old table, and three drainer jobs became `drain-email-outbox`, `drain-webhook-outbox` and `drain-vendor-revocations` (`docs/decisions/2026-12-08-outbox-and-drainer-renames.md`). A job's name is its key in `lib/cron/cleanup-registry.ts`, its schedule entries, its `withCronLock` name and its `/api/cleanup/<job>` route. `SystemJobExecution` rows written under the old names were not rewritten, because the history is mock and a new name starts a new series. The status enum unification is **(planned)** and lands with the rebuild of the shared database.

**With live data.** An outbox table is not like other tables, because its rows are work owed: an email a learner is waiting for, a webhook a customer expects, a Stream access revocation, a vendor erasure that a privacy request requires. A rename must neither lose nor duplicate a row.

1. **Rename the table** as in entry 2, with the view left behind. Old drainer instances then keep working through the view while new ones use the table. A claim of the form `UPDATE … FROM (SELECT … FOR UPDATE SKIP LOCKED)` worked through the view in the test, but test the real drainer's query on a copy before relying on it.
2. **Rename the job as a separate release.** The lock that stops two runs of one job is keyed on the job's name. A drainer under the old name and one under the new name do not exclude each other. Let the old name's last run finish and release its lease before the first tick under the new name, or hold the drainers for the swap (OFFLINE holds every guarded job, section 1).
3. **Update everything keyed on the old name first:** monitors, heartbeats, alert rules, Sentry issue filters and saved searches (`docs/decisions/2026-12-08-outbox-and-drainer-renames.md` lists which exist). With live traffic they would otherwise alert on silence or stop matching.
4. **Keep `SystemJobExecution` history.** Do not rewrite it. Dashboards that group by name read both names for one retention window.

**The status unification is a meaning change, not a rename.** `OutboxStatus` maps `SUCCESS` and `SUCCEEDED` to `SENT`, keeps a terminal `FAILED`, and maps the old retry-table `FAILED` to `RETRY` because "the last attempt failed and the next is scheduled". On live data run the recipe in entry 6 per table (new enum, new column or new value, `CASE` backfill, rebuild the partial indexes that list statuses, switch the drainer, contract). Before the `CASE` runs, count `FAILED` rows with and without a `nextRetryAt`: a row with no scheduled retry is not "next is scheduled", and needs a decision rather than a mapping.

**Rollback.** Before the old job name is removed, the old registry entry can run again. Row states are reversible only if the old values were kept in the enum.

## 14. Sidecar function and trigger changes

**Here.** Every function in `prisma/sql/` now ends `SET search_path = public, pg_temp` (19 functions: 17 trigger functions and the helpers `assert_payment_legs_ok` and `assert_payment_refunds_within_amount`). The live database keeps the old unpinned functions until the owner re-applies the sidecars. `__tests__/db/sidecar-search-path.db.test.ts` fails when a PL/pgSQL function in `public` lacks the pin, and a test that exercises a sidecar function writes real rows in a rolled-back transaction, because a temporary table can no longer stand in for a real one (`docs/decisions/2026-12-08-sidecar-functions-pin-search-path.md`).

**With live data.** Replacing a function is not a data migration, and `CREATE OR REPLACE FUNCTION` took no table lock (tested). What changes with live data is the failure mode.

- **The new body runs on the next call, including inside transactions that began earlier.** A deferred constraint trigger such as `payment_amount_vs_legs` calls the function at `COMMIT`, so a transaction that started under the old body is judged by the new one.
- **A tightened guard checks new writes, not old rows.** Row triggers fire on writes. If the new body forbids what old data already contains, nothing complains until someone touches such a row. Run a read-only audit query over existing rows first (for the refund cap: refunds plus lost disputes against `Payment.amount`) and fix violations deliberately.
- **A trigger replacement must be atomic.** `CREATE CONSTRAINT TRIGGER` has no `OR REPLACE`, so the replacement is `DROP TRIGGER IF EXISTS` then `CREATE CONSTRAINT TRIGGER` in one `BEGIN … COMMIT`. Creating a trigger takes `SHARE ROW EXCLUSIVE` (tested), which blocks writes while it waits, so it needs a `lock_timeout` like any DDL. An ordinary trigger can use `CREATE OR REPLACE TRIGGER` on PostgreSQL 14 or later (this repository runs 15 and 17); on 12 or 13 use a transactional drop and create.
- **Pre-flight the pin.** For `search_path`, list the functions that still lack it before and after: `SELECT proname, proconfig FROM pg_proc WHERE pronamespace = 'public'::regnamespace`. The pin is safe only if the body resolves every name in `public` or `pg_catalog`.
- **One object per migration file** and idempotent, so a half-applied file is fixed by re-running it (`sidecars-as-migrations.md`).

**Rollback.** Re-apply the previous version of the function from version control. A replaced guard leaves no trace of the rows it admitted, so keep the audit query.

## 15. JSON payloads that store enum values or renamed keys

> **Not yet rehearsed: post-launch.** Re-review and rehearse before the first live-data change after launch (#3333).

This is the lesson of the learner-role rename, and it is the one a type checker cannot see. A `NotificationOutbox` row staged before the deploy keeps `uploadedByRole: "CONSULTEE"` in its `payload`. The relay forwards the payload as stored, and the synced Novu template for `document-uploaded` (`lib/novu/templates/b2c.ts`) compares `payload.uploadedByRole == 'LEARNER'`. So an old row does not fail: it renders the notice with the expert named as the uploader. Nothing errors, so nothing alerts.

**Here.** The pull request that renamed the role value lists owner steps to run after the deploy and before the Novu sync: a count, then one update of exactly the pending rows (the steps are in the notifications skill, "Before the learner role sync"). They are **pending until the owner verifies the rewrite and the sync**; this file does not record them as done. The fleet is paused before launch, so such rows would not have drained by themselves. A second case: an onboarding draft saved before the deploy carries `role: "CONSULTEE"` in its JSON, so `ONBOARDING_DRAFT_PAYLOAD_VERSION` in `utils/onboarding-draft.ts` moved from 1 to 2 and the reader quarantines older drafts instead of restoring them.

**With live data**, treat every stored JSON value and every vendor-side template as a **reader** that has to accept both spellings during the change.

1. **Inventory.** List every `json` and `jsonb` column (`SELECT table_name, column_name FROM information_schema.columns WHERE data_type IN ('json','jsonb')`), then every vendor-side reader: Novu templates, Resend templates, Stream and Razorpay metadata.
2. **Classify each.** In-flight work (an outbox row not yet sent) is rewritten. Terminal history (a sent row, an audit snapshot) is left alone and its reader tolerates both keys. A draft or cached form gets a payload version bump.
3. **Expand the readers first.** Change the template to accept both values before the deploy that starts writing the new one. The order used here (deploy, update rows, then sync the template) leaves a gap in which a new row carries `LEARNER` while the live template still compares the old value. With real users the template change goes first.
4. **Rewrite in batches**, with the predicate repeated in the `UPDATE` so a concurrent writer is skipped, not overwritten. Tested on ten mock rows:

```sql
WITH batch AS (
  SELECT id FROM "NotificationOutbox"
  WHERE "workflowId" = 'document-uploaded'
    AND status IN ('PENDING', 'RETRY', 'DEAD_LETTER')
    AND payload ->> 'uploadedByRole' = 'CONSULTEE'
  ORDER BY id LIMIT 1000 FOR UPDATE SKIP LOCKED)
UPDATE "NotificationOutbox" n
SET payload = jsonb_set(n.payload, '{uploadedByRole}', '"LEARNER"')
FROM batch
WHERE n.id = batch.id AND n.payload ->> 'uploadedByRole' = 'CONSULTEE';
```

Repeat until it reports 0 rows. A zero is not proof, because `SKIP LOCKED` returns nothing when every candidate row is momentarily locked. After the last writer and relay of the old value is drained, count the rows that still match **without** `SKIP LOCKED`, rewrite any that remain, and compare the total with the earlier count before removing the tolerant template. `SENT` rows are never re-sent, so they are left alone, and `transactionId`, the dedupe key, is a stored column and does not change.

5. **Contract.** After the retention window, simplify the template to the new value and remove the tolerant reader.

A stored request body follows the same rule with a reader, not a rewrite: `renamedBodyKeys` in `lib/backoffice/ops-action-log.ts` maps an old key to its new name when a stored proposal is approved (entry 7.1).

**Rollback.** A rewritten row is rewritten back by the same statement in reverse. Keep the count query and its output with the change.

## 16. Cache key versioning

**Here.** The cached expert card, program and home readers carry a shape version in their `keyParts`: `["curated-experts", "v3"]`, `["top-experts-in-domain", "v3"]`, `["default-consultants-page", "v3"]` in `lib/data/explore-experts.ts`, `["curated-programs-newest", "v2"]` and `["curated-programs", "v2"]` in `lib/data/explore-programs.ts`, and `["home-experts", "v3"]` in `lib/data/home.ts`. Renaming plan `price` to `pricePaise` changed the cached value's shape. Next.js builds the `unstable_cache` key from the function's own text, the key parts and the arguments, and the Data Cache persists across deployments. The function text did not change, because the rename happened inside a shared `select` the function references. So a new renderer could be handed an entry that still had `price`. The tags and windows were left untouched, so every existing `revalidateTag` still purges. `__tests__/explore/data-cache-shape-version.test.ts` seeds an old-shape entry under each old key and calls each reader. The rule is written in `.claude/skills/nextjs/SKILL.md`.

**With live data**, the mechanism is the same, but the entry is not a mock: a stale shape reaches real visitors. The recipe does not change, which is why it is worth stating for every renamed field that appears in a cached value.

1. Find every cached reader that returns a renamed or reshaped field (`rg -n 'unstable_cache' lib app`).
2. Bump the shape version in the **same pull request** as the reshape. Never edit the key part without a reshape, which only discards a warm cache.
3. Keep the `tags`, so purges still reach the new entries.
4. Add the test that seeds the old shape.

Redis holds no shape caches here (it is for rate limits, maintenance state and short mutexes), so the Data Cache and the rendered pages are the surfaces. Rendered HTML is purged by `revalidatePath` after the commit, as `.claude/skills/nextjs/SKILL.md` says.

**Rollback.** Reverting the pull request restores the old key part, whose entries still have the old shape, so the old code reads consistent data. Entries under the new key part are simply never read.

## 17. Wire-key and value changes without an alias: versioned clients

> **Not yet rehearsed: post-launch.** Re-review and rehearse before the first live-data change after launch (#3333).

**Here.** The rule for renames B and C is no alias and no redirect: a JSON or query key that mirrors a renamed schema field, an enum value or a model moves in the same pull request, with its route, its schema and every caller. The reason is that the platform has no live traffic. Each pull request posts an old-to-new table for the mobile repository. Examples: `price` became `pricePaise`, `consulteeProfileId` became `learnerProfileId`, and the role value `"CONSULTEE"` became `"LEARNER"` in every response that carries a role. A browser tab opened before the deploy keeps its old bundle until it reloads. A request that still sends the old billing-account key is refused with 400.

**With live data** an installed mobile build cannot be updated by a deploy. It keeps sending the old key and comparing the old value for as long as its users do not update, which is weeks. A rename without an alias is then an outage for those users. There are five tools; use the lightest that fits.

1. **Accept both on input.** A Zod preprocess maps the old key to the new one for the life of the old clients. This is the `renamedBodyKeys` pattern, applied to live requests and not only stored ones.
2. **Emit both on output** for a deprecation window: the new key and, beside it, the old key with the same value. Remove the old key when telemetry shows the old clients are below a threshold you chose.
3. **Version the route** (`/api/v2/…`) when the shape changes too much to carry both. Old clients stay on v1, which is frozen except for security fixes.
4. **Branch on a client version header.** The server picks a serializer per version. This is the way to keep emitting `"CONSULTEE"` to old builds and `"LEARNER"` to new ones when a value, not a key, changed.
5. **Set a minimum supported version and refuse older builds with a clear status** after a long grace period, once the first four have run long enough.

Nothing in this repository reads a client version today (a search of `lib`, `app`, `docs` and `middleware.ts` for a version header or a minimum-version gate finds none), so options 2 to 5 are **(planned)** and need telemetry first: count requests per client version before choosing a window. The mobile backend's direct database reads add a second coupling. A column rename (entry 3) or a value change (entry 6) changes what it reads without any request changing, so its schema sync is part of the contract step, not a follow-up.

**Rollback.** Dual input and dual output make the rename reversible by deploy alone. Without them it is not reversible once the new build is live.

## 18. This repository: what ran with mock data

Every row of the production-bound database today is seed data. `prisma db push` is the only way the schema changes, the sidecars are replayed, and the cutover rebuilds the database from a history of versioned migrations. Production is today's shared project, wiped, upgraded from Postgres 15 to 17 while empty and built from that history (owner decision of 11 December 2026), and `familiarise-e2e`, already on PostgreSQL 17, becomes the development project. So the changes below were all made with **no data to migrate**. The first change made after real customers exist must not copy any of them.

| Change                                                                                             | What ran here                                                                                                                                               | Why it was safe here                                                                       | Live-data entry |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------- |
| Model and table renames (rename C words 1, 2 and 3 pull request 1; the outbox tables in rename D1) | `@@map` to the old table; no DDL                                                                                                                            | The maps vanish when the baseline is built with the real names                             | 2, 13           |
| Field and foreign-key renames (rename B groups 1, 2a, 2b, 3 and 5; rename C word 2 pull request 3) | `@map` to the old column; no DDL                                                                                                                            | Same                                                                                       | 3, 4, 7.1       |
| `Paise` renames, group 4 (earnings, payouts, tax records)                                          | **(planned)**: seven columns, no `@map`; the baseline declares the final names                                                                              | Same                                                                                       | 7.1             |
| Enum type renames (`PlatformRole`, `OrgRole`, the newsletter enums)                                | `@@map` to the old type                                                                                                                                     | Same                                                                                       | 5               |
| Enum value rename `CONSULTEE` to `LEARNER`                                                         | `@map` on the value; stored value kept; the owner's one-time rewrite of pending notice rows and the template sync are pending until the owner verifies them | Nothing real was waiting to drain, because the fleet is paused before launch               | 6, 15           |
| `creditBudgetPerCycle` from `Int` rupees to `BigInt` paise                                         | **(planned)**: a column in the baseline                                                                                                                     | An empty table                                                                             | 7.2             |
| `timestamp` to `timestamptz(3)`, true dates to `date`                                              | **(planned)**: the baseline declares the final types; the in-place `ALTER` was rejected                                                                     | The database is rebuilt, so there is no rewrite and no lock                                | 8               |
| Ids to UUIDv7, the `uuidv7()` sidecar, and the invitation token                                    | **(planned)**: reseed with `uuid(7)` defaults and `@db.Uuid`; format-agnostic code is on `dev`                                                              | Ids cannot be cast, and no external system holds a real id                                 | 9, 9.1, 9.2     |
| Dead columns and models, constraints, indexes from the schema design audit                         | **(planned)**: absent from, or added by, the baseline                                                                                                       | Nothing to preserve, validate against or build concurrently                                | 10, 11, 12      |
| Outbox status enum unification (D2)                                                                | **(planned)**: with the rebuild                                                                                                                             | No in-flight rows of value                                                                 | 13              |
| Sidecar `search_path` pin                                                                          | Edited in `prisma/sql/`; live functions change when the owner re-applies the sidecars                                                                       | Applying it is cheap and reversible                                                        | 14              |
| Cache key versions, wire-key renames without an alias                                              | Shipped as code; no alias, no version gate                                                                                                                  | No live traffic and no installed app                                                       | 16, 17          |
| Runtime-only decisions (the Postgres pool contract, the 15-second maintenance convergence)         | Code and configuration; no data moved                                                                                                                       | They change behaviour, not rows. The maintenance phases are the window lever of section 1. | 1               |

Three shortcuts to refuse by name when the data is real:

- **The one-step rename with a map as the finish line** is fine on live data only as a deliberate permanent state (entries 2, 3, 5 and 6). It is not a migration.
- **Reseed to change a type or an id.** Reseeding is the only reason entries 8 and 9 are cheap here. With live rows each of them is a shadow-column swap, and the id swap needs a window and a permanent map.
- **No alias on the wire.** It is a pre-launch rule. After launch, entry 17 applies and the rule in the two decision records has to be reversed in a new record.

When a change is made after launch, add its entry to this file in the same pull request as the decision record, with what ran and what the live-data version would have been.

## Sources

- [PostgreSQL 17 ALTER TABLE](https://www.postgresql.org/docs/17/sql-altertable.html): the default `ACCESS EXCLUSIVE` lock, `ADD FOREIGN KEY` at `SHARE ROW EXCLUSIVE`, `VALIDATE CONSTRAINT` at `SHARE UPDATE EXCLUSIVE`, `NOT VALID`, `SET NOT NULL` skipping the scan, `ADD COLUMN` with a constant default, type-change rewrites, and `RENAME`.
- [PostgreSQL 17 CREATE INDEX](https://www.postgresql.org/docs/17/sql-createindex.html): building indexes concurrently, the transaction-block restriction, waiting for older transactions, and invalid indexes.
- [PostgreSQL 17 explicit locking](https://www.postgresql.org/docs/17/explicit-locking.html): what each table-level lock conflicts with.
- [PostgreSQL 17 ALTER TYPE](https://www.postgresql.org/docs/17/sql-altertype.html): `ADD VALUE` inside a transaction, `RENAME VALUE`, `RENAME TO`, and the absence of a drop-value form.
- [PostgreSQL 12 release notes](https://www.postgresql.org/docs/release/12.0/): `timestamp` and `timestamptz` without a rewrite when the session zone is UTC.
- The decision records `docs/decisions/2026-12-07-money-fields-paise-suffix.md`, `docs/decisions/2026-12-08-domain-vocabulary-rename.md`, `docs/decisions/2026-12-08-outbox-and-drainer-renames.md`, `docs/decisions/2026-12-08-sidecar-functions-pin-search-path.md`, `docs/decisions/2026-12-08-schema-audit-live-bugs.md` and `docs/decisions/2026-12-08-pg-pool-runtime-contract.md`, and `docs/decisions/2026-12-08-maintenance-phase-convergence.md`.

Related issues: #3265 (the infrastructure tracker), #3178 (timestamps), #3184 (ids), #2077 (the schema design audit), #3034 (the vocabulary rename).

## Deprecated & Superseded Approaches

Each item below was the right answer for a database that holds no real data. Recognise it, and do not carry it into a change made after launch.

- **Reset and reseed as the way to change the schema.** This is the pre-launch posture, kept only while every row is seed data. The entries above are the posture after launch, and the shortcut list in section 18 names what must not be carried over.
- **"No backfill migrations".** The additive-column notes in `docs/prisma/README.md` say no backfill is written and every reader treats `NULL` as a row written before the column existed. That is a seed-data rule. With live rows a nullable column that a reader will later require needs the batched backfill and the equality check in entry 3, or an explicit reader fallback that is kept on purpose.
- **"Do not write a data migration for existing rows."** The line in `this-repo.md` applies until the cutover, because no existing row is worth keeping. After the cutover every destructive entry above is a data migration, and it is written, rehearsed on a restore and reviewed like any other change.
- **The additive-only banner as a substitute for a plan.** The banner at the top of `prisma/schema.prisma` forbids renames, drops and type changes. The train made renames anyway by moving the name into `@map` and `@@map`, which changes the client and the wire but not the database. That is a naming convenience, not a migration technique, and entries 2 and 3 say what a real rename costs.
- **Baselining the shared project and marking the baseline applied.** The 23 October 2026 cutover plan (`docs/prisma/02-schema-freeze-and-migration-cutover.md`) keeps the live shared database and tells it the baseline is already applied with `migrate resolve --applied`. That is the live-data route into versioned migrations and is still correct for a database that must be kept. The owner's decisions of 7 and 8 December 2026 superseded it, and the decision of 11 December 2026 settles the shape: the shared project is wiped and built from the history as production, and `familiarise-e2e` becomes development. The plan's freeze table is replaced by the schema design audit decisions.
- **An in-place `ALTER COLUMN … TYPE timestamptz USING … AT TIME ZONE 'UTC'` for every plain column.** The original timestamp issue proposed it. The decision of 7 December drops it, because the cutover rebuilds the database. Entry 8 keeps it as route A for a small live table.
- **Keeping existing ids as text and converting nothing.** The 3 December decision said not to convert ids. The 7 December decision reverses it for the rebuilt database. Entry 9 keeps the same idea as option 1 for a database that cannot be rebuilt.
- **A plain `SET lock_timeout` at the top of a migration.** An older note in `prisma-mechanics.md` suggests it. A plain `SET` outlives the file and leaks into the next migration in the same run, so the cutover tooling **(planned)** uses `SET LOCAL` inside an explicit transaction.
- **The `InPaise` suffix** for money fields, named in an earlier issue and decided stale on 2 December 2026 in favour of `Paise`.
- **A wire alias for a renamed key.** Rejected before launch because nothing old is installed. It becomes the first tool in entry 17 the day an app is in users' hands.
