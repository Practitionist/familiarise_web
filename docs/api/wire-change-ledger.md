---
title: Mobile wire-change ledger
type: reference
audience: the mobile team updating its schema copy and the JSON it reads or serves; engineers adding a wire change
status: live
last-reviewed: 2026-12-08
---

# Mobile wire-change ledger

This page is the one place that lists every JSON key, query parameter, enum value and stored name that the rename train changed, with the old spelling next to the new one. The train is rename B (every money field ends in `Paise`), rename C (one domain vocabulary: learner, mentorship, expert, mailing list) and rename D1 (outbox names). The old-to-new tables used to live in the bodies of about fifteen pull requests, which the mobile team had to read one by one. Everything below was checked against the code on `dev`; where a pull-request body was wrong, the row says so and the correction is repeated in [Corrections to pull-request bodies](#9-corrections-to-pull-request-bodies).

## 1. How to read this page

### 1.1 Two surfaces

The mobile app meets the web platform in two places, and a rename can reach either one.

1. **The web JSON.** The Next.js routes under `app/api/` return and accept JSON. The mobile app uses a Dart Frog backend of its own, which serves some of the same paths itself, so a key listed here matters wherever the mobile code mirrors a web contract (the guides in this folder, a Dart model, a test fixture).
2. **The database.** The mobile backend reads the same Postgres database through its own generated client, which is built from a pinned copy of `prisma/schema.prisma` and `prisma/sql/`. Prisma names changed in the schema, but the database kept its old table, column and enum value names behind `@@map` and `@map`. Section 8 lists every mapped name.

### 1.2 The rules the train followed

- **No alias, no redirect.** An old key is not accepted next to the new one, and the platform is pre-launch, so no live traffic needed protecting. A client that still sends or reads the old key gets a missing key, not a translation. One narrow exception exists for stored data and is named in section 5.5.
- **The column or stored value usually stays.** Each renamed field keeps its database column through `@map("<old column>")`, each renamed model keeps its table through `@@map("<old name>")`, and each renamed enum value keeps its stored value through `@map("<old value>")`. A schema-to-schema `prisma migrate diff` between `dev` and each pull request printed an empty migration, so no pull request in the train touched the database. The decision records are `docs/decisions/2026-12-07-money-fields-paise-suffix.md` and `docs/decisions/2026-12-08-domain-vocabulary-rename.md`.
- **Vendor payloads keep the vendor's names.** The Razorpay `amount` request and response fields, webhook parsing, Novu payload keys and email props did not change.
- **URLs and route parameters did not change.** `/api/bookings/subscriptions`, `/dashboard/consultee/...` and `[consulteeId]` wait for a sweep after the cutover to versioned migrations.
- **Nothing in the train is on `prod` yet.** The newest commit on `prod` is the 2026-12-01 release, and every pull request below merged into `dev` on 2026-12-06 or later.

### 1.3 Columns

Every table below uses the same columns. `PR` is the pull request number, `Merged` is the UTC merge date, `Route or reader` is the route (or the named reader when no route serves it), `Old` and `New` are the spellings, `Dir` is `req` for a request body, `qry` for a query parameter, `res` for a response, and `Notes` carries the caveat. Amounts are paise (1 rupee is 100 paise) as JSON numbers unless a note says string.

### 1.4 Merge order

| PR    | Group                                           | Merged (UTC)     |
| ----- | ----------------------------------------------- | ---------------- |
| #3259 | other: display currencies removed               | 2026-12-06 20:22 |
| #3267 | B1: `Payment.amount`                            | 2026-12-07 12:05 |
| #3271 | B3: plan prices, trial prices, discount cap     | 2026-12-07 17:35 |
| #3269 | B5: organisation billing account                | 2026-12-07 18:20 |
| #3278 | B2a: `Payment` list price and GST               | 2026-12-07 18:54 |
| #3279 | B2b: referral money fields                      | 2026-12-07 19:14 |
| #3281 | C word 1: newsletter                            | 2026-12-07 19:55 |
| #3286 | C word 2, part 1: learner model                 | 2026-12-07 23:06 |
| #3291 | D1: outbox tables and drainers                  | 2026-12-07 23:23 |
| #3301 | C word 2, part 2: learner relation fields       | 2026-12-08 07:00 |
| #3298 | C word 3, part 1: mentorship models             | 2026-12-08 07:44 |
| #3305 | C word 2, part 3: `learnerProfileId`            | 2026-12-08 09:36 |
| #3302 | C role type names                               | 2026-12-08 09:59 |
| #3303 | other: payment method casing, plan POST removed | 2026-12-08 10:33 |
| #3314 | C word 2, part 4: `LEARNER` role value          | 2026-12-08 11:49 |
| #3308 | C word 3, part 2: mentorship relation fields    | 2026-12-08 12:08 |
| #3304 | C word 4, part 1: expert models                 | 2026-12-08 12:44 |
| #3317 | C word 3, part 3: mentorship foreign keys       | 2026-12-08 15:14 |
| #3318 | C word 4, part 2: expert relation fields        | 2026-12-08 16:08 |

## 2. A worked example

Priya Anderson (a learner) buys Hannah Anderson's mentorship plan, which lists at ₹1,500.00 (150,000 paise), on Mon 7 Dec 2026 at 16:30 IST. The platform is GST-registered in this example, so GST at 18 % adds ₹270.00 (27,000 paise), and she pays ₹1,770.00 (177,000 paise). The names come from the seed name lists in `prisma/seedFiles/1a-create-users.ts`.

What her session user object, her payment and her appointment looked like before the train and what they look like on `dev` now:

| Where                                              | Before the train                                                 | On `dev` now                                                                    |
| -------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `GET /api/auth/get-session`, `user.role`           | `"CONSULTEE"`                                                    | `"LEARNER"`                                                                     |
| `GET /api/auth/get-session`, learner profile id    | `user.consulteeProfileId`                                        | `user.learnerProfileId`                                                         |
| `GET /api/scheduling/appointments/[appointmentId]` | `payment[].amount` 177000, `payment[].taxAmount` 27000           | `payment[].amountPaise` 177000, `payment[].taxAmountPaise` 27000                |
| The same response, the plan                        | `subscription.subscriptionPlan.price` 150000                     | `mentorship.mentorshipPlan.pricePaise` 150000                                   |
| `GET /api/admin/payments/[paymentId]`              | root `amount` 177000, `originalAmount` 150000, `taxAmount` 27000 | root `amountPaise` 177000, `originalAmountPaise` 150000, `taxAmountPaise` 27000 |

In the database nothing moved: the `Payment` row still sits in the `amount` column with 177000, and Priya's `User.role` still stores `CONSULTEE`. Only the Prisma client and the JSON say the new names.

## 3. Session and auth

The session is built by Better Auth in `lib/auth.ts` (`additionalFields` and `customSession`). The cookie cache is off (`cookieCache: { enabled: false }`), so the server rebuilds the session object from the user row on every request. No session needs a reset and nobody needs to sign in again. The only stale holders are a browser tab or a mobile build that still runs the old code: it reads `undefined` for a renamed key until it ships the new one.

| PR    | Merged     | Route or reader                                                                                    | Old                       | New                     | Dir | Notes                                                                                                                                              |
| ----- | ---------- | -------------------------------------------------------------------------------------------------- | ------------------------- | ----------------------- | --- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| #3305 | 2026-12-08 | `GET /api/auth/get-session`, sign-in and sign-up responses, `user` object                          | `consulteeProfileId`      | `learnerProfileId`      | res | Session field. No alias.                                                                                                                           |
| #3305 | 2026-12-08 | Onboarding submit response, `user` object                                                          | `user.consulteeProfileId` | `user.learnerProfileId` | res | Session field.                                                                                                                                     |
| #3314 | 2026-12-08 | `GET /api/auth/get-session`, sign-in and sign-up responses, `user.role`                            | `"CONSULTEE"`             | `"LEARNER"`             | res | Enum value; stored value unchanged via `@map("CONSULTEE")`.                                                                                        |
| #3314 | 2026-12-08 | Better Auth `role` additional field and `admin({ defaultRole })` in `lib/auth.ts`                  | `defaultRole` `CONSULTEE` | `defaultRole` `LEARNER` | n/a | `adminRoles` stays `ADMIN` and `STAFF`.                                                                                                            |
| #3269 | 2026-12-07 | `GET /api/auth/get-session`, `user.organizationMemberships[]`                                      | `walletBalance`           | `walletBalancePaise`    | res | Session field, paise or `null`. Built in `lib/auth.ts` from the billing account.                                                                   |
| #3314 | 2026-12-08 | Onboarding submit body (`OnboardingFormDataSchema`) and `OnboardingDraft.role`, the learner branch | `role: "CONSULTEE"`       | `role: "LEARNER"`       | req | A draft saved before the deploy is quarantined, not restored: `ONBOARDING_DRAFT_PAYLOAD_VERSION` in `utils/onboarding-draft.ts` moved from 1 to 2. |
| #3301 | 2026-12-08 | Onboarding request body key                                                                        | `consulteeProfile`        | `learnerProfile`        | req | `schemas/user.ts` and `utils/onboarding.ts`. The nested expert key `consultantProfile` is still old; see section 7.                                |

Role type names changed too, but they are types and not wire values. `UserRole` is now `PlatformRole` and `MemberRole` is now `OrgRole` (#3302), each keeping its database type name through `@@map`. No JSON key or value moved in that pull request, and `OrgRole` already had its own `LEARNER` value that never stored `CONSULTEE`, so the two `LEARNER` values live in different enums.

The `role` key itself is unchanged in every response that carries a user: `/api/user/*`, the user directory and chat user search, `GET /api/stream/debug`, the back-office user lists, `participants[].role` and `seat.role` on appointment, booking and event JSON, `initiatorRole` on reschedule requests, `uploadedByRole` on documents and `raterRole` on appointment feedback. Only the learner value moved, from `"CONSULTEE"` to `"LEARNER"`. The `GET /api/admin/users?role=` filter parses with `z.nativeEnum(PlatformRole)` and a stale `CONSULTEE` falls through `.catch(undefined)` to no filter.

## 4. Rename B: money fields end in `Paise`

Group 4 of rename B (earnings, payouts, TDS) is not merged; see section 7. The two `InPaise` names lose the `In`: `trialPriceInPaise` is now `trialPricePaise` and `minTrialPriceInPaise` is now `minTrialPricePaise`.

### 4.1 B1: `Payment.amount` becomes `amountPaise` (#3267)

Every key carries `Payment.amount`, the final amount charged to the gateway after discounts, tax and credits.

| PR    | Merged     | Route or reader                                                                | Old                                                      | New                                | Dir | Notes                                                                                       |
| ----- | ---------- | ------------------------------------------------------------------------------ | -------------------------------------------------------- | ---------------------------------- | --- | ------------------------------------------------------------------------------------------- |
| #3267 | 2026-12-07 | `GET /api/admin/payments`                                                      | `payments[].amount`                                      | `payments[].amountPaise`           | res |                                                                                             |
| #3267 | 2026-12-07 | `GET /api/admin/payments/[paymentId]`                                          | `amount` at the response root                            | `amountPaise` at the response root | res | The route spreads the row at the root. The PR body said `payment.amount`; corrected.        |
| #3267 | 2026-12-07 | `GET /api/admin/subscriptions`                                                 | `subscriptions[].amount`                                 | `subscriptions[].amountPaise`      | res | The list key `subscriptions` is unchanged.                                                  |
| #3267 | 2026-12-07 | `GET /api/checkout/verify`                                                     | `amount` (top level)                                     | `amountPaise` (top level)          | res | The PR body also named `payments[].amount`; that array is internal and not in the response. |
| #3267 | 2026-12-07 | `GET /api/payments/[paymentId]/recover`                                        | `payment.amount`                                         | `payment.amountPaise`              | res |                                                                                             |
| #3267 | 2026-12-07 | `GET /api/payments/disputes`                                                   | `disputes[].payment.amount`                              | `disputes[].payment.amountPaise`   | res | The dispute's own `amount` key is unchanged (it already came from `Dispute.amountPaise`).   |
| #3267 | 2026-12-07 | `GET /api/admin/disputes/[disputeId]`                                          | `dispute.payment.amount`                                 | `dispute.payment.amountPaise`      | res |                                                                                             |
| #3267 | 2026-12-07 | `GET /api/admin/earnings`, `GET /api/organizations/[orgId]/earnings`           | `payment.amount` (nested)                                | `payment.amountPaise`              | res |                                                                                             |
| #3267 | 2026-12-07 | `GET /api/organizations/[orgId]/reimbursements`                                | `items[].amount`                                         | `items[].amountPaise`              | res | The route spreads the row.                                                                  |
| #3267 | 2026-12-07 | `GET /api/organizations/[orgId]/billing-account/invoices/[invoiceId]`          | `payment.amount`                                         | `payment.amountPaise`              | res |                                                                                             |
| #3267 | 2026-12-07 | `GET /api/admin/referrals/held`                                                | `qualifyingPayment.amount`                               | `qualifyingPayment.amountPaise`    | res |                                                                                             |
| #3267 | 2026-12-07 | `GET /api/scheduling/appointments/[appointmentId]`                             | `payment[].amount` (and children)                        | `payment[].amountPaise`            | res | The key `payment` is an array here.                                                         |
| #3267 | 2026-12-07 | `GET /api/user/privacy/export`                                                 | `payments[].amount`                                      | `payments[].amountPaise`           | res |                                                                                             |
| #3267 | 2026-12-07 | Support case reads (own case, staff workspace) and the staff appointments list | `payment.amount`                                         | `payment.amountPaise`              | res | Server-side readers for the web dashboards; no mobile route.                                |
| #3267 | 2026-12-07 | Learner payment history rows and `readSeatPayments` (roster seat payments)     | `amount`, and the credit usage's nested `payment.amount` | `amountPaise`                      | res | `readSeatPayments` returns a string. Web readers only.                                      |

Left unchanged on purpose: the checkout order result handed to Razorpay Checkout keeps `amount`, the Novu, email and notice payloads and the gateway refund and capture requests keep `amount`, and the Razorpay webhook parsing keeps `amount`.

### 4.2 B2a: `Payment` list price and GST (#3278)

| PR    | Merged     | Route or reader                                                                    | Old                                  | New                                     | Dir | Notes                                  |
| ----- | ---------- | ---------------------------------------------------------------------------------- | ------------------------------------ | --------------------------------------- | --- | -------------------------------------- |
| #3278 | 2026-12-07 | `GET /api/admin/payments/[paymentId]`                                              | `originalAmount`, `taxAmount` (root) | `originalAmountPaise`, `taxAmountPaise` | res | The route spreads the row at the root. |
| #3278 | 2026-12-07 | `GET /api/scheduling/appointments/[appointmentId]`                                 | `payment[].taxAmount`                | `payment[].taxAmountPaise`              | res |                                        |
| #3278 | 2026-12-07 | `GET /api/organizations/[orgId]/earnings`                                          | `payment.originalAmount`             | `payment.originalAmountPaise`           | res |                                        |
| #3278 | 2026-12-07 | Learner payment history and payment detail rows (`lib/data/consultee-payments.ts`) | `originalAmount`, `taxAmount`        | `originalAmountPaise`, `taxAmountPaise` | res | Web readers only.                      |
| #3278 | 2026-12-07 | Appointment detail payment card, requests inbox rows, pay-link callout             | `taxAmount`                          | `taxAmountPaise`                        | res | Web UI types, no mobile route.         |

`GET /api/checkout/verify` has no change for this group. The checkout quote (`deriveCheckoutAmount`, `determineTax`, the `priced` object and the pay-link `pricing` figures) is a computation result and keeps `originalAmount` and `taxAmount`, and the Razorpay order notes keep the keys they were written with.

### 4.3 B2b: referral money fields (#3279)

| PR    | Merged     | Route or reader                                                                             | Old                                                                                                                  | New                                                             | Dir | Notes                                                                                           |
| ----- | ---------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | --- | ----------------------------------------------------------------------------------------------- |
| #3279 | 2026-12-07 | `GET /api/referrals/credits`                                                                | `data.history[].amount`, `usedAmount`, `remainingAmount`                                                             | `amountPaise`, `usedAmountPaise`, `remainingAmountPaise`        | res | The route returns the credit row.                                                               |
| #3279 | 2026-12-07 | `GET /api/referrals/code`, `POST /api/referrals/code`, `POST /api/referrals/code/customize` | `data.referrerReward`, `refereeReward`, `totalEarned`                                                                | `referrerRewardPaise`, `refereeRewardPaise`, `totalEarnedPaise` | res | The routes return the code row. The first two fields are unused and are dropped at the cutover. |
| #3279 | 2026-12-07 | `GET /api/referrals`                                                                        | `data[].referrerRewardAmount`, `refereeRewardAmount`                                                                 | `referrerRewardAmountPaise`, `refereeRewardAmountPaise`         | res |                                                                                                 |
| #3279 | 2026-12-07 | `POST /api/referrals/apply`                                                                 | `data.referrerRewardAmount`, `data.refereeRewardAmount`                                                              | `referrerRewardAmountPaise`, `refereeRewardAmountPaise`         | res | `refereeRewardAmountPaise` is `null` at apply.                                                  |
| #3279 | 2026-12-07 | `GET /api/admin/referrals/credits`                                                          | `credits[].amount`, `usedAmount`, `remainingAmount`; `credits[].usages[].amount`, `originalAmount`, `restoredAmount` | the same names plus `Paise`                                     | res |                                                                                                 |
| #3279 | 2026-12-07 | `POST /api/admin/referrals/credits`, `POST /api/admin/referrals/credits/[creditId]/reverse` | the returned credit row, same keys as the list                                                                       | the same names plus `Paise`                                     | res | The request bodies already sent `amountPaise` and did not change.                               |
| #3279 | 2026-12-07 | Learner payments page, credit and credit-usage rows                                         | `amount`, `usedAmount`, `remainingAmount`                                                                            | the same names plus `Paise`                                     | res | Web reader only.                                                                                |

The pending-payments list keeps its `amount` and `referralCreditPaise` keys in this group because a row quotes a payment, not a credit; its `amount` moved in B3.

### 4.4 B3: plan prices, trial prices and the discount cap (#3271)

`price` became `pricePaise` on `ConsultationPlan`, `MentorshipPlan` (then still `SubscriptionPlan`), `WebinarPlan` and `ClassPlan`.

| PR    | Merged     | Route or reader                                                                                                                                                                                                                                                                         | Old                                                 | New                              | Dir      | Notes                                                                                                                                                                             |
| ----- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | -------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #3271 | 2026-12-07 | `POST /api/plans/consultations`, `PUT /api/plans/consultations/[consultationPlanId]`                                                                                                                                                                                                    | `price`                                             | `pricePaise`                     | req      | The body schemas are `ConsultationPlanBodySchema` and its siblings in `schemas/plans.ts`. The editor form keeps rupees under `price`; only the wire is renamed.                   |
| #3271 | 2026-12-07 | `POST /api/plans/subscriptions`, `PUT /api/plans/subscriptions/[subscriptionPlanId]`                                                                                                                                                                                                    | `price`, `trialPriceInPaise`                        | `pricePaise`, `trialPricePaise`  | req      | Both are paise.                                                                                                                                                                   |
| #3271 | 2026-12-07 | `POST` and `PATCH /api/bookings/webinars/crud-with-plan`, `POST` and `PATCH /api/bookings/classes/crud-with-plan`                                                                                                                                                                       | `price`                                             | `pricePaise`                     | req      |                                                                                                                                                                                   |
| #3271 | 2026-12-07 | `POST /api/plans/webinars`, `POST /api/plans/classes`                                                                                                                                                                                                                                   | `price`                                             | n/a                              | n/a      | The PR body listed these as renamed. #3303 then deleted both `POST` handlers, so they answer 405; see section 6.                                                                  |
| #3271 | 2026-12-07 | Every response that returns a plan row: the four `/api/plans/*` routes, both `crud-with-plan` routes, `GET /api/user/consultants` (`consultationPlans[]`, `subscriptionPlans[]`), collaboration reads, and plan objects embedded in appointment, booking, planner and checkout payloads | `price`; on subscription plans `trialPriceInPaise`  | `pricePaise`; `trialPricePaise`  | res      | On a subscription plan the object key is `mentorshipPlan` after #3308, and `subscriptionPlans[]` on `GET /api/user/consultants` is `mentorshipPlans[]` after #3308 (section 5.3). |
| #3271 | 2026-12-07 | `POST /api/organizations/[orgId]/catalog`                                                                                                                                                                                                                                               | `price`                                             | `pricePaise`                     | req      | A JSON number of paise (`z.number().int().min(0)`); a string is refused.                                                                                                          |
| #3271 | 2026-12-07 | `GET` and `POST /api/organizations/[orgId]/catalog`                                                                                                                                                                                                                                     | `webinars[].price`, `classes[].price`, `plan.price` | `pricePaise`                     | res      | The plan is a paise string here, because a `BigInt` is not JSON-serialisable.                                                                                                     |
| #3271 | 2026-12-07 | `GET`, `PATCH /api/admin/trial-pricing`                                                                                                                                                                                                                                                 | `minTrialPriceInPaise`                              | `minTrialPricePaise`             | req, res | Includes the audit before and after snapshot. Audit rows written before the deploy keep the old key.                                                                              |
| #3271 | 2026-12-07 | `POST /api/payments/discounts/validate`                                                                                                                                                                                                                                                 | `maxDiscount`                                       | `maxDiscountPaise`               | res      | `DiscountCode.discountValue` keeps its name: it is a percentage or paise by `discountType`.                                                                                       |
| #3271 | 2026-12-07 | `GET /api/dashboard/consultee/[consulteeId]/pending-payments`                                                                                                                                                                                                                           | `pendingPayments[].amount`                          | `pendingPayments[].amountPaise`  | res      | The list quotes a frozen payment or a plan price; B1 left it for this group.                                                                                                      |
| #3271 | 2026-12-07 | `GET /api/dashboard/admin/approval-payments`                                                                                                                                                                                                                                            | `approvalPayments[].amount`                         | `approvalPayments[].amountPaise` | res      | A plan or trial price.                                                                                                                                                            |

Left unchanged on purpose: `priceCurrency` and every key that already ended in `Paise` (`agreedPricePaise`, `basePricePaise`, the digital product `pricePaise`), the `price-asc` and `price-desc` sort values, and the `minPrice` and `maxPrice` query parameters. `GET /api/admin/analytics/cancellations` reads `pricePaise` internally and still exposes `summary.potentialRefundAmount`.

### 4.5 B5: organisation billing account (#3269)

`walletBalance` and `creditLimit` on `BillingAccount` are paise numbers or `null`; `null` on the limit means unlimited.

| PR    | Merged     | Route or reader                                            | Old                                           | New                                      | Dir | Notes                                                                                                                       |
| ----- | ---------- | ---------------------------------------------------------- | --------------------------------------------- | ---------------------------------------- | --- | --------------------------------------------------------------------------------------------------------------------------- |
| #3269 | 2026-12-07 | `PATCH /api/organizations/[orgId]/billing-account`         | `creditLimit`                                 | `creditLimitPaise`                       | req | A body that still names `creditLimit` is refused with 400 before anything is written (`RetiredCreditLimitKeySchema`).       |
| #3269 | 2026-12-07 | `GET`, `PATCH /api/organizations/[orgId]/billing-account`  | `billingAccount.walletBalance`, `creditLimit` | `walletBalancePaise`, `creditLimitPaise` | res | The route returns the row.                                                                                                  |
| #3269 | 2026-12-07 | `PATCH /api/admin/organizations/[orgId]/billing-account`   | `creditLimit`                                 | `creditLimitPaise`                       | req | Refused with 400 when live. A second-approver proposal stored under the old key replays as the new one (`renamedBodyKeys`). |
| #3269 | 2026-12-07 | `GET /api/organizations/[orgId]/billing-account/wallet`    | `billingAccount.walletBalance`                | `billingAccount.walletBalancePaise`      | res | A null balance reads as 0 here.                                                                                             |
| #3269 | 2026-12-07 | `GET /api/organizations/[orgId]`, `GET /api/organizations` | `billingAccount.walletBalance`, `creditLimit` | `walletBalancePaise`, `creditLimitPaise` | res | In the list the path is `data[].organization.billingAccount`. `POST /api/organizations` has no key change.                  |
| #3269 | 2026-12-07 | `GET /api/organizations/[orgId]/analytics`                 | `capabilities.walletBalance`                  | `capabilities.walletBalancePaise`        | res |                                                                                                                             |
| #3269 | 2026-12-07 | Org audit log `details` for `BILLING_ACCOUNT_UPDATED`      | `from.creditLimit`, `to.creditLimit`          | `creditLimitPaise`                       | res | Stored JSON. Rows written before the deploy keep the old key; the describer reads either.                                   |

`GET /api/organizations/[orgId]/billing` already served `creditLimitPaise`, and `GET /api/org-workspace/[orgWorkspaceId]/billing` already served `walletBalancePaise`.

## 5. Rename C: one domain vocabulary

### 5.1 Word 1: the newsletter list (#3281)

The model `NewsletterSubscriber` is now `NewsletterMailingListMember`, with enums `NewsletterMailingListMemberStatus` and `NewsletterMailingListMemberSource`. No JSON key or route contained the word, so the keys, the paths and the enum values (`PENDING`, `SUBSCRIBED`, `UNSUBSCRIBED`, `BOUNCED`; `LANDING_PAGE`, `FOOTER`, `BLOG`, `USE_CASE_PAGE`, `IMPORT`) are unchanged.

| PR    | Merged     | Route or reader                                        | Old                            | New                                 | Dir | Notes                                                                                  |
| ----- | ---------- | ------------------------------------------------------ | ------------------------------ | ----------------------------------- | --- | -------------------------------------------------------------------------------------- |
| #3281 | 2026-12-07 | `GET /api/admin/newsletter`, error body on a 500       | `"Failed to load subscribers"` | `"Failed to load the mailing list"` | res | Text only. The decision record says nothing changed on the wire; this one message did. |
| #3281 | 2026-12-07 | Back-office audit row for the CSV export, `targetKind` | `NewsletterSubscriberList`     | `NewsletterMailingListMemberList`   | res | Stored string. Rows written before keep the old value; nothing reads it back.          |

### 5.2 Word 2: the learner

#### Part 1: the model (#3286)

`ConsulteeProfile` is now `LearnerProfile`, table kept by `@@map("ConsulteeProfile")`. Nothing changed on the wire in this part.

#### Part 2: relation fields (#3301)

The relation field `consulteeProfile` on `User`, `Membership`, `ConsultantReview` (now `ExpertReview`) and `Trial` is now `learnerProfile`. A relation has no column, so there is no `@map`.

| PR    | Merged     | Route or reader                                                                                                                                                    | Old                | New              | Dir | Notes                                                                                               |
| ----- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ | ---------------- | --- | --------------------------------------------------------------------------------------------------- |
| #3301 | 2026-12-08 | `GET /api/trials`, `GET /api/trials/[trialId]`, `GET /api/organizations/[orgId]/members`, `GET /api/user/reviews`, the review lists the home and auth screens read | `consulteeProfile` | `learnerProfile` | res | Any response that returns a `User`, `Membership`, review or `Trial` row with the relation included. |
| #3301 | 2026-12-08 | `GET /api/user/privacy/export`                                                                                                                                     | `consulteeProfile` | `learnerProfile` | res | The export's `learnerProfile` key.                                                                  |
| #3301 | 2026-12-08 | Onboarding request body                                                                                                                                            | `consulteeProfile` | `learnerProfile` | req | Also listed in section 3.                                                                           |

The relation name `ConsulteeMembership` became `LearnerMembership` (a Prisma-only string with no database effect).

#### Part 3: the foreign key (#3305)

`consulteeProfileId` is now `learnerProfileId` on `User`, `Membership`, `ConsultantReview` (now `ExpertReview`) and `Trial`, each with `@map("consulteeProfileId")`. `User.learnerProfileId` stays `@unique`.

| PR    | Merged     | Route or reader                                                                                                                                                                                                             | Old                       | New                     | Dir | Notes                                                                                                            |
| ----- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ----------------------- | --- | ---------------------------------------------------------------------------------------------------------------- |
| #3305 | 2026-12-08 | `GET /api/auth/get-session`, sign-in and sign-up, onboarding submit response                                                                                                                                                | `user.consulteeProfileId` | `user.learnerProfileId` | res | Session field; see section 3.                                                                                    |
| #3305 | 2026-12-08 | `GET /api/user/dashboard-facets`                                                                                                                                                                                            | `consulteeProfileId`      | `learnerProfileId`      | res |                                                                                                                  |
| #3305 | 2026-12-08 | `GET /api/trials`, `GET /api/trials/check-eligibility`, `GET /api/bookings/consultations`, `GET /api/bookings/subscriptions`, `GET /api/bookings/classes`, `GET /api/bookings/webinars`, `GET /api/scheduling/appointments` | `?consulteeProfileId=`    | `?learnerProfileId=`    | qry | Seven routes. The check-eligibility error text now says `learnerProfileId and consultantProfileId are required`. |
| #3305 | 2026-12-08 | `POST /api/trials`                                                                                                                                                                                                          | `consulteeProfileId`      | `learnerProfileId`      | req | `CreateTrialSchema` in `schemas/trials.ts`.                                                                      |
| #3305 | 2026-12-08 | Any response that returns a whole `User`, `Membership`, review or `Trial` row: the trial routes, the review lists, the member lists, the privacy export                                                                     | `consulteeProfileId`      | `learnerProfileId`      | res |                                                                                                                  |

A raw query that reads the old column aliases it: `u."consulteeProfileId" AS "learnerProfileId"` in `lib/digital-products/review-reminders.ts`. The sidecar `prisma/sql/check-constraints.sql` still names the column `consulteeProfileId`.

#### Part 4: the role value (#3314)

The enum value `CONSULTEE` is now `LEARNER` in five enums, each keeping the stored value with `@map("CONSULTEE")`: `PlatformRole` (`User.role` and `OnboardingDraft.role`), `ParticipantRole`, `AppointmentFeedbackRole`, `RescheduleInitiatorRole` and `DocumentUploadRole`. The column defaults `User.role` and `AppointmentDocument.uploadedByRole` are now `@default(LEARNER)`. Only values change, never keys.

| PR    | Merged     | Route or reader                                                                                                                                                             | Old                 | New               | Dir | Notes                                                                                           |
| ----- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ----------------- | --- | ----------------------------------------------------------------------------------------------- |
| #3314 | 2026-12-08 | Session user `role`; any response that returns a user row or summary (`/api/user/*`, the user directory, chat user search, `GET /api/stream/debug`, back-office user lists) | `"CONSULTEE"`       | `"LEARNER"`       | res | Enum value; stored value unchanged via `@map("CONSULTEE")`. No alias.                           |
| #3314 | 2026-12-08 | `GET /api/admin/users?role=`                                                                                                                                                | `CONSULTEE`         | `LEARNER`         | qry | A stale `CONSULTEE` parses to no filter.                                                        |
| #3314 | 2026-12-08 | Appointment, booking and event JSON that lists participants or seats: `participants[].role`, `seat.role`                                                                    | `"CONSULTEE"`       | `"LEARNER"`       | res | `ParticipantRole`.                                                                              |
| #3314 | 2026-12-08 | Reschedule request and proposal JSON: `initiatorRole`                                                                                                                       | `"CONSULTEE"`       | `"LEARNER"`       | res | `RescheduleInitiatorRole`.                                                                      |
| #3314 | 2026-12-08 | Document and document-thread JSON: `uploadedByRole`                                                                                                                         | `"CONSULTEE"`       | `"LEARNER"`       | res | `DocumentUploadRole`. The Novu template for a document share compares `payload.uploadedByRole`. |
| #3314 | 2026-12-08 | Appointment feedback and review JSON: `raterRole`                                                                                                                           | `"CONSULTEE"`       | `"LEARNER"`       | res | `AppointmentFeedbackRole`, whose other value is `PROVIDER`.                                     |
| #3314 | 2026-12-08 | Onboarding submit body, learner branch                                                                                                                                      | `role: "CONSULTEE"` | `role: "LEARNER"` | req | See section 3.                                                                                  |

Still old on purpose, because they are identifiers and not role values: the error code `CONSULTEE_BOOKING_BUSY` (`utils/appointmentlock.ts`), the constants `CONSULTEE_JOIN_WINDOW_MS` and `MAX_CONSULTEE_RESCHEDULES`, and every `/dashboard/consultee/...` URL and `[consulteeId]` route parameter. A mobile client that matches on the error code must keep matching `CONSULTEE_BOOKING_BUSY`.

### 5.3 Word 3: the mentorship

#### Part 1: the models (#3298)

`Subscription`, `SubscriptionPlan` and `SubscriptionContent` are now `Mentorship`, `MentorshipPlan` and `MentorshipContent`, with tables kept by `@@map`. No wire change: no model name is a JSON key. `BillingSubscription` and its enum `SubscriptionModel` (an organisation's recurring billing record) are not the mentorship and keep their names.

#### Part 2: relation fields (#3308)

The relation fields that point at the three models are renamed. A relation has no column, so there is no `@map`. The rows below are the ones confirmed in a response on `dev`.

| PR    | Merged     | Route or reader                                                                                                                                                                                                                                                               | Old                                              | New                                          | Dir      | Notes                                                                          |
| ----- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------- | -------- | ------------------------------------------------------------------------------ |
| #3308 | 2026-12-08 | The appointment object in `GET /api/appointments/[appointmentId]` (`data.appointment`), `GET /api/scheduling/appointments/[appointmentId]` and `GET /api/checkout/verify` (`appointment`)                                                                                     | `subscription`                                   | `mentorship`                                 | res      | `Appointment`, `RegularTime` and `PlanEndChoice` carry it.                     |
| #3308 | 2026-12-08 | The plan on a mentorship or trial row: `GET /api/bookings/subscriptions` (`data[].mentorshipPlan`), `GET /api/bookings/subscriptions/[subscriptionId]` (`data.mentorshipPlan`), `GET /api/trials`, `GET` and `PATCH /api/trials/[trialId]`, and the appointment objects above | `subscriptionPlan`                               | `mentorshipPlan`                             | res      | Also on `MentorshipContent`, `PlanMaterial` and `PlanFaq`.                     |
| #3308 | 2026-12-08 | `GET /api/user/consultants`, `GET /api/user/consultants/[id]`                                                                                                                                                                                                                 | `subscriptionPlans`                              | `mentorshipPlans`                            | res      | Also on `Organization`, `ConsultantProfile` (now `ExpertProfile`) and `Topic`. |
| #3308 | 2026-12-08 | `GET` and `POST /api/plans/subscriptions` (the list is `data[].mentorshipContents`), `GET` and `PUT /api/plans/subscriptions/[subscriptionPlanId]`                                                                                                                            | `subscriptionContents`                           | `mentorshipContents`                         | req, res |                                                                                |
| #3308 | 2026-12-08 | `PUT /api/plans/subscriptions/[subscriptionPlanId]`, the sold rows under the plan                                                                                                                                                                                             | `subscriptions`                                  | `mentorships`                                | res      | `MentorshipPlan.subscriptions`.                                                |
| #3308 | 2026-12-08 | `GET /api/trials`, `GET /api/trials/[trialId]`, `PATCH /api/trials/[trialId]` conversion                                                                                                                                                                                      | `convertedToSubscription`                        | `convertedToMentorship`                      | res      | The request body key moved in part 3 (#3317).                                  |
| #3308 | 2026-12-08 | Relations on the learner profile and the user                                                                                                                                                                                                                                 | `subscriptionRequests`, `subscriptionsCancelled` | `mentorshipRequests`, `mentorshipsCancelled` | res      | Prisma relation fields; they appear in JSON only where a route includes them.  |

The #3308 body also lists about a dozen routes that read the relation on the server. None of their responses carries the renamed key; each was checked in the code on `dev`:

| Route                                                                                                | What the response is                                                                                                             |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/calendar/[appointmentId]`                                                                  | A signed `.ics` file (`Content-Type: text/calendar`), not JSON.                                                                  |
| `GET /api/organizations/[orgId]/support-threads`                                                     | A shaped list: `data[].appointment` holds `appointmentType`, `startsAt` and `planTitle`, with no relation key.                   |
| `GET /api/dashboard/admin/approval-payments`                                                         | A shaped list: `approvalPayments[]` rows carry `title`, `amountPaise`, `paymentUrl` and the expiry fields, with no relation key. |
| `GET /api/dashboard/consultee/[consulteeId]/pending-payments`                                        | A shaped list of display rows.                                                                                                   |
| `POST /api/meetings/[meetingId]/extend`, `POST /api/meetings/[meetingId]/reopen`                     | `reopen` answers `{ reopened, streamCallId }`; `extend` answers shaped bodies.                                                   |
| `GET /api/stream/booking-tag`                                                                        | `{ title, ... }`.                                                                                                                |
| `POST /api/stream/recordings/start`, `POST /api/stream/recordings/stop`                              | `{ success, message }`.                                                                                                          |
| `GET /api/payments/[paymentId]/recover`                                                              | A shaped `payment` object.                                                                                                       |
| `GET /api/admin/subscriptions`                                                                       | Flat display rows (`planTitle`, `subscriptionStatus`, `amountPaise`).                                                            |
| `POST /api/appointments/[appointmentId]/cancel`, `POST /api/appointments/[appointmentId]/reschedule` | Result objects (`success`, `slotsCancelled`, `quote`, and `rescheduleType`, `sessionsAffected`).                                 |

Unchanged on purpose and easy to mistake for a missed rename: the string `"subscription"` that labels an appointment or inbox type and the keys of every map by appointment type (`{ consultation, subscription, webinar, class }`), the list key `subscriptions` in the learner events response and in `GET /api/admin/subscriptions`, `Organization.subscription` and `Contract.subscription` (the billing subscription), URLs under `/api/bookings/subscriptions` and `/api/plans/subscriptions`, and the relation names `SubscriptionCancelledBy`, `SubscriptionRenewal` and `TopicToSubscriptionPlan`. `GET /api/topics` returns `{ id, name, programCount }` with no relation key, so it did not change.

#### Part 3: the foreign keys (#3317)

The scalar foreign keys that point at `Mentorship` and `MentorshipPlan` are renamed, each with `@map("<old column>")` so the column does not change: `subscriptionId` is now `mentorshipId` (on `Appointment`, `RegularTime` and `PlanEndChoice`), `subscriptionPlanId` is now `mentorshipPlanId` (on `Mentorship`, `Trial`, `MentorshipContent`, `PlanMaterial` and `PlanFaq`), `Mentorship.renewedFromSubscriptionId` is now `renewedFromMentorshipId` and `Trial.convertedToSubscriptionId` is now `convertedToMentorshipId`. No index or constraint name changed, because Prisma derives them from the mapped column. There is no alias for an old key.

| PR    | Merged     | Route or reader                                                                                                                                                                                                                                                                                         | Old                                                                                              | New                                                                                      | Dir | Notes                                                                            |
| ----- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- | --- | -------------------------------------------------------------------------------- |
| #3317 | 2026-12-08 | `GET /api/scheduling/appointments`, `GET /api/scheduling/availability-with-allocation/[consultantId]`                                                                                                                                                                                                   | `?subscriptionId=`                                                                               | `?mentorshipId=`                                                                         | qry |                                                                                  |
| #3317 | 2026-12-08 | `GET /api/trials`, `GET /api/trials/check-eligibility`                                                                                                                                                                                                                                                  | `?subscriptionPlanId=`                                                                           | `?mentorshipPlanId=`                                                                     | qry |                                                                                  |
| #3317 | 2026-12-08 | `PATCH /api/trials/[trialId]` (conversion), `POST /api/admin/subscriptions` (cancel), `POST /api/admin/class-series/sweeps/unallocated`, the support request body (`schemas/support.ts`)                                                                                                                | `subscriptionId`                                                                                 | `mentorshipId`                                                                           | req | The #3317 body also names the ops door bodies; I confirmed the four listed here. |
| #3317 | 2026-12-08 | `POST /api/trials` (`CreateTrialSchema`), and the entries of a plan's `mentorshipContents[]` (`schemas/plans.ts`)                                                                                                                                                                                       | `subscriptionPlanId`                                                                             | `mentorshipPlanId`                                                                       | req |                                                                                  |
| #3317 | 2026-12-08 | Every response row that returns the field: the `GET /api/admin/subscriptions` list row, appointment, regular-time and plan-end-choice rows, trial, mentorship, plan-content, plan-material and plan-FAQ rows, the ops booking view, and the pay-link and reschedule payloads that mirror an appointment | `subscriptionId`, `subscriptionPlanId`, `renewedFromSubscriptionId`, `convertedToSubscriptionId` | `mentorshipId`, `mentorshipPlanId`, `renewedFromMentorshipId`, `convertedToMentorshipId` | res | Column kept with `@map`; see section 8.2.                                        |

Unchanged on purpose: the route parameters `[subscriptionId]` and `[subscriptionPlanId]` and every URL under `/api/bookings/subscriptions` and `/api/plans/subscriptions`, the `SUBSCRIPTION` enum value and the `"subscription"` type label (part 4), the Novu and email payload keys that spell `subscriptionId`, `BillingSubscription`, every `$queryRaw` string and the sidecar SQL (they name the column), and the stored `target.kind` value `"Subscription"` that the admin routes write to the ops log. The error strings that mention a "Subscription plan ID" are text, not keys.

#### Part 4: the enum values (#3321, open)

The enum value `SUBSCRIPTION` is now `MENTORSHIP` in `AppointmentsType`, `BookingHistoryEntity` and `CoveredPlanType`, and `SUBSCRIPTION_EXTEND` is now `MENTORSHIP_EXTEND` in `IncidentRemedyKind`, each with `@map` to the old stored value. The database keeps `SUBSCRIPTION`; only the Prisma client and the JSON change. The lowercase label `"subscription"` is a different vocabulary and did not change. The merge date is filled in when the pull request lands.

| PR    | Merged | Route or reader                                                                                                                                                                                                              | Old                     | New                   | Dir     | Notes                                                                                    |
| ----- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | --------------------- | ------- | ---------------------------------------------------------------------------------------- |
| #3321 | open   | `appointmentType` on every appointment, booking, checkout, payment or staff row: `/api/appointments`, `/api/bookings/*`, `GET /api/checkout/verify`, `/api/staff/appointments`, `/api/admin/payments`, the dashboard readers | `"SUBSCRIPTION"`        | `"MENTORSHIP"`        | res     |                                                                                          |
| #3321 | open   | `POST /api/checkout` (`appointmentType`)                                                                                                                                                                                     | `"SUBSCRIPTION"`        | `"MENTORSHIP"`        | req     |                                                                                          |
| #3321 | open   | `entity` on booking history and timeline rows                                                                                                                                                                                | `"SUBSCRIPTION"`        | `"MENTORSHIP"`        | res     |                                                                                          |
| #3321 | open   | `planKind` on backup-interest and waitlist rows, `POST /api/scheduling/backup-interest`                                                                                                                                      | `"SUBSCRIPTION"`        | `"MENTORSHIP"`        | req/res |                                                                                          |
| #3321 | open   | `coveredPlanTypes` and `planType` on organisation programs and rate cards, and the bodies of the program and rate-card routes                                                                                                | `"SUBSCRIPTION"`        | `"MENTORSHIP"`        | req/res |                                                                                          |
| #3321 | open   | `kind` on a platform-incident remedy row                                                                                                                                                                                     | `"SUBSCRIPTION_EXTEND"` | `"MENTORSHIP_EXTEND"` | res     |                                                                                          |
| #3321 | open   | `GET /api/admin/analytics/cancellations`: `type` on each row and the `byType` key                                                                                                                                            | `SUBSCRIPTION`          | `MENTORSHIP`          | res     | The key itself is named after the value.                                                 |
| #3321 | open   | `?appointmentType=` on `/api/appointments`, `/api/organizations/[orgId]/appointments` and `/api/admin/payments`                                                                                                              | `SUBSCRIPTION`          | `MENTORSHIP`          | qry     | A stale value parses to no filter.                                                       |
| #3321 | open   | `?type=` on `/api/scheduling/appointments`, `/api/staff/appointments` and `POST /api/appointments/[appointmentId]/reschedule`                                                                                                | `SUBSCRIPTION`          | `MENTORSHIP`          | qry     | The reschedule route compares it with the booking's own type; the scheduling route 400s. |
| #3321 | open   | `?planType=` on the org overage-preview and rate-card routes, and the library `?kind=` filter                                                                                                                                | `SUBSCRIPTION`          | `MENTORSHIP`          | qry     | A stale library `kind` parses to no filter.                                              |

Unchanged on purpose: the lowercase label `"subscription"`, the `/api/bookings/subscriptions` and `/api/plans/subscriptions` paths, every key named `subscription*`, the email type codes (`SUBSCRIPTION_STARTED`, `SUBSCRIPTION_RENEWED`), the error codes (`SUBSCRIPTION_UNPAID`) and the Novu workflow ids.

### 5.4 Word 4: the expert

#### Part 1: the models (#3304)

The eight `Consultant…` models are now `Expert…` (section 8 lists them), with tables kept by `@@map`. No wire change: no JSON key or query key is a model name, and every key that mirrors a relation or a foreign key keeps its old spelling until the later parts (section 7). Two stored strings spell a model name and kept it on purpose: the audit `target.kind` values `"ConsultantPayout"`, `"ConsultantEarnings"`, `"ConsultantFeeWaiver"`, `"ConsultantProfile"`, `"ConsultantReview"` and `"ConsultantProfileVerification"`, and the entity-ref prefix `consultantPayout:<id>`.

#### Part 2: relation fields (#3318)

The relation fields that name the consultant entity are renamed: `consultantProfile` is now `expertProfile` (25 fields, among them `User`, `Membership`, the four plan models, `Trial`, `ExpertReview`, `ExpertEarnings`, `ExpertPayout`, `Collaborator` and `ExpertProfileVerification`), `consultantProfiles` is now `expertProfiles` (on `Domain`, `SubDomain` and `Tag`), `consultantReviews` is now `expertReviews` (on `LearnerProfile` and `Appointment`) and `EarningsHold.consultantEarnings` is now `expertEarnings`. The ninth model, `ProgramConsultantAllowlist`, is now `ProgramExpertAllowlist` with `@@map("ProgramConsultantAllowlist")`, and `Program.consultantAllowlist` is now `expertAllowlist`. The relation names `ConsultantMembership` and `ConsultantOrganizationEarnings` became `ExpertMembership` and `ExpertOrganizationEarnings`, which are Prisma-only strings. A relation has no column, so there is no `@map`, and the foreign keys (`consultantProfileId`, `consultantEarningsId`) keep their names until part 3. There is no alias for an old key.

| PR    | Merged     | Route or reader                                                                                                                                                                                                                                                                                                                                                                                                                                  | Old                  | New              | Dir | Notes                                                                                                                                                                                  |
| ----- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------- | ---------------- | --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #3318 | 2026-12-08 | The nested expert on plan, appointment, trial, membership, collaborator, review, earnings and payout rows. The #3318 body lists the response paths under `plans/*`, `bookings/*`, `appointments/[appointmentId]`, `trials`, `scheduling/*`, `dashboard/consultant` and `consultee`, `organizations/[orgId]`, `user/*`, `stream/*`, `consultant/payout-accounts`, `verification/*`, `staff/moderation`, `admin/referrals`, `meetings/[meetingId]` | `consultantProfile`  | `expertProfile`  | res | I confirmed the new key and the absence of the old one in the plan, appointment, trial, consultant detail, reviews and payout-accounts routes; the rest of that list is from the body. |
| #3318 | 2026-12-08 | The onboarding request payload (`utils/onboarding.ts`, `schemas/user.ts`)                                                                                                                                                                                                                                                                                                                                                                        | `consultantProfile`  | `expertProfile`  | req | Written as `expertProfile: { create }`. The learner key moved in word 2 (section 3).                                                                                                   |
| #3318 | 2026-12-08 | Taxonomy lists of experts (domain, sub-domain and tag)                                                                                                                                                                                                                                                                                                                                                                                           | `consultantProfiles` | `expertProfiles` | res | I found this key in the server readers for explore, home and indexable experts (`lib/data/explore-experts.ts`, `home.ts`, `indexable-experts.ts`), not in an `app/api` route.          |
| #3318 | 2026-12-08 | Learner profile and appointment responses that list reviews (`GET /api/user/consultees`, `lib/reviews.ts`)                                                                                                                                                                                                                                                                                                                                       | `consultantReviews`  | `expertReviews`  | res |                                                                                                                                                                                        |
| #3318 | 2026-12-08 | Earnings-hold rows in the support case responses (`lib/support/case-holds.ts`)                                                                                                                                                                                                                                                                                                                                                                   | `consultantEarnings` | `expertEarnings` | res |                                                                                                                                                                                        |

`Program.consultantAllowlist` is read by the program supersede route (`app/api/organizations/[orgId]/programs/[programId]/supersede/route.ts`) as `expertAllowlist`; it is an internal read, not a response key. Still old on purpose: `consultantProfileId` and `consultantEarningsId` (part 3), the `CONSULTANT` role value and the two enum names (part 4), every URL and route parameter, the implicit many-to-many relation names `ConsultantProfileToSubDomain` and `ConsultantProfileToTag` (Prisma derives the join tables `_ConsultantProfileToSubDomain` and `_ConsultantProfileToTag` from them, so they go with the cutover), and the `owner: "consultantProfile"` storage-folder label in `lib/storage/profile-folders.ts`.

### 5.5 Stored rows that still carry an old spelling

The no-alias rule applies to code. Rows written before a deploy keep their old spelling, and a client reading the database or an audit view can meet either. These are the places:

| Where it is stored                                            | Old spelling in old rows                                                            | New spelling                                                             | Handling                                                                                                                                                 |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OrgAuditLog.details`, action `BILLING_ACCOUNT_UPDATED`       | `from.creditLimit`, `to.creditLimit`                                                | `creditLimitPaise`                                                       | The describer in `lib/enterprise/audit-describe.ts` reads either key.                                                                                    |
| `OpsActionProposal.requestBody` for a billing-account change  | `creditLimit`                                                                       | `creditLimitPaise`                                                       | `renamedBodyKeys` on the door replays an old proposal under the new key. A proposal stored by this build is not understood by a build from before #3269. |
| `PlatformPricingConfig` audit before and after snapshot       | `minTrialPriceInPaise`                                                              | `minTrialPricePaise`                                                     | Old audit rows keep the old key.                                                                                                                         |
| `OnboardingDraft.payload` JSON                                | `role: "CONSULTEE"` (payload version 1)                                             | `role: "LEARNER"` (version 2)                                            | The reader discards a version 1 payload; the wizard says the answers did not come back.                                                                  |
| `NotificationOutbox.payload` for workflow `document-uploaded` | `uploadedByRole: "CONSULTEE"`                                                       | `"LEARNER"`                                                              | Rewritten once by the owner before the Novu sync; steps are in the notifications skill ("Before the learner role sync").                                 |
| Back-office audit `targetKind` for the newsletter CSV export  | `NewsletterSubscriberList`                                                          | `NewsletterMailingListMemberList`                                        | Nothing reads it back.                                                                                                                                   |
| Admin email replay audit `target.kind`                        | `FailedEmail`                                                                       | `EmailOutbox`                                                            | Nothing reads it back.                                                                                                                                   |
| `SystemJobExecution.jobName`                                  | `retry-failed-emails`, `dispatch-outbound-webhooks`, `retry-moderation-enforcement` | `drain-email-outbox`, `drain-webhook-outbox`, `drain-vendor-revocations` | No backfill; a job's first run under its new name starts a new series.                                                                                   |

## 6. Rename D1 and other wire changes in the train

### 6.1 D1: outbox tables and drainer jobs (#3291, merged 2026-12-07)

Five tables are renamed and each keeps its table name through `@@map`: `FailedEmail` is now `EmailOutbox`, `FailedEmailBatch` is now `EmailBatchOutbox`, `OutboundWebhookDelivery` is now `WebhookOutbox`, `StreamRevocationRetry` is now `StreamRevocationOutbox`, and `VendorErasureRetry` is now `VendorErasureOutbox`. `NotificationOutbox` and the inbound `WebhookEvent` keep their names. No JSON key changed. Three background jobs were renamed; they are invoked by the platform's ticker through `/api/cleanup/[job]` with the cron secret, not by the mobile app.

| PR    | Merged     | Route or reader                                                          | Old                            | New                        | Dir | Notes                                                                         |
| ----- | ---------- | ------------------------------------------------------------------------ | ------------------------------ | -------------------------- | --- | ----------------------------------------------------------------------------- |
| #3291 | 2026-12-07 | Job name in `lib/cron/cleanup-registry.ts` and `/api/cleanup/[job]`      | `retry-failed-emails`          | `drain-email-outbox`       | n/a | Jobs only. The file names under `jobs/` and `scripts/cleanup/` are unchanged. |
| #3291 | 2026-12-07 | Job name                                                                 | `dispatch-outbound-webhooks`   | `drain-webhook-outbox`     | n/a |                                                                               |
| #3291 | 2026-12-07 | Job name                                                                 | `retry-moderation-enforcement` | `drain-vendor-revocations` | n/a |                                                                               |
| #3291 | 2026-12-07 | Admin email replay audit target (`app/api/admin/failed-emails/route.ts`) | `FailedEmail`                  | `EmailOutbox`              | res | Stored string; see section 5.5.                                               |

### 6.2 Other merged pull requests that touch the wire

These are not renames, but they change what a client sees, they are in the same train, and two of them name the mobile app.

| PR    | Merged     | Route or reader                                                                                                             | Old                                      | New                  | Dir | Notes                                                                                                                                                                                                                    |
| ----- | ---------- | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | -------------------- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| #3303 | 2026-12-08 | `POST /api/plans/classes`, `POST /api/plans/webinars`                                                                       | accepted a body (never validated by Zod) | answers 405          | req | Nothing in the web app called them; the planner uses `/api/bookings/{classes,webinars}/crud-with-plan`. `GET` on both is unchanged. The mobile backend serves these paths from its own routes, so nothing there changes. |
| #3303 | 2026-12-08 | `Payment.paymentMethod`, written when an approved request mints its payment (`lib/payments/operations/approval-payment.ts`) | `"card"`                                 | `"CARD"`             | res | Value only. Rows written earlier keep `"card"`. No application code compares the method with `"CARD"`; reports and the dispute page print it.                                                                            |
| #3259 | 2026-12-06 | Checkout body `displayCurrency`                                                                                             | accepted and stored                      | accepted and dropped | req | A body from an old tab is not refused. `Payment.displayCurrencyAtCheckout`, `exchangeRateAtCheckout` and the two `Refund` columns are no longer written; the columns stay until the schema freeze.                       |
| #3259 | 2026-12-06 | `GET /api/currency`, `GET`, `PATCH /api/admin/exchange-rates`                                                               | the rate feed and the admin rate route   | deleted (404)        | n/a | Every price reads in INR, the currency charged. Plan writes accept INR only (anything else is refused with "Prices are in INR.").                                                                                        |

## 7. Pending: not on `dev` yet

Plan against these. Each will add rows to this page when it merges, and the state below was read on 2026-12-08. The tracker (#3265) holds the work itself; this section records only the wire contract each item will change.

| Item                                                  | State                                | What will change                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rename C word 4 part 3 (expert foreign keys)          | no pull request yet (planned)        | `consultantProfileId` (28 fields) and `consultantEarningsId` become expert names, each with `@map`, with the query parameters that mirror them (for example `?consultantProfileId=` on `GET /api/trials/check-eligibility` and `GET /api/scheduling/appointments`).                                                                                                                          |
| Rename C word 4 part 4 (expert enum values and names) | no pull request yet (planned)        | The `CONSULTANT` role value in `PlatformRole`, `ParticipantRole`, `RescheduleInitiatorRole`, `DocumentUploadRole` and `RatingCause`, and the enum names `ConsultantFeeWaiverReason` and `ConsultantVerificationStatus`, each with `@map`. The new spelling is not recorded yet.                                                                                                              |
| Rename B group 4 (earnings, payouts, TDS)             | no pull request yet; waits for #3018 | Seven fields gain `Paise` with `@map`: `ExpertEarnings.grossAmount` and `refundedShareAmount`, `ExpertPayout.amount`, `tdsDeducted` and `netAmount`, and `TDSRecord.cumulativeAmountCredited` and `tdsDeducted`. The JSON keys that mirror them move with them.                                                                                                                              |
| The cutover to versioned migrations (#2721, #3287)    | open drafts                          | The `@@map` and `@map` strings are removed and the baseline carries the real names, so the database tables, columns and enum values are renamed for real: a mobile schema copy and every raw SQL string then follow the new names. `CreditPoolConfig.creditBudgetPerCycle` (an `Int` in rupees today) becomes `creditBudgetPaise BigInt`, a unit change as well as a rename.                 |
| Rename D2 (one `OutboxStatus`, #3332)                 | on the cutover baseline branch       | `GET /api/organizations/[orgId]/webhooks/[endpointId]/deliveries` returns `status` `"SENT"` where it returned `"SUCCESS"`. In the database, `EmailDeliveryStatus`, `DeliveryStatus` and `RetryStatus` become one `OutboxStatus` on the six outbox tables; a revocation or vendor-erasure row stores `SENT` for `SUCCEEDED`, `RETRY` for a scheduled retry and `DEAD_LETTER` once it gave up. |
| The role-split design                                 | not built, not decided               | `PlatformRole` would become `STAFF`, `ADMIN` and `ORG_OPERATOR`, with learner and expert personas coming from the profiles a user holds. This changes session and JSON `role` again.                                                                                                                                                                                                         |
| The `Mobile schema signal` workflow (#3156)           | open, draft                          | Not a rename. When it merges, a push to `dev` that changes `prisma/schema.prisma` or `prisma/sql/**` sends a repository dispatch to the mobile repository, and a schema pull request gets a comment listing the breaking differences for models and enums the mobile backend uses. It compares schema files, so it does not see a JSON key change; this ledger is the record for those.      |

The tracker also lists a `makeUp*` to `replacement*` sweep (issue #3265). It has no pull request yet, so no rows exist for it.

## 8. The mobile backend reading the database directly

The mobile backend reads this database with a client built from a pinned copy of `prisma/schema.prisma`. The pull-request bodies state that it does not call the web API for this and that its raw SQL such as `role = 'CONSULTEE'` keeps working, because the database never changed. That has one consequence for its schema sync: **the generator must honour `@@map` on models and enums, `@map` on fields and `@map` on enum values**, and must send the mapped name to Postgres, not the Prisma name. A generator that reads only the Prisma names would look for a table `LearnerProfile` (which does not exist) instead of `ConsulteeProfile`, and would send the enum value `LEARNER` where the database holds `CONSULTEE`. Index and constraint names that Prisma derives from a table or column follow the mapped name, so they did not change either.

The mobile repository's own notes describe its copy as stale (129 models against 179 here at its 2026-12-01 count) and say a sync job is not yet on its `dev`. The first sync after this train will therefore carry every row below at once.

### 8.1 Models and enums renamed by the train

| Prisma name                         | Database name (the `@@map` value) | Kind  | PR    |
| ----------------------------------- | --------------------------------- | ----- | ----- |
| `NewsletterMailingListMember`       | `NewsletterSubscriber`            | model | #3281 |
| `NewsletterMailingListMemberStatus` | `NewsletterStatus`                | enum  | #3281 |
| `NewsletterMailingListMemberSource` | `NewsletterSource`                | enum  | #3281 |
| `LearnerProfile`                    | `ConsulteeProfile`                | model | #3286 |
| `Mentorship`                        | `Subscription`                    | model | #3298 |
| `MentorshipPlan`                    | `SubscriptionPlan`                | model | #3298 |
| `MentorshipContent`                 | `SubscriptionContent`             | model | #3298 |
| `ExpertProfile`                     | `ConsultantProfile`               | model | #3304 |
| `ExpertReview`                      | `ConsultantReview`                | model | #3304 |
| `ExpertReviewRevision`              | `ConsultantReviewRevision`        | model | #3304 |
| `ExpertEarnings`                    | `ConsultantEarnings`              | model | #3304 |
| `ExpertPayout`                      | `ConsultantPayout`                | model | #3304 |
| `ExpertTaxInfo`                     | `ConsultantTaxInfo`               | model | #3304 |
| `ExpertFeeWaiver`                   | `ConsultantFeeWaiver`             | model | #3304 |
| `ExpertProfileVerification`         | `ConsultantProfileVerification`   | model | #3304 |
| `ProgramExpertAllowlist`            | `ProgramConsultantAllowlist`      | model | #3318 |
| `PlatformRole`                      | `UserRole`                        | enum  | #3302 |
| `OrgRole`                           | `MemberRole`                      | enum  | #3302 |
| `EmailOutbox`                       | `FailedEmail`                     | model | #3291 |
| `EmailBatchOutbox`                  | `FailedEmailBatch`                | model | #3291 |
| `WebhookOutbox`                     | `OutboundWebhookDelivery`         | model | #3291 |
| `StreamRevocationOutbox`            | `StreamRevocationRetry`           | model | #3291 |
| `VendorErasureOutbox`               | `VendorErasureRetry`              | model | #3291 |

### 8.2 Fields renamed by the train

The database column is the old name in the right-hand column.

| Model and Prisma field                                                                                                                                     | Database column             | PR    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ----- |
| `User.learnerProfileId`, `Membership.learnerProfileId`, `ExpertReview.learnerProfileId`, `Trial.learnerProfileId`                                          | `consulteeProfileId`        | #3305 |
| `Payment.amountPaise`                                                                                                                                      | `amount`                    | #3267 |
| `Payment.originalAmountPaise`                                                                                                                              | `originalAmount`            | #3278 |
| `Payment.taxAmountPaise`                                                                                                                                   | `taxAmount`                 | #3278 |
| `ConsultationPlan.pricePaise`, `MentorshipPlan.pricePaise`, `WebinarPlan.pricePaise`, `ClassPlan.pricePaise`                                               | `price`                     | #3271 |
| `MentorshipPlan.trialPricePaise`                                                                                                                           | `trialPriceInPaise`         | #3271 |
| `PlatformPricingConfig.minTrialPricePaise`                                                                                                                 | `minTrialPriceInPaise`      | #3271 |
| `DiscountCode.maxDiscountPaise`                                                                                                                            | `maxDiscount`               | #3271 |
| `BillingAccount.walletBalancePaise`                                                                                                                        | `walletBalance`             | #3269 |
| `BillingAccount.creditLimitPaise`                                                                                                                          | `creditLimit`               | #3269 |
| `ReferralCode.referrerRewardPaise`                                                                                                                         | `referrerReward`            | #3279 |
| `ReferralCode.refereeRewardPaise`                                                                                                                          | `refereeReward`             | #3279 |
| `ReferralCode.totalEarnedPaise`                                                                                                                            | `totalEarned`               | #3279 |
| `Referral.referrerRewardAmountPaise`                                                                                                                       | `referrerRewardAmount`      | #3279 |
| `Referral.refereeRewardAmountPaise`                                                                                                                        | `refereeRewardAmount`       | #3279 |
| `ReferralCredit.amountPaise`                                                                                                                               | `amount`                    | #3279 |
| `ReferralCredit.usedAmountPaise`                                                                                                                           | `usedAmount`                | #3279 |
| `ReferralCredit.remainingAmountPaise`                                                                                                                      | `remainingAmount`           | #3279 |
| `ReferralCreditUsage.amountPaise`                                                                                                                          | `amount`                    | #3279 |
| `ReferralCreditUsage.originalAmountPaise`                                                                                                                  | `originalAmount`            | #3279 |
| `ReferralCreditUsage.restoredAmountPaise`                                                                                                                  | `restoredAmount`            | #3279 |
| `Appointment.mentorshipId`, `RegularTime.mentorshipId`, `PlanEndChoice.mentorshipId`                                                                       | `subscriptionId`            | #3317 |
| `Mentorship.mentorshipPlanId`, `Trial.mentorshipPlanId`, `MentorshipContent.mentorshipPlanId`, `PlanMaterial.mentorshipPlanId`, `PlanFaq.mentorshipPlanId` | `subscriptionPlanId`        | #3317 |
| `Mentorship.renewedFromMentorshipId`                                                                                                                       | `renewedFromSubscriptionId` | #3317 |
| `Trial.convertedToMentorshipId`                                                                                                                            | `convertedToSubscriptionId` | #3317 |

Relation fields (`learnerProfile`, `mentorship`, `mentorshipPlan`, `mentorshipPlans`, and the rest of section 5) have no column and so no map. The implicit join tables keep their names (`_ConsultantProfileToSubDomain`, `_ConsultantProfileToTag`, `_TopicToConsultationPlan`, `_TopicToSubscriptionPlan`, `_TopicToWebinarPlan`, `_TopicToClassPlan`), because the relation name strings were not renamed.

### 8.3 Enum values renamed by the train

| Enum                      | Prisma member       | Stored value          | PR           | Column that holds it                                                                           |
| ------------------------- | ------------------- | --------------------- | ------------ | ---------------------------------------------------------------------------------------------- |
| `PlatformRole`            | `LEARNER`           | `CONSULTEE`           | #3314        | `User.role` (default `LEARNER`), `OnboardingDraft.role`                                        |
| `ParticipantRole`         | `LEARNER`           | `CONSULTEE`           | #3314        | `AppointmentParticipant.role`                                                                  |
| `AppointmentFeedbackRole` | `LEARNER`           | `CONSULTEE`           | #3314        | `AppointmentFeedback.raterRole`                                                                |
| `RescheduleInitiatorRole` | `LEARNER`           | `CONSULTEE`           | #3314        | `RescheduleRequest.initiatorRole`                                                              |
| `DocumentUploadRole`      | `LEARNER`           | `CONSULTEE`           | #3314        | `AppointmentDocument.uploadedByRole` (default `LEARNER`)                                       |
| `AppointmentsType`        | `MENTORSHIP`        | `SUBSCRIPTION`        | #3321 (open) | `Appointment.appointmentType`, `AppointmentWaitlist.planKind`, `WindowBackupInterest.planKind` |
| `BookingHistoryEntity`    | `MENTORSHIP`        | `SUBSCRIPTION`        | #3321 (open) | `BookingStatusHistory.entity`                                                                  |
| `CoveredPlanType`         | `MENTORSHIP`        | `SUBSCRIPTION`        | #3321 (open) | `Program.coveredPlanTypes`, `RateCard.planType`                                                |
| `IncidentRemedyKind`      | `MENTORSHIP_EXTEND` | `SUBSCRIPTION_EXTEND` | #3321 (open) | `IncidentRemedy.kind`                                                                          |

Because the `PlatformRole` database type is `UserRole`, a raw cast reads `::"UserRole"`, and the `OrgRole` type is `"MemberRole"`. `OrgRole` has its own `LEARNER` value (a member who consumes services through an organisation) that was always stored as `LEARNER`; do not confuse the two.

### 8.4 Maps that were already there

The mobile backend's copy needs these too, and they are not from the train.

| Prisma name                                                           | Database name                                                                 |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `User`, `OnboardingDraft`, `SupportCaseCounter`                       | `users`, `onboarding_drafts`, `support_case_counters`                         |
| `CookiePreference`, `NotificationPreference`                          | `cookie_preferences`, `notification_preferences`                              |
| `Account`, `Session`, `Verification`, `SessionAccessLog`              | `accounts`, `sessions`, `verifications`, `session_access_logs`                |
| `Passkey`, `TwoFactor`, `SsoProvider`                                 | `passkey`, `twoFactor`, `ssoProvider`                                         |
| `Organization`, `Invitation`, `OrgWorkspaceProfile`, `OrgDomainClaim` | `organizations`, `invitations`, `org_workspace_profiles`, `org_domain_claims` |
| `OrgInvoiceCounter`, `OrgCreditNoteCounter`                           | `org_invoice_counters`, `org_credit_note_counters`                            |
| `PlatformInvoiceCounter`, `PlatformCreditNoteCounter`                 | `platform_invoice_counters`, `platform_credit_note_counters`                  |
| `LedgerReconciliationReport`                                          | `ledger_reconciliation_reports`                                               |
| `SystemEvent`, `OpsActionLog`, `OpsActionProposal`                    | `system_events`, `ops_action_logs`, `ops_action_proposals`                    |
| `Announcement`, `MaintenanceWindow`                                   | `announcements`, `maintenance_windows`                                        |
| enum `AppointmentStatus`                                              | `RequestStatus`                                                               |
| `Consultation.status`, `Mentorship.status`                            | column `requestStatus`                                                        |
| `OrganizationEarnings.preHoldStatus`, `ExpertEarnings.preHoldStatus`  | column `preDisputeStatus`                                                     |

The SQL sidecars in `prisma/sql/` and every `$queryRaw` string in this repository keep the database names (`"ConsulteeProfile"`, `"consulteeProfileId"`, `"amount"`), because the database still has them. The list in this section was read from `prisma/schema.prisma` on `dev` on 2026-12-08; regenerate it with the one-line search in section 10 rather than trusting it later.

## 9. Corrections to pull-request bodies

Where a body disagreed with the code on `dev`, this page follows the code.

1. **#3267, `GET /api/admin/invoices`.** The body lists `invoices[].amount` becoming `amountPaise`. The route never returned an `amount` key: its consumer rows carry `taxableValuePaise`, `cgstPaise`, `sgstPaise`, `igstPaise` and `totalPaise`, and its organisation rows carry the invoice model's own fields. The only `amountPaise` is on the `OperatorInvoice` type in `lib/api/operators/invoices.ts`, whose function `getOperatorInvoices` no route calls. No row is listed.
2. **#3267, `GET /api/admin/payments/[paymentId]`.** The body says `payment.amount`. The route spreads the row at the response root, so the key is a root `amountPaise`.
3. **#3267, `GET /api/checkout/verify`.** The body lists `payments[].amount`. The `payments` array in that file is an input to the booking presentation (`deriveBookingState`) and is not in the response; the response has only the top-level `amountPaise`. #3278 was right that this route did not change for the tax field.
4. **#3281, wire.** The body and the decision record say nothing changed on the wire. The 500 body of `GET /api/admin/newsletter` changed text from `Failed to load subscribers` to `Failed to load the mailing list`.
5. **#3271, `POST /api/plans/webinars` and `POST /api/plans/classes`.** The body lists a `pricePaise` request key. #3303 deleted both handlers the next day, so they answer 405.
6. **#3308, the route list.** The body names about fifteen routes that return `subscription`, `subscriptionPlan` or `subscriptionPlans`. The code confirms the key in the responses listed in section 5.3. The calendar route returns an `.ics` file, and the support-threads, approval-payments, pending-payments, `extend`, `reopen`, booking-tag, recordings, `recover`, `admin/subscriptions`, `cancel` and `reschedule` responses are shaped bodies without the relation key, so those routes did not change on the wire for this part.
7. **Route parameter names.** Several bodies write `[id]` where the real directory is `[paymentId]`, `[trialId]`, `[subscriptionPlanId]`, `[consultationPlanId]`, `[appointmentId]` or `[meetingId]`; this page uses the real names. The route parameter names themselves did not change.

## 10. How to keep this current

**Rule: a pull request that changes a JSON key, a query parameter, an enum value, a stored string or a mapped database name adds its rows to this page in the same pull request.** The rows go in the table for its group (or a new table if it opens a new group), with the PR number, the date it is expected to merge in UTC, the route or reader, the old and the new spelling, the direction and a note. A rename pull request also adds its mapped names to section 8. The merge date is not known when the author writes the row; write the expected date and correct it if the merge lands on another day, because `gh pr view <number> --json mergedAt` gives the exact time. When a pending item in section 7 merges, move it into its group table and delete the pending row.

What enforces this today is review: the pull request body already carries an old-to-new table for the mobile repository, and the reviewer checks that the same rows are in this file. No script checks it. The `Mobile schema signal` workflow in #3156, once merged, covers the schema half only and does not see a JSON key. A section 9 correction is added whenever a row here proves different from the body it came from.

To rebuild the mapped-name list in section 8 from the schema, run this from the repository root and compare:

```bash
rg -n '@@map\(|@map\(' prisma/schema.prisma
```

The same rule is a line in `prisma/AGENTS.md` (rules 7 and 8), in `.claude/skills/schema/references/this-repo.md` (the schema conventions) and in the decision records `docs/decisions/2026-12-07-money-fields-paise-suffix.md` and `docs/decisions/2026-12-08-domain-vocabulary-rename.md`.

## 11. Where in code

- `prisma/schema.prisma`: every `@@map`, `@map` and enum member named above.
- `lib/auth.ts`: the session `additionalFields` and `customSession` (`learnerProfileId`, `walletBalancePaise`, `role`).
- `schemas/plans.ts`: the plan body schemas (`ConsultationPlanBodySchema`, `SubscriptionPlanBodySchema`, `WebinarPlanBodySchema`, `ClassPlanBodySchema`).
- `schemas/trials.ts`: `CreateTrialSchema` (`learnerProfileId`).
- `lib/prisma-extensions.ts`: the money result map, keyed by accessor name.
- `utils/onboarding-draft.ts`: `ONBOARDING_DRAFT_PAYLOAD_VERSION`.
- `lib/enterprise/audit-describe.ts` and `lib/backoffice/ops-action-log.ts` (`renamedBodyKeys`): the two readers that accept an old stored key.
- `__tests__/lib/prisma-money-extension.test.ts`, `__tests__/money/client-money-fields-match-schema.test.ts` and `__tests__/schema/learner-role-value.test.ts`: the pins that a money field keeps its `@map` and that each role enum names `LEARNER` and stores `CONSULTEE`.

Related issues: #3156 (the mobile repository), #3265 (the infrastructure tracker), #3034 (the vocabulary rename).

## Deprecated & Superseded Approaches

- The old-to-new tables in the bodies of the pull requests listed in section 1.4 are superseded by this page. They remain as written for history and, where section 9 corrects them, they are wrong.
- Every spelling in the **Old** columns is retired as a JSON or API key or value. None is accepted as an alias, and none should appear in new mobile API or JSON code. The old spelling stays valid in three cases: the identifiers that section 5.2 lists as still old on purpose, stored database values that `@map` keeps (such as `CONSULTEE`, which mobile raw SQL must still match), and any name this page marks as unchanged.
- The two older mobile guides in this folder, `cancellation-api-mobile.md` and `support-tickets-mobile.md`, were written before the train and have not been re-checked against it; when one of them names a key listed here, trust this page.
