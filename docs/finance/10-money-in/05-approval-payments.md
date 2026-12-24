---
title: Approval payments
type: explanation
audience: engineers changing request-for-approval booking or pay links
status: live
last-reviewed: 2026-12-24
---

# Approval payments

Two bookings are paid through a pay link instead of at checkout: a consultation that an expert approves before payment, and a paid trial, whose order is created when the learner books it. A subscription never gets one. It is charged at checkout, and approving or allocating a paid subscription with no successful payment is refused (`SUBSCRIPTION_UNPAID`). Capture is the same as for checkout ([capture confirmation](02-capture-confirmation-and-webhooks.md)).

## 1. The request's states

Look for the ways out of `APPROVED_PENDING_PAYMENT`.

```mermaid
stateDiagram-v2
  accTitle: Consultation request with payment after approval
  accDescr: A request is approved straight away when paid or free, otherwise awaits payment. It can then be paid, lapse, be withdrawn, be declined or be moved.
  [*] --> PENDING: request sent
  PENDING --> APPROVED: paid or free
  PENDING --> APPROVED_PENDING_PAYMENT: unpaid
  PENDING --> REJECTED: declined
  PENDING --> EXPIRED: unanswered 48 h
  APPROVED_PENDING_PAYMENT --> APPROVED: capture
  APPROVED_PENDING_PAYMENT --> EXPIRED: window lapsed
  APPROVED_PENDING_PAYMENT --> CANCELLED: withdrawn
  APPROVED_PENDING_PAYMENT --> REJECTED: declined
  APPROVED_PENDING_PAYMENT --> PENDING: moved
```

Which arm an approval takes is decided inside the approving write's `WHERE` (`SETTLED_CONSULTATION` and `UNPAID_CONSULTATION` in `lib/booking/approve-request.ts`), so an approval cannot confirm a booking nobody paid for. Every writer that approves then calls `mintApprovalPaymentAfterCommit`. A request can be moved back to `PENDING` only once no order is live, so a capture cannot land on a moved booking. A withdrawn approval ends `CANCELLED` and not `EXPIRED`, because the expert ended a link that was still payable. A paid trial has its own states: `AWAITING_PAYMENT`, then `SCHEDULED` on capture or `CANCELLED` if unpaid.

## 2. Creating the link

The order of the writes matters: the row exists before Razorpay is asked, so every order has somewhere to land.

```mermaid
sequenceDiagram
  accTitle: Creating a pay link
  accDescr: Under a lock the row is written with a placeholder, the order is created, and the row is filled by compare-and-set. A gateway failure expires the row and a lost fill tombstones the order.
  participant A as Approval
  participant M as Mint
  participant D as Postgres
  participant G as Razorpay
  A->>M: after the approval commits
  M->>M: lock the request
  M->>D: PENDING row, premint_ intent
  M->>G: create order naming the row
  alt gateway fails
    M->>D: row EXPIRED
    M-->>A: mint failed
  else order created
    M->>D: fill order id (CAS)
    alt row already taken
      M->>D: tombstone this order
      M-->>A: 409 PAYMENT_ALREADY_EXISTS
    else filled
      M-->>A: order id, expiry
      A->>D: store the link, send it
    end
  end
```

`createApprovalPaymentIntent` (`lib/payments/operations/approval-payment.ts`) holds `approval-payment-mint:<kind>:<id>` for 30 s. The order's first note is `familiarisePaymentId`, so a capture can find the row even if the fill never happened. The payment is tied to the request's existing appointment, so capture confirms that one and creates no second. The fill also re-reads the expert's standing, so a rejection during the gateway call retires the order. If the request can no longer take the link, the order is expired the same way (`reconcileOrphanedPayLink`).

**Calling it again** is safe:

| What it finds                              | What it does                          |
| ------------------------------------------ | ------------------------------------- |
| A live order at the same price and tax     | Returns it                            |
| A live order at other figures              | Creates a new order into the same row |
| A dead row, request still awaiting payment | Creates a new order into the same row |
| A dead row, request already ended          | Refuses: the learner must ask again   |
| A `SUCCEEDED` payment                      | Refuses (`ALREADY_PAID`)              |

The stored link is Razorpay's order id. The learner opens it at `/checkout/pay/[paymentId]` (`lib/payments/pay-page.ts`), which shows only their own payment. It opens a live order, moves to a newer one, creates a new one for a dead order while the request still waits, or says why nothing can be paid. A capture on a booking that never confirmed reads as refunded, not paid. The page also collects the buyer's GST state if the payment has none.

### What the link charges

The price is the one agreed when the request was made (`agreedPricePaise`), not the plan's price today, plus GST through `deriveCheckoutAmount`. No discount code and no referral credit apply. A row from before the column is priced from the plan, and `freezeConsultationPrice` and `freezeTrialPrice` stamp such rows before a plan edit. CHECKs `consultation_agreed_price_valid` and `trial_agreed_price_valid` bound the value. An expert who is not verified gets no new link (`EXPERT_NOT_VERIFIED`).

### Why a pay link charges the same GST as checkout

**Decided** 19 September 2026. **Enforced by** `priceWithTax()` in `approval-payment.ts`, which calls `deriveCheckoutAmount`.

Pay links once charged the list price with no tax, so one product had two prices, and the invoice and GST register read a tax of zero. Discount and referral-credit parity on pay links was left out on purpose.

**Example.** Priya Anderson requests Hannah Anderson's session at ₹500.00 (50,000 paise). Hannah then raises the plan to ₹2,000.00 and approves. With the platform GST-registered, Priya's link is ₹590.00 (59,000 paise).

## 3. Time and expiry

The window is 24 hours (`APPROVAL_PAYMENT_EXPIRATION_HOURS`) but ends at least 15 minutes before the first session. If less than 30 minutes would remain, no link is created and the approval is lapsed (`TOO_CLOSE_TO_START`). A trial's link never outlives `Trial.paymentDueAt`. The same deadline is Razorpay's capture window.

| Job or action              | What it does                                                                       |
| -------------------------- | ---------------------------------------------------------------------------------- |
| `abandoned-payments`       | One reminder when 12 hours remain; lapses a request whose order is past its window |
| Expert "remind"            | Re-sends the live link, once in 24 hours, under its own email type                 |
| Expert "withdraw approval" | Lapses the request now, as `CANCELLED`                                             |
| `expire-unpaid-trials`     | Cancels a trial past `paymentDueAt`                                                |
| `expire-stale-requests`    | Backstop: expires approvals unpaid for 7 days, and subscriptions `PENDING` for 30  |
| Moderation rejects expert  | Closes unpaid links whose order holds no live payment                              |

A lapse (`lapseApprovedRequest`) moves the request by compare-and-set with "no successful payment" in its `WHERE`, releases the held times and expires the open order. A link re-created since the job read the row makes it miss. The lapse does **not** ask Razorpay first, even though the checkout pass of the same job does. A payment captured but not yet delivered to us therefore lands on an `EXPIRED` row and is refunded.

For a consultation, the 24 hours are enforced by the job, not by the pay page: until the job lapses the request, opening the page creates a fresh order with a fresh window. An expert who is merely not yet verified keeps a live order until its window ends, and pausing bookings does not affect an approved link.

**Example.** Grace Anderson approves Olivia Anderson's ₹1,500.00 consultation on Monday 11 January 2027 at 11:00 IST. With GST the link is ₹1,770.00 (177,000 paise), payable until Tuesday 11:00 IST. A reminder follows around 23:00 IST on Monday. A payment at 10:59 IST confirms the session. If Olivia does not pay, the next run after 11:00 releases the time and marks the request `EXPIRED`, and money arriving after that is refunded.

## 4. What an unpaid order gives back

### Why a lapsed or re-created order gives back what checkout consumed

**Decided** 20 November 2026 by the owner. **Enforced by** `expirePendingPaymentsInTx` (in the lapse) and `claimRowForRemint` (in the mint), both inside the status change.

A learner can pay partly with credit or a code at checkout and be approved while that order is still open. Its amount cannot match the link's, so a new order replaces it. Without the give-back, the credit stayed on the dead order and the code use stayed counted.

| Considered                                | Why not                                    |
| ----------------------------------------- | ------------------------------------------ |
| Keep the credit and code on the new order | It charges the full price and uses neither |
| Move them to the old order's dead row     | They are stranded there                    |

The rules:

- Each give-back happens once, only for the order whose compare-and-set moved.
- The re-created order returns credit and code use and clears the welcome discount, which frees the buyer's one welcome slot. It keeps the referral attribution, so paying it still counts as the first purchase (`claimRowForRemint`). Programme engagement is returned when the request lapses.
- A credit that had already expired stays spent. A refund the platform raises for a late capture restores it; one the buyer asks for, or one made in the Razorpay dashboard, does not ([credit refund rules](../20-ledger/07-referral-credits.md#5-refunds-and-restoring-credits)).
- Orders that lapsed before this rule were not repaired.

**Example.** Charlotte Brown books a ₹1,000.00 consultation with ₹200.00 of credit and a 10 % code, does not finish paying, and Hannah approves. The new link is ₹1,000.00 (GST unregistered). Her ₹200.00 returns with its old expiry and the code's use count drops by one. A payment on the old order afterwards is refunded, and nothing is returned twice.

## Where in code

- `lib/booking/approve-request.ts`, `lapse-approved-request.ts`, `pay-link-persist.ts`, `remind-payment.ts`, `lib/trials/pay-link.ts`.
- `lib/payments/operations/approval-payment.ts`, `lib/payments/pay-page.ts`, `lib/payments/constants.ts`.
- `scripts/payments/cleanup-abandoned-payments.ts`, `scripts/appointments/expire-stale-requests.ts`, `scripts/trials/expire-unpaid-trials.ts`.
- Tests: `__tests__/payments/approval-path-correctness.vt.test.ts`, `__tests__/db/booking/lapse-returns-what-checkout-consumed.db.vt.test.ts`, `approval-remint-returns-what-checkout-consumed.db.vt.test.ts`.

## Deprecated & Superseded Approaches

Delete any trace of a 48-hour pay link, an order created inside the approval transaction, a Redlock lock, a Stripe checkout URL, a pay link priced from the plan's current price, or a lapse that resets a request to `PENDING`.
