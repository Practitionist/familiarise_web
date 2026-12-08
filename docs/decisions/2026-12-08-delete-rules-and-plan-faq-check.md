# ADR: Five evidence relations restrict their parent's delete, and a FAQ belongs to exactly one plan

- **Status**: Accepted on 8 December 2026 (owner decision, tracker issue #3265, row "#2922"); it ships on the cutover baseline branch, not on `dev`.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: `prisma/AGENTS.md`; `.claude/skills/schema/references/this-repo.md` ("Delete rules"); `docs/prisma/00-schema-map.md` sections 22 and 23; `docs/support/08-privacy-and-retention.md`; the cutover plan in `docs/prisma/02-schema-freeze-and-migration-cutover.md`.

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

## Decisions

1. **The first five relations become `onDelete: Restrict`.** A parent with children cannot be deleted; the delete fails loudly (SQLSTATE 23001, which Prisma reports as P2003 and `isForeignKeyViolation` recognises) instead of silently destroying evidence.
2. **The appointment pair keeps `Cascade`, with a comment on each relation.** A re-plan hard-deletes an appointment that has no session and no payment, and the seat rows go with it. Switching to `Restrict` would force that code to delete the seats by hand for no protection: the delete already refuses an appointment a payment points at, and the pair never held evidence the appointment did not.
3. **Every code path that could now meet a Restrict refuses first.**
   - `release-tentative.ts`: the in-progress path treats a future session that carries an incident remedy as protected, as the full-replacement path already refused it.
   - `supportRetainedHistoryCount()` counts a case with events, and moderation actions on a report the person filed or that names them, so an erasure of such an account takes the scrub path instead of failing at the hard delete. The scrub path clears the free text of a moderation report the person filed (`description`, `contentText`) or that names them (`contentText`) and keeps the report, its status and its actions; `reason` stays because it selects the response deadline.
   - `purge-unverified-users` spares users who filed or are named in a moderation report.
   - The other user-delete callers (`discardUnfinishedSsoUser`, the operator-creation rollback) act on a row created seconds earlier, which cannot own a case or a report.
4. **`PlanFaq_single_plan_fk_check`** is added to `prisma/sql/check-constraints.sql`: `num_nonnulls("consultationPlanId", "subscriptionPlanId", "webinarPlanId", "classPlanId") = 1`. The column is still named `subscriptionPlanId` in the database, because the mentorship rename keeps the old column until the cutover. Plans create FAQs only through a nested create, so a row always has one parent.
5. **The DB tier proves it.** `__tests__/db/baseline-integrity.db.test.ts` reads each foreign key's delete action from `pg_constraint`, deletes a real case and a real report and expects the refusal, and inserts FAQs with zero, one and two plans. `__tests__/schema/delete-actions.test.ts` pins the schema text.

Worked example: an expert's account is erased, and the expert once filed a report that staff actioned. Before, the hard delete cascaded the report and its `ModerationAction`, and the moderation audit row vanished with the account. Now `supportRetainedHistoryCount()` returns 1, the erasure takes the scrub path, the person's data is redacted and the audit row stays.

## Not decided here

Append-only triggers on the five audit tables (`OpsActionLog`, `OrgAuditLog`, `SupportCaseEvent`, `ModerationAction`, `TdsRate`) and the unit of `CreditPoolConfig.creditBudgetPerCycle` are separate owner decisions, because current code updates or deletes rows in four of the five tables on purpose, and the credit budget is stored in rupees, not paise.

## Consequences

- A hard delete of an organization invoice, a platform incident, a support case or a moderation report now fails while it has children. No application path performs one today.
- Test cleanup that deletes an incident removes its remedies first.
- The new constraint validates against existing rows when the sidecars are applied; a `PlanFaq` row with zero or several plans would fail the apply, and the cutover rebuilds the database empty.

## Deprecated & Superseded Approaches

- **Switching the appointment pair to `Restrict` and deleting the seats explicitly.** Rejected: about ten lines of code for no extra protection, because the `payment: { none: {} }` guard already stops the delete of an appointment that money points at.
- **Deleting the remedy before its session.** Rejected: a remedy is the record that a learner is owed a refund or a free session, so a re-plan that removed it would lose the obligation. The path refuses instead.
- **A trigger or a sweep that checks `PlanFaq` rows.** Rejected: a CHECK is enforced at the write and needs no reconciler (`prisma/AGENTS.md`, rule 1).
