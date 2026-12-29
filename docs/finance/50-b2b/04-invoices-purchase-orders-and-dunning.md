---
title: Invoices, purchase orders and dunning
type: reference
band: 50-b2b
audience: sde3
status: live
last-reviewed: 2026-12-29
---

# Invoices, purchase orders and dunning

How is an organisation invoice raised, paid, voided and chased? An organisation on the `INVOICE` rail does not pay at booking. Each sponsored booking accrues a receivable, a monthly rollup turns the accruals into one `OrganizationInvoice`, and the organisation pays it by card or bank transfer. The tax content of the document (GST heads, place of supply, e-invoicing, credit-note numbering) is in [GST invoices and credit notes](../60-tax/02-gst-invoices-and-credit-notes.md), and the rail is in [funding rails](01-funding-rails-and-permutations.md). No GST invoice is issued while `PLATFORM_GSTIN` is unset.

## Lifecycle

Look for the two states that end a bill, and the one loop inside `OVERDUE`.

```mermaid
stateDiagram-v2
  accTitle: OrganizationInvoice states
  accDescr: A draft is issued or cancelled. An issued invoice is paid, goes overdue or is voided. A paid invoice can be refunded, and is due again if the bank takes its payment back.
  [*] --> ISSUED: rollup or licence job
  [*] --> DRAFT: held, or manual
  DRAFT --> ISSUED: platform issues
  DRAFT --> CANCELLED: draft cancelled
  ISSUED --> PAID: capture or receipts
  ISSUED --> OVERDUE: dunning stage 1
  OVERDUE --> OVERDUE: reminders
  OVERDUE --> PAID: late payment
  ISSUED --> VOID: platform void
  OVERDUE --> VOID: platform void
  PAID --> REFUNDED: gateway refund
  PAID --> ISSUED: lost bank dispute
```

A tenant can only cancel a `DRAFT`; any other change answers 403 `INVOICE_CHANGE_PLATFORM_ONLY`. Cancelling a rollup draft returns its bookings and overages to the next rollup. Cancelling a draft of licence days, automatic or [raised by hand](../../enterprise/30-programs-and-lifecycle/07-contract-lifecycle.md#an-invoice-raised-by-hand), gives those days back to billing, or answers 409 when the licence clock has moved past them, so a cancel delays a bill and never drops one. Issuing, voiding and recording payments are platform doors.

An invoice number is `<PREFIX>-<FY>-<SEQ>`: the organisation's `invoiceNumberPrefix` or upper-cased slug, the Indian fiscal year (April to March, in IST), and a four-digit sequence reserved per organisation and year from `OrgInvoiceCounter`. The prefix is shortened so the number stays within 16 characters, and `(organizationId, invoiceNumber)` is unique.

Issue date, due date and billing period are India calendar dates wherever they are printed (`formatInvoiceDate`): the PDF, the Billing list, the Licence tab, the CSV export, the emails and the bell. The stored values stay instants, and the due date is still issue plus the payment terms. The Paid date on screen is a moment in the viewer's time zone, and the CSV's `paid_at` is a UTC timestamp. See [document dates](../60-tax/02-gst-invoices-and-credit-notes.md#document-dates-are-india-dates).

## Where invoices come from, and what issuing posts

| Invoice                      | Created by                                                                                                         | GST already booked?                                           | Journal at issue             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- | ---------------------------- |
| Accrual rollup               | `settle-invoice-accruals`                                                                                          | Yes, each booking's `booking:` journal credited `GST_PAYABLE` | none                         |
| Licence fee                  | `generate-subscription-invoices`, the end or renewal of a term, or changing the fee or ending the contract partway | No, licensed bookings book no GST, so the fee is taxed here   | `invoice-issued:<invoiceId>` |
| Manual programme or contract | `POST /api/admin/organizations/[orgId]/invoices`                                                                   | No                                                            | `invoice-issued:<invoiceId>` |

A wallet top-up raises no invoice, because the bookings it funds book their own GST. `postInvoiceIssuedJournal` decides from the invoice itself: one that bills bookings posts nothing at issue, and any other posts `Dr ORG_RECEIVABLE(total) / Cr PLATFORM_FEE(subtotal) / Cr GST_PAYABLE(tax)`. So a supply is never taxed twice.

**The licence job** claims the `BillingSubscription` with a compare-and-set on `nextInvoiceAt` and the terms it read, so a seat change or a suspension since the read bills nothing until the next run. It bills `flatFeePaise`, or `ratePerSeatPaise` times the active seats, and reminds the organisation 7 days before a renewal. The due date is the contract's payment terms after issue. A period is billed after it ends, less any days an invoice already names, and [the last one of a term](../../enterprise/30-programs-and-lifecycle/07-contract-lifecycle.md#the-end-of-a-term) by the licence, renewal or expiry job. When the fee is changed or the contract is ended partway, [the days used](../../enterprise/30-programs-and-lifecycle/07-contract-lifecycle.md#days-used-before-a-change) are invoiced then, by the same writer (`mintLicenceInvoice()`).

**A manual invoice** needs an `ACTIVE` sponsor, a GST state for a domestic buyer, and a named purchase order if the organisation requires one. It is a `DRAFT` unless `issueImmediately` is set.

## The monthly rollup

`settle-invoice-accruals` runs on the 1st of each month from 04:00 to 20:00 UTC, in slices of 10 organisations ([scheduled jobs](../70-operations/01-scheduled-jobs.md)). For each, `rollupOrgInvoiceAccruals` (`lib/payments/billing/invoice-rollup.ts`):

- takes the unbilled `SUCCEEDED` payments priced while registered that carry `INVOICE_ACCRUAL` or `OVERAGE_INVOICE_ACCRUAL` legs, netting any reversal legs a refund appended;
- writes one line per booking with that booking's own tax, and one for [a member overage base left unpaid](06-unpaid-member-charges.md#the-booking-was-already-invoiced-when-the-charge-failed) once its booking was invoiced or partly refunded, and stamps `Payment.billableToOrgInvoiceId`;
- sets the due date to issue plus the organisation's `paymentTermsDays` (60 when unset);
- draws the oldest covering purchase order.

The read, create and stamp run in one Serializable transaction, so two overlapping runs cannot bill the same booking. An organisation covered by a flat licence but carrying `CHARGE_ORG` overage is billed for the overage. A domestic organisation with no GST state is skipped, not guessed. The line carries the combined amount; base and surcharge are itemised on the `OverageEvent`. Each billed `CHARGE_ORG` event moves `PENDING` to `ACCRUED` with its line, and payment moves it to `CHARGED`.

The invoice is held as a `DRAFT` when the organisation requires a purchase order and none covers it, when it has no complete registered address, or when an export was zero-rated under a letter of undertaking (LUT) that has lapsed. The rollup and the licence job record one `SystemEvent` per run for each reason, such as `ROLLUP_PO_NOT_COVERED` or `SUBSCRIPTION_ADDRESS_MISSING`.

## Paying, void and receipts

Each platform door below needs `invoices.manage`, a step-up sign-in and a reason, and writes one ops-log row; see [admin money doors](../70-operations/02-admin-money-doors.md).

**Paying by card.** `POST .../invoices/[invoiceId]/pay` (`billing.manage`) creates a Razorpay order for what is still owed (the total less issued credit notes, receipts and [the credit of earlier invoices](#credit-left-on-a-paid-invoice)). An organisation awaiting verification may pay; a suspended one may not (409 `ORG_SUSPENDED`). It reuses a stored order only while the amount is unchanged. Otherwise it reads the order at Razorpay first: a captured payment is applied, a live one answers `PAYMENT_IN_PROGRESS`, and only an empty order is replaced, by a compare-and-set on the old reference with the debt re-read. An order Razorpay calls `paid` is replaced only once every parked capture on it is refunded in full. A checkout tab can still capture on a replaced order; the capture finds the invoice through the order's notes and settles or parks it.

The `reconcile-org-invoice-payments` job (six times a day, five invoices a run) recovers captures whose webhook was missed, from the order references kept on `ISSUED`, `OVERDUE` and `PAID` invoices. A bank settlement keeps the reference even after `PAID`, and the job retires it only after inspecting the order. The audit row records a replaced order's id, but the job does not read it. A reference lost altogether, or cleared by a void or an overage-base credit note, cannot be recovered. See [worker recovery](../../jobs/04-worker-recovery.md#invoice-captures-and-uncertain-checkout-state).

**A capture that cannot settle the invoice** (no invoice, one no longer `ISSUED` or `OVERDUE`, or an amount unlike what is owed) is parked and never refunded automatically. `applyOrgInvoiceCapture` posts `unapplied:<pay_id>` (`Dr GATEWAY_CLEARING / Cr UNAPPLIED_RECEIPTS`), inserts a `ParkedCapture` row and writes one `ORG_INVOICE_CAPTURE_UNAPPLIED` finding with the reason. It then appears on the Backlog tab, where an admin refunds it to source. The refund webhook, refund discovery and that door all find the capture by the row, so a refund made at the Razorpay dashboard is applied too. The refund touches only the parked cash and never clears the order reference, which the recovery job and dunning still need. Until the whole amount is back, `/pay` answers 409 `PAYMENT_CAPTURE_REQUIRES_REVIEW`, or `PAYMENT_CAPTURE_UNCONFIRMED` once Razorpay shows the payment refunded and the row is not yet closed. The rules are in [capture confirmation](../10-money-in/02-capture-confirmation-and-webhooks.md#captures-no-booking-or-invoice-can-take).

**When the bank takes a payment back.** A lost dispute on an invoice's card payment makes the invoice due again for what the bank took ([chargebacks](../30-refunds-disputes/06-organisation-disputes-and-bank-fees.md#an-organisations-own-money)). `reopenInvoiceTx` moves `PAID` to `ISSUED`, keeps its due date and number, and clears its dunning stamps, so the next run sends a first notice and the usual reminders, under keys that count the losses, so a second loss is announced too. Its `CHARGE_ORG` overages go back to `ACCRUED`; pay already released to experts stays released, and no credit note is issued. What is owed is the total, less credit notes, less each receipt's amount net of its `returnedPaise`, plus any credit of its own that a later invoice already used. An invoice whose own unused credit covers what the bank took is not due again. One that is due again takes the credit that other invoices left. New bookings on the organisation's money wait until it is paid, whatever `ENABLE_DUNNING_SUSPEND` says. The second payment is a receipt of its own under `invoicepaid:<invoiceId>:<pay_id>`. An invoice whose every payment went back can be voided.

**Example.** Wipro pays a ₹20,000.00 invoice by card and its bank takes the money back. The invoice shows ₹20,000.00 due again, its members' new bookings pause, and paying it once more lifts the pause.

**Bank transfer.** "Note a transfer" on Invoices and tax, To organisations (`POST .../invoices/[invoiceId]/payments`), records a UTR (unique per organisation), an amount (part payments allowed, never above what is owed) and a received-on date, posts `invoicereceipt:<receiptId>` (`Dr CASH / Cr ORG_RECEIVABLE`), and settles the invoice once nothing is owed. It is the same settlement as a capture: owner notice, overages to `CHARGED`, and release of earnings held for trust.

**Receipt dates are India days.** `receivedOn` is a date column that keeps only the UTC day, so a capture writes the IST day of the best gateway time (`captureInstant`), as UTC midnight: the signed webhook time, else a stored event's, else the time the payment was started. An invoice paid at 23:50 IST on 31 March and settled after midnight is received on 31 March, in the financial year the money arrived. Only the last source can be a day early. `paidAt` is when we settled it. A bank date is refused only if it is after today in IST.

**Void is a credit note.** `POST .../invoices/[invoiceId]/void` moves an `ISSUED` or `OVERDUE` invoice to `VOID`, mints a credit note for what the invoice still carries and returns the purchase-order draw. `REBILL` sends the bookings back to the next rollup, so no revenue is reversed; a member overage base paid after issue already came off its booking when it was credited, so it is not billed again. `FORGIVE` writes the receivable off against the note's GST and `PLATFORM_FEE`, and the experts keep their share. A paid invoice answers `INVOICE_PAID_USE_REFUND`, one that still holds a payment `INVOICE_PART_PAID_USE_REFUND`, and one whose own credit already paid a later invoice `INVOICE_CREDIT_USED_ELSEWHERE`. Credit it took itself does not stop a void: it is free again for the next invoice. An e-invoice reference is not cancelled; the credit note corrects it.

**Issue a held draft.** `POST .../invoices/[invoiceId]/issue` issues a `DRAFT`, naming a purchase order if one is required. The due date keeps the draft's terms, counted from now. It refuses a draft whose bookings changed since (`INVOICE_BOOKINGS_CHANGED`), or whose tax no longer matches the buyer's state or the LUT; cancel it and raise it again.

## Credit left on a paid invoice

**Decided** 29 December 2026 by the owner. **Enforced by** `completeInvoiceIssue` (`lib/payments/billing/invoice-credit.ts`), the last step of every issue: the rollup, the licence invoice, a manual invoice and a held draft.

A credit note on an invoice that is already paid leaves the organisation in credit. Its next invoice uses that credit by itself, in the transaction that issues it, the oldest credit first. A draft takes none until it is issued. The total and its GST never change; only what is left to pay falls.

| Credit     | The next invoice | Left to pay                   | Credit left for the one after |
| ---------- | ---------------- | ----------------------------- | ----------------------------- |
| ₹11,800.00 | ₹50,000.00       | ₹38,200.00                    | none                          |
| ₹11,800.00 | ₹5,000.00        | nothing: it is `PAID` at once | ₹6,800.00                     |

- **What is credit.** An invoice's credit notes, what is left of its receipts and the credit it took, less its total and less its credit already used, when that is above zero. Money the gateway sent back (`returnedPaise`) is not credit.
- **One place says what is owed.** `lib/payments/billing/invoice-balance.ts` answers what an invoice still owes and what credit it has left. The Pay button, captures, bank transfers, dunning, the credit limit, the report and both sides' pages read it.
- **An invoice credit pays in full** is settled by `settleOrgInvoicePaid` in the same transaction: its extra charges become `CHARGED`, held earnings are released, and no order, reminder or dunning follows.
- **Which credit paid which invoice** is an `InvoiceCreditUse` row for each use. Two invoices issued at the same moment lock the invoice the credit came from, so they never use the same credit.
- **No journal is posted.** `ORG_RECEIVABLE` is one account for the organisation, and the credit note already lowered it.
- **A gateway refund of an invoice whose credit was already used** can send the same money back twice. The invoice is not made due again; `INVOICE_CREDIT_REFUNDED_TWICE` names the amount for a person.

The organisation's invoice page, the PDF and the emails say "Credit from earlier invoices", the amount and the invoice it came from. Billing and our own page of the organisation say how much is left for the next invoice.

## The registered address

Every issued invoice prints the buyer's registered address: line 1, city and country, and in India a six-digit PIN and a GST state. The address's country must agree with how the organisation is billed. A manual issue refuses with 409 `ORG_ADDRESS_REQUIRED` or `ORG_ADDRESS_COUNTRY_MISMATCH`, a rollup or licence invoice is held as `DRAFT`, and `organization_invoice_parties_complete` enforces it in the database. An owner enters it on Settings › Billing or on the create wizard's Billing step, where it is optional. While it is missing, an invoiced organisation sees "Invoices are on hold" (`invoiceAddressProblem` on `GET /api/organizations/[orgId]/billing`). Saving it does not issue the held drafts; the platform does.

## Purchase orders

A `PurchaseOrder` declares a budget. With `requiresPO`, a manual invoice, a held draft's issue and a contract without one answer 409 `PO_REQUIRED`, and a rollup or licence invoice is held. `drawPurchaseOrder` is one conditional `updateMany` that lowers `remainingAmountPaise` only while the order is `ACTIVE`, unexpired and large enough, so two requests cannot both take the last rupee (`PO_BALANCE_EXCEEDED`). Unexpired means `validUntil` is empty or on or after today's IST date, so an order valid until 31 December draws through that day in India. A cancelled draft and a void return the draw, and each credit note returns its share, capped at what was spent (`purchase_order_amounts_coherent`). `poDate` and `validUntil` are calendar days, shown in UTC so every viewer sees the day typed.

## Dunning

`dunning` runs in a window from 23:30 UTC (slots 00:10, 01:10 and 02:10 UTC) and measures every cutoff from the window's start, so all slices of a night see one set of invoices. Each stage is a conditional `updateMany`, so two runs cannot both notify.

```mermaid
flowchart TD
  accTitle: Dunning stages
  accDescr: A past-due invoice is marked overdue, then reminded three times at most, then, if suspension is enabled and the order shows no capture, suspended.
  A["ISSUED, past due"] --> B["1: OVERDUE,<br/>first notice"]
  B --> C{"More than 7 days<br/>since last notice?"}
  C -->|"yes, under 3 sent"| D["2: reminder"]
  D --> C
  C -->|"3 sent"| E{"Suspend flag on,<br/>no capture on order?"}
  E -->|yes| F["3: stamp<br/>dunningSuspendedAt"]
  E -->|no| G["Left to a person"]
```

| Stage          | Selects                                                                                        | Effect                                                                                                           |
| -------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 1 first notice | `ISSUED`, due date before the window, `markedOverdueAt` empty                                  | `OVERDUE`, an `INVOICE_OVERDUE` audit row, notice to the finance roster                                          |
| 2 reminder     | `OVERDUE`, fewer than 3 reminders, last notice more than 7 days before the window              | Count plus one, notice again                                                                                     |
| 3 suspend      | Only with `ENABLE_DUNNING_SUSPEND`: 3 reminders, the last more than 7 days before, unsuspended | Stamp `dunningSuspendedAt`; checkout refuses new sponsored bookings (402 `BILLING_SUSPENDED_DUNNING`) until paid |

Because the window starts at 23:30 and the stamp lands just after midnight, the 7-day gap means a reminder **every 8 days** in practice. Only `ACTIVE`, `PENDING_VERIFICATION` and `SUSPENDED` organisations are dunned. Stage 3 suspends at most 20 invoices a window, oldest final reminder first, so turning the flag on cannot suspend a whole backlog at once. The count and interval are code constants.

A notice names what is still unpaid, and an invoice with nothing left to pay sends none. The first notice and the reminders do not check the gateway order. Before stage 3 the job reads it. A captured payment is applied, which clears the debt. A live, unavailable or unapplied one holds suspension and counts as a failure. New suspension work is admitted for ten seconds, with each gateway call capped at five. The claim rechecks what is owed and the order reference inside its transaction. This cannot find a capture whose reference was lost.

### Why dunning stages its notice in the claim transaction

**Decided** 1 November 2026. **Enforced by** `stageOverdueNotices()` in `jobs/billing/dunning.ts`, called inside each stage's claim.

A stage's selector does not pick up a row it has already claimed, so a notice sent after commit was lost by a crash in between. The bell and the email are therefore written as outbox rows inside the transaction that wins the claim. The bell is keyed `orgInvoice:<id>:overdue:<stage>` (0 for the first notice, 1 to 3 for reminders, 4 for suspension), so staging twice cannot send twice; the email is once because a lost claim stages nothing. Every read and write inside it uses `tx`, never the global client. Delivery happens after commit, and a failed send stays in the outbox for the `drain-notification-outbox` and `drain-email-outbox` jobs. A roster read that fails rolls the claim back, so the next run retries and the run reports it as failed. A template that fails to render stages a `review:render_failed` row while the claim commits. Opt-outs, suppressed addresses and the pre-launch email hold are intended outcomes and commit.

| Considered                             | Why not                                                        |
| -------------------------------------- | -------------------------------------------------------------- |
| Send after commit, keep an owed marker | A schema change and a second recovery path, with the same gap  |
| Rely on the next reminder              | Delays the first notice and loses the third one and suspension |

**Example.** A run dies just after marking a Wipro invoice `OVERDUE`. The claim and both outbox rows committed together, so the relays still send the first notice.

**Look again when** a stage must send something that cannot be written as an outbox row.

## Credit notes

A refund of an invoiced booking, or a lost chargeback on it, mints a credit note that reverses output tax (`mintRefundCreditNote`, `lib/payments/operations/refund.ts`). One note per refund or dispute, numbered from its own gapless series per organisation. It does nothing for an unbilled booking and nothing for a `DRAFT` invoice, whose accruals are netted on the leg. It reverses the accrual legs in proportion and never more than the booking was billed. `mintInvoiceRefundCreditNote` covers a refunded invoice payment, a void and a member-paid overage base. Past 30 November following the supply's financial year the note is commercial: no tax, the unreversed tax recorded in `unreversedTaxPaise`, and no `GST_PAYABLE` debit. A member-paid overage base on an issued invoice is commercial too. See the [tax page](../60-tax/02-gst-invoices-and-credit-notes.md) and [refunds](../30-refunds-disputes/01-refunds.md).

## Worked example: Wipro's month

Wipro Limited (`INVOICE`, 60 days, purchase order `WIP-PO-2026-0042` of ₹50,00,000.00) has ₹1,00,000.00 of January bookings and ₹18,000.00 of GST. On Monday 1 February 2027, in the 04:45 UTC slot (10:15 IST), the rollup issues an invoice of ₹1,18,000.00 (11,800,000 paise). It draws that from the order, leaving ₹48,82,000.00 (488,200,000 paise), and posts no journal at issue. It is due Friday 2 April 2027. (A freshly seeded database already holds `WIPRO-2026-0001` as a draft and no counter, so the first rollup there collides on the number.)

On Monday 8 February a finance user records a ₹50,000.00 (5,000,000 paise) transfer: `Dr CASH / Cr ORG_RECEIVABLE(wipro)`. The invoice stays `ISSUED` with ₹68,000.00 owed, which is what `/pay` would charge.

If Wipro pays nothing more, it turns `OVERDUE` at 05:40 IST on Saturday 3 April, is reminded at that hour on 11, 19 and 27 April, and, with the suspension flag on, is suspended on 5 May.

## Where in code

| Concern                        | File                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Rollup, numbering, journals    | `lib/payments/billing/invoice-rollup.ts`, `lib/payments/billing/invoice-numbering.ts`, `lib/payments/billing/org-invoice-journal.ts`       |
| What is owed, unused credit    | `lib/payments/billing/invoice-balance.ts`, `lib/payments/billing/invoice-credit.ts`                                                        |
| Payment, receipts, void, issue | `lib/payments/billing/org-invoice-settlement.ts`, `lib/payments/billing/org-invoice-void.ts`, `lib/payments/billing/create-org-invoice.ts` |
| Parties and address            | `lib/payments/billing/invoice-parties.ts`                                                                                                  |
| Purchase orders                | `lib/payments/billing/purchase-order-draw.ts`                                                                                              |
| Jobs                           | `jobs/billing/settle-invoice-accruals.ts`, `jobs/billing/generate-subscription-invoices.ts`, `jobs/billing/dunning.ts`                     |
| Licence fee invoices           | `lib/payments/billing/licence-invoice.ts`, `lib/payments/billing/used-licence.ts`                                                          |
| Order recovery                 | `lib/payments/billing/reconcile-invoice-payments.ts`                                                                                       |
| Credit notes                   | `lib/payments/operations/refund.ts`, `lib/payments/billing/credit-note-numbering.ts`                                                       |

For overage see [rate cards and overage](03-rate-cards-and-overage.md), for numbers [worked examples](05-worked-examples.md), and for trouble the [runbook](../70-operations/05-money-runbooks.md#7-an-invoice-is-overdue-escalating-wrongly-or-not-generated).

## Deprecated & Superseded Approaches

- Invoice workflows on GitHub Actions (`dunning.yml`, `irp-uploader.yml`). Every invoice job runs on the ticker.
- An `items` JSON blob. Lines are `InvoiceLineItem` rows.
- `MAX(seq) + 1` numbering, which races.
- A status per reminder, and dunning described as two stages only.
- `emailInvoiceOverdue` and `sendOrgInvoiceOverdueEmail`, which sent after commit and swallowed errors. Any overdue notice sent outside the claim transaction is a leftover.
