---
title: Credit on a paid invoice
type: reference
band: 50-b2b
audience: sde3
status: live
last-reviewed: 2026-12-30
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
- Until it is replaced, a session that went back keeps its use and its charge. If it never is, [the plan's close credits it](#an-extra-session-never-held-when-the-plan-closes).
- The new session takes the use in the period that counted the old one, whenever it is set.
- A use that a refund gave back is not taken again. A session that was held never gives its use back that way. **Example.** ₹3,540.00 of goodwill on a ₹14,160.00 plan gives one use back and leaves all four sessions on it. One is dropped and set again: that one counts.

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

## An extra session never held when the plan closes

**Decided** 29 December 2026 by the owner. **Enforced by** `settleGivenBackSessions` (`lib/payments/billing/removed-sessions.ts`).

When a mentorship closes, the sponsor organisation (the one that pays for its members, `canSponsor`; a hybrid also hosts) gets back all it was charged for the sessions past its limit that were never held and never replaced, except one the learner cancelled too late for a full refund. First the refund returns its share of the charge, as for [any booking](03-rate-cards-and-overage.md#when-a-booking-with-an-extra-charge-is-refunded). Then the rest is credited.

```mermaid
flowchart TD
  accTitle: An extra session when its mentorship closes
  accDescr: A held session, a late cancel and an open verdict keep the charge. Any other is credited to the sponsor in full. A later verdict of an outage or a missed session credits it too.
  A["The plan closes"] --> B{"Was the extra session held?"}
  B -->|yes| K["The sponsor keeps paying"]
  B -->|nobody knows yet| W["The charge waits for the verdict"]
  W -->|held| K
  W -->|not held| C["Credited to the sponsor in full"]
  B -->|no| L{"Cancelled by the learner<br/>too late for a full refund?"}
  L -->|no| C
  L -->|yes| E["The expert is paid for it,<br/>so the sponsor keeps paying"]
  E -->|"later ruled our outage<br/>or missed by the expert"| C
```

| The extra session                                            | The sponsor     |
| ------------------------------------------------------------ | --------------- |
| Held                                                         | Pays ₹3,354.00  |
| Dropped, given back or lost, and never replaced              | Gets it back    |
| Cancelled by the learner too late for a full refund          | Pays ₹3,354.00  |
| The same, but later ruled our outage or missed by the expert | Gets it back    |
| Waiting for a verdict                                        | Pays until then |

**Example.** Four sessions for ₹12,000.00 on a limit of three: the fourth costs ₹3,000.00, a 10 % surcharge and its GST, ₹3,354.00. Three are held, the expert drops the fourth, and the plan ends. The refund of a quarter returns ₹838.50, and the rest, ₹2,515.50, is credited.

| How the organisation pays                 | What the fourth session added                                      | What goes back when the plan closes, both steps together |
| ----------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------- |
| Licence                                   | ₹3,354.00, a charge of its own                                     | ₹3,354.00 of credit notes, or it leaves the next invoice |
| Invoice, booking not billed yet or billed | ₹354.00: the ₹3,000.00 is in the price of the plan it already pays | ₹354.00, the same way                                    |
| Wallet                                    | ₹354.00, for the same reason                                       | ₹354.00 to the wallet (`overage-accrual-off-booking:`)   |

**How many come back.** The sessions counted, less those held. They come off the sessions past the limit first, the newest batch first. On a licence:

| Counted | Limit | Held | Goes back                                       | Stays charged |
| ------- | ----- | ---- | ----------------------------------------------- | ------------- |
| 4       | 3     | 3    | The one extra, ₹3,354.00                        | None          |
| 4       | 3     | 2    | The one extra, ₹3,354.00: the other was covered | None          |
| 5       | 3     | 4    | One of the two extras, ₹3,354.00                | The other     |

**Two extra sessions set one after the other are two charges**, and the plan's refund returns its share of both. In the last row the sponsor then pays less for the one that was held:

| The two extras were set | A licence still pays | An invoice or a wallet still pays on top |
| ----------------------- | -------------------- | ---------------------------------------- |
| Together, one charge    | ₹3,354.00            | ₹354.00                                  |
| One by one, two charges | ₹2,683.20            | ₹283.20                                  |

**Where it runs.** In the refund's own transaction (`applyRefundCascade`), so it covers a cancel by the learner, the expert, the organisation or our staff, a ban, the plan's end, and the refund of a session ruled not held after the plan closed. A plan that closes with nothing to refund calls it in the transaction that closes it: the cancel route, the ban, the plan-end job and the job that completes a plan.

**A charge the member pays** (`CHARGE_MEMBER`) is [returned to the member](06-unpaid-member-charges.md#a-session-never-held-when-its-mentorship-closes), or cancelled when they have not paid it.

**What stays charged:**

- A session the learner cancels too late for a full refund: the expert is paid for it, so the sponsor still pays the extra charge (decided 30 December 2026 by the owner). If it had been lost already, and is later ruled missed by the expert or lost to our outage, it is owed in full and is credited then.
- A session that waits for its verdict. If it is ruled not held, that ruling's refund credits it.
- Goodwill credits nothing by itself.

**Only once.** A credited session leaves the booking's list of counted sessions (`BookingUtilization.appointmentIds`), and a charge with nothing left is `REVERSED` and off the programme's past-the-limit count. A batch that keeps some extra sessions returns only the part of the others, as a `REVERSED` event of its own that its credit note names.

**Verdicts one after the other.** Each session ruled not held later is credited when its own refund goes out, in full too: `returnedSinceCredit` counts only what refunds took of that charge since its own last credit, so two extra sessions charged one by one give back the same as two charged together.

## The same money refunded twice

**Enforced by** `billRefundedTwice` (`lib/payments/billing/refunded-twice.ts`), in the transaction of the refund webhook.

₹11,800.00 of credit lowered a later invoice, or was sent back by bank transfer. Then someone refunds the same ₹11,800.00 at Razorpay. The first invoice is due again for ₹11,800.00, the steps of a lost dispute (`reopenInvoiceTx`), and other unused credit pays it first.

- **A limit of that guarantee.** When our own mistaken refund came before the bank's loss, the two debts on that invoice are not told apart: bookings can stay paused after the bank's part alone was paid, until the whole invoice is paid.
- Only the part that went out twice is due. A refund of credit nothing had used bills nothing.
- The invoice does not become `REFUNDED` while its credit is in use elsewhere.
- The organisation is told that we refunded it by mistake, after that money had already lowered invoice X. `INVOICE_CREDIT_REFUNDED_TWICE` records it for our team. The same webhook twice bills and tells once.
- Reminders start from the first one. **New bookings are not paused**: `readDisputePause` counts only what a lost dispute took and the organisation has not paid again. **Example.** The bank took ₹11,800.00 and it was paid again: a later mistake of ours pauses nothing. The bank took ₹5,000.00, still unpaid, and we refunded ₹6,800.00 twice: bookings wait. It is the sponsor organisation's bookings for its members that wait, never what its experts deliver as a host.

## Deprecated & Superseded Approaches

- Returning only the refunded share of an extra session that was never held: ₹838.50 of ₹3,354.00.
- Naming money refunded twice for a person, who had to ask the organisation for it.
- Leaving the credit unused. A credit note on a paid invoice put the organisation in credit, and nothing sent it back or took it off a later invoice.
