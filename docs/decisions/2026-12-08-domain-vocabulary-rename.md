# ADR: The domain vocabulary rename (rename C): one name per concept in the schema, the code and the wire, with the database names kept until the cutover

- **Status**: Accepted (owner decisions 2026-12-07). Built one word at a time; word 1 (the newsletter list) is the first pull request, and each later word flips its own section when it merges.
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
| `ConsulteeProfile`                   | `LearnerProfile`                                            | Word 2.                                       |
| `Subscription`                       | `Mentorship`, `MentorshipPlan`, `MentorshipContent`         | Word 3.                                       |
| `ConsultantX` (nine models)          | `ExpertX`                                                   | Word 4.                                       |
| `UserRole` and `MemberRole`          | `PlatformRole` and `OrgRole`                                | Inside rename C, with no change in behaviour. |

The order of the words is newsletter, consultee, subscription, consultant. The newsletter list goes first because it is the smallest and proves the recipe for the larger words.

### The database names are kept

Each renamed model and enum carries `@@map("<old name>")`, and each renamed field carries `@map("<old column>")` where a column name changes. The database does not change: a schema-to-schema `prisma migrate diff` between `dev` and the branch prints an empty migration, so no migration and no `db push` ships with a word. Sidecar SQL in `prisma/sql/`, `$queryRaw` strings and the `@@map` strings keep the old names, because the shared database still has them. At the cutover to versioned migrations the maps are removed and the baseline is written with the real names. No snake_case is introduced.

### Wire keys and routes are renamed end to end

A JSON key or route path that carries an old word is renamed in the same pull request as the model, with its route, its zod schema or hand-written type and every caller. There is no alias and no redirect, the same rule as rename B. Each pull request posts an old-to-new table for the mobile repository in its body. URLs are not redirected: the platform is pre-launch.

### Vendor ids are renamed and re-synced by the owner

A vendor-facing identifier that contains an old word is renamed where code defines it. The re-sync of the vendor side (a Novu sync, a renamed Resend object, a Sentry tag filter) is a step the owner runs after merge and is listed in the pull request body under "Owner steps after merge". An agent never runs the Novu sync.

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

## Word 3: the mentorship

Word 3 renames `Subscription`, `SubscriptionPlan` and `SubscriptionContent` to `Mentorship`, `MentorshipPlan` and `MentorshipContent`. It follows the same split by Prisma surface as word 2, and each pull request is compiler-atomic and green on its own.

| Pull request | Surface                                                                                                                                                                         | State |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| 1            | The three models and their accessors: `prisma.subscription` becomes `prisma.mentorship`, and likewise for the plan and the content, with the generated type names and the mocks | Built |
| 2            | The relation fields that point at the models, such as `Appointment.subscription`, `Trial.subscriptionPlan` and `Organization.subscriptionPlans`                                 | Next  |
| 3            | The foreign keys `subscriptionId`, `subscriptionPlanId`, `renewedFromSubscriptionId` and `convertedToSubscriptionId`, each with `@map` to the old column                        | After |
| 4            | The enum values that name the model, with `@map` to the old value                                                                                                               | Last  |

### Pull request 1: what changed

| Kind                            | Old                                                                                                     | New                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Models (tables kept by `@@map`) | `Subscription`, `SubscriptionPlan`, `SubscriptionContent`                                               | `Mentorship`, `MentorshipPlan`, `MentorshipContent`                                |
| Prisma accessors                | `prisma.subscription`, `tx.subscriptionPlan`, `db.subscriptionContent`                                  | `prisma.mentorship`, `tx.mentorshipPlan`, `db.mentorshipContent`                   |
| Money result extension key      | `subscriptionPlan` in `moneyResultExtensions`, which is keyed by accessor name                          | `mentorshipPlan`                                                                   |
| Generated types                 | `Prisma.SubscriptionWhereInput`, `Prisma.SubscriptionPlanGetPayload`, the `SubscriptionPlan` model type | `Prisma.MentorshipWhereInput`, `Prisma.MentorshipPlanGetPayload`, `MentorshipPlan` |

No enum is named after the model, so no enum moves in this pull request. The relation fields, the foreign keys, the relation names such as `SubscriptionCancelledBy`, the enum values, the string `"subscription"` that labels an appointment or inbox type, routes, file names, variables and prose keep their names, so nothing on the wire changes.

### What is not the mentorship

`BillingSubscription` and its enum `SubscriptionModel` are the recurring-billing record for an organisation and keep their names. A Novu or Resend "subscriber" is the vendor's own term and is not renamed.

### What stays old on purpose

The database. Every sidecar, `$queryRaw` string and migration fixture that spells `"Subscription"`, `"SubscriptionPlan"` or `"SubscriptionContent"` keeps the old table name, because the shared database still has it. Prose and code comments that say "subscription" for the product's recurring mentorship plan keep the word until the post-cutover sweep.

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
