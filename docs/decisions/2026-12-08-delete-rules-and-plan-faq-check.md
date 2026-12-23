# ADR: Evidence relations restrict deletes, audit tables guard their facts, a FAQ has one plan, and the credit budget is paise

- **Status**: Accepted on 8 December 2026 (owner decision, tracker issue #3265, row "#2922"); the audit guards, the scrub change and the credit budget were decided on 9 December. It ships on the cutover baseline branch, not on `dev`.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: `prisma/AGENTS.md`; `.claude/skills/schema/references/this-repo.md` ("Delete rules"); `docs/prisma/00-schema-map.md` sections 22 and 23; `docs/support/08-privacy-and-retention.md`; `docs/decisions/2026-12-07-money-fields-paise-suffix.md`; `docs/api/wire-change-ledger.md` section 4.6; the cutover plan in `docs/prisma/02-schema-freeze-and-migration-cutover.md`.

## Context

A foreign key's `onDelete` action decides what the database does to child rows when a parent row is deleted. Seven relations cascaded onto session and evidence rows that the earlier freeze list does not cover:

| Relation                             | What dies with the parent                           | Does code delete the parent?                                                                                                                  |
| ------------------------------------ | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `InvoiceLineItem.invoice`            | The invoice's lines                                 | No. `OrganizationInvoice` is itself restricted by its billing account and organization.                                                       |
| `IncidentRemedy.incident`            | The remedy record of an outage                      | No code deletes a `PlatformIncident`.                                                                                                         |
| `IncidentRemedy.occurrence`          | The same record, when its session is deleted        | Yes: a re-plan hard-deletes sessions (`lib/booking/allocation/commit/release-tentative.ts`). One of its three delete paths did not refuse it. |
| `SupportCaseEvent.supportCase`       | A case's audit trail                                | Only through a user's hard delete, which cascades the person's cases.                                                                         |
| `ModerationAction.report`            | The audit row of a moderation act                   | Only through a user's hard delete, which cascades the reports they filed or that name them.                                                   |
| `AppointmentOccurrence.appointment`  | Every session of a booking                          | Yes, on purpose: a re-plan deletes an appointment left with no session and no payment.                                                        |
| `AppointmentParticipant.appointment` | The seat rows, which the re-plan returns to re-seat | Yes, by the same delete.                                                                                                                      |

`PlanFaq` has four nullable plan ids, and its twin `PlanMaterial` has a CHECK that exactly one is set. `PlanFaq` had none.

Five tables read like audit logs and had no guard: `ops_action_logs`, `OrgAuditLog`, `SupportCaseEvent`, `ModerationAction` and `TdsRate`. Current code changes rows in four of them on purpose, so a plain refuse-everything trigger would break retention and enforcement; each trigger therefore names what its writers need.

`CreditPoolConfig.creditBudgetPerCycle` was an `Int` in whole rupees ("1 credit = ₹1"), and every reader multiplied it by 100.

## Decisions

1. **The first five relations become `onDelete: Restrict`.** A parent with children cannot be deleted; the delete fails loudly (SQLSTATE 23001, which Prisma reports as P2003 and `isForeignKeyViolation` recognises) instead of silently destroying evidence.
2. **The appointment pair keeps `Cascade`, with a comment on each relation.** A re-plan hard-deletes an appointment that has no session and no payment, and the seat rows go with it. Switching to `Restrict` would force that code to delete the seats by hand for no protection: the delete already refuses an appointment a payment points at, and the pair never held evidence the appointment did not.
3. **Every code path that could now meet a Restrict refuses first.**
   - `release-tentative.ts`: the in-progress path treats a future session that carries an incident remedy as protected, as the full-replacement path already refused it.
   - `supportRetainedHistoryCount()` counts a case with events, and moderation actions on a report the person filed or that names them, so an erasure of such an account takes the scrub path instead of failing at the hard delete.
   - The scrub path clears free text only (decision 8).
   - `purge-unverified-users` spares users who filed or are named in a moderation report.
   - The other user-delete callers (`discardUnfinishedSsoUser`, the operator-creation rollback) act on a row created seconds earlier, which cannot own a case or a report.
4. **`PlanFaq_single_plan_fk_check`** is added to `prisma/sql/check-constraints.sql`: `num_nonnulls("consultationPlanId", "subscriptionPlanId", "webinarPlanId", "classPlanId") = 1`. The column is still named `subscriptionPlanId` in the database, because the mentorship rename keeps the old column until the cutover. Plans create FAQs only through a nested create, so a row always has one parent.
5. **Each audit table gets a guard trigger** in `prisma/sql/check-constraints.sql`, one function per table, each ending `SET search_path = public, pg_temp`. A trigger refuses a change to the audit facts and allows only what a writer needs. A foreign key that is `ON DELETE SET NULL` runs as an UPDATE of that column, so the guards let such a column become NULL.

   | Table              | UPDATE allowed                                                        | DELETE allowed                                                                           | Writers and deleters                                                                                                                                                                                             |
   | ------------------ | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `ops_action_logs`  | `after`; `actorUserId` to NULL                                        | Rows older than 2 years                                                                  | `lib/backoffice/ops-action-log.ts` settles a REQUESTED row; `lib/cron/admin-run-requests.ts` settles a run request; `scripts/cleanup/prune-audit-logs.ts` deletes past the 8-year money and 2-year other windows |
   | `OrgAuditLog`      | none                                                                  | Rows older than 2 years, or inside a transaction that sets `familiarise.org_audit_purge` | `prune-audit-logs.ts` (8 and 2 years by category); the shell-organization hard delete in `app/api/organizations/[orgId]/route.ts` sets the flag                                                                  |
   | `SupportCaseEvent` | `note` to NULL; `actorId` to NULL                                     | never                                                                                    | `lib/support/evidence-retention.ts` clears `note`; no code deletes an event                                                                                                                                      |
   | `ModerationAction` | `sideEffects`; `notes`, `reviewId`, `feedbackId`, `takenById` to NULL | never                                                                                    | `lib/moderation/side-effects.ts` and `scripts/cleanup/retry-moderation-enforcement.ts` write `sideEffects`; the erasure scrub clears `notes`                                                                     |
   | `TdsRate`          | none                                                                  | never                                                                                    | only the seed writes rows, now insert-if-absent (`createMany` with `skipDuplicates`)                                                                                                                             |

   The 2-year floor is the shortest retention window, so the trigger needs no session flag for retention. The organization flag is transaction-local (`set_config(..., true)`), so it cannot leak through the transaction pooler.

6. **`creditBudgetPaise BigInt`** replaces `creditBudgetPerCycle`, with no `@map`, because the stored unit changes: the value is the old rupees times 100. The money result extension maps it to a number, the sidecar CHECK `credit_pool_config_pricing_sane` reads the new column and enforces the same rule as the API (at least 100 and a multiple of 100), so a direct write cannot store what the routes refuse, the seed writes `10_000 * 100`, the three program routes and their Zod schemas take `creditBudgetPaise` (minimum 100, the old minimum of one credit, and a multiple of 100 so the editor, which shows whole credits, can load and save every stored value; the old key is refused explicitly, because Zod would otherwise strip it and drop the amendment), and the readers lost their `× 100`. The programs form still takes credits; `lib/enterprise/program-commercial-fields.ts` turns them into paise. There is no data migration because the cutover reseeds. `docs/api/wire-change-ledger.md` section 4.6 records the key and unit change for the mobile app, which must multiply the old value by 100.
7. **The DB tier proves it.** `__tests__/db/baseline-integrity.db.test.ts` reads each foreign key's delete action from `pg_constraint`, deletes a real case and a real report and expects the refusal, and inserts FAQs with zero, one and two plans. `__tests__/schema/delete-actions.vt.test.ts` pins the schema text. `__tests__/db/audit-guard-triggers.db.test.ts` writes real rows in a rolled-back transaction for each guard: a forbidden column update fails, an allowed one passes, and each delete path behaves as the table above says. `__tests__/enterprise/credit-budget-paise-contract.test.ts` parses what the form sends with the create and edit routes' schemas.

8. **The scrub clears free text only.** For a moderation report the person filed, it clears `reason` (to `[erased]`, because the column is required), `description` and `contentText`; for a report that names them, `contentText`; and `notes` on every action on those reports. The report, its category, target, status, timestamps, actor ids and actions stay.

Worked example: an expert's account is erased, and the expert once filed a report that staff actioned. Before, the hard delete cascaded the report and its `ModerationAction`, and the moderation audit row vanished with the account. Now `supportRetainedHistoryCount()` returns 1, the erasure takes the scrub path, the person's data is redacted and the audit row stays.

## Consequences

- A hard delete of an organization invoice, a platform incident, a support case or a moderation report now fails while it has children. No application path performs one today.
- Test cleanup that deletes an incident removes its remedies first.
- A new writer that updates an audit column, or deletes a recent audit row, is refused by the database until the trigger names it.
- The mobile app multiplies the old credit-pool budget by 100 (wire ledger section 4.6).
- The new constraint validates against existing rows when the sidecars are applied; a `PlanFaq` row with zero or several plans would fail the apply, and the cutover rebuilds the database empty.

## Deprecated & Superseded Approaches

- **Switching the appointment pair to `Restrict` and deleting the seats explicitly.** Rejected: about ten lines of code for no extra protection, because the `payment: { none: {} }` guard already stops the delete of an appointment that money points at.
- **Deleting the remedy before its session.** Rejected: a remedy is the record that a learner is owed a refund or a free session, so a re-plan that removed it would lose the obligation. The path refuses instead.
- **Refuse every UPDATE and DELETE on the audit tables.** Rejected: four tables are changed by code on purpose, so it needed the retention jobs and enforcement writers redesigned first. Column-limited triggers keep the writers.
- **A retention flag for the age-based deletes.** Rejected: the 2-year floor needs no flag. Only the shell-organization delete, which removes recent rows, opens one.
- **Keeping `creditBudgetPerCycle` in rupees under a `@map`.** Rejected: it would mislabel the stored unit and keep the `× 100` in every reader.
- **A trigger or a sweep that checks `PlanFaq` rows.** Rejected: a CHECK is enforced at the write and needs no reconciler (`prisma/AGENTS.md`, rule 1).
