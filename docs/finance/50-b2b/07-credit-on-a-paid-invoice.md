---
title: Credit on a paid invoice
type: reference
band: 50-b2b
audience: sde3
status: live
last-reviewed: 2026-12-31
---

# Credit on a paid invoice

What happens to the money when a booking is refunded, or an extra session leaves its plan, after the invoice was paid? The [credit note](../60-tax/02-gst-invoices-and-credit-notes.md#credit-notes) leaves the organisation in credit, and its next [invoice](04-invoices-purchase-orders-and-dunning.md) uses that credit by itself. With no next invoice, staff send it back.

**Decided** 29 December 2026 by the owner. **Enforced by** `completeInvoiceIssue` (`lib/payments/billing/invoice-credit.ts`), the last step of every issue: the rollup, the licence invoice, a manual invoice and a held draft.

A credit note on an invoice that is already paid leaves the organisation in credit. Its next invoice uses that credit by itself, in the transaction that issues it, the oldest credit note first, whichever invoice it is on. What an invoice has used counts as its oldest credit. A draft takes none until it is issued. The total and its GST never change; only what is left to pay falls.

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

## An unpaid invoice credited in full

**Decided** 31 December 2026 by the owner. **Enforced by** `settleCreditedInvoices` (`lib/payments/billing/org-invoice-settlement.ts`), the last step of every transaction that can credit an issued invoice: a booking's refund, a plan's close, goodwill that covers money owed, a member's late payment and a lost chargeback.

When credit notes leave ₹0.00 to pay on an `ISSUED` or `OVERDUE` invoice, it becomes `PAID` in the same transaction, by the same settlement as a payment: its extra charges and its dunning end as they do then. Of the pay held until an unverified sponsor pays, it releases only that of its own bookings when no money came ([why](#why-held-pay-waits-for-real-money)).

| A ₹11,800.00 invoice                              | Left to pay | It is                          | Credit for the next invoice |
| ------------------------------------------------- | ----------- | ------------------------------ | --------------------------- |
| ₹11,800.00 is credited                            | ₹0.00       | Settled by credit note         | none                        |
| ₹5,900.00 was paid, ₹5,900.00 is credited         | ₹0.00       | `PAID`                         | none                        |
| ₹5,000.00 was paid, ₹11,800.00 is credited        | ₹0.00       | `PAID`                         | ₹5,000.00                   |
| The bank took the payment back, all is credited   | ₹0.00       | Settled by credit note         | none                        |
| A note past the GST cut-off leaves its GST unpaid | ₹1,800.00   | Still due: the GST is not back | none                        |

- **No page says "Paid" when no money came.** The status stays `PAID` in the database. Both sides' pages, the PDF and the CSV files read `readCreditedSettlements` and say "Settled by credit note" and "Received ₹0.00". The owners' bell and email say the same, and no payment receipt goes out.
- **An open order is left as it is.** A payment that lands on it afterwards is [parked](04-invoices-purchase-orders-and-dunning.md#paying-void-and-receipts) and an admin sends it back.
- **It can't be voided.** Its notes already cancelled all of it, and its bookings were refunded, so there is nothing to bill again. A credit note is never edited or cancelled, so none can make it due again.

### Why held pay waits for real money

**Decided** 1 January 2027 by the owner. **Enforced by** `settleOrgInvoicePaid` (`lib/payments/billing/org-invoice-settlement.ts`) and `hasPaidAnInvoice` (`lib/payments/billing/invoice-balance.ts`).

An invoice that its credit notes settle brings no money, so it is no proof that the sponsor pays. It releases only the pay of its own bookings. Amazon and Razorpay pay a seller out after the buyer's funds arrive too.

| What settled the invoice                                                                                       | Did money come?                                                                         | What is released                       |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------- |
| A card payment or bank transfer                                                                                | Yes                                                                                     | Its bookings, and those not billed yet |
| A part payment and credit notes                                                                                | Yes                                                                                     | The same                               |
| Credit of an earlier invoice                                                                                   | Yes, once: notes stop at an invoice's total, so an invoice nobody paid leaves no credit | The same                               |
| Practice money, or credit it left ([test payments](../40-payouts/11-practice-money-and-the-go-live-moment.md)) | No                                                                                      | Nothing, until real money comes        |
| Credit notes alone, or the bank took the payment back                                                          | No                                                                                      | Its own bookings                       |

**Example.** A new sponsor's only ₹1,180.00 invoice is credited in full, and ₹8,000.00 of pay for later bookings is held. It stays held until the sponsor pays its next invoice or we verify it, and the expert reads "Waiting for Acme's first paid invoice".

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

An organisation that is `DEACTIVATED`, or whose billing account no longer pays by `INVOICE` or `LICENSE`, gets no next invoice. Its credit first pays the invoices it still owes, the earliest due first: when an admin closes it, or when staff record a transfer. A mere change of how it pays pays nothing. Staff send back the rest.

| Unused credit | Still owed on open invoices | Staff send | The open invoices                                                |
| ------------- | --------------------------- | ---------- | ---------------------------------------------------------------- |
| ₹6,800.00     | nothing                     | ₹6,800.00  | none                                                             |
| ₹6,800.00     | ₹5,000.00                   | ₹1,800.00  | `PAID` by credit                                                 |
| ₹3,000.00     | ₹5,000.00                   | nothing    | Closed: ₹2,000.00 is unpaid. Only pays another way: ₹5,000.00 is |

- **The item.** One line in the Refunds "Needs you" list for each organisation (`readUnusedOrgCreditItems`). It is read from the books each time, never stored. It goes when nothing is left, or when the organisation pays by invoice again and its next invoice uses the credit.
- **When the credit pays the open invoices.** At once when an admin deactivates the organisation, and otherwise when the transfer is recorded (`payOpenInvoicesWithCredit`). The item always leaves out what is still owed, so it, the record and the balances agree. An organisation that only changed how it pays and owes more than its credit has nothing to record, so its credit stays unused.
- **The record.** An admin makes the transfer, then presses **I sent it** (`POST /api/admin/invoice-credits`) with the bank reference, the day and a reason. Each source invoice gets an `InvoiceCreditUse` row with the reference and the day in place of a later invoice, and `invoice-credit-sent:<organisation>:<reference>` posts `Dr ORG_RECEIVABLE / Cr CASH`. The same reference again changes nothing; another amount under it is refused, and so is a paisa more than is left.
- **Who is told.** Its active owners and managers get a bell and an email with the amount and the reference. A closed organisation keeps no contact address, so only its members' own accounts are used. Both sides' invoice pages say "Credit sent back by bank transfer".

An open dispute debt, a wallet balance or a wallet debt is not taken off the amount.

## A session that goes back to the plan

**Enforced by** `substituteReplacedSessions` (`lib/booking/allocation/commit/mentorship-cap.ts`).

An expert drops a session, a learner gives one back, the expert misses one, or an outage loses one. The session returns to the plan, and the expert sets another. The new session takes the use of the old one: no new use, no charge, and no refusal on a programme that blocks.

**Example.** Four sessions on a limit of three, so one costs ₹3,354.00. The expert drops any of them and sets another: still four uses and one charge.

| How it leaves                                                           | Its row                                        | Another may be set                                              |
| ----------------------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------- |
| The expert drops it, or the learner gives it back                       | `CANCELLED`                                    | Yes                                                             |
| The expert missed it, or our outage lost it                             | `VOIDED`                                       | Yes                                                             |
| A move got no new time for 30 days, or its plan is under a bank dispute | `CANCELLED`                                    | Yes                                                             |
| A move with its new time                                                | deleted when the new one is set                | It is replaced in the same step                                 |
| The learner missed it, or it waits for a verdict                        | `COMPLETED` or `UNVERIFIED`: still on the plan | No                                                              |
| The plan is cancelled                                                   | `CANCELLED`                                    | No: [its use goes back](#what-a-refund-gives-back-of-the-limit) |

- A session is on the plan by the allocator's own test (`holdsPlanWeek`), so what may be placed and what counts can't differ.
- Until it is replaced, a session that went back keeps its use and its charge. If it never is, [the plan's close returns it](#who-has-paid-what-once-a-mentorship-closes).
- The new session takes the use in the period that counted the old one, whenever it is set.
- A use that a refund gave back is not taken again. A session that was held never gives its use back that way. **Example.** ₹3,540.00 of goodwill on a ₹14,160.00 plan gives one use back and leaves all four sessions on it. One is dropped and set again: that one counts.

**Two periods.** A use goes back to the period that counted it (`returnByPeriod`): two sessions held in January's and February's one dropped leave 2 and 0.

## What a refund gives back of the limit

**Decided** 30 December 2026 by the owner. **Enforced by** `reverseBookingUtilization` (`lib/api/organizations/program-helpers.ts`) and `usesKept` (`lib/payments/billing/kept-sessions.ts`).

This is the limit the sponsor organisation (it pays for its members; a hybrid also hosts) sets on its programme. A refund of the whole price gives back every use. A refund of part of it gives back only the sessions it pays back whole, and never one that keeps its place: one that was held, one that waits for its verdict, or one the learner cancelled too late for a full refund. When a mentorship closes, every other session never held gives its use back, and a later ruling of our outage or of the expert's absence frees the one it names.

| A mentorship of 4 sessions, ₹14,160.00              | Refunded   | Uses left |
| --------------------------------------------------- | ---------- | --------- |
| 2 set, 1 held, 1 dropped; the plan is cancelled     | ₹10,620.00 | 1         |
| 2 set, 1 held, 1 cancelled an hour before its start | ₹7,080.00  | 2         |
| 4 set, all ahead; one session's price as goodwill   | ₹3,540.00  | 3         |
| 4 held; one session's price as goodwill             | ₹3,540.00  | 4         |
| 4 set; four refunds of ₹1.00                        | ₹4.00      | 4         |
| Any of these, then the rest is refunded             | ₹14,160.00 | 0         |

- **A single session or a webinar seat** keeps its use until its whole price is back.
- **A class seat** the learner leaves keeps the sessions held before the leave. When less than all the others was refunded, it also keeps those that start within 24 hours of it.
- **A programme with a budget in rupees** follows the money. A ₹3,000.00 session cancelled late and refunded by half gives ₹1,500.00 back, and stays used. One that was held keeps its whole price.
- A booking that was never paid, or whose payment failed or expired, gives everything back.

## Who has paid what once a mentorship closes

**Decided** 30 December 2026 by the owner. **Enforced by** `payersShare` (`lib/payments/operations/plan-payers.ts`), which the quote and the settlement both use, and `settleGivenBackSessions` (`lib/payments/billing/removed-sessions.ts`).

**Once a mentorship closes, each payer has paid for the sessions held, and for the part not refunded of one the learner cancelled too late, and for nothing else.** The payers are the sponsor organisation (it pays for its members; a hybrid also hosts) and, for a session past its limit, the member when the programme charges the member. The sessions given back come off those extra ones first.

**Example.** Four sessions of ₹3,000.00 and ₹540.00 GST on a limit of three. The fourth costs a 10 % surcharge and its GST on top, ₹354.00: ₹3,354.00 past the limit. Three are held.

| Who pays for the fourth                          | It is never held: goes back to the sponsor | To the member                | Cancelled 10 hours before, half refunded | Under 2 hours before |
| ------------------------------------------------ | ------------------------------------------ | ---------------------------- | ---------------------------------------- | -------------------- |
| The sponsor, by invoice or wallet                | ₹3,894.00                                  | nothing                      | ₹1,947.00                                | nothing              |
| The sponsor, by licence                          | ₹3,354.00                                  | nothing                      | ₹1,677.00                                | nothing              |
| The member, and they paid                        | ₹540.00                                    | ₹3,354.00                    | ₹270.00 and ₹1,677.00                    | nothing              |
| The member, not paid yet                         | ₹540.00                                    | ₹3,354.00 is no longer asked | ₹270.00, and ₹1,677.00 is still asked    | nothing              |
| The member, whose charge lapsed onto the sponsor | ₹3,540.00                                  | ₹3,354.00 is no longer asked | ₹1,770.00, and ₹1,677.00 is still asked  | nothing              |

In the last three rows a sponsor that pays by invoice or wallet ends at ₹10,620.00, three sessions with GST, whatever the member did. A licence sponsor pays ₹0.00 there: its booking shows ₹3,540.00 of ₹14,160.00 given back, and no money moves.

- **What waits.** A session that ended with no verdict. If it is ruled not held, that ruling's refund returns its part, to whoever paid it. So does a later ruling of our outage or of the expert's absence on a session that was given back late.
- **A held extra session stays charged in full**, however the extras were booked. Five sessions, limit three, four held: the sponsor keeps paying ₹3,354.00 by licence, or ₹354.00 on top by invoice or wallet, charged together or one by one.
- **The ₹540.00 is a credit note of GST alone.** The sponsor's line carries the GST of four sessions and the price of three, so it becomes ₹9,000.00 and ₹1,620.00.
- **The expert's pay, the platform's fee and the GST follow the session**, not one payer's part (`saleByValue`, `lib/payments/billing/plan-payers-read.ts`). Above, the expert gives back ₹2,400.00 of ₹9,600.00 in every row where the fourth is never held.
- **A refund by hand on a running plan** comes off the sponsor's part. The close owes the sponsor only the rest, and settles the member's part in full.
- **A session refunded alone while the plan runs**, by our team or for an incident, returns the member's part at once when no session can be set in its place. While one can, the charge waits: the new session takes it over, or the close returns it.
- Goodwill returns no charge.

**Where it runs.** In the refund's own transaction (`applyRefundCascade`): a cancel by the learner, the expert, the organisation or our staff, a ban, the plan's end, and the refund of a later ruling. A plan that closes owing the sponsor nothing does it in the transaction that closes it (`settleCloseWithoutRefund`).

**Only once.** It compares what is given back with what went back before. A charge with nothing left is `REVERSED` and off the programme's past-the-limit count. A charge that keeps a part records the other as a `REVERSED` event of its own (`batchKey` `removed:<eventId>:…`), which its credit note names.

## The same money refunded twice

**Enforced by** `billRefundedTwice` (`lib/payments/billing/refunded-twice.ts`), in the transaction of the refund webhook.

₹11,800.00 of credit lowered a later invoice, or was sent back by bank transfer. Then someone refunds the same ₹11,800.00 at Razorpay. The first invoice is due again for ₹11,800.00, the steps of a lost dispute (`reopenInvoiceTx`), and other unused credit pays it first.

- **A limit of that guarantee.** When our own mistaken refund came before the bank's loss, the two debts on that invoice are not told apart: bookings can stay paused after the bank's part alone was paid, until the whole invoice is paid.
- Only the part that went out twice is due. A refund of credit nothing had used bills nothing.
- The invoice does not become `REFUNDED` while its credit is in use elsewhere.
- The organisation is told that we refunded it by mistake, after that money had already lowered invoice X. `INVOICE_CREDIT_REFUNDED_TWICE` records it for our team. The same webhook twice bills and tells once.
- Reminders start from the first one. **New bookings are not paused**: `readDisputePause` counts only what a lost dispute took and the organisation has not paid again. **Example.** The bank took ₹11,800.00 and it was paid again: a later mistake of ours pauses nothing. The bank took ₹5,000.00, still unpaid, and we refunded ₹6,800.00 twice: bookings wait. It is the sponsor organisation's bookings for its members that wait, never what its experts deliver as a host.

## Deprecated & Superseded Approaches

- Refunding a share of the sponsor's own payment, whoever had paid for the session: ₹2,790.00 to the sponsor beside the member's ₹3,354.00, for one session.
- Returning a share of every extra charge with the refund, so a held extra session cost ₹2,683.20 when the two were charged one by one, and ₹3,354.00 when charged together.
- Naming money refunded twice for a person, who had to ask the organisation for it.
- Leaving the credit unused. A credit note on a paid invoice put the organisation in credit, and nothing sent it back or took it off a later invoice.
