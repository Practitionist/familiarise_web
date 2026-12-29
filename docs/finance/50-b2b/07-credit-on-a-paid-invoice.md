---
title: Credit on a paid invoice
type: reference
band: 50-b2b
audience: sde3
status: live
last-reviewed: 2026-12-29
---

# Credit on a paid invoice

What happens to the money when a booking is refunded, or an extra session leaves its plan, after the invoice was paid? The [credit note](../60-tax/02-gst-invoices-and-credit-notes.md#credit-notes) leaves the organisation in credit, and its next [invoice](04-invoices-purchase-orders-and-dunning.md) uses that credit by itself. With no next invoice, staff send it back.

**Decided** 29 December 2026 by the owner. **Enforced by** `completeInvoiceIssue` (`lib/payments/billing/invoice-credit.ts`), the last step of every issue: the rollup, the licence invoice, a manual invoice and a held draft.

A credit note on an invoice that is already paid leaves the organisation in credit. Its next invoice uses that credit by itself, in the transaction that issues it, the oldest credit first. A draft takes none until it is issued. The total and its GST never change; only what is left to pay falls.

| Credit     | The next invoice | Left to pay                   | Credit left for the one after |
| ---------- | ---------------- | ----------------------------- | ----------------------------- |
| ₹11,800.00 | ₹50,000.00       | ₹38,200.00                    | none                          |
| ₹11,800.00 | ₹5,000.00        | nothing: it is `PAID` at once | ₹6,800.00                     |

- **What credit is.** An invoice's credit notes, what is left of its receipts and the credit it took, less its total and less its credit already used, when that is above zero. Money the gateway sent back (`returnedPaise`) is not credit, and the GST its commercial note could not reverse is not asked for.
- **One place says what is owed.** `lib/payments/billing/invoice-balance.ts` answers what an invoice still owes and what credit it has left. The Pay button, captures, bank transfers, dunning, the credit limit, the report and both sides' pages read it.
- **An invoice credit pays in full** is settled by `settleOrgInvoicePaid` in the same transaction: its extra charges become `CHARGED`, held earnings are released, and no order, reminder or dunning follows.
- **Where credit went** is an `InvoiceCreditUse` row for each use: a later invoice or a bank transfer, exactly one (`invoice_credit_use_invoice_or_transfer`). Two invoices issued at the same moment lock the invoice the credit came from, so they never use the same credit.
- **Paying an invoice posts no journal.** `ORG_RECEIVABLE` is one account for the organisation, and the credit note already lowered it.

The organisation's invoice page, the PDF and the emails say "Credit from earlier invoices", the amount and the invoice it came from. Billing and our own page of the organisation say how much is left for the next invoice.

## When one of the two invoices changes

| What happens                                                | Result                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The bank takes back the payment of the invoice that lent it | It is due again, and what it owes counts the credit already used. Credit nothing has used yet covers the loss first; when that is enough, nothing is due                                                                                                                                                 |
| The invoice that lent it is voided                          | Refused: `INVOICE_PAID_USE_REFUND` while it is paid, and `INVOICE_CREDIT_USED_ELSEWHERE` when it is due again and a later invoice used the credit                                                                                                                                                        |
| The invoice that took it is voided                          | Only while something is left to pay on it; one that credit paid in full is `PAID` and is refused. The credit is free again (`releasedAt`), and the next invoice takes it. If the invoice that lent it is due again, the credit goes back to that one first, and it is `PAID` when nothing is left to pay |
| The invoice that took it is credited past what it asks      | That much is credit again, for the one after                                                                                                                                                                                                                                                             |
| The gateway refunds the invoice that lent it                | The part that had already gone back as credit is [due again](#the-same-money-refunded-twice)                                                                                                                                                                                                             |

**Example.** Wipro paid ₹11,800.00, was credited all of it, and its next invoice of ₹50,000.00 used that. Then its bank takes the ₹11,800.00 back. The first invoice asks for ₹11,800.00 again; the second still asks for ₹38,200.00.

## Credit with no next invoice

An organisation that is `DEACTIVATED`, or whose billing account no longer pays by `INVOICE` or `LICENSE`, gets no next invoice. Its credit first pays the invoices it still owes, the earliest due first. Staff send back the rest.

| Unused credit | Still owed on open invoices | Staff send | The open invoices   |
| ------------- | --------------------------- | ---------- | ------------------- |
| ₹6,800.00     | nothing                     | ₹6,800.00  | none                |
| ₹6,800.00     | ₹5,000.00                   | ₹1,800.00  | `PAID` by credit    |
| ₹3,000.00     | ₹5,000.00                   | nothing    | ₹2,000.00 is unpaid |

- **The item.** One line in the Refunds "Needs you" list for each organisation (`readUnusedOrgCreditItems`). It is read from the books each time, never stored. It goes when nothing is left, or when the organisation pays by invoice again and its next invoice uses the credit.
- **When the credit pays the open invoices.** At once when an admin deactivates the organisation, and otherwise when the transfer is recorded (`payOpenInvoicesWithCredit`). The item always leaves out what is still owed, so it, the record and the balances agree. An organisation that only changed how it pays and owes more than its credit has nothing to record, so its credit stays unused.
- **The record.** An admin makes the transfer, then presses **I sent it** (`POST /api/admin/invoice-credits`) with the bank reference, the day and a reason. Each source invoice gets an `InvoiceCreditUse` row with the reference and the day in place of a later invoice, and `invoice-credit-sent:<organisation>:<reference>` posts `Dr ORG_RECEIVABLE / Cr CASH`. The same reference again changes nothing; another amount under it is refused, and so is a paisa more than is left.
- **Who is told.** Its active owners and managers get a bell and an email with the amount and the reference. A closed organisation keeps no contact address, so only its members' own accounts are used. Both sides' invoice pages say "Credit sent back by bank transfer".

An open dispute debt, a wallet balance or a wallet debt is not taken off the amount.

## A session that goes back to the plan

**Enforced by** `substituteReplacedSessions` (`lib/booking/allocation/commit/mentorship-cap.ts`).

An expert drops a session, a learner gives one back, the expert misses one, or an outage loses one. The session returns to the plan, and the expert sets another. The new session takes the use of the old one: no new use, no charge, and no refusal on a programme that blocks.

**Example.** Four sessions on a limit of three, so one costs ₹3,354.00. The expert drops any of them and sets another: still four uses and one charge.

| How it leaves                                                           | Its row                                        | Another may be set                 |
| ----------------------------------------------------------------------- | ---------------------------------------------- | ---------------------------------- |
| The expert drops it, or the learner gives it back                       | `CANCELLED`                                    | Yes                                |
| The expert missed it, or our outage lost it                             | `VOIDED`                                       | Yes                                |
| A move got no new time for 30 days, or its plan is under a bank dispute | `CANCELLED`                                    | Yes                                |
| A move with its new time                                                | deleted when the new one is set                | It is replaced in the same step    |
| The learner missed it, or it waits for a verdict                        | `COMPLETED` or `UNVERIFIED`: still on the plan | No                                 |
| The plan is cancelled                                                   | `CANCELLED`                                    | No: the refund gives its uses back |

- A session is on the plan by the allocator's own test (`holdsPlanWeek`), so what may be placed and what counts can't differ.
- Until it is replaced, a session that went back keeps its use.
- The new session takes the use in the period that counted the old one, whenever it is set.
- A use that a refund gave back is not taken again. **Example.** ₹3,540.00 of goodwill on a ₹14,160.00 plan gives one use back and leaves all four sessions on it. One is dropped and set again: that one counts.

## A session removed from its plan

**Enforced by** `creditRemovedSessions` (`lib/payments/billing/removed-sessions.ts`), called where a mentorship is planned again with fewer sessions.

A session past the organisation's limit that leaves the plan with nothing in its place, and was never held, is credited to the organisation. Removed sessions come off those past the limit first, the newest batch first.

**Example.** Four sessions for ₹12,000.00 on a limit of three: the fourth costs ₹3,000.00, a 10 % surcharge and its GST, ₹3,354.00.

| How the organisation pays                 | What the fourth session added                                      | What goes back when it is removed                      |
| ----------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------ |
| Licence                                   | ₹3,354.00, a charge of its own                                     | A ₹3,354.00 credit note, or it leaves the next invoice |
| Invoice, booking not billed yet or billed | ₹354.00: the ₹3,000.00 is in the price of the plan it already pays | ₹354.00 off the next invoice, or a ₹354.00 credit note |
| Wallet                                    | ₹354.00, for the same reason                                       | ₹354.00 to the wallet (`overage-accrual-off-booking:`) |

- A batch that keeps some extra sessions returns only the part of those removed. That part is a `REVERSED` event of its own, and its credit note names it.
- What a refund returned is not returned again: after a half refund, ₹1,677.00 of the ₹3,354.00 goes back.
- The uses that stand are the smaller of the uses no refund gave back and the sessions left. **Example.** One of four was held and half was refunded, so two uses came back. The other three become one: two sessions stand and two uses count.
- A session that another one replaces is a move, and credits nothing. A session added again past the limit is charged again.
- A charge the member pays (`CHARGE_MEMBER`) stays as it was, paid or not.

## The same money refunded twice

**Enforced by** `billRefundedTwice` (`lib/payments/billing/refunded-twice.ts`), in the transaction of the refund webhook.

₹11,800.00 of credit lowered a later invoice, or was sent back by bank transfer. Then someone refunds the same ₹11,800.00 at Razorpay. The first invoice is due again for ₹11,800.00, the steps of a lost dispute (`reopenInvoiceTx`), and other unused credit pays it first.

- Only the part that went out twice is due. A refund of credit nothing had used bills nothing.
- The invoice does not become `REFUNDED` while its credit is in use elsewhere.
- The organisation is told that we refunded it by mistake, after that money had already lowered invoice X. `INVOICE_CREDIT_REFUNDED_TWICE` records it for our team. The same webhook twice bills and tells once.
- Reminders start from the first one. **New bookings are not paused**: `readDisputePause` counts only an invoice whose payment a lost dispute took back.

## Deprecated & Superseded Approaches

- Naming money refunded twice for a person, who had to ask the organisation for it.
- Leaving the credit unused. A credit note on a paid invoice put the organisation in credit, and nothing sent it back or took it off a later invoice.
