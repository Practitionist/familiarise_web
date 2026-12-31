---
title: Open GST questions for the accountant
type: explanation
audience: engineers changing credit notes, referral credits or organisation overage, and finance staff
status: live
last-reviewed: 2026-12-24
---

# Open GST questions for the accountant

These GST questions are open with the chartered accountant. For each, this page says what the code does today, so nobody has to rediscover it, and it takes no position. The full brief with examples and sources is kept in Notion (Familiarise / Tax & CA Working Notes / Tax, Legal & Regulatory Register). The three numbered TP questions arise only once the platform is registered. Referral credits work in either regime (`deriveCheckoutAmount` applies them and `reverseCreditsForPayment` restores them); only the tax and documents below wait for registration.

## The questions about the model

Each is one line, because the code already follows one answer.

- **Principal supplier and operator.** Does GST as principal supplier together with section 194-O as an e-commerce operator hold for a marketplace where the platform sets the commission but the expert sets the price and delivers the service? See [why the platform bills as principal supplier](02-gst-invoices-and-credit-notes.md#why-the-platform-bills-as-principal-supplier).
- **SAC classification.** The default is 999293 (commercial training and coaching). For advisory consultations, 998311 or 998399 may be correct; the rate is unaffected, but input-tax-credit trails are not. The digital-product codes (998431, 998439) await the same sign-off.
- **Section 52 TCS.** Confirm that no TCS registration is needed while the platform is supplier of record.

## TP-1: referral credits on the invoice and on a refund

**The question.** A learner can pay part of an order with credits the platform funds. Is the credit part of the value on which GST is charged, or a discount recorded on the invoice that reduces the taxable value (section 15(3)(a))? The answer decides what the invoice shows and what a credit note must cover.

**Today.**

- `deriveCheckoutAmount` applies credits after GST, against the tax-inclusive total, so GST is charged on the pre-credit value.
- `mintConsumerInvoice` bills the cash paid plus the credits applied: in [the money system explainer](../../start-here/02-money-system-hld.md), an invoice of ₹2,124.00 against a card payment of ₹2,007.55. The PDF names both under the total ("Paid with referral credits", "Paid by you").
- `applyRefundCascade` asks `mintConsumerCreditNote` for a note sized on the cash refunded, spread over the invoice's total. So a full cash refund of an order partly paid with credits credits less than the invoice total.
- `reverseCreditsForPayment` restores credits and issues no tax document. A partial refund restores the same share of the credits as of the cash; a lapsed credit is restored only when the expert or the platform caused the refund.
- Only an order paid entirely with credits gets a note sized on the credits (`reverseFreeCreditSettlement` in `booking-refund.ts`).
- The registration turnover alarm adds still-spent credits to the cash charged.

## TP-2: GST when a member pays the over-cap part of a sponsored session

**The question.** When a programme makes the member pay what lies beyond its cap (`CHARGE_MEMBER`), one session has two payers. Who is the recipient of the over-cap part, and how is the GST split between the organisation's invoice and the member's document?

**Today.**

- `carveParentBaseForMemberOverage` takes the over-cap base off the parent booking's `INVOICE_ACCRUAL` leg and its `Payment.amountPaise`, and leaves `Payment.taxAmountPaise` whole.
- `accruedTaxPaise` (`invoice-rollup.ts`) keeps the booking's whole tax on the organisation's rollup line, because the carve lowers the leg rather than adding a reversal; only refund reversals scale it.
- The member's side payment carries GST on the surcharge only (`surchargeTaxPaise`), and gets its own consumer invoice.
- A worked overage is in [worked examples](../50-b2b/05-worked-examples.md) and the rules in [rate cards and overage](../50-b2b/03-rate-cards-and-overage.md).

## TP-3: goodwill refunds the platform pays for itself

**The question.** Support sometimes gives money back as goodwill: the sessions were delivered, the expert keeps the full share, and the platform bears the cost. Is that a reduction of the price for which a section 34 credit note may lower output tax, or a payment outside the supply that leaves the invoice as it is?

The answer must cover:

1. Whether a section 34 note may be issued when nothing was deficient, and what its reason says.
2. If not, whether a commercial note without tax, or no document, is right.
3. Whether it changes when goodwill later stands in for a refund that was owed, which document covers that part, and on what date.
4. Whether the cost is a business expense, and whether tax must be deducted on it.
5. For an organisation-paid booking, whether the organisation must reverse input tax credit.

**Example.** A learner pays ₹7,080.00 for a plan (₹6,000.00 and ₹1,080.00 GST), all sessions are held, and support gives back ₹590.00.

- With a section 34 note, as the code does today, the note is ₹500.00 plus ₹90.00 GST, output tax falls by ₹90.00 and the platform's cost is ₹500.00.
- Without one, output tax stays ₹1,080.00 and the cost is ₹590.00.

**Today.** `applyRefundCascade` mints the same credit note as for any refund of that amount, and the goodwill journal debits `GST_PAYABLE` with the note's tax and `PLATFORM_GOODWILL` with the rest. The expert's TDS is not reduced, because their share is not ([goodwill is the platform's own cost](../30-refunds-disputes/04-released-seats-and-owed-refunds.md#goodwill-is-the-platforms-own-cost)).

## What happens next

No code changes for any of these until the accountant answers. When an answer arrives, the owner records it, and the code, these pages and the finance skill change in the same pull request. Do not "fix" the behaviour above on the strength of a reading of the statute. A reply to the accountant is drafted for the owner and never sent by an agent.

## Where in code

- `lib/payments/billing/consumer-invoice.ts`: `mintConsumerInvoice`, `mintConsumerCreditNote`, `deriveConsumerCreditNoteAmounts`.
- `lib/payments/operations/refund.ts` (`applyRefundCascade`), `booking-refund.ts` (`reverseFreeCreditSettlement`), `goodwill-cost.ts`.
- `lib/referrals/service.ts`: `reverseCreditsForPayment`.
- `lib/payments/billing/overage-settlement.ts`, `invoice-rollup.ts`, `overage.ts`.

## Deprecated & Superseded Approaches

- **Keeping the accountant's questions inside one decision record.** The questions about the model sat with the principal-supplier decision and TP-1 to TP-3 were found later in the code. All are here now.
