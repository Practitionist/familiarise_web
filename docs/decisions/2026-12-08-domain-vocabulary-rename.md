# ADR: The domain vocabulary rename (rename C): one name per concept in the schema, the code and the wire, with the database names kept until the cutover

- **Status**: Accepted (owner decisions 2026-12-07). Built one word at a time; word 1 (the newsletter list) was the first pull request, and each later word fills its own section when it merges. Words 2 (the learner) and 3 (the mentorship) are each split into four pull requests by Prisma surface.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: issue #3034 (the vocabulary rename); issue #3265 (the infrastructure tracker); issue #3156 (the mobile repository, which reads our JSON); `docs/api/wire-change-ledger.md` (every wire change in one place); `docs/decisions/2026-12-07-money-fields-paise-suffix.md` (rename B, whose mechanism this record reuses); `prisma/AGENTS.md`

## Context

Several models carry names from an older product. The schema says `Subscription` for a mentorship, `Consultant` and `Consultee` for the two people the product now calls an expert and a learner, and `NewsletterSubscriber` for a row that is a member of a mailing list. A reader has to learn a second vocabulary to read the code, and the same word means a person in one place and a recurring plan in another (a Novu or Resend "subscriber" is a third meaning). The platform is pre-launch and every row is seed data, so the cheapest moment to rename is now.

## Decided rules

### The names, for the whole of rename C

| Old name                             | New name                                                    | Notes                               |
| ------------------------------------ | ----------------------------------------------------------- | ----------------------------------- |
| `NewsletterSubscriber` and its enums | `NewsletterMailingListMember`, with `…Status` and `…Source` | Word 1. Built in this pull request. |
| `ConsulteeProfile`                   | `LearnerProfile`                                            | Word 2, in four pull requests.      |
| `Subscription`                       | `Mentorship`, `MentorshipPlan`, `MentorshipContent`         | Word 3.                             |
| `ConsultantX` (nine models)          | `ExpertX`                                                   | Word 4.                             |
| `UserRole` and `MemberRole`          | `PlatformRole` and `OrgRole`                                | Type names only. Built; see Roles.  |

The order of the words is newsletter, consultee, subscription, consultant. The newsletter list goes first because it is the smallest and proves the recipe for the larger words.

### The database names are kept

Each renamed model and enum carries `@@map("<old name>")`, and each renamed field carries `@map("<old column>")` where a column name changes. The database does not change: a schema-to-schema `prisma migrate diff` between `dev` and the branch prints an empty migration, so no migration and no `db push` ships with a word. Sidecar SQL in `prisma/sql/`, `$queryRaw` strings and the `@@map` strings keep the old names, because the shared database still has them. At the cutover to versioned migrations the maps are removed and the baseline is written with the real names. No snake_case is introduced.

### Wire keys move with their schema fields; URLs wait for the sweep

For every word, a JSON or query key that mirrors a Prisma field, enum value or model is renamed in the same pull request as that schema-visible name, with its zod schema or hand-written type and every caller; where one word spans several pull requests, each key moves with its own field. URL paths and route params (`consulteeId`, `/dashboard/consultee/...`) are not schema-visible and wait for the post-cutover sweep. There is no alias and no redirect, the same rule as rename B, and URLs are not redirected: the platform is pre-launch. Each pull request posts an old-to-new table for the mobile repository in its body.

### The wire ledger is the one place the mobile repository reads

Each pull request used to post its own old-to-new table in its body, which left the mobile team reading about fifteen bodies. `docs/api/wire-change-ledger.md` now holds every JSON key, query parameter, enum value, stored string and mapped database name that rename B, rename C and rename D1 changed. A pull request that changes any of these adds its rows to that page in the same pull request, with its PR number, the expected merge date in UTC, the route, the old and the new spelling, and a note; a rename pull request also adds its `@@map` and `@map` names to the page's mapped-name tables. The body table stays as a summary, and the ledger wins when the two disagree. Review enforces this; no script checks it.

### Vendor ids are renamed and re-synced by the owner

A vendor-facing identifier that contains an old word is renamed where code defines it. The re-sync of the vendor side (a Novu sync, a renamed Resend object, a Sentry tag filter) is a step the owner runs after merge and is listed in the pull request body under "Owner steps after merge". An agent never runs the Novu sync.

### Scope before the cutover: names the database baseline and the wire carry

Before the cutover a word renames only what the database baseline and the wire carry: models, enums and their values, relation fields, foreign keys, the session field, and the JSON and query keys that mirror them, each with `@map` or `@@map` to the old database name. Code identifiers, file and folder names, URLs, route parameters (`consulteeId`) and prose are a post-cutover sweep, because they do not change what the schema or a client sees. Words 3 and 4 follow the same scope. A pull request of this kind may pass 150 files when the compiler forces every reader of the renamed field to change; each body states the count and the reason, the same exception as the money-field rename.

### Sonar on rename pull requests

A rename touches one line in many files, and Sonar counts every touched line as new code. When the quality gate fails only on "Duplicated Lines on New Code" and every flagged block is an existing duplicate in a file the rename touched, the owner accepts the gate. The pull request body lists the flagged files and blocks and says why they are accepted, and one follow-up issue tracks removing the duplicates.

The follow-up removes a duplicate at its source: a shared fixture under `__tests__/fixtures/` for a cluster of suites, one shared function (with a unit test) for a cluster of routes, and no change to what any suite or route answers. A helper that would name a relation the open renames change takes an accessor from its caller instead. Tables that are repeated on purpose, such as same-shaped config and seed rows, stay as they are.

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

| Pull request | Surface                                                                                                                                                                                        | State  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 1            | The model and its accessor: `ConsulteeProfile` becomes `LearnerProfile` with `@@map`, `prisma.consulteeProfile` becomes `prisma.learnerProfile`, and the generated type names                  | Merged |
| 2            | The relation fields: `User.consulteeProfile`, `Membership.consulteeProfile`, `ConsultantReview.consulteeProfile` and `Trial.consulteeProfile` become `learnerProfile`                          | Merged |
| 3            | Every `consulteeProfileId` becomes `learnerProfileId`: the four foreign keys (each with `@map("consulteeProfileId")`), the session field and the query parameter                               | Merged |
| 4            | The role enum values `CONSULTEE` become `LEARNER` with `@map("CONSULTEE")` in `PlatformRole`, `ParticipantRole`, `AppointmentFeedbackRole`, `RescheduleInitiatorRole` and `DocumentUploadRole` | Built  |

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

### Pull request 3: what changed

| Kind                                                                                | Old                                                                                                       | New                             |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Foreign keys (column kept by `@map("consulteeProfileId")`)                          | `User`, `Membership`, `ConsultantReview` and `Trial` `.consulteeProfileId`                                | `learnerProfileId`              |
| Session field (Better Auth `additionalFields` and `customSession`)                  | `session.user.consulteeProfileId`                                                                         | `session.user.learnerProfileId` |
| Query parameter on the seven list and eligibility routes that filter by the learner | `?consulteeProfileId=`                                                                                    | `?learnerProfileId=`            |
| JSON keys that mirror a foreign key                                                 | `consulteeProfileId` in a `User`, `Trial`, `ConsultantReview` or `Membership` row and in dashboard-facets | `learnerProfileId`              |
| Zod keys, types, mocks and every `where`, `select` and `data` key                   | `consulteeProfileId`                                                                                      | `learnerProfileId`              |

The sidecar `prisma/sql/check-constraints.sql`, the `"ConsulteeProfile"` raw SQL and the index names in `__tests__/db/preflight-push.test.ts` keep the column name `consulteeProfileId`, because the shared database still has it. A raw query that reads the column aliases it (`u."consulteeProfileId" AS "learnerProfileId"` in `lib/digital-products/review-reminders.ts`). The default index names (`User_consulteeProfileId_key`, `Trial_consulteeProfileId_consultantProfileId_idx`) follow the mapped column, so the schema diff stays empty.

The pull request is over 150 files because Prisma renames the field and the compiler then fails every file that reads it; it is the same atomic exception as pull request 2. The route params `consulteeId`, the URLs and the identifiers that contain `Consultee` (`ensureConsulteeProfile`) wait for the post-cutover sweep.

Sessions: the cookie cache is off (`cookieCache: { enabled: false }` in `lib/auth.ts`), so Better Auth re-reads the user row and rebuilds the session object on every request. No server-side session holds the old key, and nothing needs a re-login. A browser tab opened before the deploy keeps the old client bundle until it reloads, and that bundle reads `session.user.consulteeProfileId`, which is now `undefined` until the tab reloads.

### Pull request 4: what changed

| Kind                                                                                                                                                                      | Old                                                                                                         | New                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Enum value (stored value kept by `@map("CONSULTEE")`) in `PlatformRole`, `ParticipantRole`, `AppointmentFeedbackRole`, `RescheduleInitiatorRole` and `DocumentUploadRole` | `CONSULTEE`                                                                                                 | `LEARNER`                           |
| Column defaults                                                                                                                                                           | `@default(CONSULTEE)` on `User.role` and `AppointmentDocument.uploadedByRole`                               | `@default(LEARNER)`                 |
| Every TypeScript and Zod reference                                                                                                                                        | `PlatformRole.CONSULTEE`, `"CONSULTEE"` in a `where`, a `data`, a comparison, a switch case or a record key | `PlatformRole.LEARNER`, `"LEARNER"` |
| The learner side in app-defined unions that mirror the enum                                                                                                               | `"CONSULTANT" \| "CONSULTEE"` in `Viewer`, `StatusViewer`, `RescheduleSide` and `uploadedByRole`            | `"CONSULTANT" \| "LEARNER"`         |

`OrgRole` already had a `LEARNER` value (a member who consumes services through an organisation) and carries no `CONSULTEE`, so it does not change; the two `LEARNER` values live in different enums and the compiler keeps them apart.

Stored values do not change. Each value keeps `@map("CONSULTEE")`, so the database enums, the column defaults and every existing row still say `CONSULTEE`, and the schema-to-schema `prisma migrate diff` against `dev` is empty. The Prisma client now returns and accepts `LEARNER`. Raw SQL that compares the stored value (`role = 'CONSULTEE'` in `lib/booking/dispute-freeze.ts` and in the db test harness) keeps `CONSULTEE`, and no sidecar in `prisma/sql/` compares a role value, so none changes. The identifiers that contain the word (`CONSULTEE_JOIN_WINDOW_MS`, `MAX_CONSULTEE_RESCHEDULES`, the error code `CONSULTEE_BOOKING_BUSY`, `CONSULTEE_NO_SHOW`) are not role values and wait for the post-cutover sweep, together with the `/dashboard/consultee/...` URLs and the route params.

The wire changes with the value. The session `role`, every JSON `role` of a user row, `AppointmentParticipant.role`, `RescheduleRequest.initiatorRole`, `AppointmentDocument.uploadedByRole` and `AppointmentFeedback.raterRole` now read `LEARNER`, and the onboarding body carries `role: "LEARNER"`. The Novu in-app template for a document share compares `payload.uploadedByRole`, so the template is renamed with the value. A `NotificationOutbox` row staged before the deploy still carries `uploadedByRole: "CONSULTEE"` and the relay forwards its payload as stored, so before the Novu sync the owner counts those rows and rewrites them once with `jsonb_set`; the two statements are in the notifications skill ("Before the learner role sync"), and no code alias reads the old value. There is no alias for `CONSULTEE`, as in rename B.

Sessions: the cookie cache is off, so Better Auth rebuilds `session.user.role` from the user row on every request and no session needs a reset. A tab opened before the deploy keeps its old bundle until it reloads. An onboarding draft saved before the deploy whose JSON payload carries `role: "CONSULTEE"` is quarantined, not restored: `ONBOARDING_DRAFT_PAYLOAD_VERSION` moves from 1 to 2, so the reader discards the old payload and the wizard says the answers did not come back.

### The post-cutover sweep, word 2

The sweep moved what the pre-cutover scope left behind: code identifiers, file and folder names, the dashboard and API URLs (`/dashboard/learner`, `/api/dashboard/learner/[learnerId]`, `/api/profiles/learner`, `/api/user/learners`, `/api/stream/search-learners`), the route parameter `learnerId`, the remaining JSON and query keys, the error code `LEARNER_BOOKING_BUSY` and the Novu payload key `learnerName`. No URL redirects and no old spelling is accepted as an alias. Stored strings (audit kinds, event ids, the lock key `consultee-booking:` and the storage folder `consultee-<id>`) keep the old word for a later pull request. `docs/api/wire-change-ledger.md` section 5.2, Part 5, lists every wire change.

## Word 3: the mentorship

Word 3 renames `Subscription`, `SubscriptionPlan` and `SubscriptionContent` to `Mentorship`, `MentorshipPlan` and `MentorshipContent`. It follows the same split by Prisma surface as word 2, each pull request is compiler-atomic and green on its own, and the wire rule above applies: a JSON or query key moves in the pull request that renames the schema field it mirrors, and URLs wait for the post-cutover sweep.

| Pull request | Surface                                                                                                                                                                         | State |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| 1            | The three models and their accessors: `prisma.subscription` becomes `prisma.mentorship`, and likewise for the plan and the content, with the generated type names and the mocks | Built |
| 2            | The relation fields that point at the models, such as `Appointment.subscription`, `Trial.subscriptionPlan` and `Organization.subscriptionPlans`                                 | Built |
| 3            | The foreign keys `subscriptionId`, `subscriptionPlanId`, `renewedFromSubscriptionId` and `convertedToSubscriptionId`, each with `@map` to the old column                        | Built |
| 4            | The enum values that name the model, with `@map` to the old value                                                                                                               | Built |

### Pull request 1: what changed

| Kind                            | Old                                                                                                     | New                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Models (tables kept by `@@map`) | `Subscription`, `SubscriptionPlan`, `SubscriptionContent`                                               | `Mentorship`, `MentorshipPlan`, `MentorshipContent`                                |
| Prisma accessors                | `prisma.subscription`, `tx.subscriptionPlan`, `db.subscriptionContent`                                  | `prisma.mentorship`, `tx.mentorshipPlan`, `db.mentorshipContent`                   |
| Money result extension key      | `subscriptionPlan` in `moneyResultExtensions`, which is keyed by accessor name                          | `mentorshipPlan`                                                                   |
| Generated types                 | `Prisma.SubscriptionWhereInput`, `Prisma.SubscriptionPlanGetPayload`, the `SubscriptionPlan` model type | `Prisma.MentorshipWhereInput`, `Prisma.MentorshipPlanGetPayload`, `MentorshipPlan` |

No enum is named after the model, so no enum moves in this pull request. The relation fields, the foreign keys, the relation names such as `SubscriptionCancelledBy`, the enum values, the string `"subscription"` that labels an appointment or inbox type, routes, file names, variables and prose keep their names in this pull request.

### Pull request 2: what changed

| Kind                                                      | Old                                                                                                                                                              | New                                                                     |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Relation fields (no column, so no `@map`)                 | `Appointment.subscription`, `RegularTime.subscription`, `PlanEndChoice.subscription`                                                                             | `mentorship`                                                            |
|                                                           | `Mentorship.subscriptionPlan`, `Trial.subscriptionPlan`, `MentorshipContent.subscriptionPlan`, `PlanMaterial.subscriptionPlan`, `PlanFaq.subscriptionPlan`       | `mentorshipPlan`                                                        |
|                                                           | `Organization.subscriptionPlans`, `ConsultantProfile.subscriptionPlans`, `Topic.subscriptionPlans`                                                               | `mentorshipPlans`                                                       |
|                                                           | `MentorshipPlan.subscriptions`, `MentorshipPlan.subscriptionContents`                                                                                            | `mentorships`, `mentorshipContents`                                     |
|                                                           | `LearnerProfile.subscriptionRequests`, `User.subscriptionsCancelled`, `Trial.convertedToSubscription`                                                            | `mentorshipRequests`, `mentorshipsCancelled`, `convertedToMentorship`   |
| Include, select, where, order-by and `_count` keys, reads | `appointment.subscription?.subscriptionPlan`, `{ include: { subscription: true } }`, `_count: { select: { subscriptionPlans: true } }`                           | `appointment.mentorship?.mentorshipPlan` and so on                      |
| Nested relation writes                                    | `data: { subscription: { create } }`, `{ subscriptionPlan: { connect } }`                                                                                        | `mentorship`, `mentorshipPlan`                                          |
| Types that mirror a row                                   | `Prisma.AppointmentGetPayload<{ include: { subscription: true } }>`, hand-written row shapes with a `subscription` or `subscriptionPlan` member                  | `mentorship`, `mentorshipPlan`                                          |
| JSON keys that mirror the relation                        | `subscription`, `subscriptionPlan`, `subscriptionPlans`, `subscriptionContents` in responses and plan request bodies that return or accept a row of these models | `mentorship`, `mentorshipPlan`, `mentorshipPlans`, `mentorshipContents` |

The pull request is over 150 files because Prisma renames the field and the compiler then fails every reader of it (227 test files, the rest readers, seeds, scripts and docs); it is the same atomic exception as #3278. A local variable that held a relation keeps its name, and a shorthand key becomes `mentorship: subscription`, so the pull request renames the schema surface and nothing else.

Relation names stay as they are in this pull request: `SubscriptionCancelledBy` and `SubscriptionRenewal` are Prisma-only strings, and `TopicToSubscriptionPlan` names the implicit join table `_TopicToSubscriptionPlan`, which the shared database still has. The cutover baseline renames all three; see "Leftover names on the cutover baseline". The planner's own client event shape (`SubscriptionPlanEvent.subscriptionPlan`), the maps keyed by appointment type (`{ consultation, subscription, webinar, class }` in counts, labels, routes and seed volumes), the consultee-events list (`subscriptions`) and the `BillingSubscription` relation (`Organization.subscription`, `Contract.subscription`) are not relation fields and keep their names.

### Pull request 3: what changed

| Kind                                                                                                    | Old                                                                                                                                                                  | New                                                  |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Foreign keys (column kept by `@map("<old column>")`)                                                    | `Appointment.subscriptionId`, `RegularTime.subscriptionId`, `PlanEndChoice.subscriptionId`                                                                           | `mentorshipId`                                       |
|                                                                                                         | `Mentorship.subscriptionPlanId`, `Trial.subscriptionPlanId`, `MentorshipContent.subscriptionPlanId`, `PlanMaterial.subscriptionPlanId`, `PlanFaq.subscriptionPlanId` | `mentorshipPlanId`                                   |
|                                                                                                         | `Mentorship.renewedFromSubscriptionId`, `Trial.convertedToSubscriptionId`                                                                                            | `renewedFromMentorshipId`, `convertedToMentorshipId` |
| Index fields, where and select keys, `groupBy` and `distinct` string lists, nested writes, types, mocks | `@@index([subscriptionPlanId, status, requestedAt])`, `{ where: { subscriptionId } }`, `by: ["subscriptionPlanId", "status"]`, `planIdField: "subscriptionPlanId"`   | the new field names                                  |
| Query parameters that carry the foreign key                                                             | `?subscriptionId=`, `?subscriptionPlanId=`                                                                                                                           | `?mentorshipId=`, `?mentorshipPlanId=`               |
| Request body keys that carry the foreign key                                                            | `subscriptionId` (trial conversion, admin cancel, class-series sweep, support thread), `subscriptionPlanId` (trial request, plan material)                           | `mentorshipId`, `mentorshipPlanId`                   |
| JSON keys that mirror a foreign key                                                                     | `subscriptionId`, `subscriptionPlanId`, `renewedFromSubscriptionId`, `convertedToSubscriptionId` in a row that returns the field                                     | the new field names                                  |

The columns, the table names and every index and constraint name are unchanged: `prisma migrate diff` from `dev` prints an empty migration, and the default index names (`Appointment_subscriptionId_organizationId_idx`) are built from the mapped column, so no `map:` was needed on an index. The sidecar SQL, every `$queryRaw` string and the `isUniqueViolationOn(..., "renewedFromSubscriptionId")` check keep the column name, because Postgres reports columns.

Left as they are: the route parameters `[subscriptionId]` and `[subscriptionPlanId]` and the URLs under `/api/bookings/subscriptions` and `/api/plans/subscriptions` (the post-cutover sweep), the local variables that held an id, the Novu and email payload keys, the `BillingSubscription` foreign keys and `jobs/billing`, and the enum value `SUBSCRIPTION` (pull request 4).

### Pull request 4: what changed

| Kind                                                                                                                         | Old                                                                                                                               | New                                           |
| ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Enum value (stored value kept by `@map("SUBSCRIPTION")`) in `AppointmentsType`, `BookingHistoryEntity` and `CoveredPlanType` | `SUBSCRIPTION`                                                                                                                    | `MENTORSHIP`                                  |
| Enum value in `IncidentRemedyKind` (stored value kept by `@map("SUBSCRIPTION_EXTEND")`)                                      | `SUBSCRIPTION_EXTEND`                                                                                                             | `MENTORSHIP_EXTEND`                           |
| Every TypeScript and Zod reference                                                                                           | `AppointmentsType.SUBSCRIPTION`, `"SUBSCRIPTION"` in a `where`, a `data`, a comparison, a switch case, a record key or a `z.enum` | `AppointmentsType.MENTORSHIP`, `"MENTORSHIP"` |
| App-defined unions and maps that mirror the enum                                                                             | `"CONSULTATION" \| "SUBSCRIPTION" \| "WEBINAR" \| "CLASS"`, a `Record` keyed by appointment type                                  | `"MENTORSHIP"` in the same positions          |
| Query values the routes parse as the enum                                                                                    | `?appointmentType=SUBSCRIPTION`, `?type=SUBSCRIPTION` on three routes                                                             | `MENTORSHIP`                                  |

Stored values do not change. Each value keeps its `@map`, so the database enums and every existing row still say `SUBSCRIPTION`, and the schema-to-schema `prisma migrate diff` against `dev` is empty. Raw SQL that compares the stored value keeps it: `h.entity = 'SUBSCRIPTION'` in `scripts/appointments/expire-stale-requests.ts` and the `appointment_parent_matches_type` check in `prisma/sql/check-constraints.sql`. No other `$queryRaw` reads or compares one of these columns.

The lowercase wire label `"subscription"` (the `{ consultation, subscription, webinar, class }` maps, `PlanKind`, the `?type=subscription` of the allocate page, the staff appointment `type`, the pending-payments `type`) is a different vocabulary and keeps its spelling until the sweep. Every place that converted an enum value into that label, or the label back into the enum value, with `toLowerCase()` or `toUpperCase()` now maps `MENTORSHIP` and `"subscription"` explicitly, because the case conversion no longer reaches the old spelling (the staff appointment list, the pending-payments widget and route, the org materials panel, the cancellation notice fallback, the allocate link of the request detail, the slot read of the scheduling service, the library player's type label and the notices that hand the label to the Novu type label). The identifiers and codes that merely contain the word (`SUBSCRIPTION_STARTED`, `SUBSCRIPTION_UNPAID`, `LIVE_SUBSCRIPTION_STATUSES`, `MAX_SUBSCRIPTION_SESSIONS_PER_DAY`, the Novu workflow ids) are not values of these enums and wait for the sweep.

The wire changes with the value: every `appointmentType`, `planType`, `planKind`, `entity` and `kind` that carries the enum now reads `MENTORSHIP`, and the three query values above. There is no alias for the old value. Stored JSON: no Novu template reads the appointment type code (`appointmentTypeCode` is informational), so a queued `NotificationOutbox` payload that still carries `SUBSCRIPTION` renders the same text and needs no rewrite. The one persisted copy that is read back is a Razorpay order's `notes.appointmentType`, and it is read only for a capture that has no booking yet: a booking that exists names its own type (`lib/payments/webhooks/handlers.ts`), and a mentorship checkout creates its placeholder `Appointment` and links the `Payment` to it in the same request, so no mentorship capture reads the old note. No Data Cache shape carries the value. The Redis checkout lock key `event-checkout:SUBSCRIPTION:{planId}` is now `event-checkout:MENTORSHIP:{planId}`; the lock lives 45 to 60 seconds, so a deploy overlap cannot strand one.

### Wire keys in word 3

No model name is a JSON or query key, so pull request 1 changes nothing on the wire. The keys that mirror a schema field follow their field: the relation-field keys (`subscription`, `subscriptionPlan`, `subscriptionPlans`) move in pull request 2, the foreign-key keys (`subscriptionId`, `subscriptionPlanId`) in pull request 3, and the enum value `SUBSCRIPTION` in pull request 4, each with its zod schema and every caller and each with an old-to-new table for the mobile repository in its body. URL paths and route params keep their names until the post-cutover sweep.

### What is not the mentorship

`BillingSubscription` and its enum `SubscriptionModel` are the recurring-billing record for an organisation and keep their names. A Novu or Resend "subscriber" is the vendor's own term and is not renamed.

### What stays old on purpose

The database. Every sidecar, `$queryRaw` string and migration fixture that spells `"Subscription"`, `"SubscriptionPlan"` or `"SubscriptionContent"` keeps the old table name, because the shared database still has it. Prose and code comments that say "subscription" for the product's recurring mentorship plan keep the word until the post-cutover sweep.

### What a person reads

Every bell, email and notification setting says "mentorship". The Novu workflow family `subscription` is `mentorship`, and the email `appointmentType` and the buyer word of `planTypeWord` are `mentorship` too. The event ids (`subscription-started` and the rest), the email types (`SUBSCRIPTION_STARTED`), the stored entity references (`subscription:<id>`) and the `"subscription"` wire label are stored or compared values and keep their spelling until the sweep. Screen labels outside notices and settings, and help and policy copy, also wait for it.

## The post-cutover sweep, word 3

Code identifiers, file and folder names, URLs, route parameters, wire keys, the lowercase kind label (`mentorship`) and the plan storage folders now use the new word; `docs/api/wire-change-ledger.md` section 5.3 part 5 lists the wire rows. There is no alias and no redirect.

What keeps the old word: organisation billing (`BillingSubscription`), newsletter and webhook subscriptions, the stored ids (Novu workflow and event ids, email types, entity refs, dedupe and lock keys, the audit target kind, permission keys, Stream channel id prefix) and the database constraint names, which move in a later pull request. Prose and comments follow in their own pull request.

## Roles

`UserRole` is now `PlatformRole` and `MemberRole` is now `OrgRole`. Only the Prisma type names changed: each enum keeps its database type through `@@map("UserRole")` and `@@map("MemberRole")`, every value kept its spelling in that pull request (`CONSULTEE` became `LEARNER` in word 2, pull request 4), and the schema-to-schema `prisma migrate diff` against `dev` is empty. Every TypeScript reference moved with it: the `@prisma/client` imports, `z.nativeEnum(PlatformRole)`, the `Set<OrgRole>` permission tables and the type casts on the session role. Raw SQL casts such as `::"UserRole"` keep the database name.

Nothing on the wire changed in that pull request. The session and JSON `role` keys carry values and keep their names, and the in-process `userRole` argument that route handlers pass to the scope parser is not a wire key. `UserRoleEnum` in `schemas/user.ts` is a local Zod export, not the Prisma type, and keeps its name until the post-cutover sweep.

This is only the rename. The two axes are still entangled with personas. The owner accepted the split on 8 December 2026, to land before the cutover: `PlatformRole` becomes `USER`, `ORG_OPERATOR`, `STAFF` and `ADMIN`, the expert and learner personas come from the profiles a user holds, and `OrgRole` keeps the management roles with a `MEMBER` floor and a `persona` on the membership. It is not built here; the design, the decisions and the implementation order are [the role split record](2026-12-08-role-split-platform-role-persona.md).

## Word 4: the expert

Word 4 renames the `Consultant…` models to `Expert…`. The schema has eight models with the `Consultant` prefix and a ninth, `ProgramConsultantAllowlist`, which pull request 2 renames; two enums (`ConsultantFeeWaiverReason`, `ConsultantVerificationStatus`) carry the prefix too. Like word 2, it lands by Prisma surface, each pull request compiler-atomic and branched from `dev` after the one before merged.

| Pull request | Surface                                                                                                                                                                                                                                                            | State |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- |
| 1            | The eight `Consultant…` models and their accessors: `ConsultantProfile` becomes `ExpertProfile` with `@@map`, and `prisma.consultantProfile` becomes `prisma.expertProfile`                                                                                        | Built |
| 2            | The relation fields typed with those models: `consultantProfile` (25 fields), `consultantProfiles`, `consultantReviews` and `EarningsHold.consultantEarnings`                                                                                                      | Built |
| 3            | The foreign keys `consultantProfileId` (28 fields) and `consultantEarningsId`, each with `@map`, and the query parameters that mirror them                                                                                                                         | Built |
| 3b           | The six money scalars `consultantSharePaise` (two fields), `consultantBps`, `consultantBpsApplied`, `consultantBpsAtBooking` and `consultantInitiatedBps`, each with `@map`                                                                                        | Built |
| 4            | The enum values `CONSULTANT` (four enums, `PlatformRole` excepted) and the two enum names above, with `@map`                                                                                                                                                       | Built |
| 4b           | The eight compound values: `CONSULTANT_PAYABLE`, `CONSULTANT_RECEIVABLE`, `CONSULTANT_UNAVAILABLE`, `CONSULTANT_EMERGENCY`, `CONSULTANT_ISSUE`, `CONSULTANT_NO_SHOW`, `CONSULTANT_LATE` and `WRONG_CONSULTANT`, with `@map` on `dev` and with none on the baseline | Built |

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

### Pull request 2: what changed

| Kind                                                                    | Old                                                                                                                                                                                    | New                                                                               |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Relation fields (no column, so no `@map`)                               | `consultantProfile` (25 fields), `consultantProfiles` on `Domain`, `SubDomain` and `Tag`, `consultantReviews` on `LearnerProfile` and `Appointment`, `EarningsHold.consultantEarnings` | `expertProfile`, `expertProfiles`, `expertReviews`, `expertEarnings`              |
| Relation names of the explicit one-to-many relations                    | `ConsultantMembership`, `ConsultantOrganizationEarnings`                                                                                                                               | `ExpertMembership`, `ExpertOrganizationEarnings`                                  |
| Include, select, where and order-by keys, nested writes, and every read | `{ consultantProfile: { select: ... } }`, `data: { consultantProfile: { create } }`, `plan.consultantProfile?.user`                                                                    | the `expert…` names                                                               |
| Zod keys, types, mocks and local variables that held a relation         | `consultantProfile` in the onboarding payload and in every hand-written type that mirrors a row                                                                                        | `expertProfile`                                                                   |
| JSON keys that mirror the relation                                      | `consultantProfile` in a response that returns a plan, appointment, membership, collaborator, review, earning or payout row                                                            | `expertProfile`, and likewise `expertProfiles`, `expertReviews`, `expertEarnings` |

The two implicit many-to-many relations, `ConsultantProfileToSubDomain` and `ConsultantProfileToTag`, keep their names in this pull request: Prisma derives the join table names (`_ConsultantProfileToTag`) from them, so renaming them would be a table rename. The cutover baseline renames them; see "Leftover names on the cutover baseline". The ninth model, `ProgramConsultantAllowlist` (a curated expert panel per program), is renamed here: `ProgramExpertAllowlist` with `@@map("ProgramConsultantAllowlist")`, its accessor `programExpertAllowlist`, and the field `Program.consultantAllowlist`, which becomes `expertAllowlist`; the default index and constraint names derive from the mapped table name, so the schema diff stays empty. The foreign keys (`consultantProfileId`, `consultantEarningsId`), the enum values, the route params and the URLs are unchanged, and so is the `owner: "consultantProfile"` label in `lib/storage/profile-folders.ts`, which names a storage folder owner and not a relation.

The pull request is over 150 files because Prisma renames the field and the compiler then fails every file that reads it; it is the same atomic exception as pull request 1.

### Pull request 3: what changed

| Kind                                                                    | Old                                                                                                                                                                 | New                                   |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Foreign keys (column kept by `@map("<old column>")`)                    | `consultantProfileId` on 28 models, `EarningsHold.consultantEarningsId`                                                                                             | `expertProfileId`, `expertEarningsId` |
| Session field                                                           | `User.consultantProfileId`, the Better Auth `additionalFields` key and `session.user.consultantProfileId`                                                           | `expertProfileId`                     |
| Compound unique keys that Prisma derives from the field names           | `programId_consultantProfileId`, `consultantProfileId_buyerUserId`, `referralId_consultantProfileId`, `consultantProfileId_userId_windowStart`, and two longer ones | the same names with `expertProfileId` |
| Index and unique field lists, `where`, `select`, `data`, `groupBy` keys | `by: ["consultantProfileId"]`, `{ consultantProfileId }`, `Pick<T, "consultantProfileId">`                                                                          | the `expert…` names                   |
| Query parameters and request body keys                                  | `?consultantProfileId=` on thirteen routes, `consultantProfileId` in the plan, slot, trial, backup-interest, catalog, discount and fee-waiver bodies                | `expertProfileId`                     |
| JSON keys that mirror a foreign key                                     | `consultantProfileId` in any response row of the 29 models and in the session user                                                                                  | `expertProfileId`                     |

The default index, unique and foreign-key names derive from the mapped column, so the schema diff stays empty and no `map:` was needed. The pull request is over 150 files for the same reason as pull request 1: Prisma drops the old field and the compiler fails every reader.

What stays old on purpose: every `$queryRaw` string and sidecar (they name the column; the one raw read that feeds a renamed row type, `lib/digital-products/review-reminders.ts`, aliases the column `AS "expertProfileId"`), the `[consultantProfileId]` route segment of `/api/consultants/[consultantProfileId]/plan-client`, the plural body key `consultantProfileIds` of the admin payout batch (it is not a schema field), the log and Sentry context keys and the stored `SystemEvent.context` key of the expert-reliability strike (the identifier sweep takes them after the cutover), local variables, prose and comments. The six money scalars `consultantSharePaise` (two fields), `consultantBps`, `consultantBpsApplied`, `consultantBpsAtBooking` and `consultantInitiatedBps` are not foreign keys and move in their own pull request before the cutover.

### Pull request 3b: what changed

| Kind                                                             | Old                                                                                                                                                                                                                                                 | New                                                                                                                   |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Money and basis-point scalars (column kept by `@map`)            | `ExpertEarnings.consultantSharePaise`, `OrganizationEarnings.consultantSharePaise`, `RateCard.consultantBps`, `OrganizationEarnings.consultantBpsApplied`, `BookingUtilization.consultantBpsAtBooking`, `CancellationPolicy.consultantInitiatedBps` | `expertSharePaise`, `expertBps`, `expertBpsApplied`, `expertBpsAtBooking`, `expertInitiatedBps`                       |
| The result-extension map that turns `BigInt` paise into `number` | `consultantSharePaise: f("consultantSharePaise")` under `organizationEarnings` and `expertEarnings` in `lib/prisma-extensions.ts`                                                                                                                   | `expertSharePaise: f("expertSharePaise")`: the key is the field name and the argument is the field name, so both move |
| JSON and body keys that mirror the fields                        | the rate-card request body and response (`consultantBps`), earnings rows (`consultantSharePaise`, `consultantBpsApplied`), the rate-card wizard form key                                                                                            | `expertBps`, `expertSharePaise`, `expertBpsApplied`                                                                   |

The default index and constraint names derive from the mapped column, so the schema diff stays empty. The sidecar constraints `organization_earnings_*` and `rate_card_bps_sum_is_whole` in `prisma/sql/check-constraints.sql` and every `$queryRaw` string name the columns and are unchanged. `scripts/ci/check-money-columns.ts` (no `Int` money column) and the BigInt drift guard `__tests__/lib/prisma-money-extension.test.ts` pass against the new names. The derived percent `consultantInitiatedPct` is not a schema field and keeps its name.

### Pull request 4: what changed

| Kind                                                              | Old                                                                                                                           | New                                                 |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Enum value (stored value kept by `@map("CONSULTANT")`)            | `CONSULTANT` in `ParticipantRole`, `RescheduleInitiatorRole`, `DocumentUploadRole` and `RatingCause`                          | `EXPERT`                                            |
| Enum names (database type kept by `@@map`)                        | `ConsultantFeeWaiverReason`, `ConsultantVerificationStatus`                                                                   | `ExpertFeeWaiverReason`, `ExpertVerificationStatus` |
| App-defined unions that mirror the enum and already say `LEARNER` | `"CONSULTANT" \| "LEARNER"` in `Viewer`, `StatusViewer`, `RescheduleSide`, the `uploadedByRole` unions and the refund `actor` | `"EXPERT" \| "LEARNER"`                             |
| Keys that carry the value                                         | `participants[].role`, `initiatorRole`, `uploadedByRole`, `ratingCause`, the `RatingCauseSchema` body value                   | the same keys with `"EXPERT"`                       |

`PlatformRole.CONSULTANT` stays: the role-split design pull request replaces that enum, so renaming a value that is about to go would only move the session and JSON `role` twice. Everything that reads `User.role` (the session user, the user rows, the onboarding payload, the `?add=CONSULTANT` link, the notification audience map) keeps `"CONSULTANT"`. Raw SQL and the sidecars never name the value, so nothing there changed. The Novu document-share template compares `payload.uploadedByRole == 'LEARNER'` only, so a queued `"CONSULTANT"` payload reads as the expert branch and needs no rewrite and no sync.

Stored JSON keeps its spelling: the foreign-key rename had written `expertProfileId` and `expertEarningsId` into audit and finding JSON, so this pull request restores `consultantProfileId` and `consultantEarningsId` in the fee-waiver doors' `before` and `after` images, the catalog plan's org audit `details` and the reversed-earning ledger finding. The Prisma field is the new name and the stored key is the old one; log, Sentry and strike-context keys follow the same rule.

Also unchanged on purpose, because each is a separate vocabulary and not one of the four enums: the `CONSULTANT_PAYABLE` and `CONSULTANT_RECEIVABLE` ledger account kinds, the `CONSULTANT_*` values of `CancellationReason` and `SupportIssueType`, the `by` and `side` labels in the booking-status and money-state facts, the payout `rail` and the TDS `deducteeType`. The pull request is over 150 files because the compiler fails every reader of a renamed value; it is the same atomic exception as the earlier pull requests.

### Pull request 4b: the compound values

| Enum                 | Old value                                                            | New value                                                |
| -------------------- | -------------------------------------------------------------------- | -------------------------------------------------------- |
| `LedgerAccountKind`  | `CONSULTANT_PAYABLE`, `CONSULTANT_RECEIVABLE`                        | `EXPERT_PAYABLE`, `EXPERT_RECEIVABLE`                    |
| `CancellationReason` | `CONSULTANT_UNAVAILABLE`, `CONSULTANT_EMERGENCY`, `CONSULTANT_ISSUE` | `EXPERT_UNAVAILABLE`, `EXPERT_EMERGENCY`, `EXPERT_ISSUE` |
| `SupportIssueType`   | `CONSULTANT_NO_SHOW`, `CONSULTANT_LATE`, `WRONG_CONSULTANT`          | `EXPERT_NO_SHOW`, `EXPERT_LATE`, `WRONG_EXPERT`          |

The baseline rebuilds the database, so each new member is also the stored value: the enum has no `@map`. One derived string spells a ledger kind: `LedgerAccount.id` is `<kind>|<organization or _>|<expert profile or _>|INR`, built by `ledgerAccountId`, so a new account is `EXPERT_PAYABLE|_|<id>|INR`. No other string is derived from these values: reconcile findings are keyed by finding kind, no cache tag, lock, idempotency key or `SystemEvent.context` carries a ledger kind, a cancellation reason or an issue type, and no sidecar or raw SQL names them.

`SupportCase.category` stores a ticket's issue type name, and the rebuilt database holds no row written under the old spelling, so `ORG_SENSITIVE_PERSONAL_CATEGORIES` lists the new names only.

Not renamed, because they are other vocabularies that share a spelling: the expert-reliability strike cause and the session outcome `CONSULTANT_NO_SHOW` (stored in `SystemEvent.context`, read by the reliability card), and the `PROPOSED_CONSULTANT_NO_SHOW` filter. The history reason `EXPERT_UNAVAILABLE` for a lapsed approval already existed under that spelling, so the trace now words it like the cancellation reason of the same name.

## The post-cutover sweep, word 4

Code, file names, page URLs, API paths, parameters, JSON keys and error codes now say `expert`. The wire rows are in section 6.33 of the [wire-change ledger](../api/wire-change-ledger.md). There are no redirects and no aliases.

What keeps the old spelling, because stored rows or a vendor already carry it:

- the audit `target.kind` values that begin `Consultant`, and the keys `consultantProfileId`, `consultantEarningsId` and `consultantBps` inside audit and `SystemEvent` JSON;
- the values `CONSULTANT_NO_SHOW` (session outcome and strike cause) and `WITHDRAWN_BY_CONSULTANT`;
- stored refund reasons ending `consultant-initiated`, and the contact category value `consultant`, which the help articles' front matter names;
- refund and email dedupe keys, including the entity ref `consultantPayout:<id>`;
- the cron job name `detect-consultant-no-shows`, the storage prefix `consultant-<profileId>`, the Stream custom keys `consultantUserId` and `dm_consultant_user_id`, the Novu workflow id `new-consultant-application` and the database constraint names;
- `scripts/db/recompute-consultant-ratings.ts`, which a deny rule names, and the GitHub secret and variable names `LOAD_GATE_CONSULTANT_*`.

Comments, prose and copy that say "consultant" are changed in a later pull request.

## Leftover names on the cutover baseline

Owner decision, 9 December. Five schema names still said subscription or consultant after words 3 and 4, because each was either a stored name or a join-table name that the shared database still carried. The baseline rebuilds the database, so it renames them with no `@map`; the migration creates the new names.

| Kind                  | Old                                                                                    | New                                                                          |
| --------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Preference switch     | `NotificationPreference.subscriptionAlerts`                                            | `mentorshipAlerts`                                                           |
| Notification category | `NotificationCategory.subscriptions` (also the `PreferenceCategory` type)              | `mentorships`                                                                |
| Relation names        | `SubscriptionCancelledBy`, `SubscriptionRenewal`                                       | `MentorshipCancelledBy`, `MentorshipRenewal`                                 |
| Implicit join tables  | `_ConsultantProfileToSubDomain`, `_ConsultantProfileToTag`, `_TopicToSubscriptionPlan` | `_ExpertProfileToSubDomain`, `_ExpertProfileToTag`, `_TopicToMentorshipPlan` |

The category is also the Novu tag of every mentorship workflow (`tags: [family.category]` in `lib/novu/templates/index.ts`), so the owner re-syncs Novu after the baseline lands; the workflow ids (`subscription-started` and the rest) and the family id `subscription` are not part of this change. No queued row stores the category as JSON: the only stored copy is the `FailedEmail.deliveryCategory` enum column, which the rebuilt database starts empty. The wire keys move with the field: the `PUT` and `GET` body of `/api/novu/preferences` and the `notifications` object in the privacy export carry `mentorshipAlerts` (ledger section 6.6).

## Alternatives not chosen

| Alternative                                | Why it was rejected                                                                                                                                              |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rename the tables now with a migration     | `dev`, previews and `prod` share one database, so `ALTER … RENAME` breaks running code during the deploy. The data is mock, so the rename waits for the cutover. |
| Keep the old names and document a glossary | Two vocabularies for the life of the code; the mobile repository would read names the models never declare.                                                      |
| Redirect old URLs and alias old wire keys  | There is no live traffic to protect before launch, and an alias keeps two names for one thing, which is the problem this rename removes.                         |
| Rename all four words in one pull request  | Past 150 files, and one failure would block the smallest word. Four pull requests prove the recipe on the smallest word first.                                   |

## Deprecated & Superseded Approaches

- `UserRole` and `MemberRole` are superseded in code by `PlatformRole` and `OrgRole`. The old names remain only as `@@map` strings, in raw SQL casts and in dated decision records.
- `NewsletterSubscriber`, `NewsletterStatus` and `NewsletterSource` are superseded in code by `NewsletterMailingListMember` and its two enums. The old names remain only as `@@map` strings, in the sidecars and in dated decision records.
- The vocabulary tables in earlier growth records (`2026-11-08-growth-waitlist-newsletter-referrals.md`) name the old model and stay as written; the current term is in `docs/growth/00-overview.md`.
- The earlier statement that the relation names and the two `Consultant*` join tables "keep their names" is superseded by "Leftover names on the cutover baseline"; it holds only for the pull requests that merged to `dev`.
