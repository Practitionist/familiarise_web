---
title: Columns, ids and names
type: reference
audience: engineers adding or changing a column, and reviewers of a schema pull request
status: live
last-reviewed: 2026-12-29
---

# Columns, ids and names

What shape does a column take? This page gives the type, the name and the way to read each kind of value. How a moment or a day is stored, compared and shown is [dates and times](06-dates-and-times.md). Rules across columns are in [what the database enforces](03-what-the-database-enforces.md), and changing a column is in [writing a schema change](01-migrations-guide.md).

## 1. The type for each kind of value

| The value is                   | Column                                                       | What refuses another shape                                                          |
| ------------------------------ | ------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| The id of one of our rows      | `String @db.Uuid`, as a key `@default(uuid(7))`              | The column type; `__tests__/schema/uuid-row-ids.test.ts`                            |
| A vendor's id                  | `String`                                                     | The same test, which lists each one with its reason                                 |
| A moment                       | `DateTime @db.Timestamptz(3)`, named `…At`                   | `__tests__/schema/datetime-columns.test.ts`                                         |
| A calendar day                 | `DateTime @db.Date`                                          | The same test, which names the nine                                                 |
| Money in rupees                | `BigInt` paise, named `…Paise`                               | `scripts/ci/check-money-columns.ts`; `__tests__/lib/prisma-money-extension.test.ts` |
| Money in another currency      | `BigInt`, named `…Minor`, beside a currency code             | The second test above                                                               |
| A share or a rate              | `Int` basis points, named `…Bps` (10,000 is the whole)       | Range `CHECK`s                                                                      |
| One of a fixed list of words   | An enum                                                      | The column type                                                                     |
| A phone number                 | `@db.VarChar(16)`, E.164                                     | `e164PhoneSchema` (`schemas/phone.ts`), then the length                             |
| A code with a published length | `@db.VarChar(n)`: see [lengths](#4-lengths-and-empty-values) | The column type                                                                     |
| Facts that vary by row         | `Json`, parsed with Zod at the read                          | [One column, one fact](#why-a-column-holds-one-fact-in-one-unit)                    |

### Why a fixed list of words is an enum

**Decided** 8 December 2026 by the owner. **Enforced by** the column type.

A misspelt word in a text column becomes a new value that no reader handles. In `WebhookEvent.provider` it would let one webhook be processed twice.

- **Declare only the values something writes.** One added later is [one folder](01-migrations-guide.md#4-choose-the-shape).
- **A column that allows part of an enum** checks that part in Zod: recordings take no `480p` (`lib/stream/video-quality.ts`).
- **A yes or no is a boolean.** An instant payout is `isInstant`, not a `kind` that is `INSTANT` or empty.
- **Declare the enum below the first model that uses it,** never above.

| Considered                                | Why not                                        |
| ----------------------------------------- | ---------------------------------------------- |
| Text, with a `CHECK` that lists the words | The code needs the same list, so there are two |
| An enum and that `CHECK` together         | The second guard adds nothing                  |

### Why a column holds one fact in one unit

**Decided** 8 December 2026 by the owner. **Enforced by** the column types, and by a `CHECK` where exactly one of two columns applies.

A column whose meaning depends on another makes every reader interpret it. So a discount code has `percentBps` and `amountPaise`, and `discount_code_value_matches_type` lets exactly one be set. `Payment.paymentMethod` is the instrument that paid, and who funded it is on the [payment legs](../finance/20-ledger/03-payment-legs.md). Razorpay's prepaid wallet is stored as `GATEWAY_WALLET`, so nobody takes it for an organisation's wallet, and a method without a value of its own, such as `cardless_emi`, as `CARD` (`gatewayPaymentMethod()`). Code that shows who paid must pass the legs, or it does not compile (`PaymentDisplayLike`). A payment with no legs reads as credits when its instrument is `NONE`, else as the payer's own. A programme's credit budget is stored in paise (`creditBudgetPaise`), although one credit is one rupee.

A fact that code filters on or decides from gets its own column, not a key in a `Json` value. What stays there is parsed at the read, never cast, and a value that does not parse has a planned end: a stored bell with a bad payload is dead-lettered as `payload:invalid` (`lib/novu/outbox.ts`). Readers of one object share a schema and pick their own keys, so a bad key never hides another (`refundMetadataSchema` in `schemas/refund-metadata.ts`).

What a value that does not parse means is decided at each read:

- A class-reliability event is a clear only when it says `{ cleared: true }`. Anything else reads as a flag that still applies (`lib/booking/reliability-flag.ts`).
- In a needs-human event a payment id, an occurrence id or a unit price of the wrong type reads as null, and so does a fractional price (`needsHumanEventFields()`).
- A dispute's evidence is a draft at Razorpay only when it is `{ action: "draft" }` and nothing was submitted (`isRazorpayEvidenceDraft()`).

## 2. Ids

Look for the three places an id is made, and the two where a bad one is stopped.

```mermaid
flowchart TB
  accTitle: Where an id is made and checked
  accDescr: The schema default, newId and the SQL function uuidv7 each make a version 7 id for a uuid column. An id from a caller is checked by the route, and a malformed one that reaches the column becomes a 400 in a person's request and an error in a job.
  A["Prisma create"] -->|"schema default"| U[("uuid column")]
  B["Code needs the id<br/>before the insert"] -->|"newId()"| U
  C["Raw SQL insert"] -->|"uuidv7()"| U
  D["Id from a caller"] --> E{"Route finds it<br/>malformed?"}
  E -->|"yes"| F["400 INVALID_ID<br/>before any read"]
  E -->|"no"| U
  U -->|"malformed value"| G["Postgres refuses,<br/>22P02"]
  G -->|"a person's request"| H["400 INVALID_ID,<br/>no Sentry error"]
  G -->|"a job or webhook"| I["An error in Sentry"]
```

| Where                            | Rule                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A key                            | `@id @default(uuid(7)) @db.Uuid`. Prisma fills it, for Better Auth's tables too: `generateId: "uuid"` in `lib/auth.ts` is the setting that also gives Better Auth's own single-use ids a uuid shape                                                                                                                                                                                       |
| A reference to one of our rows   | `@db.Uuid`, with or without a foreign key. If any writer stores something else in it, it stays text: `OrgAuditLog.actorOrgMembershipId` holds `__admin_stub_<userId>` for a platform admin                                                                                                                                                                                                |
| TypeScript                       | `newId()` (`lib/ids/new-id.ts`). Ids from one process sort in the order they were made, even within a millisecond or when the clock steps back. `firstIdAt(ms)` is the lowest id of a moment, so rows can be read by age through their key: a job that starts at a random place takes the id of a random moment in its window, because a random version 4 id sorts after almost every row |
| Raw SQL                          | `uuidv7()`, with no cast. Its ids are not ordered within one millisecond. Id parameters take no `::text` cast either: Postgres types them from the column, and `text = uuid` fails                                                                                                                                                                                                        |
| A public route                   | `malformedIdResponse()` (`lib/api/parse.ts`) or `idSchema` (`schemas/common/id.ts`), before any read                                                                                                                                                                                                                                                                                      |
| A filter that must match nothing | `NO_ROW_ID`. An empty string or a label fails the statement, and its transaction with it. An id read from a text column, a vendor or a storage path passes `isId` first                                                                                                                                                                                                                   |
| A search box                     | `searchId()`: a whole id matches, in capitals too. Part of one matches nothing, because a `uuid` column has no `ILIKE`; names, emails and numbers can be searched by part                                                                                                                                                                                                                 |

**When Postgres refuses the value,** `apiError` and `refusalJson` answer 400 for every route (`isInvalidUuidInput` in `lib/db/pg-errors.ts`). In a job, a webhook or an erasure the bad value is ours, so `isCallersMalformedId()` leaves it an error. `22P02` on an enum or a number stays a 500.

**Keys that are not row ids.** Seven text keys are listed in the test:

- **`LedgerAccount.id`** is `kind|organization|expert profile|INR`, with `_` for an absent owner, built by `ledgerAccountId()` ([chart of accounts](../finance/20-ledger/02-chart-of-accounts.md)). So two writers cannot create one account twice.
- **Four settings tables** hold one row, `"singleton"`, such as `PlatformPricingConfig`.
- **`EmailSuppression.email`** and **`EmailSendingStop.provider`** are the value itself.

The platform's numbering counters are keyed by their year, an `Int`.

### Why row ids are UUIDv7 and secrets stay random

**Decided** 8 and 9 December 2026 by the owner. **Enforced by** `__tests__/schema/uuid-row-ids.test.ts`, and `scripts/ci/check-uuid-v4-mints.ts`, which counts the random ids each file makes against a list with reasons.

A version 7 id starts with the millisecond it was made. New rows go to the end of the index instead of splitting pages all over it, and ids sort by creation. But it is easier to guess, and it tells its age. So tokens, nonces, idempotency keys, public object names and placeholders for a gateway's reference stay `crypto.randomUUID()`. A link never carries a row id as its proof: an invitation link holds `Invitation.token`, the one random default in the schema. An id shown where no row exists is version 7: a sign-up with a known email answers with a `newId()`, so its id looks like that of a new account (`lib/auth/core-policy.ts`).

| Considered                        | Why not                                                           |
| --------------------------------- | ----------------------------------------------------------------- |
| Random version 4 ids for rows     | Every insert lands on a random page of the index                  |
| Versions 1 and 6                  | The standard, RFC 9562, prefers 7                                 |
| A package for `newId()`           | None that is installed offers version 7, and neither does Node 22 |
| Casting the new id to text in SQL | Text cannot be assigned to a `uuid` column                        |

**Example.** Two files are attached to one support case in the same millisecond, 10:00:00.000 UTC on 8 December 2026. Their ids are `01a25518-8500-7123-92af-34…` and `01a25518-8500-7123-92af-38…`: the same time, then a counter that went up by one.

**Look again when** the database moves to Postgres 18, which has `uuidv7()` built in. Ours is then hidden by it and can be dropped.

## 3. Money

Every amount is whole paise in a `BigInt` column, because an `Int` overflows above ₹2.14 crore. `lib/prisma-extensions.ts` turns each one into a `number` when it is read; add a new column there. Why integers and basis points, and how to read a sum, is in [the double-entry model](../finance/20-ledger/01-double-entry-model.md#why-integer-paise-and-basis-points); why no row stores a currency is in [gateway and currency](../finance/10-money-in/04-razorpay-gateway-and-currency.md#why-no-row-stores-a-currency-but-every-payload-names-inr).

### Why every money field ends in Paise

**Decided** 7 December 2026 by the owner. **Enforced by** `check-money-columns.ts` and, for hand-written client types, `__tests__/money/client-money-fields-match-schema.test.ts`.

A field called `amount` could be paise, rupees or Razorpay's own `amount`. Two screens showed "₹NaN", and another a value a hundred times too large.

The column, the code and our JSON all use the suffix. `Minor` is only for a currency that varies, as on `ParkedCapture` and `ParkedCaptureRefund`. When both rails record the same fact they use one name (`tdsAmountPaise`), and two different facts keep two: `ExpertEarnings.refundedSharePaise` counts the expert's share of a refund, `OrganizationEarnings.refundedAmountPaise` the organisation's. In the same way `ExpertPayout.netAmountPaise` is the cash sent, after tax, and `OrganizationPayout.netPayoutPaise` is the base before tax. A new size in bytes ends in `Bytes`; older columns are called `fileSize`. A vendor's payload keeps the vendor's names. A manual organisation invoice refuses keys it does not know, so a request that names a display currency answers 400 and never becomes a rupee invoice (`CreateOrgInvoiceSchema`).

| Considered                                 | Why not                                              |
| ------------------------------------------ | ---------------------------------------------------- |
| Keep `amount`                              | The word already means something else at the gateway |
| The suffix `InPaise`                       | Longer, and most fields already ended in `Paise`     |
| Stable JSON keys, mapped in the data layer | Two names for one number                             |

## 4. Lengths and empty values

A length limit is the last guard behind Zod.

| Column                          |     Limit | Why                                                                                                                                                                    |
| ------------------------------- | --------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Invoice and credit note numbers |        16 | The GST rules ([numbering](../finance/60-tax/02-gst-invoices-and-credit-notes.md#numbering)). An organisation's prefix is at most 6, which the year and sequence leave |
| GSTIN, IFSC, SAC or HSN         | 15, 11, 8 | Their official formats                                                                                                                                                 |
| Country, currency               |      2, 3 | ISO codes                                                                                                                                                              |
| Email address                   |       320 | The longest valid address. The two contact addresses of an organisation take 255                                                                                       |
| IANA time zone                  |        64 | The input schemas agree                                                                                                                                                |

A vendor's id normally has no limit, because vendors publish no maximum.

**Empty is null.** A capture that named no order stores null in `gatewayOrderId`, not `""`, and a recording with no file has a null `recordingUrl`. A plan's prerequisites typed as "None" are stored as null (`optionalFreeText` in `schemas/plans.ts`), so no page prints a card that says "None". `ReferralCode.capYear` and `capWeek` are the exception: they start as `""`, because the update that resets a cap looks for a value other than this year's, and a comparison with null never matches. **A column that every writer fills is required,** with no placeholder default: a weekly window has no default offset 0, because 0 is a real value, UTC.

### Why a phone number is stored as E.164

**Decided** 8 December 2026 by the owner. **Enforced by** `e164PhoneSchema`, through which the routes and forms write `User.phone`, `Lead.phone` and `SupportCase.callbackPhone`.

`User.phone` is unique, and one number typed in two ways was two people. A number without a country code is Indian, so `098765 43210` becomes `+919876543210`. A spelling that could mean two numbers is refused, such as `+44 020 …`, because asking again is cheaper than storing a wrong number.

| Considered          | Why not                                                                                         |
| ------------------- | ----------------------------------------------------------------------------------------------- |
| `libphonenumber-js` | The onboarding form uses the schema, so the data for every country would be sent to the browser |

The cost: a foreign number in its national form, such as `020 7946 0958`, reads as Indian.

## 5. Names

The database uses the Prisma name for every table, column and enum type.

| Kind           | Rule                                             | Example                                                                                                                                        |
| -------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| A moment       | `…At`, also for a deadline or a gate             | `dueAt`, `holdUntilAt`, `payoutsAllowedFromAt`. The two ends of a period are a pair: `effectiveFrom`, `effectiveTo`                            |
| A calendar day | Says "date" or "on"                              | `poDate`, `receivedOn`. `OrganizationInvoice.dueDate`, `Announcement.startDate` and `Announcement.endDate` are moments in spite of their names |
| A yes or no    | `is…`, `has…`, or a verb                         | `isPaused`, `releasesSeat`, `canHost`. A switch a person sets is `…Enabled`                                                                    |
| A foreign key  | `…Id`; the relation has the same name without it | `caseId` and `case`                                                                                                                            |
| A list         | Plural, without the name of the model it is on   | `Appointment.payments`, `Organization.trials`                                                                                                  |
| An enum value  | Upper case                                       | `ORG_BILLING`. `NOVU_CATEGORY` maps it to Novu's own tag                                                                                       |
| A general word | Say which one                                    | `ExpertiseDomain`, because "domain" is also an email or a web domain; `MeetingProvider`, not `Platform`                                        |

Better Auth's columns (`TwoFactor.lockedUntil`) and the words of a statute or a vendor (Razorpay's `processed`) keep their own spelling.

### Why one name per concept

**Decided** 7 December 2026 by the owner. **Enforced by** `__tests__/schema/retired-words.test.ts`.

The product says expert, learner and mentorship. The schema had other words, and one also meant an organisation's billing and a newsletter reader. `BillingSubscription` is the organisation's recurring bill and keeps its name, as does a vendor's "subscriber". The member of an organisation is `OrgMembership` ([why](../enterprise/00-foundations/04-roles-and-permissions.md#why-the-model-is-orgmembership)).

A rename that changes a JSON key, a query parameter or an enum value adds its old and new spelling to the [wire change ledger](../api/wire-change-ledger.md) in the same pull request, for the mobile team. There is no alias. A name that a vendor stores, such as a Novu workflow id, is synced by the owner after the merge.

### Why the database name equals the Prisma name

**Decided** 11 December 2026 by the owner. **Enforced by** `__tests__/schema/baseline-no-maps.test.ts`.

With `@map` and `@@map`, the code and raw SQL had two vocabularies.

`@map` is allowed only on an enum value whose stored text is not an upper-case name: `VideoResolution` (`720p`) and `MeetingEndReason` (`call_ended`). There a raw query returns the stored text and Prisma the value, so map one before you compare them. The session outcome sweep uses `endReasonFromStored()` (`lib/meetings/end-reasons.ts`); otherwise it would see a change every time and never write an outcome.

| Considered                                      | Why not                                                  |
| ----------------------------------------------- | -------------------------------------------------------- |
| Keep short tables such as `users` in lower case | Changing them cost the same SQL edit as the others       |
| Remove those two enums' maps as well            | The stored text would change, and raw reads depend on it |

### 5.1 Strings the compiler cannot see

After a rename the compiler finds none of these. Search for each by hand:

- Raw SQL, also a column name built in JavaScript for `Prisma.raw`.
- The column names in a unique violation. Postgres reports columns, so a stale name turns a 409 into a 500.
- The body of a trigger, function or view.
- `where`, `select` and `orderBy` objects put together from parts, a shorthand property such as `{ payment }`, and `_count` and `_sum` keys.
- Hand-written client types, test mocks, and tests that read source text.
- Stored values: JSON keys in audit rows and `SystemEvent.context`, Redis and dedupe keys, bells and emails still waiting to be sent. The folder rewrites those rows, or the code keeps the old spelling, as with `consultantBps` in append-only audit rows.

A general word such as `ok` or `processed` is renamed file by file, only where the file reads that model.

## Where in code

- `prisma/schema.prisma`, `prisma/migrations/0_baseline_03_uuidv7/`, `prisma/AGENTS.md`.
- Ids: `lib/ids/new-id.ts`, `schemas/common/id.ts`, `lib/observability/caller-request.ts`.
- Database tests: `non-uuid-id-values` and `baseline-accepted-enums` in `__tests__/db/`.

## Deprecated & Superseded Approaches

- **Cuid ids, and a check that accepts them.**
- **An invitation's id as the proof in its link.**
- **Bare `amount` and `price`, `InPaise`, and `DiscountCode.discountValue`,** which was a percentage or paise.
- **The funding rail in `Payment.paymentMethod`.** Read the legs.
