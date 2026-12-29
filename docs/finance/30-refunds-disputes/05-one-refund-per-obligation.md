---
title: One refund per obligation
type: explanation
audience: engineers changing a door that refunds a session, a seat or a held top-up
status: live
last-reviewed: 2026-12-24
---

# One refund per obligation

One payment can owe several things at once: session 3, session 5, a released seat's share, a held top-up. This page says which of them a refund pays, so each is paid once and none is forgotten. How a debt is stamped and driven is on [released seats and owed refunds](04-released-seats-and-owed-refunds.md).

Every rupee of a refund is attributed once, by one function, `refundPaidForPaise` in `lib/booking/class-series.ts`: the whole amount when the refund's own key names the obligation, or else what its record says it settled, the top-ups it paid and the session part it paid.

## Which debt a refund pays

Look for the refund's own key: it decides whether the owed marker is touched.

```mermaid
flowchart TB
  accTitle: What a hand refund does to the owed marker
  accDescr: Goodwill and a refund whose key names another obligation leave the marker owed. A refund for the same key or session number, a plain refund, a support remedy and a session of a plan's close settle it.
  R["Operator sends a refund"]
  G{"Marked goodwill?"}
  K{"Its key names one<br/>obligation?"}
  S{"The marker's key, or the<br/>same session number?"}
  P{"A session of a plan or a<br/>consultation that closed?"}
  L["Marker stays owed<br/>and is sent on its own"]
  D["Marker settled,<br/>as far as the refund goes"]
  R --> G
  G -->|"yes"| L
  G -->|"no"| K
  K -->|"no, or a support remedy"| D
  K -->|"yes"| S
  S -->|"yes"| D
  S -->|"no"| P
  P -->|"yes, a part of the close"| D
  P -->|"no"| L
```

A key names one obligation (`paysOnlyItsKey`) when it is for one session, an incident, a seat's release, or a share left to a person. `namesSameObligation` compares two keys: the same key, or the same session number, its original and its make-ups alike. A plan's or a consultation's close owes its undelivered sessions together, so a refund of one of them settles that part. A whole credit restoration settles everything.

**Example.** Charlotte Brown's ₹8,000.00 class seat has eight sessions, and ₹1,000.00 is owed for session 3. An operator refunds session 4 under its own key. Session 3's ₹1,000.00 is still owed, the sweep sends it, and she has ₹2,000.00 for two sessions.

## A held top-up

A refund sent from a top-up's row names it (`paysTopUp`). In the refund's own Serializable transaction, the owed refund it settles first comes off, and what is left is refused when it is more than the top-up still owes: 409 `REFUND_QUOTE_CHANGED`, "What this top-up still owes has changed. Open the refund again." Two people who send the same row therefore send one refund, and a repeat of the same click answers the refund it made. A refund names a session or a top-up, never both (400 `INVALID_BODY`), and a full refund names no top-up.

## A part of one class session

Issue refund on a named class session returns that session's share. A figure that settles all the session still owes goes under the session's key; a smaller one goes under `ops:<uuid>` and records `paysSession`, so the key stays free for whoever returns the rest. `sessionOutstandingPaise` is the one answer to what a sold session still owes (its price less the parts returned, nothing once a refund under its key, an incident's or an owed refund has it), and a refund past it is refused inside the refund's transaction (422 `AMOUNT_OVER_SESSION`), so two people never pass the price. On an ₹8,000.00 seat of eight, after ₹250.00 of session 3 was returned the learner is offered ₹750.00 and ₹751.00 is refused. A part refunded while that session is already owed settles the debt first.

## Sessions a class's early end gave back

When a host [ends a class early](../../booking/08-cancellation-flow.md#a-class-its-host-ends-early), each seat is paid for every session not held in one sum under the class-end key, which names no session. Those session numbers are paid from then on, also while that sum is still owed: a refund of one of them is refused with 409 `SESSION_ALREADY_REFUNDED` (`readReturnedByEarlyEnd` in `lib/booking/session-number-refunds.ts`).

| Session                                                                 | After the end                                          |
| ----------------------------------------------------------------------- | ------------------------------------------------------ |
| Held, whether or not a later verdict voids it                           | Keeps a refund of its own                              |
| Not held                                                                | Paid by the end's sum, so refused                      |
| Refunded on its own before the end; the refund failed before the end    | Paid by the end's sum; its row leaves the queue        |
| Refunded on its own before the end; the refund failed at the bank later | Was left out of the sum, so an operator sends it again |

**Example.** The same seat, two sessions held: the end pays ₹6,000.00. A refund of session 5 is refused; ₹1,000.00 for session 2, found ruined later, is sent.

## A session returned closes its room

A class session returned in full, or owed, also closes that session's room to the seat ([joining a room](../../stream/20-video/02-joining-and-access.md#the-seat)). Both read the same answer, so a new way to return a session closes its room too.

## Money owed back stops a payout not yet sent

**Decided** 29 December 2026 by the owner. **Enforced by** `cancelOpenPayoutsForPayments` (`lib/payments/payouts/cancel-open-payouts.ts`), on both rails.

When a chargeback opens, a refund falls due, is sent by hand or is left to a person, or staff hold the pay for a complaint, every payout that holds the booking's pay is cancelled unless its request to the bank has started. That covers a PENDING or APPROVED payout and a PROCESSING one that is only prepared (`UNSENT_EXPERT_PAYOUT`, `UNSENT_ORG_PAYOUT`). Only that booking's pay waits: a chargeback, a complaint or a person's item holds it, and an owed or pending refund keeps it out of the next batch. The payout's other earnings return to READY and go with the next payout. The tax staged on a prepared payout, its place under the daily caps and the debt it recovered are given back.

For example, a ₹3,600 payout holds ₹1,200 of booking A and ₹2,400 of booking B, and booking A is disputed before the send. Nothing is sent, ₹1,200 is held, and ₹2,400 goes with the next payout.

Every refund goes through one stop, `stopPayoutsForRefundTx`: when a gateway refund is reserved, and before a refund, a credit return or [goodwill that covers a debt](01-refunds.md) takes the shares. A goodwill refund takes none: it only moves that pay to a later payout. So it covers every door, staff's and the automatic ones, and a payout is never left short by a refund. For example, staff refund booking A's learner in full while the ₹3,600 is prepared. Nothing is sent; once the refund goes through, the ₹1,200 is taken back and ₹2,400 is paid next. If the gateway refuses the refund, the next payout is ₹3,600 again.

The cancel and the send's start mark write the same payout row by compare-and-set, so one of them wins ([the lock order](../../booking/30-pay-for-a-session-not-held.md#the-lock-order)). A payout being created while the money falls due is ordered against it by the payment's row, so it either leaves that booking out or is cancelled too. A payout whose send has started keeps all its earnings, and what is then lost comes back as a clawback. An open payout that was claimed before (`retryCount` above zero) or carries a gateway payout id may have reached the gateway, so it keeps its earnings too and is reported in one `OPEN_PAYOUT_NOT_CANCELLED_MAY_BE_IN_FLIGHT` system event; the claim gate holds it while money is owed back.

## A payout claimed earlier waits

A refund [left to a person](../40-payouts/02-earnings-lifecycle.md#a-refund-left-to-a-person-holds-the-money) holds an unbatched earning and stops a payout not yet sent (above). A payout an earlier run had already claimed keeps its earnings, so the send gate of both rails also reads the open items itself (`awaitsPersonsAnswer` in `lib/payments/payouts/person-answer-gate.ts`): a released seat's, a class end's or a missed session's share, a class or webinar seat's credit return, or a held top-up with money left to send. The payout waits as for an owed refund and goes, once, when they are answered.

The send's transaction also locks the payout's earnings (`lockEarningsForSend`), and a door that writes an item writes them too (`holdForPersonsAnswer`). So an item that commits while the send decides is read before anything is sent. One written after the request has started is too late to hold the payout: the item stays for a person, and its refund is taken back from the payee as a clawback. A payout already sent once and still unanswered past its retry window goes to finance, as it does for any other hold ([failed and lost payouts](../40-payouts/07-failed-and-lost-payouts.md)).

## Where in code

- `lib/payments/operations/`: `refund-purpose.ts` (which keys name an obligation), `refund-owed.ts` (`claimOwedMarker`), `top-up-attribution.ts` (`paysTopUpsTx`, `paysSessionTx`).
- `lib/booking/session-number-refunds.ts`: what a session number got back, for doors, rooms and the queue.
- Tests: `__tests__/db/booking/top-up-attribution.db.test.ts`, `__tests__/db/booking/class-session-shares.db.test.ts`, `__tests__/db/booking/payout-person-answer.db.test.ts`.

## Deprecated & Superseded Approaches

An operator's refund of any session used to settle whatever the payment owed, and a refund larger than its top-up recorded only the part that fitted. Delete any reader that matches a refund to a debt by its outer key alone.
