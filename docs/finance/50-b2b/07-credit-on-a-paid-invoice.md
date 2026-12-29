---
title: Credit on a paid invoice
type: reference
band: 50-b2b
audience: sde3
status: live
last-reviewed: 2026-12-29
---

# Credit on a paid invoice

What happens to the money when a booking is refunded after its invoice was paid? The [credit note](../60-tax/02-gst-invoices-and-credit-notes.md#credit-notes) leaves the organisation in credit, and its next [invoice](04-invoices-purchase-orders-and-dunning.md) uses that credit by itself.

**Decided** 29 December 2026 by the owner. **Enforced by** `completeInvoiceIssue` (`lib/payments/billing/invoice-credit.ts`), the last step of every issue: the rollup, the licence invoice, a manual invoice and a held draft.

A credit note on an invoice that is already paid leaves the organisation in credit. Its next invoice uses that credit by itself, in the transaction that issues it, the oldest credit first. A draft takes none until it is issued. The total and its GST never change; only what is left to pay falls.

| Credit     | The next invoice | Left to pay                   | Credit left for the one after |
| ---------- | ---------------- | ----------------------------- | ----------------------------- |
| ₹11,800.00 | ₹50,000.00       | ₹38,200.00                    | none                          |
| ₹11,800.00 | ₹5,000.00        | nothing: it is `PAID` at once | ₹6,800.00                     |

- **What credit is.** An invoice's credit notes, what is left of its receipts and the credit it took, less its total and less its credit already used, when that is above zero. Money the gateway sent back (`returnedPaise`) is not credit.
- **One place says what is owed.** `lib/payments/billing/invoice-balance.ts` answers what an invoice still owes and what credit it has left. The Pay button, captures, bank transfers, dunning, the credit limit, the report and both sides' pages read it.
- **An invoice credit pays in full** is settled by `settleOrgInvoicePaid` in the same transaction: its extra charges become `CHARGED`, held earnings are released, and no order, reminder or dunning follows.
- **Which credit paid which invoice** is an `InvoiceCreditUse` row for each use. Two invoices issued at the same moment lock the invoice the credit came from, so they never use the same credit.
- **No journal is posted.** `ORG_RECEIVABLE` is one account for the organisation, and the credit note already lowered it.

The organisation's invoice page, the PDF and the emails say "Credit from earlier invoices", the amount and the invoice it came from. Billing and our own page of the organisation say how much is left for the next invoice.

## When one of the two invoices changes

| What happens                                                | Result                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The bank takes back the payment of the invoice that lent it | It is due again, and what it owes counts the credit already used. Credit nothing has used yet covers the loss first; when that is enough, nothing is due                                                                                                                                                 |
| The invoice that lent it is voided                          | Refused: `INVOICE_PAID_USE_REFUND` while it is paid, and `INVOICE_CREDIT_USED_ELSEWHERE` when it is due again and a later invoice used the credit                                                                                                                                                        |
| The invoice that took it is voided                          | Only while something is left to pay on it; one that credit paid in full is `PAID` and is refused. The credit is free again (`releasedAt`), and the next invoice takes it. If the invoice that lent it is due again, the credit goes back to that one first, and it is `PAID` when nothing is left to pay |
| The invoice that took it is credited past what it asks      | That much is credit again, for the one after                                                                                                                                                                                                                                                             |
| The gateway refunds the invoice that lent it                | It can send the same money back twice. Nothing is made due again; `INVOICE_CREDIT_REFUNDED_TWICE` names the amount for a person                                                                                                                                                                          |

**Example.** Wipro paid ₹11,800.00, was credited all of it, and its next invoice of ₹50,000.00 used that. Then its bank takes the ₹11,800.00 back. The first invoice asks for ₹11,800.00 again; the second still asks for ₹38,200.00.

## Deprecated & Superseded Approaches

- Leaving the credit unused. A credit note on a paid invoice put the organisation in credit, and nothing sent it back or took it off a later invoice.
