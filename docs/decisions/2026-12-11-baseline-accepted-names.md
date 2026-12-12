# ADR: The cutover baseline names, part one (relations, taxonomy, instants, the category enum)

- **Status**: Accepted. The owner accepted the entries wholesale on 8 December 2026 (`docs/prisma/03-baseline-changes-overview.md`); this record covers AC-J2 to J6, J9 and J11 to J14 of `docs/prisma/06-baseline-accepted-items.md`, which the baseline branch now carries. AC-J1 and J7 (the `Payment` and `supportCase` relation names) and AC-J8 and J10 (the instants and the flags) are separate pull requests with their own records.
- **Date**: 2026-12-11
- **Author**: Platform engineering
- **Related**: `docs/prisma/06-baseline-accepted-items.md` (AC-J); `docs/decisions/2026-12-08-domain-vocabulary-rename.md` ("Vendor ids"); `docs/api/wire-change-ledger.md` section 6.13; tracker #3265

## Context

The database is rebuilt at the cutover, so a rename carries no `@map` and no backfill: the new name is the stored name. Each entry below fixes a name that read wrongly in a query, a payload or a dashboard: a list called `payment`, a back-relation with a `ByOrg` suffix that repeats the model it hangs on, a foreign key without `Id`, an instant called a `Date`, a taxonomy model named `Domain` beside the email and web domains, and one enum whose values were the only lower-case ones among 167.

## Decisions

| Entry  | Was                                                                                                                                                                                                     | Now                                                                                                                                                                                                                               |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-J2  | `Appointment.payment` (a `Payment[]`)                                                                                                                                                                   | `payments`. A payload key and `_count.payments` follow.                                                                                                                                                                           |
| AC-J3  | `Appointment.eventWaitlist`, `Appointment.supportFeedback`, `AppointmentOccurrence.feedback`, `Organization.appointmentFeedback`, `User.appointmentFeedback`, `User.platformFeedback`, `User.education` | `waitlistEntries`, `feedbackEntries` (twice), `appointmentFeedbackEntries` (twice), `platformFeedbackEntries`, `educations`                                                                                                       |
| AC-J4  | `Organization.{trials, referrals, appointments, recordings, planMaterials, digitalProducts}ByOrg`                                                                                                       | The plain plurals. The relation names (`"TrialsByOrg"` and the rest) are unchanged: they pair the two sides and are not stored.                                                                                                   |
| AC-J5  | `NotificationCategory` values `appointments`, `payments`, `mentorships`, `trials`, `support`, `feedback`, `orgBilling`, `orgMembership`, `orgProgram`                                                   | `APPOINTMENTS` to `ORG_PROGRAM`. `NOVU_CATEGORY` (`lib/novu/templates/types.ts`) maps each value to the Novu tag, so no tag changes.                                                                                              |
| AC-J6  | `Consultation.cancelledBy`, `Mentorship.cancelledBy` (a foreign key without `Id`)                                                                                                                       | `cancelledById`. The relation fields `cancelledByUser` and the notification payload key `cancelledBy` (a display name) are unchanged.                                                                                             |
| AC-J9  | `ConsumerInvoice.supplyDate`, `OrganizationInvoice.ackDate`, `CreditNote.ackDate`, `BillingSubscription.nextInvoiceDate`                                                                                | `suppliedAt`, `irpAcknowledgedAt` (twice), `nextInvoiceAt`. The index on the subscription column follows.                                                                                                                         |
| AC-J11 | Models `Domain`, `SubDomain`, `Tag` and their implicit join tables `_ExpertProfileToSubDomain`, `_ExpertProfileToTag`                                                                                   | `ExpertiseDomain`, `ExpertiseSubDomain`, `ExpertiseTag`, `_ExpertProfileToExpertiseSubDomain`, `_ExpertProfileToExpertiseTag`, with no `@@map`. The Prisma delegates are `expertiseDomain`, `expertiseSubDomain`, `expertiseTag`. |
| AC-J12 | `ExpertProfile.totalMenteesHelped`                                                                                                                                                                      | `learnersHelpedCount`. The public expert payload and the profile Zod schema follow.                                                                                                                                               |
| AC-J13 | Enum `Platform` (`STREAM`, `CUSTOM`)                                                                                                                                                                    | `MeetingProvider`. The `Meeting.platform` column keeps its name.                                                                                                                                                                  |
| AC-J14 | 27 enums declared before the first model that uses them (the audit said about thirty; a script count finds 27)                                                                                          | Each sits just after its first user. The generated client and the database are unchanged.                                                                                                                                         |

### What did not change, and why

- **Stored and external keys.** Audit-log JSON, Redis and lock keys, Novu workflow ids and tags, ledger account ids, Sentry tags and job names keep their spelling. `NOVU_CATEGORY` keeps the Novu tags the baseline already had, so AC-J5 adds no Novu re-sync; the one pending tag change, `subscriptions` to `mentorships`, belongs to the earlier leftover-mentorship pull request.
- **Names that spell a statutory or vendor term.** The GST register's `supplyDate` column, the ClearTax `AckDt` field and the PDF renderer's `ackDate` are the document's own words, not the stored column.
- **The privacy export.** Its `education` key is the export file's published shape; it reads `user.educations`.

### Strings the compiler cannot see

The rename was compiler-led, and the compiler does not see a Prisma field built as a string, a hand-typed client row, a shorthand property (`{ payment }`), a source-text pin in a test or a mock row. The sweep found and fixed, among others: the expiry sweep's `...(payment ? { payment } : {})` where-builder, a `select` object spread into a read, the organisation appointments table's `row._count?.payment` and `row.payment` (a hand-typed client row), and test mocks that return `payment: [...]` or `_count: { payment }`. The DB tier and the whole unit suite are the proof for the rest.

## The owner's calls

The join tables of AC-J11 are renamed with the models and carry no `@@map`, as the earlier rename of the same tables did; the structural Build failure on a live schema is expected.

## Deprecated & Superseded Approaches

- **`@map` and `@@map` to keep the old database name**: the baseline database is rebuilt, so the stored name is the new name.
- **A re-export or alias for the old relation names**: nothing aliases the old payload keys; the ledger lists each so the mobile team changes them once.
- **Renaming the Novu tags with the enum values**: a tag is a vendor id the owner re-syncs; the table keeps the existing tags so the sync is not widened.
