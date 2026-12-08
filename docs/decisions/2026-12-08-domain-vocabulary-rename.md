# ADR: The domain vocabulary rename (rename C): one name per concept in the schema, the code and the wire, with the database names kept until the cutover

- **Status**: Accepted (owner decisions 2026-12-07). Built one word at a time; word 1 (the newsletter list) was the first pull request, and each later word fills its own section when it merges. Word 2 (the learner) is split into four pull requests by Prisma surface.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: issue #3034 (the vocabulary rename); issue #3265 (the infrastructure tracker); issue #3156 (the mobile repository, which reads our JSON); `docs/decisions/2026-12-07-money-fields-paise-suffix.md` (rename B, whose mechanism this record reuses); `prisma/AGENTS.md`

## Context

Several models carry names from an older product. The schema says `Subscription` for a mentorship, `Consultant` and `Consultee` for the two people the product now calls an expert and a learner, and `NewsletterSubscriber` for a row that is a member of a mailing list. A reader has to learn a second vocabulary to read the code, and the same word means a person in one place and a recurring plan in another (a Novu or Resend "subscriber" is a third meaning). The platform is pre-launch and every row is seed data, so the cheapest moment to rename is now.

## Decided rules

### The names, for the whole of rename C

| Old name                             | New name                                                    | Notes                                         |
| ------------------------------------ | ----------------------------------------------------------- | --------------------------------------------- |
| `NewsletterSubscriber` and its enums | `NewsletterMailingListMember`, with `…Status` and `…Source` | Word 1. Built in this pull request.           |
| `ConsulteeProfile`                   | `LearnerProfile`                                            | Word 2, in four pull requests.                |
| `Subscription`                       | `Mentorship`, `MentorshipPlan`, `MentorshipContent`         | Word 3.                                       |
| `ConsultantX` (eight models)         | `ExpertX`                                                   | Word 4.                                       |
| `UserRole` and `MemberRole`          | `PlatformRole` and `OrgRole`                                | Inside rename C, with no change in behaviour. |

The order of the words is newsletter, consultee, subscription, consultant. The newsletter list goes first because it is the smallest and proves the recipe for the larger words.

### The database names are kept

Each renamed model and enum carries `@@map("<old name>")`, and each renamed field carries `@map("<old column>")` where a column name changes. The database does not change: a schema-to-schema `prisma migrate diff` between `dev` and the branch prints an empty migration, so no migration and no `db push` ships with a word. Sidecar SQL in `prisma/sql/`, `$queryRaw` strings and the `@@map` strings keep the old names, because the shared database still has them. At the cutover to versioned migrations the maps are removed and the baseline is written with the real names. No snake_case is introduced.

### Wire keys move with their schema fields; URLs wait for the sweep

For every word, a JSON or query key that mirrors a Prisma field, enum value or model is renamed in the same pull request as that schema-visible name, with its zod schema or hand-written type and every caller; where one word spans several pull requests, each key moves with its own field. URL paths and route params (`consulteeId`, `/dashboard/consultee/...`) are not schema-visible and wait for the post-cutover sweep. There is no alias and no redirect, the same rule as rename B, and URLs are not redirected: the platform is pre-launch. Each pull request posts an old-to-new table for the mobile repository in its body.

### Vendor ids are renamed and re-synced by the owner

A vendor-facing identifier that contains an old word is renamed where code defines it. The re-sync of the vendor side (a Novu sync, a renamed Resend object, a Sentry tag filter) is a step the owner runs after merge and is listed in the pull request body under "Owner steps after merge". An agent never runs the Novu sync.

### Scope before the cutover: names the database baseline and the wire carry

Before the cutover a word renames only what the database baseline and the wire carry: models, enums and their values, relation fields, foreign keys, the session field, and the JSON and query keys that mirror them, each with `@map` or `@@map` to the old database name. Code identifiers, file and folder names, URLs, route parameters (`consulteeId`) and prose are a post-cutover sweep, because they do not change what the schema or a client sees. Words 3 and 4 follow the same scope. A pull request of this kind may pass 150 files when the compiler forces every reader of the renamed field to change; each body states the count and the reason, the same exception as the money-field rename.

### Sonar on rename pull requests

A rename touches one line in many files, and Sonar counts every touched line as new code. When the quality gate fails only on "Duplicated Lines on New Code" and every flagged block is an existing duplicate in a file the rename touched, the owner accepts the gate. The pull request body lists the flagged files and blocks and says why they are accepted, and one follow-up issue tracks removing the duplicates.

## Word 1: the newsletter list

### What changed

| Kind                            | Old                                                                                       | New                                                                                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Model (table kept as `@@map`)   | `NewsletterSubscriber` (table `"NewsletterSubscriber"`)                                   | `NewsletterMailingListMember`                                                                                         |
| Enums (names kept as `@@map`)   | `NewsletterStatus`, `NewsletterSource`                                                    | `NewsletterMailingListMemberStatus`, `NewsletterMailingListMemberSource`                                              |
| Relation field on `User`        | `newsletterSubscriptions`                                                                 | `newsletterMailingListMemberships`                                                                                    |
| Prisma accessor and input types | `prisma.newsletterSubscriber`, `Prisma.NewsletterSubscriberWhereInput`                    | `prisma.newsletterMailingListMember`, `Prisma.NewsletterMailingListMemberWhereInput`                                  |
| Functions and types             | `listSubscribers`, `exportSubscribersCsv`, `listSendableSubscribers`, `SubscriberFilters` | `listMailingListMembers`, `exportMailingListMembersCsv`, `listSendableMailingListMembers`, `MailingListMemberFilters` |
| Zod schema and type             | `subscriberPageSchema`, `SubscriberPage`                                                  | `mailingListMemberPageSchema`, `MailingListMemberPage`                                                                |
| Seed module and volume key      | `7a-create-newsletter-subscribers.ts`, `volumes.newsletterSubscribers`                    | `7a-create-newsletter-mailing-list-members.ts`, `volumes.newsletterMailingListMembers`                                |
| Back-office audit target kind   | `NewsletterSubscriberList`                                                                | `NewsletterMailingListMemberList`                                                                                     |

The verbs stay: a visitor still subscribes and unsubscribes, and `subscribe()`, `SubscribeResult` and the unsubscribe link keep their names. The person is a member of the mailing list; the action is subscribing.

### Wire keys, routes and vendor ids

No route path and no JSON key contained the word, so nothing on the wire changes: `GET /api/admin/newsletter`, `POST /api/newsletter` and the confirm and unsubscribe routes keep their paths, and the list response keeps `items`, `total`, `page`, `perPage` and `stats`. The only stored string that changed is the `targetKind` of the CSV-export audit row; rows written before the change keep the old value, and nothing reads that value back.

No vendor-facing identifier contains the word. The newsletter sends through the Resend batch API with no audience, segment or topic, and no Novu workflow or Sentry tag names the entity. A Novu or Resend "subscriber" is the vendor's own term and is not renamed.

### Copy

The back-office page still says "Subscribers" for the people on the list, because that is the plain word for them. The model name is the only place the new word is required.

## Word 2: the learner

Word 2 renames `ConsulteeProfile` to `LearnerProfile` and every name the schema or the wire carries for a consultee. It touches about 1,400 files and 8,000 occurrences, so it lands in four pull requests by Prisma surface, each compiler-atomic and green on its own. They do not stack: each branches from `dev` after the one before merged.

| Pull request | Surface                                                                                                                                                                                    | State  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| 1            | The model and its accessor: `ConsulteeProfile` becomes `LearnerProfile` with `@@map`, `prisma.consulteeProfile` becomes `prisma.learnerProfile`, and the generated type names              | Merged |
| 2            | The relation fields: `User.consulteeProfile`, `Membership.consulteeProfile`, `ConsultantReview.consulteeProfile` and `Trial.consulteeProfile` become `learnerProfile`                      | Built  |
| 3            | Every `consulteeProfileId` becomes `learnerProfileId`: the four foreign keys (each with `@map("consulteeProfileId")`), the session field and the query parameter                           | Next   |
| 4            | The role enum values `CONSULTEE` become `LEARNER` with `@map("CONSULTEE")` in `UserRole`, `ParticipantRole`, `AppointmentFeedbackRole`, `RescheduleInitiatorRole` and `DocumentUploadRole` | Last   |

The schema has no `consulteeId` column: the foreign keys are all `consulteeProfileId`, and `consulteeId` is only a route parameter and a variable name, so it follows the post-cutover sweep below.

### Pull request 1: what changed

| Kind                          | Old                                                                                | New                                                               |
| ----------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Model (table kept by `@@map`) | `ConsulteeProfile` (table `"ConsulteeProfile"`)                                    | `LearnerProfile`                                                  |
| Prisma accessor               | `prisma.consulteeProfile`, `tx.consulteeProfile`, `db.consulteeProfile`            | `prisma.learnerProfile`, `tx.learnerProfile`, `db.learnerProfile` |
| Generated types               | `Prisma.ConsulteeProfileGetPayload`, the model type imported from `@prisma/client` | `Prisma.LearnerProfileGetPayload`, `LearnerProfile`               |

Relation fields, foreign keys, the session, the role values, URLs and every JSON or query key keep their names, so nothing on the wire changes in this pull request. The relation fields keep the type `LearnerProfile`, so a reader sees `consulteeProfile: LearnerProfile` until pull request 2.

### What stays old on purpose

The database. Every sidecar, `$queryRaw` string and migration fixture that spells `"ConsulteeProfile"` keeps the old table name, because the shared database still has it.

### Wire keys, vendor ids and copy

None change in pull request 1. The interface already says "Learner" for the role, and no vendor-facing id carries the model name.

### Pull request 2: what changed

| Kind                                                     | Old                                                                                                                   | New                              |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Relation fields (no column, so no `@map`)                | `User.consulteeProfile`, `Membership.consulteeProfile`, `ConsultantReview.consulteeProfile`, `Trial.consulteeProfile` | `learnerProfile`                 |
| Relation name                                            | `ConsulteeMembership`                                                                                                 | `LearnerMembership`              |
| Include, select, where and order-by keys, and every read | `user.consulteeProfile`, `{ consulteeProfile: { select: ... } }`, `trial.consulteeProfile?.user`                      | `user.learnerProfile`, and so on |
| Zod keys                                                 | the onboarding payload key `consulteeProfile` in `schemas/user.ts` and `utils/onboarding.ts`                          | `learnerProfile`                 |
| JSON keys that mirror the relation                       | `consulteeProfile` in a response that returns a `User`, `Membership`, `ConsultantReview` or `Trial` row               | `learnerProfile`                 |

The pull request is over 150 files because Prisma renames the field and the compiler then fails every file that reads it (about 60 jest suites, the rest readers, seeds and docs); it is the same atomic exception as #3278. Local variables that held a relation (`const consulteeProfile = ...`) are renamed with it, because a shorthand property makes the key and the variable one token. Foreign keys (`consulteeProfileId`), the role values, route params and URLs are unchanged.

## Word 4: the expert

Word 4 renames the `Consultant…` models to `Expert…`. The table above says nine models; the schema has eight, and two enums (`ConsultantFeeWaiverReason`, `ConsultantVerificationStatus`) carry the prefix too. Like word 2, it lands by Prisma surface, each pull request compiler-atomic and branched from `dev` after the one before merged.

| Pull request | Surface                                                                                                                                                       | State |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| 1            | The eight models and their accessors: `ConsultantProfile` becomes `ExpertProfile` with `@@map`, and `prisma.consultantProfile` becomes `prisma.expertProfile` | Built |
| 2            | The relation fields typed with those models: `consultantProfile` (25 fields), `consultantProfiles`, `consultantReviews` and `EarningsHold.consultantEarnings` | Next  |
| 3            | The foreign keys `consultantProfileId` (28 fields) and `consultantEarningsId`, each with `@map`, and the query parameters that mirror them                    | After |
| 4            | The enum values `CONSULTANT` (five enums) and the two enum names above, with `@map`                                                                           | Last  |

### Pull request 1: what changed

| Kind                           | Old                                                                                                                                                                                        | New                                                                                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Models (table kept by `@@map`) | `ConsultantProfile`, `ConsultantReview`, `ConsultantReviewRevision`, `ConsultantEarnings`, `ConsultantPayout`, `ConsultantTaxInfo`, `ConsultantFeeWaiver`, `ConsultantProfileVerification` | `ExpertProfile`, `ExpertReview`, `ExpertReviewRevision`, `ExpertEarnings`, `ExpertPayout`, `ExpertTaxInfo`, `ExpertFeeWaiver`, `ExpertProfileVerification` |
| Prisma accessors               | `prisma.consultantProfile`, `tx.consultantEarnings`, `db.consultantPayout`                                                                                                                 | `prisma.expertProfile`, `tx.expertEarnings`, `db.expertPayout`                                                                                             |
| Generated types                | `Prisma.ConsultantProfileGetPayload`, `Prisma.ConsultantPayoutWhereInput`, the model types imported from `@prisma/client`                                                                  | `Prisma.ExpertProfileGetPayload`, `Prisma.ExpertPayoutWhereInput`, `ExpertProfile`                                                                         |
| Delegate-shaped keys           | `Pick<Tx, "consultantEarnings">`, `Tx["consultantReview"]`, the `moneyResultExtensions` keys, jest mocks and string-keyed doubles such as `"consultantProfile.findUnique"`                 | the `expert…` names                                                                                                                                        |

The pull request is over 150 files because Prisma removes the old delegate and the compiler then fails every reader of `prisma.consultantProfile` and every jest mock of it; it is the same atomic exception as #3278. A relation field keeps its name even when it has the same spelling as a delegate: `appointment.consultantProfile` and `{ include: { consultantProfile: true } }` stay, while `prisma.consultantProfile.findMany` becomes `prisma.expertProfile.findMany`. A nested relation write (`data: { consultantProfile: { create } }`) is a relation key, so it stays too.

### What stays old on purpose

The database: the sidecars, `$queryRaw` strings and the `@@map` strings keep `"ConsultantProfile"` and the other table names. Also unchanged, for the later pull requests or the post-cutover sweep: relation fields, foreign keys, enum names and values, route params and URLs, local variables, prose and comments. Two stored strings spell a model name and keep it: the audit `target.kind` values (`"ConsultantPayout"`, `"ConsultantEarnings"`, `"ConsultantFeeWaiver"`, `"ConsultantProfile"`, `"ConsultantReview"`, `"ConsultantProfileVerification"`) and the entity-ref prefix `consultantPayout:<id>`, because rows already carry them and the trace readers match on them.

### Wire keys, vendor ids and copy

No wire change: no JSON or query key is a model name, and every key that mirrors a relation or a foreign key keeps its spelling until pull requests 2 and 3. No vendor-facing id carries a model name.

## Alternatives not chosen

| Alternative                                | Why it was rejected                                                                                                                                              |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rename the tables now with a migration     | `dev`, previews and `prod` share one database, so `ALTER … RENAME` breaks running code during the deploy. The data is mock, so the rename waits for the cutover. |
| Keep the old names and document a glossary | Two vocabularies for the life of the code; the mobile repository would read names the models never declare.                                                      |
| Redirect old URLs and alias old wire keys  | There is no live traffic to protect before launch, and an alias keeps two names for one thing, which is the problem this rename removes.                         |
| Rename all four words in one pull request  | Past 150 files, and one failure would block the smallest word. Four pull requests prove the recipe on the smallest word first.                                   |

## Deprecated & Superseded Approaches

- `NewsletterSubscriber`, `NewsletterStatus` and `NewsletterSource` are superseded in code by `NewsletterMailingListMember` and its two enums. The old names remain only as `@@map` strings, in the sidecars and in dated decision records.
- The vocabulary tables in earlier growth records (`2026-11-08-growth-waitlist-newsletter-referrals.md`) name the old model and stay as written; the current term is in `docs/growth/00-overview.md`.
