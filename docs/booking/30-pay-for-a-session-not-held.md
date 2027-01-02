---
title: Pay for a session not held
type: reference
audience: engineers changing session outcomes, earnings, refunds or payouts
status: live
last-reviewed: 2026-12-29
---

# Pay for a session not held

A class pays its expert per session held and a mentorship per week of sessions held, seven days later. A session can be ruled not held after its pay was released. This page says what happens to that pay, on the expert's earnings and on the organisation's alike. The learner's refund never depends on it. The short version is in [rules at a glance](./29-rules-at-a-glance.md).

## Pay the bank does not have is taken back

The share loses its date and returns to `PENDING` when it is available or in a payout whose send has not started, claimed or not (`UNSENT_EXPERT_PAYOUT`, `UNSENT_ORG_PAYOUT` in `lib/payments/payouts/unsent-payout.ts`). A share frozen by a hold stays `HELD`; its `preHoldStatus` becomes `PENDING`, so it is not available when the hold ends. That payout is cancelled and its other shares are available again. A claimed one also loses its place under the daily caps, its tax stamp and the debt it had recovered. A chargeback, a refund, a support hold and an item a person must answer stop a payout the same way ([the rule](../finance/30-refunds-disputes/05-one-refund-per-obligation.md#money-owed-back-stops-a-payout-not-yet-sent)).

The cancel and the send's start mark (`markExpertSendStarting`, `markOrgSendStarting`) are compare-and-sets on the same payout row, so one of them wins. Example: ₹1,200 is claimed on Friday at 10:00, and its session is ruled not held a second later, before the request to the bank. Nothing is sent, and the next payout leaves it out. Had the request started first, the ₹1,200 would stay in it.

## Shares are placed by count, not by number

`placeShares` gives each payee's shares the sessions that stand. The shares already sent take the first places, whatever their `cycleOrdinal`; the unsent ones follow in order. So a share paid out of turn, while a lower one was held, counts. Example: sessions 1 and 2 were held, share 2 was sent and share 1 is on hold. Session 2 is voided: one session stands and one share was sent, so share 1 loses its date.

A sent share past the standing sessions loses its date too. If its payout then fails or comes back, `returnExpertShares` and `returnOrgShares` hand it back as `PENDING`, not `READY`, so the next batch does not pay it.

## A learner who left

Their seat keeps paying for the sessions they had. When one of those is ruled not held, that many of the seat's unsent shares have no date until the session is refunded, settled or ruled held (`ownSessionsWaiting`). That includes a session voided before they left whose verdict was not confirmed yet; one confirmed by then was in the refund they left with. What a late cancellation left the class stays. Example: ₹1,200 for session 1 and ₹600 kept from session 2; voiding session 1 takes back ₹1,200 and leaves ₹600.

The learner gets that session's price back once the void is final: a verdict against the expert when it is confirmed, any other at once (`oweReleasedSeats` in `lib/booking/released-seat-outage.ts`). It is sent once, under the session's own key. A ban, a lapsed conduct removal or a lost payment dispute counts a void nobody confirmed as attended and leaves it to that confirmation. Example: of four sessions one was held, one is an unconfirmed absence and two are ahead. A ban refunds ₹3,000; the absence's ₹1,200 waits, then ₹1,500 goes back if it is confirmed, or the expert is paid if it is ruled held. On a class cancelled as a whole, what the expert missed stays with staff (`lib/booking/cancelled-class-miss.ts`).

The organisation's share of that seat is dated seven days from the release job's next run after the learner is gone, and released on that date while the class runs on (`LEFT_CLASS_SEAT` in `lib/payments/payouts/left-class-seat.ts`). Those sessions were held, so the share is earned, and the expert is paid for them on the same basis. It has no date while a session the learner had waits for its verdict or its refund. Example: they keep session 1 (₹1,500) and leave on 4 January; the organisation's ₹300 is released on 11 January, with three sessions still ahead.

A seat that waits stays undated, so it is read again on every pass. Each run of the job takes the next classes after the last one it reached (its stored checkpoint) and then starts over, so waiting seats never keep it from the classes behind them.

## Pay the bank already has goes by fault

**Decided** 28 December 2026 by the owner. A refund whose key names one session reads why it was not held (`sessionMissOf`):

- **The expert was absent or cut it short**, and every refund that names no session (a cancel, a dispute, support): the share comes back, from unsent shares first and then as a debt taken from later payouts, each of which still sends at least ₹250.
- **Any other cause:** the share the bank had when the session was voided stays with its payee (`splitReversal`): no reversal row, no tax given back, no debt. One journal, `kept-pay:<refund>:<share>`, moves its cost from `PLATFORM_FEE` to `PLATFORM_GOODWILL`. Later reversals and dates read that journal, so the share gives nothing more (`lessKept`) and is not counted for another session.

Example: ₹1,200 for session 1 was paid and a platform problem voids session 1; sessions 2 to 4 are held. The learner gets ₹1,500, and the expert is paid four shares, one at the platform's cost. Had the expert cut session 1 short, they would be paid three.

A refund at a plan's end or on a cancel prices many sessions at once and names none, so it takes sent pay back as before.

A ruling on one session of a closed plan can send the sponsor organisation nothing and only its member money, for a session past the limit. It goes by the same rule (`takeSharesOfClose`): lost to a platform problem, the expert keeps pay the bank already had; missed by the expert, it comes back.

### The part that earlier goodwill covered

Goodwill staff already gave can use up money the refund owes. `coverWithGoodwill` takes that part from the shares by the same rule, and its key names the session. A second part of one session stays on the share its first part was left on. Example: ₹3,000 for two sessions, ₹2,400 sent to the expert, ₹2,000 of goodwill, then an outage voids one session. The learner gets the last ₹1,000 in cash and goodwill covers ₹500. Of the session's ₹1,200, ₹800 falls on the cash and ₹400 on the ₹500; the expert keeps both, and the platform bears ₹1,200 on top of the ₹1,500 of goodwill nobody owed.

### When that payout fails

The platform bears the share only while the bank has it, and the payee never owes it. A payout marked failed can still be confirmed by the bank later, and a completed one can come back. Each step posts one journal, on both rails. Example, with ₹4,800 sent, ₹1,200 of it borne by the platform:

| The payout                       | Journal                    | Borne by the platform | Owed to the expert | The expert owes |
| -------------------------------- | -------------------------- | --------------------- | ------------------ | --------------- |
| is at the bank                   | `kept-pay:`                | ₹1,200                | ₹4,800             | ₹0              |
| fails, or comes back             | `kept-pay-returned:`       | ₹0                    | ₹3,600             | ₹0              |
| failed, then is confirmed        | `kept-pay-again:`          | ₹1,200                | ₹0                 | ₹0              |
| was confirmed late, then is back | `kept-pay-again-returned:` | ₹0                    | ₹3,600             | ₹0              |

The first failure reverses the share, and a reversal is never undone, so a late confirmation pays the platform's part into the payable instead (`bearKeptPayAgain`). Only the rest of the difference is a debt: a share reversed for the expert's own miss, or one another payout has paid.

**The session is lost after the payout failed** (decided 29 December 2026 by the owner). Its share is taken back as unsent, in its own journal `kept-pay-failed:<refund>:<share>` that names the failed payout. If the bank then confirms that payout, the cause decides, as the session is ruled at that moment: the platform bears a session its own problem lost, and one the expert missed is their debt. The shares of the payout that had paid for the session give first, so the expert ends with what they would have had without the failure.

Example: ₹4,800 for four sessions is marked failed. Session 4 is then lost to an outage and session 3 cut short by the expert, and the bank confirms the ₹4,800. The platform bears ₹1,200 and the expert owes ₹1,200. If the bank hands it back later, both end and the expert is owed ₹2,400.

The part is journalled whoever is at fault, and that payout's shares give first either way, so the ruling can still change before the bank answers.

A share knows only the last payout that released it. When a second payout carried it and failed too, only a confirmation of the second one is borne.

## Staff correct whose fault it was

**Decided** 29 December 2026 by the owner. The refund may already have run when staff change who lost the session, or when an incident is declared over it. The money then follows the later ruling, in the ruling's own transaction, and ends as if that ruling had been the first one (`followSessionRuling`, `followCorrectedFault`). The learner's refund does not change.

```mermaid
flowchart TB
  accTitle: Where a session's pay goes when the ruling changes
  accDescr: When the bank already had the session's pay, a ruling that blames the platform makes the platform bear it, and one that blames the expert makes them bear it, from unsent shares first and then as a debt. The ruling can change any number of times. Pay the bank never had moves nothing.
  Q{"Did the bank have<br/>this session's pay?"}
  Q -->|"no"| N["Nothing moves"]
  Q -->|"on its way"| R["The change is refused<br/>until the bank answers"]
  Q -->|"yes"| P["Our problem:<br/>we bear it"]
  Q -->|"yes"| E["The expert's fault:<br/>unsent shares first,<br/>then a debt"]
  P <-->|"corrected"| E
```

Example, ₹1,200 for the session, before tax:

| First ruling      | Corrected to      | What moves                                                                                 |
| ----------------- | ----------------- | ------------------------------------------------------------------------------------------ |
| the expert's      | ours              | A ₹1,200 debt disappears, and the platform bears it                                        |
| the expert's      | ours              | A later payout had recovered it: staff send ₹1,200 and press **I sent it**                 |
| the expert's      | ours              | The refund had taken a later share instead: the same ₹1,200 is sent, that share stays gone |
| ours              | the expert's      | An unsent share of the booking gives ₹1,200                                                |
| ours              | the expert's      | Every share was sent: the expert owes ₹1,200                                               |
| ours, then theirs | back to the first | The same amount moves back, as often as it changes                                         |

- **How it is kept.** A refund that takes such pay records it (`session-pay:<refund>`), because an earning's reversal is never undone. Each part then moves by its own journals, which name the refund, the share and the payout and carry the number of the change: `kept-pay-given-…` to the platform, `kept-pay-owed-…` to the payee. Pay the platform had kept ends with `kept-pay-corrected:`, and what the shares give is `kept-pay-taken:`. The same ruling again moves nothing.
- **What was paid back already.** It is a credit on what they owe, and [staff send it](../finance/30-refunds-disputes/06-organisation-disputes-and-bank-fees.md#a-returned-fee-already-paid). An unsent payout that holds the debt back is cancelled first, so money that never left is not sent by hand.
- **Staff limits.** The pay it moves counts like a refund: above ₹5,000 on one payment, or past ₹30,000 in 24 hours with their refunds, an admin decides it ([how](../finance/70-operations/08-staff-refund-limits.md)).
- **Tax** moves with the pay, in the current quarter ([how](../finance/40-payouts/06-tds-withholding.md#a-corrected-ruling)).
- **The payout comes back later:** the platform's cost ends and the shares wait again. **It is confirmed late:** the ruling of that moment counts, and a later one moves it again.
- **A consultation cancelled for the expert's absence** follows an incident found over it, when the incident covers every session the claim cancelled. The strike stays for staff to look at.
- **An organisation's share** follows the same way.
- The expert, or the organisation's billing people, get a bell with the session's day and the amount, and an email when they owe.
- A session refunded before this rule recorded nothing, so correcting it from the expert's fault moves no money.

## A second refund waits for the first

**Decided** 28 December 2026 by the owner. One refund at a time owns a payment's owed marker. A session's refund that falls due meanwhile waits: the transaction that would make the ruling final rolls back whole (`heldMarkerRefusal`). The sweep leaves the verdict as it was and tries again on its next pass (`waitsForOtherRefund`). A person is told the outcome was not changed and to try again in a few minutes. If the first refund is stuck, staff are already alerted to it.

Example: the expert cancels a plan and ₹24,000 is being sent. Session 8's absence would be confirmed now, but stays unconfirmed. The next pass after the ₹24,000 is done confirms it, records the strike and sends its ₹1,500.

A plan paid in referral credit cannot be split, so one session's credit is a person's to return. When that session is found not held after the plan ended and its shares were dated, the item holds them until it is answered (`queuePartialCreditReturn`), out of any payout whose send has not started. Example: ₹3,600 is claimed when the fourth session is ruled missed; nothing is sent, and the ₹3,600 waits for the answer.

## The lock order

The booking's tranche lock (`lockPlanTranches`), the `Payment` rows, the unsettled payouts that hold their shares (`lockPayoutsOf`), then the shares of those payments and payouts together (`lockShares`), each in id order.

Every door that moves a payout (the claim, a rejection, a failure, a completion) writes the payout first and its earnings after, so a door that starts from a payment does the same: `lockBookingPayments`, `cancelOpenPayoutsForPayments`, `holdForPersonsAnswer` and the send's staging (`lockEarningsForSend`). Linked rows are read again after locking. A batch that claimed a share in between made a payout nobody had locked; it is taken only while free (`SKIP LOCKED`), otherwise the door answers `PAYMENT_BUSY` and changes nothing. Payout rows are locked `FOR NO KEY UPDATE`, so a refund writing a reversal row that names the payout never waits.

A mint (the weekly batch, "Get paid now", a failed payout's retry, an organisation's batch) also takes the payments it pays for first, in id order (`lockPaymentsForMint`, `FOR KEY SHARE`), then claims their shares. A refund, a chargeback and a support hold lock the same row, so the later one waits. A mint that waited picks again and leaves that booking out; a door that waited finds the new payout and cancels it. Example: Hannah taps "Get paid now" for ₹3,600 while a cancel that owes ₹1,200 of it is still saving; the tap waits, then pays ₹2,400.

Example: ₹1,200 and ₹800 in one ₹2,000 payout belong to two sessions ruled not held together. The second ruling waits on the payout row, then finds it cancelled and takes its own share back.

## Where in code

| What                                        | Where                                                                                               |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Take-back, places and locks                 | `lib/payments/payouts/take-back-released.ts`, `unsent-payout.ts`, `cancel-open-payouts.ts`          |
| Dates of a class seat and of a plan's weeks | `lib/payments/payouts/class-seat-pay.ts`, `lib/booking/mentorship-cycle.ts`                         |
| Shares a failed payout hands back           | `lib/payments/payouts/returned-earnings.ts`                                                         |
| A corrected ruling                          | `lib/payments/operations/corrected-fault.ts`, `lib/payments/payouts/session-pay.ts`                 |
| Who bears a refund on the shares            | `lib/payments/payouts/kept-pay.ts`, `lib/payments/operations/platform-miss.ts`, `share-reversal.ts` |

## Deprecated & Superseded Approaches

- **Released pay stayed with its payee.** A share that had been released was kept when its session was later ruled not held. It is now taken back while no bank has it.
- **Sent pay always became a debt.** Every refund of a paid session came back from later payouts, whatever its cause. A session lost to a platform problem now costs the platform.
- **A corrected ruling moved no money.** Who bore a session's pay was settled with its refund. It now follows the ruling.
- **The organisation's share of a learner who left waited for the whole class.** It now goes by its own date.
