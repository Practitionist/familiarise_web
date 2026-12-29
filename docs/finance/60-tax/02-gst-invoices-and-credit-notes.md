---
title: GST, tax invoices and credit notes
type: reference
audience: engineers changing checkout tax, invoices, credit notes or the GST register, and finance staff reading them
status: live
last-reviewed: 2026-12-29
---

# GST, tax invoices and credit notes

The platform bills as principal supplier, so every payment is its own outward supply: every taxable payment needs a tax invoice (CGST Rule 46), every refund a credit note (section 34), and each month's documents reach the GST return as one register. This page covers the rate, the place of supply, the documents, their numbers, the register and e-invoicing. It states only what `lib/compliance/` and `lib/payments/tax/` implement. None of it applies while `PLATFORM_GSTIN` is unset ([the two regimes](05-gst-registration-and-tax-regime.md)).

### Why the platform bills as principal supplier

**Decided** by the owner, with the accountant's sign-off still to come. **Enforced by** `determineTax()` (`lib/payments/tax/tax-engine.ts`), which charges on the whole discounted price, and the booking journal, which credits `GST_PAYABLE` with that amount.

The platform sells the session to the buyer and remits tax on the full price; the expert supplies the work to the platform, and an expert with a GSTIN invoices the platform, which belongs in the expert terms. Income tax is withheld the other way round, as an e-commerce operator (section 194-O). That pairing is defensible but unusual, and consulting is not a section 9(5) notified service, so the statute does not force either reading. It is a business-model choice.

| Considered                                                                                           | Why not                                                                                                                    |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Facilitator: GST on the fee only, 0.5 % TCS under section 52 on registered experts, a monthly GSTR-8 | Checkout and the journal already charge and credit GST on the full price; changing would rewrite pricing, invoices, ledger |
| Build GSTR-1 and GSTR-3B JSON in the app                                                             | The accountant files from a register export, which is enough                                                               |

**Example.** Charlotte Brown pays ₹1,180.00 for Hannah Anderson's ₹1,000.00 session. The invoice is for the whole ₹1,180.00, and the platform's GST turnover counts ₹1,000.00, not its ₹200.00 fee.

**Look again when** the accountant rejects the pairing. Registration would then be compulsory from the first rupee, TCS would be rebuilt at the current rate, and the change is a pricing, invoice and ledger redesign.

## The rate and the checkout charge

GST is 18 % on every domestic taxable supply (`TAX_CONSTANTS.GST_RATE`). The default SAC code, the service classification printed on a document, is 999293 (commercial training and coaching). A personal invoice carries 999293, except a digital product sale, which carries its category's code (`DIGITAL_PRODUCT_SAC_CODES`, 998431 or 998439, pending accountant sign-off). An organisation invoice carries the organisation's `hsnDefault` or 999293. The checkout tax result names 999294 for webinars and classes, but no document carries it.

`deriveCheckoutAmount` charges in a fixed order: list price, then discount, then GST on the discounted base through `determineTax`, then referral credits against the tax-inclusive total ([the price stages](../10-money-in/01-checkout-and-pricing.md)). GST rounds to the nearest paisa, because it is a levy and rounding down would under-collect. A ₹1,000.00 session with no discount costs ₹1,180.00 (118,000 paise), of which ₹180.00 is GST.

## Place of supply

The place of supply decides which tax heads a document carries. `deriveGstBreakdown` (`lib/compliance/gst.ts`) does it for an organisation invoice and `deriveConsumerInvoiceTax` (`lib/payments/billing/consumer-invoice.ts`) for a person. Look for what happens to a missing state: the two differ on purpose.

```mermaid
flowchart TB
  accTitle: Tax heads by buyer
  accDescr: A person is placed in their declared or remembered state, or else the supplier's. An organisation is domestic only when its data residency is India, and an export is zero-rated only under a valid Letter of Undertaking.
  A{"Who is billed?"}
  A -->|"person"| P{"State declared<br/>or on profile?"}
  P -->|"none, or same<br/>as supplier's"| C["CGST 9 % and<br/>SGST 9 %"]
  P -->|"another state"| I["IGST 18 %"]
  A -->|"organisation"| R{"Data residency<br/>India?"}
  R -->|"yes, same state"| C
  R -->|"yes, other or<br/>unknown state"| I
  R -->|"no"| L{"Valid LUT?"}
  L -->|"yes"| Z["Zero-rated export"]
  L -->|"no"| I
```

| Buyer                  | Buyer state    | Result                                                    | Recorded reason                                      |
| ---------------------- | -------------- | --------------------------------------------------------- | ---------------------------------------------------- |
| Organisation, in India | Same as ours   | CGST and SGST; CGST rounds down, SGST takes the odd paisa | `INTRA_STATE_CGST_SGST`                              |
| Organisation, in India | Different      | IGST                                                      | `INTER_STATE_IGST`                                   |
| Organisation, in India | Unknown        | IGST, flagged so the missing state is visible             | `IGST_STATE_UNKNOWN`                                 |
| Organisation, abroad   | n/a            | Zero-rated under a valid LUT, else IGST 18 %              | `ZERO_RATED_EXPORT`, `EXPORT_NO_LUT_IGST`            |
| Person                 | Same as ours   | CGST and SGST                                             | source `DECLARED_AT_CHECKOUT` or `PROFILE_ON_RECORD` |
| Person                 | Different      | IGST                                                      | as above                                             |
| Person                 | None on record | Placed in our state: CGST and SGST (IGST Act s.12(2)(b))  | `SUPPLIER_DEFAULT_12_2_B`                            |

An organisation is billed as domestic only when its data residency region is India (`orgBuyerCountry`). The first two digits of a GSTIN, the buyer's or the platform's, win over a stored state. A registered buyer is expected to have a state, so a missing one is a defect worth surfacing; for a consumer it is the legal norm. Checkout still asks: `handleCheckout` refuses a buyer-paid order that bills something without a valid state (CBIC Circular 242/36/2024-GST and the CGST Rule 46(f) proviso require the recipient's state on every invoice for an online service), and the pay links use the profile's state or ask for it. The default covers only older payments.

The supplier's state is the first two digits of the platform GSTIN, and the registered office's (06, Haryana, `lib/company.ts`) while no GSTIN is set. When the two contradict each other, every GST document refuses: no personal mint, a 503 on each PDF, a failed register, healer and e-invoice run, and no organisation invoice (`supplierStateCode()` throws). The heads and the printed address would otherwise disagree on a document that cannot be corrected in place. No environment variable overrides the state. The supplier on every document is the entity in `lib/company.ts`, Practitionist (OPC) Private Limited in Gurgaon, paired with `PLATFORM_GSTIN` by `getPlatformSupplier()` (`lib/pdf/supplier.ts`); the public pages read the same constants.

### Why every buyer is taxed as a buyer in India

**Decided** 11 December 2026 by the owner. **Enforced by** `CONSUMER_TAX_COUNTRY` (`lib/payments/tax/tax-engine.ts`), which checkout, the approval pay link, digital products and a member's overage all use; the payment stores `buyerCountry` `IN`.

The platform launches in India and settles in rupees, so at launch no sale is an export. No profile country, geo-IP header or browser language is read, no LUT is needed, and the evidence an export would need (billing address, remittance country, foreign-exchange proof) is not collected. An organisation's invoice still follows its own country, so a foreign organisation can be zero-rated under a valid LUT once organisations can buy, which waits for GST registration ([individuals first](../../decisions/2026-12-11-individuals-first-organisations-after-gst.md)).

**Example.** Charlotte Brown, a learner in Karnataka, books Grace Anderson's ₹2,000.00 (200,000 paise) consultation on a registered platform. GST is ₹360.00, so she pays ₹2,360.00 (236,000 paise), all IGST because the platform's state is Haryana. A learner whose profile names another country pays the same.

**Look again when** the platform sells abroad. That needs its own decision: a country signal that is evidence rather than inference, the LUT, the export documents and the payout side.

## Zero-rating and the Letter of Undertaking

An organisation outside India is zero-rated only under an LUT valid today (CGST Rule 96A). `hasValidPlatformLut` (`lib/compliance/lut.ts`) reads `PLATFORM_LUT_NUMBER` and `PLATFORM_LUT_VALID_TILL`, and the date counts to the end of that day in India. The code does not cap it at the financial-year end, so set it no later than 31 March of the year the LUT was filed for. It fails closed: without a current LUT the supply is 18 % IGST.

`determineTax` judges the LUT when an organisation's overage surcharge is priced, and `deriveGstBreakdown` judges it again at invoicing but keeps the tax already charged. A surcharge priced with tax keeps it (`EXPORT_IGST_CHARGED` if a LUT started since). One priced at zero whose LUT has lapsed stays at zero with `EXPORT_LUT_LAPSED`. A zero-rated invoice quotes the LUT number.

## Personal tax invoices

`ConsumerInvoice` is the Rule 46 invoice for one successful personal payment, one per payment. `mintConsumerInvoice` runs after confirmation, from `handlePaymentSuccess`, the digital-product and member-overage success handlers, and the branch of `handleCheckout` that confirms a mock, zero-amount or sponsored order that will never see a webhook. All use `mintConsumerInvoiceBestEffort`, which reports a failure at warning level and never throws: a confirmed booking must not roll back because a document failed.

The mint returns without a document when:

- the payment is not `SUCCEEDED`, or is soft-deleted;
- it is organisation-funded (`billableToOrgInvoiceId`, or a `WALLET`, `LICENSE`, `INVOICE_ACCRUAL` or `OVERAGE_INVOICE_ACCRUAL` leg), which is invoiced on the organisation series;
- it is not stamped `gstRegime = REGISTERED`, including a payment with no stamp ([why](05-gst-registration-and-tax-regime.md#invoices-never-become-retroactive));
- the platform GSTIN is unset or malformed. The booking still stands, because a made-up GSTIN is worse than no invoice; the gap is logged once per process and downloads answer 503;
- a `PENDING` or `SUCCEEDED` refund already exists. Its credit note can only be minted against an invoice, so ops raise that pair by hand. The check runs inside the mint's transaction before a number is taken;
- the supplier state is ambiguous, or the total is zero or less.

The total is what the buyer paid plus any referral credit applied, on the reading that a platform-funded credit is a discount, not a smaller supply (open with the accountant, [TP-1](06-open-gst-questions-for-the-accountant.md)). The tax heads are split from the tax actually charged, never recomputed from the rate, so the document matches the `GST_PAYABLE` credit to the paisa. A probe on `paymentId` runs before any number is allocated, so a redelivered webhook burns none. Rule 46 asks a B2C invoice of ₹50,000 or more to carry the recipient's name, address and state; the invoice is still issued without them and marked `needsBuyerAddress` so the register flags it.

## Healing a missed invoice

A mint that failed or never ran is picked up later. Look for who takes a number and when.

```mermaid
sequenceDiagram
  accTitle: Minting, healing and registering an invoice
  accDescr: The capture mints after commit. If that is lost, the healer mints it later in its own transaction, and the monthly register export heals the month and uploads the file.
  participant C as Capture path
  participant D as Postgres
  participant H as heal-consumer-invoices
  participant R as Register export
  C->>D: confirm the booking
  C-xD: mint invoice (lost)
  H->>D: every 6 h, SUCCEEDED with no invoice
  H->>D: mint in its own transaction
  R->>D: 2nd of the month, mint what is left
  R->>D: read documents issued in the month
  R->>D: upload CSV, then stamp reported
```

`heal-consumer-invoices` (`healConsumerInvoices`) runs at 01:50, 07:50, 13:50 and 19:50 UTC, up to 25 payments a run. It takes `SUCCEEDED`, non-deleted payments of the last 90 days with no invoice, not organisation-funded, with something to invoice, no pending or succeeded refund, and unchanged for 15 minutes (time for the capture's own mint). It starts at a random payment id and wraps, so payments it keeps declining cannot starve the rest. If the capture mints the same payment at once, the loser hits the unique `paymentId` and its counter increment rolls back, so no number is lost. An invoice is dated the day it is minted, and the register reads by that date, so a January payment healed on 2 February is in February's register, with its supply date still in January. It is a financial job with a fail-closed lock. While the GSTIN is unset it reads nothing and records a skip; a malformed or wrong-state GSTIN fails the run once, not once per payment; failures go to Sentry as one event per run.

Every GST job (healer, register, e-invoice, accrual settlement) records an unset GSTIN as `skipped: "PLATFORM_GSTIN not configured"` with HTTP 200 and no Sentry event. While the GSTIN is unset the daily ops digest lists these as a note and `/api/health/jobs` does not page; once it is set, a config skip pages. `generate-subscription-invoices` logs the skip but records a completed run. A payment older than 90 days is minted by hand.

**Example.** Priya Anderson pays ₹1,180.00 on Monday 11 January 2027 at 15:00 IST and the server crashes after the commit. The 13:50 UTC run (19:20 IST) mints her invoice with supply date 11 January. Had she paid while the platform was unregistered, she would have paid ₹1,000.00 and no run would ever invoice it.

## Numbering

| Document                 | Format                    | Example            | Ceiling                             |
| ------------------------ | ------------------------- | ------------------ | ----------------------------------- |
| Consumer invoice         | `<PREFIX>-<FY>-<SEQ5>`    | `FAM-2026-00001`   | 99,999 a financial year             |
| Consumer credit note     | `<PREFIX>-CN-<FY>-<SEQ4>` | `FAM-CN-2026-0001` | 9,999 a financial year              |
| Organisation invoice     | `<PREFIX>-<FY>-<SEQ4>`    | `WIPRO-2026-0001`  | per organisation and financial year |
| Organisation credit note | `<PREFIX>-CN-<FY>-<SEQ4>` | `WIP-CN-2026-0001` | per organisation and financial year |

The consumer series is platform-wide, with prefix `PLATFORM_INVOICE_PREFIX` (`FAM`, `lib/company.ts`, not an environment variable). Organisation series take the organisation's `invoiceNumberPrefix` or slug. `fitPrefixToRule46` (`lib/payments/billing/invoice-numbering.ts`) cuts the prefix so no number passes the sixteen characters Rules 46(b) and 53 allow; `-CN-` costs three more, so `wipro` fits an invoice and becomes `WIP` on a credit note. The financial year is the year it starts, in India time, so 31 March 2027 at 23:00 IST is FY 2026.

### Why a number comes from a per-year counter

**Decided** for the organisation series and reused for the platform series. **Enforced by** an upsert that returns the pre-increment value on `PlatformInvoiceCounter`, `PlatformCreditNoteCounter`, `OrgInvoiceCounter` or `OrgCreditNoteCounter`, inside the transaction that writes the document, with a unique number column behind it.

The rule asks for numbers that are consecutive and unique within a financial year; gapless is stricter, and it is what the counter gives when the allocating transaction commits. A cancelled document keeps its number.

| Considered                        | Why not                                                                                 |
| --------------------------------- | --------------------------------------------------------------------------------------- |
| One counter for all organisations | One organisation's number would leak another's volume, and the yearly reset gets harder |
| `MAX(number) + 1` at insert       | Two month-end runs read the same maximum, one fails on the unique index, and they retry |
| Allocate when the PDF is rendered | The number is needed when the row commits, since the e-invoice registration hashes it   |

**Example.** Wipro's first invoice of FY 2026 is `WIPRO-2026-0001` and its first credit note `WIP-CN-2026-0001`.

**Look again when** the platform issues from a second legal entity, which needs its own series, or a series nears its ceiling.

## Credit notes

A refund never deletes or rewrites an invoice: a credit note beside it reverses part or all of it. A personal note is sized on the cash refunded, and a restored referral credit gets no document. The exception is an order paid entirely with credits, whose refund takes a note sized on the credits (both open with the accountant).

**Personal.** `mintConsumerCreditNote` runs from the refund cascade (`applyRefundCascade`), the credit-only refund path in `booking-refund.ts` and the lost-chargeback settlement in `app/api/webhooks/utils.ts`. It is idempotent on `refundId` or `disputeId`. `deriveConsumerCreditNoteAmounts` sizes it:

- The reversal is proportional over the tax-inclusive total and keeps the invoice's heads; a note may not move a supply from one head to another.
- The cap is cumulative. A partial refund and a later lost chargeback are two keys against one invoice, so earlier notes are summed under a row lock and only the remainder is credited. A fully credited invoice refuses, records a `SystemEvent` and returns nothing.
- Each head is a running total: the note carries `round(invoice head × returned so far ÷ invoice total)` less what earlier notes carried, and its taxable value is the rest. A note may differ from plain pro-rata by a paisa. No head passes the invoice's, and a full return sums to it exactly: ₹11.80 with ₹1.80 IGST returned as ₹3.93, ₹3.93, ₹3.93 and ₹0.01 carries ₹0.60, ₹0.60, ₹0.60 and ₹0.00.
- A note's tax never exceeds its total (`consumer_credit_note_amounts_nonnegative`), so tax that does not fit falls due on the next note. A shortfall left by notes issued before this rule is caught up only as far as later totals allow: with ₹1.77 of ₹1.80 credited and one paisa left to return, the last note carries ₹0.01 and the invoice ends ₹0.02 short.
- A head that earlier notes credited past the invoice's gets nothing more, never a negative, and the invoice gets one `SystemEvent` (`credit-note-head-over:<invoice id>`) for reconciliation, raised once, also when a later refund finds the invoice already credited in full. A head that is ahead of what is due but within the invoice's gets nothing until the due amount catches up, with no finding.
- A commercial note (below) carries no tax. Its grossed-up value counts as returned and the tax it could not carry counts as credited, so no later note picks it up.

For example, half of Priya's ₹1,180.00 is refunded: the note is ₹590.00 (59,000 paise), with ₹90.00 of tax and ₹500.00 taxable.

**Organisation.** `mintRefundCreditNote` credits only the invoiced part (the `INVOICE_ACCRUAL` and `OVERAGE_INVOICE_ACCRUAL` legs) and only against an issued invoice; a `DRAFT` accrual is netted on its leg instead. The tax is the booking's own line's (`InvoiceLineItem.taxPaise`), because one export invoice can hold zero-rated and taxed bookings. It is capped by what earlier notes left of that booking and of the invoice (`bookingCreditRoom`, under a row lock), and restores any purchase-order draw. An earlier note counts its total plus the tax it left unreversed (`unreversedTaxPaise`), so commercial notes cannot eat another booking's room. `mintInvoiceRefundCreditNote` covers a gateway refund of an invoice payment, a void, an organisation's refunded extra charge and a member's overage base (always commercial). Each is idempotent on its trigger. The note does not change the invoice status; the gateway refund of an invoice payment moves it to `REFUNDED` once the notes cover its total.

**A note on an organisation invoice that is already paid** leaves credit, which [the organisation's next invoice uses by itself](../50-b2b/04-invoices-purchase-orders-and-dunning.md#credit-left-on-a-paid-invoice). That is a way of paying, not a second document: the next invoice keeps its total and its GST, and the tax was already reversed by the note. Example: a ₹11,800.00 note, ₹1,800.00 of it GST, leaves ₹38,200.00 to pay of a ₹50,000.00 invoice, and that invoice still reports its own GST in full.

**The section 34(2) cutoff.** A note can reduce output tax only until the earlier of 30 November after the financial year of the supply and the filing of the annual return. The code checks only 30 November (`gstCreditNoteCutoff`, end of day in India), because it does not track the return. After it, a refund gets a commercial note: base only, no tax, reason prefixed "Commercial credit note (past the CGST s.34(2) time limit)", and the refund journal reverses no `GST_PAYABLE`, so the platform bears the tax. A supply on 17 October 2026 has a cutoff of 30 November 2027, 23:59 IST; a ₹590.00 refund after it issues a note for ₹500.00.

The cascade pins one clock (`cascadeNow`) across the note and the ledger's GST reversal, so midnight on 30 November cannot split them. The cutoff runs from the linked organisation invoice's issue date, else the payment's creation, for a booking refund; from the invoice's issue date for an organisation note; and from `billingCycleStart` (else issue date) for a cycle invoice.

## The outward-supplies register

`gst-outward-register-export` runs in hourly slices from 04:45 to 22:45 UTC on the 2nd of each month (10:15 IST on the 2nd to 04:15 IST on the 3rd), for the previous India month, ahead of the 11th GSTR-1 deadline. Every slice repeats the whole export:

1. **Heals** up to 25 payments of the period with no invoice, oldest first, and warns if any were minted.
2. **Reads** every personal invoice, issued organisation invoice (not `DRAFT`, `VOID` or `CANCELLED`) and credit note, leaving out commercial notes (they reverse no tax; their count is warned).
3. **Uploads** the CSV to the private `org-invoices` bucket at `compliance/gst/<first day>_<last day>.csv`, overwriting.
4. **Stamps** `gstr1ExportedAt` on exactly the uploaded documents, only after the upload and only where null. A document issued after the read waits for a later file.

The header is fixed for the accountant's import template: `doc_type,doc_number,doc_date,buyer_type,buyer_gstin,place_of_supply,taxable_paise,cgst_paise,sgst_paise,igst_paise,total_paise,sac_code,original_invoice_number,payment_id,supply_date`. No PAN, bank detail or address. It warns on a document with no place of supply, heads that do not reconcile, and a B2C document of ₹50,000 or more without the recipient's address and state.

The lock is fail-closed and the job is financial (`FINANCIAL_JOB_NAMES`), because two runs could both take a number for one payment. A missing register is recoverable; a gap is not. Without the supplier identity the file would understate B2C supplies, so the run decides first (`platformSupplierForJob()`): unset skips, malformed throws.

An administrator downloads a month from `GET /api/admin/compliance/gst-register?period=2026-10` (`compliance.manage` and `lists.export`), a ten-minute signed URL, or 404 if the job has not produced it. To rebuild a month, call `/api/cleanup/gst-outward-register-export?period=YYYY-MM` with the cron secret; a malformed value answers 400 `INVALID_PERIOD`.

## Document dates are India dates

Every date a document carries is the India calendar date of its stored instant, printed by `formatInvoiceDate` (`lib/time/invoice-date.ts`) as "20 Oct 2026". That covers the issue, supply and due dates, the billing period, a credit note's date and its original invoice's date, and the IRN acknowledgement date, on the four PDFs, the organisation Billing and Licence tabs, the CSV export (`issue_date_ist`, `due_date_ist`), the invoice emails and the bell. A heading reads "(IST)" so no reader takes it for their own zone. A payment, wallet entry or usage posting is a moment and stays in the viewer's zone (the CSV's `paid_at` stays UTC), except that an organisation invoice PDF prints its Paid line in IST, because one document has one zone.

The e-invoice follows: `formatDocDate` (`lib/compliance/irp-payload.ts`) files the India date as DD/MM/YYYY, and `generateIrn` reads ClearTax's `AckDt`, an India wall time, as Asia/Kolkata, so the stored instant is right on any host.

### Why a document date is the India date

**Decided** 20 November 2026 by the owner. **Enforced by** `formatInvoiceDate`, the one formatter every surface uses; numbering, due-date arithmetic and the cutoff are already reckoned in India time.

An Indian GST document is dated in the supplier's calendar. Rendering in each surface's own zone made one invoice print two different days.

| Considered               | Why not                                                     |
| ------------------------ | ----------------------------------------------------------- |
| The viewer's zone        | A document must read the same to everyone                   |
| UTC, or the server's own | An invoice issued before 05:30 IST printed the previous day |

**Example.** An invoice issued at 23:33 UTC on 19 October 2026 (05:03 IST on 20 October), due 30 days later, reads "Issued 20 Oct 2026" and "Due 19 Nov 2026" for every reader, including one in Los Angeles where it is still the 19th.

## Downloading a document

| Route                                                          | Returns                                              |
| -------------------------------------------------------------- | ---------------------------------------------------- |
| `GET /api/payments/[paymentId]/invoice/pdf`                    | A 302 to a signed URL for the tax invoice            |
| `GET /api/payments/[paymentId]/credit-note/[creditNoteId]/pdf` | The same for a credit note of that payment's invoice |

Both serve the buyer or an admin or staff member, apply `moneyOpsLimiter`, answer 503 `SUPPLIER_GSTIN_UNCONFIGURED` without a GSTIN and 404 `INVOICE_NOT_ISSUED` without a document. The PDF renders from the snapshot on the row, not live records, and is cached in the private bucket for 24 hours.

## E-invoicing for organisation invoices

A B2B invoice with a buyer GSTIN gets an Invoice Reference Number (IRN) from the IRP (the government portal, reached through ClearTax). `irp-uploader` runs hourly at :25 from 03:25 to 19:25 UTC, ten invoices a slice, over `PENDING` invoices issued in the last 30 days, each attempted at most once a day. It needs `PLATFORM_GSTIN`, `CLEARTAX_API_KEY` and `CLEARTAX_GSP_TOKEN`, else it touches nothing and records a skip; `CLEARTAX_ENV` defaults to `sandbox`. A payload that cannot be mapped fails for good, and a provider failure is retried up to 12 times. Personal invoices are outside e-invoicing. An IRN can be cancelled only within 24 hours, so the lock is fail-closed and the job is financial.

IRN is mandatory from ₹5 crore aggregate turnover (since 1 August 2023), and a 30-day reporting window binds from ₹10 crore (check with the accountant). Credit notes then need an IRN too; the uploader sends invoices only.

## Rules and their enforcers

| Rule                                                    | Enforcer                                | Test                                                                   | Repair                                                |
| ------------------------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------- |
| An export is zero-rated only under a valid LUT          | `hasValidPlatformLut`                   | `__tests__/compliance/lut-gate.test.ts`                                | Configure a current LUT                               |
| No invoice carries a made-up GSTIN                      | `getPlatformSupplier`                   | `__tests__/pdf/platform-supplier.test.ts`                              | Set the GSTIN; the healer catches up                  |
| An unset GSTIN skips the GST jobs; a bad one fails them | `platformSupplierForJob`                | `__tests__/compliance/gst-register-requires-platform-supplier.test.ts` | Set or fix `PLATFORM_GSTIN`                           |
| A number never exceeds sixteen characters               | `fitPrefixToRule46`                     | `__tests__/enterprise/gst-doc-number-length.test.ts`                   | Shorten the prefix                                    |
| A redelivery burns no number                            | The `paymentId` probe before allocation | `__tests__/payments/currency-and-tax-gates.test.ts`                    | None needed                                           |
| A missed invoice is healed                              | `healConsumerInvoices`                  | `__tests__/payments/consumer-invoice-healer.test.ts`                   | Set the GSTIN, or mint one older than 90 days by hand |
| Credit notes never exceed their invoice                 | Cumulative cap under a row lock         | `__tests__/payments/currency-and-tax-gates.test.ts`                    | Review the `SystemEvent`                              |
| Past the cutoff a note carries no tax                   | `isPastGstCreditNoteCutoff`             | `__tests__/compliance/gst-credit-note-cutoff.test.ts`                  | None needed                                           |
| A row is stamped only after the upload                  | Upload-then-stamp order in the export   | `__tests__/compliance/gst-register-upload-then-stamp.test.ts`          | Re-run; the file is overwritten                       |
| A document's date is its India date on every surface    | `formatInvoiceDate`                     | `__tests__/enterprise/invoice-dates-india-time.test.tsx`               | None needed; a cached PDF re-renders after 24 hours   |

## Where in code

- `lib/compliance/`: `gst.ts`, `lut.ts`, `gst-credit-note-cutoff.ts`, `gst-outward-register.ts`, `irp.ts`, `irp-payload.ts`.
- `lib/payments/tax/tax-engine.ts`, `lib/payments/operations/refund.ts` (`applyRefundCascade`, `mintRefundCreditNote`, `mintInvoiceRefundCreditNote`).
- `lib/payments/billing/`: `consumer-invoice.ts`, `consumer-invoice-healer.ts`, `invoice-numbering.ts`, `credit-note-numbering.ts`, `create-org-invoice.ts`.
- `jobs/compliance/gst-outward-register-export.ts`, `jobs/compliance/irp-uploader.ts`.

## Deprecated & Superseded Approaches

- **GST TCS machinery** (`GstTcsBatch`, a GSTR-8 builder). Deleted.
- **Zero-rating a consumer** on an inferred country or browser language (it zero-rated every `en-US` browser). Every consumer is a buyer in India now.
- **Credit-note tax prorated per note and rounded down.** Staged returns ended short; each head is a running total now.
- **Separate clock reads** for the note and the ledger, and **database writes through the global client** inside the mint's error handlers. Both take the caller's clock and transaction.
- **Document dates in UTC or the server's zone**, an IRP date filed in UTC and an acknowledgement parsed in the host's zone.
- **`Payment.isInternational`.** No longer written or read.
- **Environment overrides** `GST_REGISTER_PERIOD_START`, `GST_REGISTER_PERIOD_END`, `PLATFORM_INVOICE_PREFIX`, `CLEARTAX_GSTIN`, and the `ENABLE_IRP_UPLOADER` flag. None exists.
