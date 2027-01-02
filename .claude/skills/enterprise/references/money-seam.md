# The money seam between B2C checkout and B2B funding

Organisation money flows through the same consumer-facing checkout as a personal card payment. This page describes what changes when the payer and/or supply provider is an organisation: which funding rail collects the price, how cross-organisation (`Buyer Org != Host Org`) and multi-collaborator earnings split, how every `(FundingSource × ProgramType × OverageBehavior × overageSurchargeBps)` permutation settles without backend refusal walls, and how the 3-Tier UI Motivation model guides buyers.

## The four funding rails & Cross-Org attribution (`Buyer Org != Host Org`)

`BillingAccount.fundingSource` selects the money path at checkout: **PERSONAL** tags the org for reporting and allowance tracking while the learner's own card pays (`Dr GATEWAY_CLEARING`); **WALLET** debits `BillingAccount.walletBalancePaise` atomically (`Dr WALLET(buyerOrg)`); **INVOICE** accrues the charge to the organisation's monthly invoice with no real-time gateway charge (`Dr ORG_RECEIVABLE(buyerOrg)`); and **LICENSE** is absorbed by a prepaid license contract (`LICENSE` leg with `amountPaise = 0`). For pure wallet and in-cap license bookings no gateway call happens at all — the `Payment` row is created at `SUCCEEDED` immediately in the same transaction that confirms the appointment.

Four fields on `Payment` divide the responsibility of tracking buyer funding vs supply settlement:

- `organizationId` (`@relation("PaymentOrgTag")`): the **buyer / sponsor org** whose member made the booking.
- `hostOrganizationId` (`@relation("PaymentHostOrg")`): the **supply / host org** whose `EXPERT` member delivered the session. When `organizationId !== hostOrganizationId` (**Cross-Org Booking**), checkout debits Buyer Org A's rail (`WALLET(orgA)` or `ORG_RECEIVABLE(orgA)`) while `resolveOrgSplit()` resolves Host Org B's org-scoped `RateCard` and posts `Cr ORG_PAYABLE(orgB)` + `Cr EXPERT_PAYABLE(expert)` + `Cr PLATFORM_FEE` + `Cr GST_PAYABLE`.
- `billingAccountId`: the settlement pointer identifying which buyer `BillingAccount` was charged.
- `billableToOrgInvoiceId`: stamped once an `INVOICE_ACCRUAL` or `OVERAGE_INVOICE_ACCRUAL` leg is rolled into a specific `OrganizationInvoice`.

## Multi-collaborator same-org `OrganizationEarnings` (`expertProfileId`, `role`, `cycleOrdinal`)

`OrganizationEarnings` carries the 5-column unique constraint `organization_earnings_split_key` (`UNIQUE NULLS NOT DISTINCT ("paymentId", "organizationId", "expertProfileId", "role", "cycleOrdinal")` in `prisma/sql/check-constraints.sql`). When a group session (webinar or class) has a primary expert (`role = OWNER`) and one or more collaborators (`role = COLLABORATOR`) who belong to the **same** Host Org — or when a mentorship releases earnings across recurring cycles (`cycleOrdinal`) — each expert's slice writes its own `OrganizationEarnings` row with its own frozen `rateCardIdApplied`, `platformBpsApplied`, `orgBpsApplied`, and `expertBpsApplied` snapshot.

## Unlocked 7-Axis Permutation Engine, `CHARGE_MEMBER` Side-Payments, and guidance tiers

Every `(FundingSource × ProgramType × OverageBehavior × overageSurchargeBps)` combination (`WALLET × LICENSED_SEAT`, `LICENSE × CREDIT_POOL`, `PERSONAL × (CREDIT_POOL | LICENSED_SEAT)`, `CHARGE_MEMBER`, `WALLET × CHARGE_ORG`, `LICENSE × CHARGE_ORG`) is unlocked in the backend engine while `lib/enterprise/reachable-paths.ts` sorts them into three tiers (`RECOMMENDED`, `ADVANCED`, `DISCOURAGED`). The program form shows one plain line for a pairing that is not `RECOMMENDED` and asks for no extra confirmation:

- **`BLOCK` (any rail — `RECOMMENDED`)**: Refuses over-cap bookings with HTTP 402 `PROGRAM_CAP_EXHAUSTED` (and acts as the automatic fallback whenever cumulative cycle overage reaches `maxOveragePerCyclePaise`).
- **`INVOICE × CHARGE_ORG` (`RECOMMENDED` at 0 bps / `ADVANCED` at >0 bps)**: Carves `basePaise` out of the base `INVOICE_ACCRUAL` leg and writes `marginalPaise` (`basePaise + surchargePaise` + surcharge GST) as a distinct `OVERAGE_INVOICE_ACCRUAL` leg. `surchargePaise` credits `PLATFORM_FEE` and its 18% GST credits `GST_PAYABLE`.
- **`WALLET × CHARGE_ORG` (`RECOMMENDED` at 0 bps / `DISCOURAGED` at >0 bps)**: the booking's `walletDebit()` already took the full price; a surcharge adds one more `walletDebit()` of `surchargePaise` plus GST to the `WALLET` leg, minting an `OverageEvent` born `CHARGED` (`settledAt = now()`) and crediting `surchargePaise` to `PLATFORM_FEE` and surcharge GST to `GST_PAYABLE`.
- **`LICENSE × CHARGE_ORG` (`DISCOURAGED`)**: Writes a ₹0 `LICENSE` leg for `coveredPaise` plus a child accrual `Payment` with an `OVERAGE_INVOICE_ACCRUAL` leg (`Dr ORG_RECEIVABLE(org)`) for `marginalPaise`, with the GST inside the base credited to `GST_PAYABLE`, which rolls into a monthly `OrganizationInvoice` at cycle close.
- **`CHARGE_MEMBER` — Side-Payment with Earnings Hold (`ADVANCED`)**: When a booking partially exceeds a program cap and `CHARGE_MEMBER` is configured, checkout carves `basePaise` out of the org leg (`WALLET` or `INVOICE_ACCRUAL`; `LICENSE` remains `0`), creates a parent-linked child side-`Payment` (`parentPaymentId`) for the learner's `marginalPaise` (`basePaise + surchargePaise + GST on the surcharge`) payable at `/dashboard/overage` (born with its own `CARD` leg; not a synchronous split of legs on the booking payment, which is not implemented), and holds the over-cap share of `ExpertEarnings` and `OrganizationEarnings` (`EarningStatus.HELD`) until the member's side-payment is `CHARGED` (preventing an unsecured write-off if the 14-day pay window times out).

## Wallet debit and credit; the NULL-cache seed

`walletDebit()` performs an atomic test-and-decrement of `BillingAccount.walletBalancePaise` in the same transaction the `WALLET` leg is written, so a booking cannot be confirmed against a balance that has already been spent by a concurrent checkout. `walletCredit()` is the refund-side mirror, crediting the cache only; the caller posts the `Cr WALLET(org)` ledger line in the same transaction. A newly created `BillingAccount` seeds its wallet balance as `NULL` rather than zero, which is a deliberate signal distinguishing "this org has never had a wallet balance computed" from "this org's wallet balance is exactly zero" — code that reads the balance must treat a `NULL` as needing initialisation, not as a debit failure.

`WalletTopUp.FAILED` means only "abandoned": `abandoned-org-top-ups` marks a `PENDING` row whose order held no payment `FAILED` and keeps it (never delete a top-up row), and `confirmTopUp` claims `PENDING` first, then `FAILED`, to `CONFIRMED` under the same `topup:<clientIdempotencyKey>` journal key. A late capture is credited, except when the wallet is frozen or the organisation closed: then it goes back to the card (`returnLateCapture`), and the row stays `FAILED` until the gateway has refunded all of it, so `sweep-orphaned-topup-captures` retries. Never confirm such a row before its refund succeeded: the uncredited capture is the only record that a refund is owed. The refund-remaining door returns only top-up money: `grantedWalletCreditPaise` (net `WALLET_ADJUSTMENT` credit) stays in the wallet and is excluded from the second-admin price. Every unpaid exit of a checkout (cancel, abandoned sweep, `handlePaymentFailure`, status reconcile, `releaseSupersededHolds`, declined request) must call `reverseBookingUtilization` beside `reverseCreditsForPayment` and `returnDiscountUse`.

A change of funding source is refused while anything is open on the old way: both switch doors call `assertFundingSwitchable` (`lib/enterprise/funding-switch.ts`) inside the switch transaction, after it locks the billing account. A new writer that charges a rail must hold that row (`holdFundingSource`) and re-check it (`assertFundingSourceHeld`), or its charge can land on a rail the organisation has left. The blockers per rail are in [funding](../../../../docs/enterprise/00-foundations/03-funding-and-programs.md#what-blocks-a-change).

## Invoice accrual, rollup, and dunning

An INVOICE-rail booking (or a `LICENSE × CHARGE_ORG` overage) accrues an `INVOICE_ACCRUAL` / `OVERAGE_INVOICE_ACCRUAL` leg with no immediate cash movement. `rollupOrgInvoiceAccruals`, run monthly, sums every unbilled accrual leg for an organisation into one `OrganizationInvoice`, stamping `billableToOrgInvoiceId` on each `Payment` it consumed so a second rollup run does not re-bill the same charge. A late run passes the month's cut-off on, so a booking made after it waits for the next month. An invoice past its due date is marked `OVERDUE` by the dunning cron, which sends reminders on a fixed cadence; booking-suspension on terminal non-payment is gated behind `ENABLE_DUNNING_SUSPEND` (default off). Each stage (the first overdue notice, reminders 1 to 3, the suspension notice) stages its bell and email as outbox rows inside the same transaction as its claim, so the state marker never commits without its notice; a roster, read or render failure rolls the claim back, counts in `failed` and is retried on the next run (see `docs/finance/50-b2b/04-invoices-purchase-orders-and-dunning.md`).

## Purchase-order draw-down

Issuing also needs the organisation's registered address: without one a rollup or licence invoice stays a `DRAFT`. Only an owner may write it, also while the organisation is suspended (Settings › Billing, or the create wizard). Both forms and both routes validate with `schemas/registered-address.ts`, and `buyerAddressProblem` is the one check behind the refusal and the Billing page's "on hold" notice. Change the address rules only in those two places; never add a second address check in a route or a screen. Verify with `__tests__/enterprise/registered-address-form.test.tsx`.

A `PurchaseOrder` gates an `OrganizationInvoice` by tracking `remainingAmountPaise`: an invoice cannot be issued against a purchase order whose remaining balance is insufficient, and each issued invoice decrements the balance in the same currency as the order. **A draft takes nothing**: no invoice number and no purchase order. Both are taken in the transaction that issues it, so a cancelled draft leaves no gap in the numbers and nothing to give back; until then it carries a `DRAFT_` placeholder that screens show as "Draft". Both the manual invoice route and the monthly rollup draw through one CAS helper (`lib/payments/billing/purchase-order-draw.ts`); the rollup picks the oldest unexpired active order that covers the total and records an operator event when an organisation that requires a purchase order has none that covers it. An organisation with `requiresPO` gets a 409 `PO_REQUIRED` when it raises an invoice or signs a contract without one. This is a spending-cap mechanism layered on top of the INVOICE rail, not a fifth funding rail of its own.

Whatever ends an invoice so its bookings are billed again goes through `releaseInvoiceBookings`. An overage base a member paid after issue is already off its accrual by then: the capture that credits the invoice takes it off (`takeCreditedBaseOff`).

## Domain verification and consent gates

An organisation cannot fund bookings, or be billed for its members' overage, until its domain is verified and its billing consent is on record. Both checks are read at checkout time from the same transaction that decides the funding leg, so a booking cannot commit against an organisation whose verification lapsed between the page load and the checkout submit.

## Sources

`docs/finance/50-b2b/01-funding-rails-and-permutations.md`, `docs/enterprise/00-foundations/03-funding-and-programs.md`, `docs/finance/50-b2b/02-wallet-and-top-ups.md`, `docs/finance/50-b2b/03-rate-cards-and-overage.md`, `lib/enterprise/reachable-paths.ts`.

## Licences by the day

One rule for joining and leaving: the whole rate for a person who held a place all period, `rate × days held ÷ days in the period` for one who joined or left in it. The joining day counts, the leaving day does not, and both on one day is one day. The place rows decide, never a stored count. Price a period only through `usedLicence()`, and keep "one live automatic invoice per licence period" in the database, not in a job.

## A suspended organisation still settles what it owes

Suspension stops new business, not payment. Its owner may pay open invoices by card, save the registered address, and add a purchase order when each invoice needs one; every other write stays shut. Paying lifts a stop that the unpaid invoice caused and never a suspension that staff made. Test such a door with the real access gate, because a faked one proves nothing about the status.
