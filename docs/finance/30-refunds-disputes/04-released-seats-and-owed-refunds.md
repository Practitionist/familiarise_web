---
title: Released seats and owed refunds
type: explanation
audience: engineers changing cancellations, class and plan money or the refund sweeps, and finance operators working the Refunds list
status: live
last-reviewed: 2026-12-24
---

# Released seats and owed refunds

When a seat or a plan ends, the money still due is recorded in the same commit and sent afterwards, so a crash never loses it and two doors never send it twice. This page covers that record, how much a released class or webinar seat is due, and the plan and goodwill rules. How one refund is sent and repaired is in [refunds](01-refunds.md).

## 1. The owed refund

The debt is a marker on `Payment` (`refundOwedKey`, `refundOwedPaise`, reason, attempts and next-drive time), stamped by the transaction that ends the booking. A null amount means the whole balance, the only shape the credits rail takes. Look for how a marker ends.

```mermaid
stateDiagram-v2
  accTitle: The owed refund marker
  accDescr: A door stamps a marker. It is driven and cleared, reduced by a hand refund or a bank's return, waits on a dispute, is spent after three failed drives, or is stamped again when a hand refund that settled it fails.
  [*] --> Owed: stamped
  Owed --> Owed: reduced
  Owed --> Waiting: dispute open or no figure
  Waiting --> Owed: figure recorded
  Owed --> Cleared: refunded or covered
  Owed --> Spent: third failure
  Spent --> Cleared: refunded by hand
  Cleared --> Owed: settling refund failed
  Cleared --> [*]
```

- The first writer wins: a payment that already owes a refund keeps its marker.
- Stamping cancels any unsent payout that holds the payment's earnings, which return to `READY`.
- `retry-auto-refunds` drives it under its own key ([retry timing](01-refunds.md#5-when-a-refund-does-not-finish)). While a dispute on the payment has no recorded figure, it rests 6 hours and spends no attempt, so the figure can net it once.
- A spent marker stays and is listed on the Refunds needs-human list, as is one a live dispute holds.

### When another refund is already owed

A second door either **refuses with nothing committed** or **ends the booking and leaves its share to a person**.

- **Refuse:** the booking cancel, a trial cancel, a seat leave, a whole class or webinar cancel (a replay of its own key is accepted), the plan end, stale-request expiry and an operator's outcome ruling. The interactive ones answer 409 `REFUND_IN_PROGRESS`, or `REFUND_NEEDS_SUPPORT` once the marker is stuck.
- **Proceed:** a rejection, a ban or removal of one seat, an expert no-show, a lost dispute, the maintenance freeze and an overage credit-back. In the same transaction they record an `owed-already-held:<payment>:<its key>` event with the amount and put an operator hold on the payment's unpaid earnings. That is a **held top-up**. A hold that races refuses the whole door with 409 `PAYMENT_BUSY`.

The Refunds needs-human list shows a top-up as "Another refund is still owed on this payment; refund the remaining ₹X by hand, then release the hold", and it stays open until later refunds cover ₹X, oldest top-up first. A top-up whose hold is active is listed at any age; others for 180 days, up to 500 open rows. **Release hold** (`POST /api/admin/earnings/top-up-hold`) refuses while the top-up is unpaid (`TOP_UP_UNPAID`), while another on the payment is (`OTHER_TOP_UP_UNPAID`), or while a refund or dispute is open. While a dispute's figure is awaited the row offers no hand refund and no release; the Earnings tab leaves these holds alone. One top-up is automatic: a lost dispute's seat share held behind a platform incident's marker is stamped by `retry-auto-refunds` under its own key after the incident's refund is made (for 180 days, then it is offered for a hand refund).

### A hand refund settles the owed refund

Any refund an operator sends on a payment settles the owed one as far as it goes, unless it is marked goodwill. The doors are Issue refund, the override, the admin single-payment refund, an approved support remedy and Return credits. The amount is compared inside the operator refund's own transaction, by compare-and-set on the marker's key and amount.

| The hand refund                          | What happens                                                            |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| Covers what is owed                      | The marker is cleared                                                   |
| Is smaller                               | The marker drops by it; attempts and next-drive time are kept           |
| While the marker's own refund is pending | 409 `OWED_REFUND_IN_FLIGHT`, nothing committed                          |
| After that refund went out               | Refused with `OWED_REFUND_ALREADY_SENT`; submit again only to send more |
| Part of a credit restoration             | 409 `OWED_RESTORATION_WHOLE`                                            |

Every drive carries the marker it read, so one cleared or reduced meanwhile moves nothing. The refund records what it settled (`metadata.settledOwed`) and the dialog shows it; if the marker's retries are already spent, it says the rest must be refunded by hand. If Charlotte Brown's cancel stamped ₹590.00 (59,000 paise) and an operator sends ₹200.00 by hand, the marker drops to ₹390.00 and the next drive sends ₹390.00.

A hand refund that later **fails** gives back what it settled, in the transaction that moves it to `FAILED`, whoever writes it: a smaller marker grows back, a cleared one is stamped again under `<key>:restored:<refund id>`. The give-back is capped at the balance, and a re-stamped marker is due 15 minutes later. A late success takes it off again, once; if the marker has moved on by then, `OWED_REFUND_LATE_SUCCESS` tells an operator to check for a double refund. If another door's marker holds the payment then, a system error asks a person to refund by hand.

A close and a hand refund read each other whichever starts first. The close locks the plan's payments, and writing a `Refund` row needs that lock too.

```mermaid
sequenceDiagram
  accTitle: Hand refund against a plan close
  accDescr: The close locks the plan's payments. A hand refund that commits first is read as an advance. One that starts after waits, restarts and settles the marker the close stamped.
  participant O as Operator
  participant C as Plan close
  participant DB as Postgres
  alt hand refund commits first
    O->>DB: insert Refund
    C->>DB: lock payments, then read
    C->>DB: stamp the debt less the advance
  else close starts first
    C->>DB: lock payments, stamp marker
    O->>DB: insert waits, transaction restarts
    O->>DB: settle the marker just stamped
  end
```

Nothing holds a database lock across the gateway call. Where they apply, locks are taken in one order: the booking's Redis lock, the plan's tranche lock, the plan's payments by id, the plan row, then sessions and earnings. When the learner's figure moved because a hand refund came first, the cancel answers 409 `REFUND_QUOTE_CHANGED`.

## 2. Class series money

A class seat is paid in full at purchase, so every rule below refunds part of that payment. The only instalment option is a card EMI that Razorpay Checkout shows, behind `ENABLE_CHECKOUT_EMI` and from ₹3,000.00 (`EMI_MIN_PAISE`).

**Each seat has its own ledger** (`lib/booking/class-series.ts`): the sessions it was sold, stored on the seat; a paid class seat with no list is left to a person. One unit is the price divided by the sessions, rounded down, with the remainder on the highest number. A seat of ₹1,000.00 (100,000 paise) and three sessions is 33,333, 33,333 and 33,334 paise. Different seats of one class can owe different amounts for the same session.

| Event                                                                                            | Money                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Learner leaves                                                                                   | Each remaining session at its own notice on the platform ladder; a next session the host moved after the purchase, and an outage's make-up, in full ([cancellation flow](../../booking/08-cancellation-flow.md)) |
| Host cancels or a session is voided                                                              | A make-up within 14 days, else each seat gets that session's unit (`settle-cancelled-sessions`, every 30 minutes)                                                                                                |
| Learner skips a scheduled make-up before it starts                                               | The unit now, under the same key, so never twice                                                                                                                                                                 |
| Series cancelled                                                                                 | What was never delivered                                                                                                                                                                                         |
| Class ends with sessions never placed                                                            | Their value, to each seat                                                                                                                                                                                        |
| Learner has the exit right (3 host misses in any 30 days, or misses of at least 15 %, minimum 3) | Every undelivered session in full ([state machines](../../booking/18-state-machines.md))                                                                                                                         |
| Seat paid in credit                                                                              | Restored whole if nothing was delivered, else queued for a person                                                                                                                                                |

A void with a negative verdict settles only once that verdict is confirmed. A webinar its host missed waits 3 days for a new date instead of 14.

### Why the rounding remainder goes on the highest session number

**Decided** 24 December 2026. **Enforced by** `sessionPrices()` in `lib/booking/class-series.ts`, used by every door, preview and reader.

Refunding sessions one by one and together must return the same sum, and the last session is the last to be delivered, so while it is undelivered the undelivered sessions are worth exactly `amount − unit × delivered`. A refund already sent or stamped is a stored figure and is never re-priced; a session returned at the plain unit counts as returned, and its paise go with the seat's next one (`sessionOutstandingPaise`).

| Considered                            | Why not                                       |
| ------------------------------------- | --------------------------------------------- |
| Leave the remainder with the platform | A seat refunded one by one got less than paid |

### Why staff decide a session judged after its class was cancelled

**Decided** 24 December 2026 by the owner. **Enforced by** `settleCancelledClassMissTx()` in `lib/booking/cancelled-class-miss.ts`, which only writes rows and holds.

A cancel counts an ended session as delivered while its verdict is pending. If a confirmed verdict (attendance or a staff ruling) then says the expert was absent or cut it short, no make-up can come, and either side could arrange such a case. So nothing is refunded automatically, no notice promises one, and each seat's share waits as a `missed-session-undecided:` row holding the earnings. An outage keeps its automatic refund and answers the row if found later.

| Considered           | Why not                                        |
| -------------------- | ---------------------------------------------- |
| Refund automatically | Either side, or both, could arrange an absence |

### Why every automatic rule has a manual door that is audited

**Decided** 25 September 2026. **Enforced by** the class-series routes under `app/api/admin/class-series/`, each writing one `OpsActionLog` row with a reason.

A lock that never clears, a gateway outage or a learner who telephones must not need a hand-written `UPDATE`. Doors that move no money (cancel a session for the host, grant a make-up, flag or clear reliability, note) are staff's (`classSeries.support`); doors that move money (skip, cancel the series, settle one session, credit and cash refunds) are admin's (`classSeries.money`).

## 3. A released seat's share

A seat is **released** when it stops being live: the learner leaves or takes the exit, a host or ban removes them, a conduct removal lapses, a lost dispute ends it, or the whole event is cancelled (by host, operator, ban or the admin whole-event refund). One function sizes all of them, `releasedSeatOwedTx` (`lib/payments/operations/event-refunds.ts`), after locking the payment row, so a racing hand refund is either read or retried on the committed stamp. A hand refund made after the release's automatic refund has gone out is treated as deliberate and raises no row. Webinar seats on whole-event doors skip it and keep their refundable balance, and class end owes only unplaced sessions. A class seat whose ledger a ban could not read is refunded its whole balance and recorded as such. The cancel preview says how many seats a person decides.

```mermaid
flowchart TB
  accTitle: Sizing a released class seat
  accDescr: A credit seat is restored whole if nothing was delivered, else queued for a person. A money seat with a delivered session and an unrecorded refund waits for a person. Otherwise it is owed the undelivered share less what was already returned and the bank took, within the balance.
  S["Seat released"]
  Cr{"Paid in credit?"}
  Del{"Any session<br/>delivered?"}
  Who{"A refund with no<br/>recorded purpose, and<br/>money still left?"}
  Whole["Restore the<br/>credit whole"]
  Cq["Queue for a person<br/>partial-credit"]
  Park["Hold earnings, ask a person<br/>seat-share-unrecorded"]
  Sum["Stamp: undelivered − already returned<br/>− bank figure, within the balance"]
  S --> Cr
  Cr -->|"yes"| Del
  Del -->|"no"| Whole
  Del -->|"yes"| Cq
  Cr -->|"no"| Who
  Who -->|"yes, after a delivery"| Park
  Who -->|"no, or nothing delivered"| Sum
```

**The sum.** The share is the price of every session not delivered by the release, less everything already owed or paid for those same sessions under any key, less what the bank returned, never below zero or above the balance. A leave prices its sessions at notice; an organiser's removal counts a session under way as not delivered. An ₹8,000.00 seat of eight sessions with two delivered is owed ₹6,000.00; if ₹1,000.00 for a voided one is already owed under its own key, the share is ₹5,000.00; if instead the bank had taken ₹3,000.00 and no other marker absorbed it, ₹3,000.00.

**One session unit belongs to one obligation.** Every reader attributes a refund the same way (`refundPaidForPaise`): the whole amount when its own key names the obligation, or for a hand refund what its record says it settled, the top-ups it paid and the session part it paid. A session the learner took back and the class then held takes nothing off the others. A top-up already held for one of these sessions is settled inside the share (a `top-up-settled:` event), so the same money is not offered twice.

**Bank figure and incidents.** A refund already owed is netted by the bank's return first (`netOwedOfDisputeReturn`), and the seat's share then takes off the rest, once. An incident's refund is its own obligation: its marker is never netted, and it comes off the share only for a session the share counts as undelivered. When a figure arrives after another door released the seat, it comes off the held top-ups, oldest first, once per dispute. A netted marker that was for one of the seat's own sessions counts as already returned, so the whole return then comes off the share. An incident also skips a session a released seat's share already returned.

### A refund with no recorded purpose parks the seat

A refund's purpose is recorded when its key names an obligation (a session or seat key, a door that released the seat, a support remedy, a capture or no-show door, a credit return) or its record accounts for all of it. A plain `ops:` or `admin-refund:` refund, or a gateway refund with no key, does not. When a session was delivered, such a refund is on the payment and money remains, nothing is sent: a `seat-share-unrecorded:<paymentId>` row lists every refund (as it stands when read), the undelivered share, the bank's figure and the balance, and the earnings are held. With nothing delivered the purpose cannot change the sum, so the seat is sent its balance.

An operator answers the row with a re-confirmed session and a reason:

- **Refund the share** (`/api/admin/refunds/unrecorded-share`) sends one refund of at most the row's figure less refunds that already paid that share, and never above the balance. A refund for a session the seat had, or a support remedy, leaves the limit alone; a later one with no purpose comes off. It is checked again inside the refund's transaction, is refused while another refund is owed, and goes under a key naming the row, so later doors count it.
- **Nothing owed** (`…/unrecorded-share/close`) sends nothing and records the decision.

Either closes the row, and so does a refund under its key; a failed one reopens it. An open row is never pruned; an answered one is pruned after 400 days. A second door that parks the same payment replaces the row with its own figures and keeps the first cause and time. Class end uses the same row as `class-end-unrecorded:`.

Do not answer a parked row with Issue refund: that refund records no purpose, so a later release can park the seat again.

**A refund that failed, then went through.** A refund with no recorded purpose that a door read as failed was left out of the seat's figure. If it later goes through, and a release door has since refunded or stamped the payment (a session's, an incident's, a support or a hand refund is not a release), `holdReleaseForRevivedRefundTx` writes the row, clears any unsent release stamp and says what was already refunded, pending or held. A stamp whose refund is in flight stays with its drive.

## 4. Mentorship plans

A plan that reaches its end date is completed by `settle-cancelled-sessions`, which stamps the undelivered share under `plan-end:<mentorshipId>:pay:<paymentId>`: the price times undelivered sessions over sessions sold, rounded down, less what the payment already got back (goodwill excluded), within the balance. It waits while a session is still scheduled or awaiting a verdict, a reschedule is open, a dispute freezes the plan, or a support remedy by session count is unsent. A wholly credit-funded plan is restored whole if nothing was delivered, else queued for a person.

### What the money is for

A refund of an **amount** on a plan must say what it is, with nothing preselected: Issue refund, the override, the admin single-payment refund and a support remedy by amount refuse without it (400 `REFUND_PURPOSE_REQUIRED`). `PART_OF_OWED` is an advance: it settles the owed marker and comes off a later cancel, the plan's end and an outage found afterwards. `GOODWILL` is on top and none of those take it off. An older refund with no choice, or one no person sized, is an advance. It is the column `Refund.purpose`, and only `planAdvancesPaise` and `goodwillPaise` read it. All refunds together still stop at what was paid. A full refund, a named session, a recorded top-up and other bookings are not asked.

### A part of one class session

Issue refund on a named class session returns that session's share. A figure that settles all the session still owes goes under the session's key; a smaller one goes under `ops:<uuid>` and records `paysSession`, so the key stays free for whoever returns the rest. `sessionOutstandingPaise` is the one answer to what a sold session still owes (its price less the parts returned, nothing once a refund under its key, an incident's or an owed refund has it), and a refund past it is refused inside the refund's transaction (422 `AMOUNT_OVER_SESSION`), so two people never pass the price. On an ₹8,000.00 seat of eight, after ₹250.00 of session 3 was returned the learner is offered ₹750.00 and ₹751.00 is refused. A part refunded while that session is already owed settles the debt first.

### Goodwill is the platform's own cost

A goodwill refund takes nothing from the expert or the organisation on any rail, and the journal debits `PLATFORM_GOODWILL`. After goodwill and a close, the shares are exactly what the close would leave without it. Because refunds stop at what was paid, goodwill can use up money a later close owes; that part then counts as the money owed. `coverWithGoodwill` adds it to `Payment.goodwillCoveredPaise`, takes back the shares and moves it off `PLATFORM_GOODWILL` under `goodwill-covered:<close key>:<paymentId>`, once per close, whether or not the close sends anything; a goodwill refund still on its way counts as given. Every close follows this rule, a lost chargeback and a refund of everything left included. A goodwill refund the bank later refuses is owed again for the part that stood in (`goodwill-owed:<paymentId>`) and is sent as goodwill; a hand refund may not send more than that in one go (`GOODWILL_OWED_FIRST`). A payment whose earnings were never recorded and on which goodwill covered money owed is not healed: `sync-payment-earnings` reports it to a person. While another refund is owed on the payment, the re-owed goodwill is listed for a person to send by hand, marked as goodwill.

On a ₹6,000.00 plan of four sessions, the expert earning ₹1,200.00 a session (GST left out):

| Goodwill, then a cancel in full | Learner gets          | Expert keeps | Platform's goodwill cost          |
| ------------------------------- | --------------------- | ------------ | --------------------------------- |
| ₹500.00, two sessions held      | ₹500.00 + ₹3,000.00   | ₹2,400.00    | ₹500.00                           |
| ₹2,000.00, one held             | ₹2,000.00 + ₹4,000.00 | ₹1,200.00    | ₹1,500.00, ₹500.00 of it was owed |
| ₹500.00, none held              | ₹500.00 + ₹5,500.00   | ₹0           | ₹0, all of it was owed            |

### Why a ruined plan session is refunded in full

**Decided** 22 December 2026 by the owner; the legal reading is ours and waits for counsel. **Enforced by** `quoteBookingRefund()` (`outageVoids`) and `lateOutageShortfall()` in `lib/booking/late-outage.ts`.

A platform problem voids a session, which goes back into the plan. A learner who cancelled first was paid for it on the plan's terms, so a no-refund plan paid nothing for a session we ruined. So when a plan closes before that session is made up, it is refunded at its full share whatever the terms, and the other sessions follow the terms. The plan is taken to make an outage up last: unplaced sessions first, then the placed one that really runs last. It cannot pay twice, because it re-prices sessions already counted as undelivered and never adds one. A session refunded by name (an incident's cash, or a support case that names it) is not owed again; a removal naming another session leaves the ruined one owed. The quote, dialog, email, bell and receipt name the same figure, and the money goes back on the payer's own rail (credit is queued for a person).

An outage found after any close on a session that close counted as held pays its share in cash. An outage **named after the cancel** pays the difference: the cancel stored its quote, and it is asked again with the outage known, less everything since given back. A make-up of a ruined class session refunds in full until it starts. Webinars refund the whole seat already.

| Considered                                       | Why not                                                           |
| ------------------------------------------------ | ----------------------------------------------------------------- |
| Price the ruined session on the plan's terms     | A no-refund plan pays nothing for a session we failed             |
| Link the void to its replacement                 | The returned session joins the plan's pool; needs a schema change |
| Count sessions held after the outage as make-ups | A learner who carried on would lose the money                     |

**Example.** A no-refund plan of four sessions for ₹4,000.00, one ruined: a cancel refunds ₹1,000.00. A plan of four for ₹6,000.00, one cut short and one held: the cancel pays ₹0 and the outage found next day ₹1,500.00, or ₹1,000.00 if ₹500.00 was given by hand in between.

## 5. Invariants

| Rule                                                     | Enforcer                                                   | Test                                                                |
| -------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------- |
| A debt commits with the act that created it              | the marker in the door's transaction; `retry-auto-refunds` | `__tests__/payments/refund-owed.test.ts`                            |
| A hand refund settles at most what is owed               | `settleOwedByHand`, `assertOwedMarkerHeld`                 | `__tests__/payments/refund-owed.test.ts`                            |
| A session unit belongs to one obligation                 | `releasedSeatSharesTx`, `sessionsOwedPaiseFrom`            | `__tests__/db/booking/event-release-doors.db.test.ts`               |
| A release and a refund see each other                    | the payment row lock and Serializable refunds              | `__tests__/db/booking/released-seat-refund-interleave.db.test.ts`   |
| An unrecorded refund is sized by a person, not a formula | `purposeRecorded` inside the one sizing function           | `__tests__/db/booking/released-seat-parked-presets.db.test.ts`      |
| A row left to a person counts later refunds in its limit | `assertShareRefundFits`                                    | `__tests__/db/booking/unrecorded-share-actions.db.test.ts`          |
| A revived refund holds an unsent release stamp           | `holdReleaseForRevivedRefundTx`                            | `__tests__/db/booking/released-seat-late-refund-success.db.test.ts` |

## Where in code

- `lib/payments/operations/`: `refund-owed.ts`, `owed-refund-failure.ts`, `event-refunds.ts`, `seat-share-row.ts`, `refund-purpose.ts`, `revived-refund-hold.ts`, `dispute-share-follow-up.ts`, `goodwill-cost.ts`, `top-up-attribution.ts`, `partial-credit.ts`.
- `lib/booking/`: `class-series.ts`, `seat-leave.ts`, `session-number-refunds.ts`, `plan-advances.ts`, `released-seat-outage.ts`, `cancelled-class-miss.ts`, `late-outage.ts`, `dispute-freeze.ts`.
- `lib/backoffice/`: `needs-human.ts`, `top-up-hold.ts`, `unrecorded-share.ts`, `refund-doors.ts`.
- `scripts/appointments/settle-cancelled-sessions.ts`, `scripts/payments/retry-auto-refunds.ts`.

## Deprecated & Superseded Approaches

Delete any trace of: an operator refund that cleared a marker whatever its size, or only a spent one (`clearStuckRefundOwed`); a whole-event cancel that committed with another door's refund and only logged it; a lost stamp recorded in a `WARN` event nobody read; a session remainder kept by the platform; `restoreClassSeatCredits` (now `restoreSessionCredits`); pricing a ruined plan session on the plan's terms; counting every session support removed as the ruined one; and a class-end or parked row capped at the figure it was written with.
