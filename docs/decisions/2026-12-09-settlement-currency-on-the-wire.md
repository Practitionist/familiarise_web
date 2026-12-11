# ADR: No row stores a currency; every outgoing money payload still names it as INR

- **Status**: Accepted by the owner on 9 December 2026, for the cutover baseline (tracker #3265; the schema audit drops in `docs/prisma/04-baseline-drops.md`, DR-04 and DR-05).
- **Date**: 2026-12-09
- **Author**: Platform engineering
- **Related**: `lib/payments/settlement-currency.ts` (`SETTLEMENT_CURRENCY`); `lib/payments/validation/currency-guards.ts` (`toSettlementCurrency`, `assertInrSettlement`); [ADR 15, currency as an enum with display fields](../enterprise/70-design-decisions/15-currency-as-enum-with-display-fields.md), which this record supersedes for storage; `docs/api/wire-change-ledger.md`.

## Context

Settlement is INR only. Every money column is `BigInt` paise and named `…Paise`, so the unit is already in the name. Before the baseline, 22 models also carried a `currency` column of the `Currency` enum. Every row on the shared database held `INR`, and six sidecar CHECKs (`*_currency_inr`) refused anything else. The column held no information, while every reader had to carry it and every writer had to set it.

Dropping the columns raises a second question: should the JSON, webhook, email and notification payloads that echoed the column keep a `currency` key?

## Decision

1. **Storage has no currency column.** The baseline drops the 22 `currency` columns, `OrganizationInvoice.displayCurrency` and `inrEquivalentPaise`, and the `Currency` enum.
   - `ParkedCapture.currency` stays. It is a free `String` kept exactly as the vendor sent it, because a parked capture is the one place a non-INR code can arrive.
2. **Every outgoing money payload keeps its `currency` key, set to `"INR"`.** That covers API JSON, integrator webhooks, emails, Novu payloads and gateway calls.
   - The value comes from `SETTLEMENT_CURRENCY` in `lib/payments/settlement-currency.ts`, a dependency-free module that client components can import.
   - A hand-written type that describes a wire payload keeps `currency: string`. A type that mirrors a database row drops it.
   - A route or reader that returns a row, or a nested row, of a model that lost its column passes it through `withSettlementCurrency(row)` from the same module. That includes rows read whole, through an `include` or a read with no `select`: dropping the column removes the key from those silently, and the compiler cannot see it because the JSON is cast to a hand-written type on the client.
3. **Incoming vendor codes are still checked.** `toSettlementCurrency` upper-cases the code and refuses anything but INR. A refund or dispute webhook in another currency therefore dead-letters: the guard throws `GatewayCurrencyError`, the dispatcher stores the event under a `permanent:` error, and the stuck-event sweeper never retries it. The refund and dispute discovery passes give such an entry up at its first refusal. A capture in another currency is not refused: it is parked with its own code in `ParkedCapture.currency`.
   - The check runs on every refund and dispute path before that path's first INR write. That covers the Refund status move and its cascade, the reservation it binds, the wallet top-up refund, the invoice refund and the fill of an existing dispute. A refund of a parked capture is booked first, against that capture in its own minor units. A refund whose payment is not yet recorded still waits, and so does a foreign refund of a gateway payment its order's row did not settle, so a capture parked later can claim it. `__tests__/db/booking/non-inr-gateway-events.db.test.ts` drives each path with a USD event against INR rows.
   - A dispute update (`under_review`, `action_required`, `won`, `lost`, `closed`, by webhook or by the discovery pass) is checked first, before the missing-dispute deferral and any write, so a foreign verdict never settles an INR dispute and a foreign dispute's follow-ups dead-letter instead of waiting 168 hours. A new dispute is checked before its own missing-payment deferral for the same reason. The poll of stored disputes (`scripts/disputes/reconcile-disputes.ts`) makes the same check, and a foreign answer fails that dispute for the run with nothing written.
   - A refund of a parked capture, or a speed change of one, must be in that capture's own currency; any other code dead-letters. A speed change of a refund nothing here matches waits for its capture, unless its code is blank.
   - Every vendor schema with an `amount` reads its code through `gatewayCurrencySchema` (`schemas/webhooks/razorpay.ts`), which trims and upper-cases it. No caller substitutes INR for a blank code, and every outgoing payload names `SETTLEMENT_CURRENCY`, never the raw code.
   - A capture whose code names no currency (blank, or not three letters) is refused before its rail is chosen: nothing settles and nothing is parked.
   - A refund the Razorpay client reads or creates is decoded in one place, `refundResultOf` in `lib/payments/core/razorpay.ts`. One not in its capture's currency throws there, so the reconcile job, the wallet-refund door and the console's parked-capture refund cannot record it. The reservation stays pending, because the gateway may have moved money.
   - A settlement report row not in INR books no gateway fee and stores no settlement line, and its settlement stays open on every later run, scheduled or manual, until an operator posts its journal by hand. The run reports those rows as one standing finding and asks for attention.
   - A payout moves on RazorpayX's answer only when that answer is in INR. A `payout.*` webhook in another currency dead-letters, and `classifyPayoutStatusRead` holds the payout on a status read in one.
   - `__tests__/payments/gateway-money-entry-points.test.ts` lists every file that reads Razorpay, with what checks its currency, and fails when a new one appears.
   - A capture in another currency is parked on every rail, not only the booking's: a wallet top-up, organisation invoice, overage or digital product order's foreign capture becomes a `NOT_INR` parked capture before its handler runs, and no INR gateway fee is posted for it.
   - A plan price names its currency under the same `currency` key as every other amount. A booking or appointment row that carries its plan nested goes out through `withPlanCurrency(row)`, which stamps every nested plan.
   - `assertInrSettlement` still guards every gateway order.
4. **Four request keys go, each with a row in the wire-change ledger:**
   - **`displayCurrency` on organisation invoices.** It leaves the invoice JSON and the `invoice.issued` webhook, where `currency: "INR"` takes its place. All four `invoice.issued` producers build one payload through `dispatchInvoiceIssued` in `lib/payments/billing/invoice-issued-event.ts`. `CreateOrgInvoiceSchema` is `.strict()`, and the console door that uses it sets `strictBody`, because `withOpsAction` rebuilds the schema from its shape. A body that still sends the key is a 400 rather than a silently INR invoice.
   - **`priceCurrency` on plan bodies.**
   - **`currency` on the purchase-order body.**
   - **`currency` on `POST /api/organizations`.**

## Why keep the key on the wire

An amount without a currency code is ambiguous to a receiver that does not share our assumptions: an integrator's ledger, the mobile app, or a webhook consumer that also receives other vendors' events. The payment APIs we integrate with, and the common public money types, all pair the amount with an ISO 4217 code:

- **Razorpay** returns `currency: "INR"` on every payment, order and refund entity, even for an India-only merchant. See the [Payments API](https://razorpay.com/docs/api/payments/) and [Orders API](https://razorpay.com/docs/api/orders/).
- **Google's `Money` type** (`google.type.Money`) is a `currency_code` plus `units` and `nanos`. See [`money.proto`](https://github.com/googleapis/googleapis/blob/master/google/type/money.proto).
- **Square's `Money` object** is an `amount` in the smallest unit plus a `currency`. See the [Money object reference](https://developer.squareup.com/reference/square/objects/Money).
- **PayPal's `Money` object** is a `currency_code` plus a `value`. See the [Orders v2 money definition](https://developer.paypal.com/docs/api/orders/v2/#definition-money).

Storing the code is a different question. Our own database is the one place where the unit is fixed by the schema (`…Paise`) and enforced at the gateway boundary, so a per-row copy adds nothing. The rule for a future second currency is already in `prisma/AGENTS.md` rule 7: such a column is named `…Minor` and sits beside its own currency code.

## Worked example

Suppose an organisation's wallet top-up is captured for ₹1,000.

- The `WalletTopUp` row stores `amountPaise = 100000` and no currency.
- The gateway order is created with `{ amount: 100000, currency: "INR" }`, where `currency` is `SETTLEMENT_CURRENCY`.
- The `payout.completed` webhook and the top-up email both still carry `"currency": "INR"`.
- If Razorpay ever reported that capture as `"USD"`, `routeCapturedPayment` would park it as a `NOT_INR` `ParkedCapture` holding 100000 minor units of USD. The top-up would stay `PENDING`, the wallet and the ledger would not move, and no gateway fee would be posted.

## Consequences

- About 350 files change in the one baseline pull request. The compiler finds every reader that names the column; it does not find a row returned whole, so the reader-family tests (`settlement-currency` in their names, plus the entity-trace and org-disputes suites) assert `currency: "INR"` at every money level of the JSON. The wire contract the mobile app and integrators see changes only by the four keys above.
- A reader can no longer branch on a row's currency. The removed branches were dead: the seat summary's "in another currency" count, the payout batch's mixed-currency refusal, and the purchase-order currency-mismatch refusal.

## Deprecated & Superseded Approaches

- **Remove the `currency` keys everywhere** (rejected on 9 December 2026). Dropping the key from every payload together with the column would leave integrators and the mobile app inferring the unit. It would also diverge from Razorpay, Google, Square and PayPal, and add a mobile-side change for no gain.
- **A `Currency` column on every money row** (ADR 15, superseded for storage). Every row held `INR`, six CHECKs existed only to keep it so, and the `…Paise` names already fix the unit.
