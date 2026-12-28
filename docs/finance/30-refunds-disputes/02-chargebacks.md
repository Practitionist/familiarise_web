---
title: Chargebacks
type: explanation
audience: engineers and finance operators handling gateway disputes
status: live
last-reviewed: 2026-12-28
---

# Chargebacks

A chargeback, called a dispute in this codebase, is a cardholder asking their bank to take money back from a payment. Razorpay relays it, the platform holds the payee's money while it is open, an administrator can contest it with evidence, and the verdict either releases the hold or reverses the sale. The disputed payment is a booking's, or [an organisation's own money](#an-organisations-own-money): a wallet top-up, an invoice payment, or a capture held for refund. A complaint a person files with support is a different thing ([service complaints](03-service-complaints-and-remedies.md)).

## 1. The lifecycle

`Dispute.status` moves only along the edges below (`isLegalDisputeTransition`, `lib/payments/dispute-status.ts`), each as a compare-and-swap on the status read, so a duplicate or out-of-order event changes nothing.

```mermaid
stateDiagram-v2
  accTitle: Dispute statuses
  accDescr: An early fraud warning can close or escalate into a dispute. A dispute needing a response moves to review and ends won, lost, charge refunded or closed, and those four never move again.
  [*] --> WARNING_NEEDS_RESPONSE: fraud warning
  [*] --> NEEDS_RESPONSE: dispute opened
  WARNING_NEEDS_RESPONSE --> WARNING_UNDER_REVIEW
  WARNING_NEEDS_RESPONSE --> WARNING_CLOSED
  WARNING_UNDER_REVIEW --> WARNING_CLOSED
  WARNING_NEEDS_RESPONSE --> NEEDS_RESPONSE: escalates
  WARNING_UNDER_REVIEW --> NEEDS_RESPONSE: escalates
  WARNING_CLOSED --> NEEDS_RESPONSE: escalates
  NEEDS_RESPONSE --> UNDER_REVIEW: evidence sent
  UNDER_REVIEW --> NEEDS_RESPONSE: action required
  NEEDS_RESPONSE --> WON
  NEEDS_RESPONSE --> LOST
  NEEDS_RESPONSE --> CHARGE_REFUNDED
  NEEDS_RESPONSE --> CLOSED
  UNDER_REVIEW --> WON
  UNDER_REVIEW --> LOST
  UNDER_REVIEW --> CHARGE_REFUNDED
  UNDER_REVIEW --> CLOSED
```

Razorpay's `open` is `NEEDS_RESPONSE`; `closed` (proceedings ended with no verdict) is `CLOSED`. A closed warning does not block anything but may escalate later. A status the code does not know is never guessed: an update is skipped and recorded, and a new dispute is stored as `NEEDS_RESPONSE` so earnings are held. An event for a final dispute that reports another status, or a phase past the first round (`pre_arbitration`, `arbitration`), changes nothing and writes one `ERROR` system event, because Razorpay does not say whether it reuses the id.

The events are `payment.dispute.created`, `.under_review`, `.action_required`, `.won`, `.lost` and `.closed` ([webhook reference](../10-money-in/03-razorpay-webhook-reference.md)).

## 2. What happens when a dispute opens

`handleDisputeCreated` (`app/api/webhooks/utils.ts`) defers while no payment row exists or it is still `PENDING`; a payment in any other status, a `FAILED` or `EXPIRED` order included, gets the dispute. In one transaction it:

- cancels any unsent payout that holds this payment's earnings, returning the others to `READY`;
- places a `DISPUTE` hold on every unpaid expert and organisation earning;
- freezes a mentorship plan the payment bought (`freezePlanForDispute`): an open reschedule proposal closes at no cost to either side, sessions ahead go back to the plan, the plan is marked paused and both sides are told once. A consultation keeps its session;
- tells the payer.

The freeze is applied again, harmlessly, whenever a live dispute is met: a redelivered event, an update that leaves it live and the `reconcile-disputes` poll.

While the dispute is live, a new refund is refused (`REFUND_BLOCKED_BY_DISPUTE`), a payout is refused for the payment, and a one-to-one booking or plan cannot be cancelled or moved (409 `DISPUTE_ACTIVE`), because the booking is the evidence.

A class or webinar is one appointment carrying every seat's payment, so it can still be cancelled or re-timed. The cancel stamps every seat's refund, the disputed one included, but leaves that one unsent until the verdict. Hannah Anderson cancels her eight-session class after three sessions while Olivia Anderson's ₹8,000.00 seat is disputed: the other seats get ₹5,000.00 each at once; Olivia's is paid if the dispute is won, and comes off by what the bank took if it is lost.

A dispute can be first seen already decided (a created event carrying a verdict, or the discovery pass in section 6). It is recorded and settled in one transaction, with no open state between. A loss cancels unsent payouts and places holds first, because the reversal works on held shares; a win holds and books nothing. The payer gets one notice, of the outcome, and a redelivery only fills a missing figure. A first-seen loss on a card payment with no booking journal writes nothing, defers and records `CRITICAL_DISPUTE_UNSETTLED`; a recorded dispute lost later commits the verdict and records a `LEDGER` system error for an operator to post the reversal.

### An organisation's own money

**Decided** 28 December 2026 by the owner. **Enforced by** `lib/payments/receipt-dispute.ts`, the CHECK `dispute_one_receipt` and `assertNoDisputedMoneyOwed` in both checkout gates.

The capture's payment id names the receipt: a held capture first, as its refund does, then a wallet top-up, then an invoice payment. The case is a `Dispute` row with no `paymentId`, listed on the same Disputes page with the same deadline alerts, evidence form, poll and discovery walk. A top-up whose capture is not credited yet defers the event, so a capture that arrives later finds its case.

```mermaid
flowchart TB
  accTitle: A lost dispute on an organisation's money
  accDescr: A lost top-up takes the unspent part from the wallet and records the rest as owed. A lost invoice payment makes the invoice due again. A held capture's liability ends. While the organisation owes money, new bookings on its account pause.
  L{"The bank takes<br/>back what?"}
  T["Wallet top-up:<br/>unspent part leaves,<br/>the rest is owed"]
  I["Invoice payment:<br/>due again, with<br/>the usual reminders"]
  H["Held capture:<br/>nothing left<br/>to refund"]
  P["New bookings on its<br/>money wait until<br/>it has paid"]
  L --> T --> P
  L --> I --> P
  L --> H
```

- **Open.** What is unspent of a disputed top-up is held in the wallet ([wallet](../50-b2b/02-wallet-and-top-ups.md#when-the-bank-disputes-a-top-up)). An invoice stays paid. The organisation's owners and managers get a bell.
- **Won, or closed with nothing taken.** The hold ends.
- **Lost.** The organisation owes the money again, by a bell and an email. Sessions already booked still happen and their experts are still paid. No revenue, GST or credit note moves, because the bookings and the invoice stand.
- **Lost with no figure.** Nothing is booked and the hold stays until a figure arrives or an operator records it, as for a booking.

| Considered                                        | Why not                                                                |
| ------------------------------------------------- | ---------------------------------------------------------------------- |
| We bear the loss                                  | The organisation used what it paid for                                 |
| Cancel its members' bookings                      | Learners and experts did nothing wrong                                 |
| Take the whole top-up from later top-ups' balance | Only the disputed top-up's own unspent part leaves; the rest is a debt |

**Example.** An organisation adds ₹50,000.00 and spends ₹35,000.00, and its bank takes the top-up back: ₹15,000.00 leaves the wallet and ₹35,000.00 is owed. Another pays a ₹20,000.00 invoice and its bank takes that back: the invoice is due again for ₹20,000.00.

## 3. Evidence

An administrator with `disputes.manage` submits evidence through `POST /api/payments/disputes`, and only while the dispute is `NEEDS_RESPONSE` and `dueAt` has not passed (410 `EVIDENCE_DEADLINE_PASSED`).

1. **Upload** a JPG, PNG or PDF of at most 4 MB (the host buffers about 6 MB per request). Razorpay returns a document id.
2. **Contest** with `draft` or `submit`, a summary of at most 1,000 characters, an optional amount and the document ids by Razorpay's categories. It takes a typed reason, an `OpsActionLog` row and the money rate limit. If Razorpay accepts and the local write fails, the answer says `localStampFailed`, and the operator must not retry.

`dueAt` is Razorpay's `respond_by`. Assigning an owner is a separate `PATCH /api/admin/disputes/[disputeId]` that names an active administrator and the `updatedAt` it expects.

## 4. Deadlines and alerts

The `support-sla-sweep` job (every 30 minutes) looks at disputes needing a response whose `dueAt` lies between 24 hours ago and 72 hours ahead, and sends administrators one notice at the 72-hour window and one at the 24-hour window (`dispute-due:<id>:72` and `:24`). A dispute due within 12 hours, or past due, also raises one standing `WARN` finding, `dispute-deadline:critical`, and one Sentry warning for each run that holds a dispute not paged before: a money exception to the escalations-only Sentry policy.

## 5. What each verdict does

The webhook and the `reconcile-disputes` poll both call `settleDisputeVerdict`, so a verdict settles the same way whichever arrives first. What the bank took (`Dispute.deductedAmountPaise`) is written in the same write as the final status.

```mermaid
flowchart TB
  accTitle: What the reported figure decides
  accDescr: A win releases the holds. A verdict against the platform with a figure above zero books a loss on it, capped at the disputed amount. A closure reporting zero releases the holds. A missing figure books nothing and keeps the holds and the frozen booking.
  V{"Verdict"}
  Win["WON or WARNING_CLOSED:<br/>release this dispute's holds"]
  F{"LOST, CHARGE_REFUNDED,<br/>CLOSED: figure?"}
  Loss["Above 0:<br/>settleLostDispute on it,<br/>at most the disputed amount"]
  Zero["CLOSED with 0:<br/>release the holds"]
  None["Missing, or 0 on a loss:<br/>book nothing, keep holds<br/>and freeze"]
  V -->|"won"| Win
  V -->|"other"| F
  F --> Loss
  F --> Zero
  F --> None
```

```mermaid
sequenceDiagram
  accTitle: A verdict settles once
  accDescr: The webhook or the poll moves the status by compare-and-set and settles in the same transaction, so the second arrival changes nothing.
  participant W as Webhook
  participant P as reconcile-disputes
  participant DB as Postgres
  participant S as settleDisputeVerdict
  W->>DB: LOST, deducted 59,000 paise (CAS on old status)
  DB->>S: same transaction
  S->>DB: reverse earnings, journal chargeback:disputeId, credit notes, release holds
  P->>DB: poll reads the old status
  P-->>DB: CAS matches nothing, no second settlement
```

**Who counts the figure.** Everything that asks what already went back to the payer counts an ended dispute at its figure, or at the whole disputed amount while none is recorded, and a won one at nothing (`lib/payments/refundable-balance.ts`). A later event carrying a figure fills a missing one once, and a stored figure is never replaced. The discovery walk and the operator door below also fill it.

**Over the disputed amount.** A loss books at most the disputed amount. What the bank took above it raises one item on the Refunds list (`dispute-figure-mismatch:<paymentId>:<disputeId>`) asking an operator to check with Razorpay, because Razorpay documents that fees arrive separately and that international payments can differ by exchange rate ([disputes](https://razorpay.com/docs/payments/disputes/)). Any reported figure other than the disputed amount is also logged as an `INFO` event. The list shows such items for 90 days. On a ₹1,000.00 sale with ₹300.00 refunded, ₹800.00 taken on a ₹600.00 dispute books ₹600.00 and lists ₹200.00.

### Why a verdict with no figure books nothing final

**Decided** 1 December 2026 by the owner. **Enforced by** `settleDisputeVerdict` returning before `settleLostDispute`, and `fillUnrecordedDeduction`'s compare-and-set on the missing figure.

A loss with no `amount_deducted` could be a partial one, and reversing the whole sale then cannot be undone. So nothing is booked: no earnings reversal, journal, credit note, tax or referral change, the holds stay, and the booking stays frozen. Refunds meanwhile still count the whole disputed amount, so none can be too large. An owed refund on the payment waits whole and the figure nets it. Booking the whole disputed amount, and treating a closure with no figure as won, are both superseded.

| Considered                              | Why not                                   |
| --------------------------------------- | ----------------------------------------- |
| Book the whole disputed amount          | It can reverse money the bank never took  |
| Treat a closure with no figure as a win | It pays the expert money that may be gone |

**Example.** An ₹8,000.00 payment is lost at 10:00 IST with no figure: the earning stays held. At 12:00 IST the gateway reports ₹3,000.00: one ₹3,000.00 reversal and one credit note are written, and the plan or seat ends once.

If no figure has arrived seven days after the decision, the dispute is listed on the Refunds needs-human list with **Record the amount taken**. It posts to `POST /api/admin/disputes/[disputeId]/deduction` (`disputes.manage`, a re-confirmed session, a reason and 10 to 1,000 characters of where the figure was read) and runs the same fill and settlement; a webhook that got there first answers 409 `FIGURE_ALREADY_RECORDED`, and a figure above the disputed amount, or 0 on a loss, is 400 `INVALID_FIGURE`.

A dispute an earlier runtime had already settled (it has a `chargeback:` journal, or a final status with no decision time) only stores the figure and settles nothing again. If the figure differs from what was booked, one item asks a person to check the refunds before posting a difference.

### Why a lost dispute counts in full, up to what is left of the sale

**Decided** 13 December 2026 by the owner. **Enforced by** `splitOnSale` in `lib/payments/dispute-taken-twice.ts` and trigger `payment_refunds_within_amount`, which still records money already moved.

The figure reversed is the smaller of the bank's figure and what succeeded refunds and earlier settled losses have left of the payment. A refund and a loss therefore reverse the same total in either order, and the excess never falls on the sale or the expert. It is booked as [money the bank took twice](#money-the-bank-took-twice) and listed once for a person to recover from Razorpay with proof of the refund.

| Considered                      | Why not                                        |
| ------------------------------- | ---------------------------------------------- |
| Book the whole bank figure      | It reverses more than was sold                 |
| Charge the excess to the expert | The expert did nothing; the gateway paid twice |

**Example.** A ₹6,000.00 plan has ₹3,000.00 refunded and the bank then takes all ₹6,000.00: ₹3,000.00 reverses the sale and one item lists the other ₹3,000.00. A refund confirmed after such a loss raises its own item (`dispute-figure-mismatch:<paymentId>:<refundId>`): ₹6,000.00 paid, ₹2,000.00 refunded, ₹6,000.00 lost (lists ₹2,000.00), then a pending ₹1,000.00 refund of ours succeeds and lists ₹1,000.00. A pending refund that instead fails raises nothing. A refund found at Razorpay that is only partly over books the part the sale can still bear (the row keeps Razorpay's amount in `metadata.gatewayAmountPaise`) and lists the rest; one found after a loss took everything books no refund, only the money owed back, so its delivery is not retried.

### Money the bank took twice

The transaction that lists the item books it: `gateway-receivable:<ref>`, Dr `GATEWAY_RECEIVABLE` / Cr `GATEWAY_CLEARING`, where `ref` is the item's key. What the bank took above the disputed amount is booked and listed the same way. The settlement job reads the matching lines as explained.

The item stays on the Refunds list, at any age, until an operator answers it with **It came back** or **Give up on it** (`POST /api/admin/gateway-receivables`, `disputes.manage`, a re-confirmed session and a reason). It closes in full, once: `gateway-receivable-settled:<ref>` credits `GATEWAY_RECEIVABLE` and debits `GATEWAY_CLEARING` or `DISPUTE_COST`. The other answer afterwards is 409 `ALREADY_SETTLED`.

### The bank's fee

**Decided** 28 December 2026 by the owner. **Enforced by** `lib/payments/dispute-fee.ts` and the unique `DisputeFee(disputeRowId, phase)`.

A dispute that goes past the first round can carry a `fee`, with a `phase` (`pre_arbitration` or `arbitration`), an `amount`, a `currency` and `reversed` ([fetch a dispute](https://razorpay.com/docs/api/disputes/fetch), read 28 December 2026). It is separate from `amount_deducted`. The webhook, the poll and the discovery walk all read it, and it is booked once per phase, whatever the dispute's status.

```mermaid
flowchart TB
  accTitle: Who pays a dispute fee
  accDescr: The expert pays when a session this payer held was confirmed as their absence or cut short by them. Otherwise the platform pays. A later ruling moves the fee once.
  F["Fee charged"] --> Q{"A session this payer held:<br/>expert absent or cut short<br/>by them, confirmed?"}
  Q -->|"yes"| E["The expert:<br/>a debt their next<br/>payouts pay"]
  Q -->|"no"| W["We pay:<br/>DISPUTE_COST"]
  E <-->|"a later ruling,<br/>once"| W
```

- **Whose session.** The host of the first such session, when this payment pays them. In a class or a webinar only a session the payer's own seat covers counts, up to the day the seat was released. A co-host who is not that host never pays.
- **An expert's fee** is an ordinary debt, so each payout still sends at least ₹250.00 ([debts](../40-payouts/05-org-payouts-and-clawbacks.md)). The expert is told when it is charged and when it is lifted.
- **A ruling that comes later** moves the fee once, by `reconcile-disputes`, within the hour. A change after that leaves it where it is.
- **Given back.** When `reversed` turns true, whoever bears it is credited. An expert who had already paid it from a payout is left in credit, and one item asks a person to send them the money.
- **Not booked.** A fee in another currency, one we cannot read, or a changed amount for a phase already booked writes one `ERROR` system event, `dispute-fee-unbooked:<disputeId>`. The dispute itself still settles.
- GST on the fee is booked as part of its cost, with no input credit claimed.

| Considered             | Why not                                              |
| ---------------------- | ---------------------------------------------------- |
| The expert always pays | Most disputes are not about anything the expert did  |
| We always pay          | The expert who missed the session caused the dispute |

**Example.** A learner disputes a ₹6,000.00 payment and the bank charges ₹3,540.00 for the final round. The expert was confirmed absent, so Dr `EXPERT_RECEIVABLE` 354,000 / Cr `GATEWAY_CLEARING` 354,000. We win and the bank gives it back: Dr `GATEWAY_CLEARING` 354,000 / Cr `EXPERT_RECEIVABLE` 354,000.

### What a loss reverses

`settleLostDispute` reverses `figure ÷ payment amount` of every share, rounded as one with the earlier refunds and losses, so two 1p losses reverse what one 2p loss does.

1. **Expert earnings** (held, batched, pending-trust or paid), by compare-and-swap, never past the share; one `ExpertEarningsReversal` row, cause `CHARGEBACK`. A plan's weekly shares bear it unpaid weeks first, paid last: on a ₹6,000.00 plan of four ₹1,200.00 shares with two paid out, a ₹3,000.00 loss takes the two unpaid shares and claws nothing back.
2. **A paid share** in a completed payout, unless an organisation funded the payment, becomes a receivable (`clawback:dispute:<id>:<payoutId>`) of the share reversed less the tax given back ([TDS](../40-payouts/06-tds-withholding.md)), and operations is paged with the net to collect.
3. **Host organisation earnings** the same way, clawing back a paid organisation payout.
4. **This dispute's holds** are released, so a partial loss leaves the rest payable.
5. **The money.** A card payment mirrors the booking journal in proportion (`chargeback:<disputeId>`), the rounding on `PLATFORM_FEE`, no GST line past the cutoff. An organisation-funded one is taken from its wallet, else booked as `ORG_RECEIVABLE`.
6. **Credit notes** for the lost amount, keyed to the dispute; a digital product sale loses its download.
7. **A referral reward** the payment vested loses its unspent balance ([credits](../20-ledger/07-referral-credits.md#6-a-lost-chargeback-after-vest)).

Goodwill given earlier does not shield the shares: ₹500.00 of goodwill and then a ₹6,000.00 loss on a ₹6,000.00 plan leave the expert ₹0, and what the goodwill had returned moves off `PLATFORM_GOODWILL` in the chargeback journal ([goodwill](04-released-seats-and-owed-refunds.md#goodwill-is-the-platforms-own-cost)).

| Funding                                 | Who loses                                                                                                                           |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Personal card                           | The cash is gone to the bank; the expert's share, GST and fee are reversed, and a share already paid out is the expert's receivable |
| Organisation wallet, invoice or licence | The funding organisation; shares are still reversed, but a paid share makes no expert receivable                                    |
| A host organisation's paid share        | The host organisation, as a payout clawback                                                                                         |

### The booking follows the money

In the same transaction (`applyDisputeVerdictToBooking`):

- **Won.** A paused plan resumes with its end moved out by the pause; a plan never paused is not extended.
- **Lost on a plan.** Placed sessions, an open proposal and free extra sessions ahead go back, the plan ends now and the plan-end pass refunds only what is undelivered and still held.
- **Lost on a class or webinar seat.** A refund already owed on the payment comes off by the bank's return first (an incident's is left alone), then the seat ends, the waitlist hears, and what is still owed for undelivered sessions is stamped. How that share is sized is in [released seats](04-released-seats-and-owed-refunds.md#3-a-released-seats-share).

### Worked example

Charlotte Brown paid ₹1,180.00 (118,000 paise) for Hannah Anderson's consultation on Thursday 14 January 2027. On Friday 15 January at 09:00 IST her bank opens a dispute. It is stored `NEEDS_RESPONSE`, and Hannah's unpaid earning of ₹800.00 is held; a refund request at 09:30 is refused. An administrator uploads the booking confirmation and submits, so it moves to `UNDER_REVIEW`. On Tuesday 26 January the gateway closes it with `amount_deducted` 59,000, a loss of one half. Hannah's earning is reversed by ₹400.00, the hold is released, and `chargeback:<disputeId>` posts:

| Account            | Debit                  | Credit                 |
| ------------------ | ---------------------- | ---------------------- |
| `PLATFORM_FEE`     | ₹100.00 (10,000 paise) |                        |
| `EXPERT_PAYABLE`   | ₹400.00 (40,000 paise) |                        |
| `GST_PAYABLE`      | ₹90.00 (9,000 paise)   |                        |
| `GATEWAY_CLEARING` |                        | ₹590.00 (59,000 paise) |

A consumer credit note for ₹590.00 is minted. Had Hannah already been paid, the ₹400.00, less tax given back, would be a receivable netted from her next payout.

### Holds a dispute was in the way of

An operator hold kept for a refund top-up cannot be released while a dispute is open. When the verdict settles, the hold of a top-up already settled inside a seat's refund is tried once more in the same transaction (`releaseTopUpHoldsAfterDisputeTx`). A top-up paid by hand still waits for **Lift the hold**, which also works on an earning the bank reversed in full: the hold ends and the earning stays `REFUNDED`. The events the release reads are never purged while the hold is active.

## 6. If a webhook is missed

`reconcile-disputes` (hourly, fail-closed lock) first polls Razorpay for disputes still open in our database: those due within seven days, with a third of the run kept for ones untouched for 24 hours, taken in turn. A changed status is adopted and settled in one transaction; a dispute it cannot link or map is flagged in `evidence` without moving. The poll stops starting disputes at half the run's start budget, so the discovery walk still runs.

The walk (`discoverGatewayDisputes`) covers what the poll cannot: a `created` event that never arrived, and a decided dispute that changed. It pages Razorpay's whole list (100 a page, 3 pages a run) from a checkpoint, because the list takes no time filter and a dispute has no update time, so past 300 disputes a new one is found when the walk next reaches it. A rate-limited list is retried twice, as for [refunds](./01-refunds.md#refunds-the-database-never-heard-of), and a failed run stores its last five reasons in `result.summary.errors`, or in `errorLog` if it threw.

| Listed dispute                                | What the walk does                                                                      |
| --------------------------------------------- | --------------------------------------------------------------------------------------- |
| No row                                        | Calls the created handler once, which records, holds and, if decided, settles           |
| A row in another status                       | Calls the updated handler, the webhook's own compare-and-swap                           |
| Listed `open`, stored `UNDER_REVIEW`          | Left alone: the list may be older than the row; a real re-open comes by webhook or poll |
| Decided row, another status or a later phase  | Records the one `ERROR` event and changes nothing                                       |
| Same status, row holds no figure the list has | Fills the figure                                                                        |
| A fee, or its return, the books do not hold   | Books it                                                                                |
| No payment row, or one still `PENDING`        | Nothing is written; reported by id (`reconcile-disputes:discovery-unknown-payment`)     |

A dispute closed with a deduction settles like a loss, but its row stays `CLOSED`. The walk writes through the two handlers only. A hand-over that costs a gateway read and ends deferred waits 6 hours, at most 5 a run and 100 remembered, forgotten after 7 days untried (`…-not-attempted` lists what a run skipped). A hand-over that throws is retried up to 3 times, then reported under `…-discovery-failing` and retried after about 7 days (`…-failing-unremembered` when 100 ids are already held). Two cut runs in a row raise a finding.

## 7. Invariants

| Rule                                                            | Enforcer                                                           | Test                                                                    |
| --------------------------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Only legal status moves are recorded                            | `isLegalDisputeTransition`; compare-and-swap                       | `__tests__/payments/dispute-status.test.ts`                             |
| A verdict settles once, by either path                          | the status CAS; `chargeback:<disputeId>`; unique credit notes      | `__tests__/payments/reconcile-disputes-cas.test.ts`                     |
| One dispute is one row, however it arrived                      | unique `Dispute.disputeId`; one pair of handlers                   | `__tests__/db/booking/gateway-dispute-discovery.db.test.ts`             |
| A live dispute blocks refunds and payouts                       | `REFUND_BLOCKED_BY_DISPUTE`; `DISPUTE_GATED_PAYMENT_WHERE`         | `__tests__/payments/dispute-payout-block.test.ts`                       |
| A loss reverses at most what is left of the sale                | `splitOnSale`, `raiseTakenTwice`                                   | `__tests__/db/booking/dispute-lost-paid-payouts.db.test.ts`             |
| Money taken twice is booked once and closed once                | `openGatewayReceivable`, `settleGatewayReceivable`                 | `__tests__/db/booking/gateway-receivable.db.test.ts`                    |
| A bank fee is booked once per phase and moves once              | `recordDisputeFee`, `followDisputeFeeFaults`                       | `__tests__/db/booking/dispute-fees.db.test.ts`                          |
| A top-up or an invoice payment the bank takes is owed again     | `updateReceiptDispute`, `assertNoDisputedMoneyOwed`                | `__tests__/db/enterprise/receipt-disputes.db.test.ts`                   |
| A partial loss never over-reverses a share                      | `applyCappedEarningReversal`                                       | `__tests__/payments/dispute-earnings-hardening.test.ts`                 |
| A refund never exceeds what the bank left                       | the recorded `deductedAmountPaise`                                 | `__tests__/payments/dispute-deduction-balance.test.ts`                  |
| No figure, no booking; the figure settles once                  | `settleDisputeVerdict`, `fillUnrecordedDeduction`                  | `__tests__/payments/dispute-terminal-change-and-zero-deduction.test.ts` |
| An owed refund is not sent or cleared while a figure is missing | `awaitsDisputeFigure` in the drive and in the refund's transaction | `__tests__/payments/refund-owed.test.ts`                                |
| No session is placed on a frozen booking                        | `bookingIsFrozen` inside each placing transaction                  | `__tests__/booking/plan-dispute-freeze.test.ts`                         |
| A paid share lost to a chargeback is recorded as owed           | `Dr EXPERT_RECEIVABLE` with the page                               | `__tests__/payments/dispute-expert-clawback.test.ts`                    |

## Where in code

- `app/api/webhooks/utils.ts`: `handleDisputeCreated`, `handleDisputeUpdated`, `settleDisputeVerdict`, `settleLostDispute`, `recordDisputeDeductionTx`, `applyB2cChargebackReversal`, `applyOrgChargeback`.
- `lib/payments/dispute-status.ts`, `dispute-guard.ts`, `dispute-taken-twice.ts`, `core/razorpay-disputes.ts`, `lib/booking/dispute-freeze.ts`.
- `lib/payments/receipt-dispute.ts`, `receipt-dispute-notices.ts`, `wallet-dispute.ts`: an organisation's money. `lib/payments/dispute-fee.ts`: bank fees. `lib/payments/ledger/gateway-receivable.ts`: money taken twice.
- `app/api/payments/disputes/route.ts`, `app/api/admin/disputes/[disputeId]/` (`route.ts`, `deduction/route.ts`).
- `scripts/disputes/reconcile-disputes.ts`, `lib/payments/discovery/dispute-discovery.ts`, `lib/support/sla-sweep.ts`.

## Related

[Refunds](01-refunds.md), [released seats and owed refunds](04-released-seats-and-owed-refunds.md), [earnings lifecycle](../40-payouts/02-earnings-lifecycle.md), [postings](../20-ledger/04-postings.md).

## Deprecated & Superseded Approaches

Delete any code that writes `Dispute.status` without a compare-and-swap, treats a `closed` event as live, documents a response by a `comments` field Razorpay does not send, books a loss with no figure at the whole disputed amount, or treats a closure with no figure as won. A figure once netted only refunds recorded during the figure wait, and a released seat's share was once measured without a session's still-owed marker, so a ban during an open dispute could return too much; one share function and the netting of every held top-up replaced both. Money taken twice was once only listed, a dispute on a top-up or an invoice payment once waited for a booking payment that never came, and a dispute's fee was once not read.
