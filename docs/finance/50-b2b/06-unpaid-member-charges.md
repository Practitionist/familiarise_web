---
title: Unpaid member charges
type: reference
band: 50-b2b
audience: sde3
status: live
last-reviewed: 2026-12-30
---

# Unpaid member charges

Who pays when a member never pays, or pays late, for the part of a session past their programme's limit? That part, the **base**, was taken off the organisation's booking when the member was charged ([overage](03-rate-cards-and-overage.md#overage-when-a-booking-passes-the-cap)). It goes back to the organisation when the member's charge fails, and comes off again when the member pays after all. The organisation here is the sponsor, the one that pays for its members; a hybrid also hosts.

## A member who never pays

A `PENDING` member charge counts toward the ceiling, so two [jobs](../70-operations/01-scheduled-jobs.md) retire it. `sweep-abandoned-overage-charges` fails one whose order was never started, after 7 days and silently. `timeout-member-overages` fails any unpaid one after 14 days, stamps `chargeTimedOutAt` and tells the member. For a charge created on Tuesday 12 January 2027 at 14:00 IST, never started, the sweep fails it on 19 January at 15:00 IST; if the member had started paying, the timeout fails it on 27 January at 05:05 IST.

```mermaid
flowchart TB
  F["The member's charge fails"] --> R{"What paid for the booking?"}
  R -- "Invoice, not billed or refunded yet" --> B["The booking's own line"]
  R -- "Invoice, already billed or partly refunded" --> C["A line of its own on the next invoice"]
  R -- "Wallet" --> W["The wallet, and what it lacks is owed"]
  R -- "Licence" --> L["Nobody: the pay stays held for an administrator"]
```

| Paid by | Who bears the ₹600.00 now                                     |
| ------- | ------------------------------------------------------------- |
| Invoice | The organisation, on this invoice or the next                 |
| Wallet  | The organisation's wallet; a shortfall is owed until a top-up |
| Licence | Nobody, until an administrator settles it to the organisation |

Both, and a charge the gateway declines, give the carved base back in the same transaction as the `FAILED` claim, less what the booking's refunds already took of it ([each payer is billed and refunded for its own part](#each-payer-is-billed-and-refunded-for-its-own-part)):

- an invoice leg gets it back, and `Dr ORG_RECEIVABLE / Cr DISCOUNT` (`overage-base:<eventId>`) follows once the booking journal has posted, unless the parent is already on an invoice or a draft, or partly refunded: then [a payment of its own](#the-booking-was-already-invoiced-when-the-charge-failed) carries it;
- a wallet is debited again, and what it no longer holds becomes `ORG_RECEIVABLE` (`overage-restore:<eventId>`);
- a `LICENSE` parent has nothing to take it, so the earnings stay held.

The two jobs cannot both take a row, because a failed event is no longer `PENDING`. A charge can fail, be retried and fail again: from the second time on, each of these keys ends in `:2`, `:3` and so on. A retry or a late capture carves it back out (`overage-recarve:<eventId>` on a wallet, `overage-base-off:<eventId>` on an invoice leg), also from a booking on a draft invoice, which must then be cancelled and generated again. The wallet-covered part returns to the wallet; a receivable is cancelled, or credited to the wallet where a top-up already paid it; a `LICENSE` parent has nothing to take back. A late capture after an issued invoice billed the base also posts `Dr DISCOUNT / Cr ORG_RECEIVABLE` for the base (`overage-recarve-invoice:<childPaymentId>`), and takes the base off the payment that billed it. A retry after the base was billed is refused (409). Only a `LICENSE` parent leaves the base with nobody, so an admin settles that overage to the organisation (`POST /api/admin/organizations/[orgId]/overages/[overageEventId]/settle-to-org`, `invoices.manage`, one admin with step-up). It accrues base, surcharge and GST to the next invoice, closes the member's event `REVERSED` and releases the hold. See [the runbook](../70-operations/05-money-runbooks.md#6-a-member-overage-is-stuck-pending).

## A late payment whose webhook was lost

A member can pay a charge we have already marked `EXPIRED` or `FAILED`, and Razorpay's webhook for it can be lost. `reconcile-payment-status` reads the closed order again for 72 hours and hands the capture to `handleOverageMemberSuccess`, the function the webhook calls, so the result is the same as if the webhook had come:

| When the ₹600.00 arrives                                                            | What happens to it                                                      |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| The base is back on the organisation's booking, and there is room                   | Kept, and taken off the booking again                                   |
| An issued invoice already bills the base                                            | Kept, and the organisation gets a ₹600.00 credit note                   |
| The refunds left no room, or the charge was reversed or settled to the organisation | Returned to the member in full, once                                    |
| Razorpay shows part of it refunded already                                          | Left alone and listed in the run's `errors`, for a refund by hand       |
| It is not in INR                                                                    | Parked in System health, Backlog, for a person; the charge stays unpaid |

## Each payer is billed and refunded for its own part

**Decided** 29 December 2026 by the owner. **Enforced by** `owedBasePaise` and `takeCreditedBaseOff` (`lib/payments/billing/overage-base-carve.ts`).

When the organisation and a member both pay for one booking, a bill or a refund follows only what each of them still owes or paid. The examples are a ₹3,000.00 booking: ₹2,400.00 the organisation's, ₹600.00 the member's.

**The booking is refunded first, then the member's charge fails.** The organisation is billed, or its wallet charged, only the part of the ₹600.00 that the refund left:

| Refunded before the charge fails | Goes back to the organisation | It bears in all |
| -------------------------------- | ----------------------------- | --------------- |
| Nothing                          | ₹600.00                       | ₹3,000.00       |
| Half (₹1,200.00)                 | ₹300.00                       | ₹1,500.00       |
| Everything (₹2,400.00)           | ₹0.00                         | ₹0.00           |

- On an invoice, a part goes on a payment of its own beside the booking, as for [a booking already invoiced](#the-booking-was-already-invoiced-when-the-charge-failed). The same invoice bills both lines: ₹1,200.00 and ₹300.00.
- A retry or a late payment takes off exactly what went back, ₹300.00 here, and a charge that fails again puts the same ₹300.00 back.
- A refund counts once. One made while the base was on the booking already took its share of the base, and one made before a later session was scheduled took none.
- A `LICENSE` booking never takes the base.

**The organisation is billed ₹3,000.00, then the member pays the ₹600.00 late.** The organisation gets a ₹600.00 credit note, and the same transaction takes ₹600.00 off the booking's payment and leg. From then on the booking is worth ₹2,400.00 to every refund door, whether the invoice is paid or not:

| Refund after the credit note | The organisation gets | The member gets                                                                                                                                           |
| ---------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| In full                      | ₹2,400.00             | Their ₹600.00, refunded on their own payment (`overage-credit-back:…`)                                                                                    |
| Half                         | ₹1,200.00             | Half of it, ₹300.00 ([the same share](#a-booking-refunded-in-part)). A mentorship waits for [its close](#a-session-never-held-when-its-mentorship-closes) |

**The wallet could not cover the ₹600.00, and the booking is refunded after that.** The refund returns its part of the ₹600.00 too: the organisation stops owing it, or its wallet gets it back where a top-up had already paid it (`returnWalletBaseDebt`, `overage-refund:<eventId>:<refundId>`). It never owes less than nothing. The figures below are for a ₹600.00 no top-up has paid yet.

| Refunded after the charge failed | Back in the wallet | Still owed of the ₹600.00 |
| -------------------------------- | ------------------ | ------------------------- |
| Nothing                          | ₹0.00              | ₹600.00                   |
| Half (₹1,200.00)                 | ₹1,200.00          | ₹300.00                   |
| Everything (₹2,400.00)           | ₹2,400.00          | ₹0.00                     |

## The booking was already invoiced when the charge failed

**Decided** 29 December 2026 by the owner. **Enforced by** `restoreOverageBaseCarve`, `lowerBaseAccrualsAfterRefund` and `invoicedBaseOf` (`lib/payments/billing/overage-base-carve.ts`), and `creditBilledBases` (`lib/payments/operations/refund.ts`).

An issued invoice is never changed, and a draft's lines cannot be edited, so the base waits for the organisation's next invoice as a payment of its own: a child of the booking, born `SUCCEEDED`, whose one `INVOICE_ACCRUAL` leg names the overage event in `sourceRef`. It posts `Dr ORG_RECEIVABLE / Cr DISCOUNT` (`overage-base:<childPaymentId>`). It carries no GST: the booking's own line already bills the tax of the full price. The rollup bills it once, like any booking. Example: a ₹3,000.00 booking, ₹2,400.00 of it already invoiced, and a member who never pays ₹600.00.

| What happens next                                         | The next invoice | The organisation is credited |
| --------------------------------------------------------- | ---------------- | ---------------------------- |
| Nothing                                                   | ₹600.00          | none                         |
| The member pays before it is billed                       | none             | none                         |
| The member pays after it is billed                        | ₹600.00          | ₹600.00 on that invoice      |
| The booking is refunded in full, or reversed, before that | none             | for the refund only          |
| Half of a booking still running is refunded before that   | ₹300.00          | for the refund only          |
| The booking is refunded in full after it is billed        | ₹600.00          | ₹600.00 on that invoice too  |
| Half of the booking is refunded after it is billed        | ₹600.00          | ₹300.00 on that invoice too  |

- The member's money is kept in every row where they pay. A retry from the charge page is refused (409) only once an issued invoice bills the base.
- Taking it off posts the mirror (`overage-base-off:<childPaymentId>:<amount before>`). On a draft, the draft must then be cancelled and generated again.
- An invoice voided to re-bill, the booking's or the base's, returns both to the next rollup. What a member paid came off when it was credited.
- A refund after an issued invoice billed the base credits its part there in its own transaction, one note for each refund (`CreditNote.overageEventId` with `overageRefundId`). The notes never pass the base, and the accrual falls by exactly what they credit. Like the base, they carry no GST, and one past the [cut-off](../60-tax/02-gst-invoices-and-credit-notes.md) says so. Example: ₹600.00 on December's invoice and the booking refunded in January is a ₹600.00 note at once.
- A booking of one session that is refunded by half still stands, so the organisation is credited half of the ₹600.00 and bears the other ₹300.00.

## A booking refunded in part

**Decided** 30 December 2026 by the owner. **Enforced by** `returnMemberShares` (`lib/payments/billing/member-charge-return.ts`), in the refund's own transaction.

A learner who cancels late gets a share of the price back. The member's own charge follows the same share, with its surcharge and GST. The ₹3,000.00 session again, refunded by half, so the sponsor gets ₹1,200.00 back:

| The member's ₹600.00 | What happens to it                                                   |
| -------------------- | -------------------------------------------------------------------- |
| Paid                 | ₹300.00 goes back to their card                                      |
| Not paid             | ₹300.00 is asked. An order already open for ₹600.00 is replaced      |
| Failed or lapsed     | The sponsor bears ₹1,500.00 in all; the member may still pay ₹300.00 |
| Nothing was refunded | It stays ₹600.00                                                     |

- This covers a single session, a webinar seat and a class seat. A class seat follows the share too, whichever of its sessions were held. A mentorship returns whole sessions, when it closes.
- Goodwill never touches a charge.
- The member gets a bell when an unpaid charge falls, and also when a refund in full cancels it. A paid one is told by its own refund.

## A booking its member pays whole

**Decided** 30 December 2026 by the owner. **Enforced by** `refundPaidByMember` (`lib/payments/operations/member-paid-refund.ts`).

A sponsor that pays by invoice or from its wallet has no session left in its limit. The booking then costs it ₹0.00, and the member is charged all of it: ₹1,319.24 for a ₹1,000.00 session (₹1,180.00 with GST, a 10% surcharge and its GST). A consultation, a webinar seat or a class seat can be one; a mentorship never is, as its sponsor always pays the GST.

Every door still sizes its refund, on the price of ₹1,180.00 (`atSessionPrice`), and marks it owed on the booking's own payment in its own commit. One settlement gives that share back to everyone, in one transaction:

| What ended it                                                               | Member, paid              | Member, not paid         | Expert's ₹800.00 | Use of the limit |
| --------------------------------------------------------------------------- | ------------------------- | ------------------------ | ---------------- | ---------------- |
| Our team, the expert or an organiser; an absence; an outage; an early leave | ₹1,319.24 back            | Cancelled, and told      | Comes back       | Comes back       |
| The learner, 10 hours before a consultation                                 | ₹659.62 back              | ₹659.62 left, and told   | ₹400.00 stays    | Stays used       |
| The learner, 1 hour before                                                  | Nothing                   | Still owes ₹1,319.24     | Stays            | Stays used       |
| One of a class's four sessions is lost, none in its place                   | A quarter of what it paid | A quarter less, and told | A quarter back   | One comes back   |

- The booking's refund row is ₹0.00 and records the part of the price (`memberPaid`), so the next refund starts from what is left. The money goes back on the member's own payment.
- A booking whose payment is above ₹0.00 never takes this way: the settlement reads the amount again under the row's lock. If the member's charge lapsed first, the price is back on the booking, and its ordinary refund returns it to the sponsor.
- A person refunds an amount of what the member paid; the same share of the price follows ([limits](../70-operations/08-staff-refund-limits.md#a-members-own-payment-for-a-session-past-the-limit)). Refunding the member's own payment by itself moves only their money: the session still counts, and the expert keeps their pay.
- **Everyone is told the member's money**, never the ₹0.00 or the ₹1,180.00 (`answeredRefund`, `inPayersMoney`). One who has not paid gets no refund notice: "You no longer need to pay your extra charge of ₹1,319.24.", or what is cancelled and what is left.
- **An admin's refund of a whole event sends no more than was cleared.** If the member pays in between, their seat waits for a person (`cleared-member-cash.ts`). Any other cancel returns the ₹1,319.24 by itself.
- The daily check names a cancelled one whose charge still stands ([`MEMBER_CHARGE_AFTER_CANCEL`](../70-operations/06-ledger-drift-runbook.md)).

## A session never held when its mentorship closes

**Decided** 30 December 2026 by the owner. **Enforced by** `returnMemberCharge` (`lib/payments/billing/member-charge-return.ts`), called by `settleGivenBackSessions` where [the organisation's own charge is credited](07-credit-on-a-paid-invoice.md#who-has-paid-what-once-a-mentorship-closes).

The mentorship closes, and the session the member is charged for was never held and never replaced. The member bears nothing of it, by itself:

| The member's charge           | What happens to it                                                                                                                   | The base                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| Paid by card                  | Refunded in full on their own payment (`overage-credit-back:…`, `retry-auto-refunds`)                                                | Stays off the organisation: it was the member's money                         |
| Not paid                      | Cancelled. They get a bell, and their page asks nothing                                                                              | Stays off the organisation                                                    |
| Not paid and failed or lapsed | Cancelled, the same way                                                                                                              | Comes back off the organisation: its invoice, its wallet or its wallet's debt |
| Settled to the organisation   | It is the organisation's charge now, and [credited to it](07-credit-on-a-paid-invoice.md#who-has-paid-what-once-a-mentorship-closes) | The same credit                                                               |

**Example.** Four sessions for ₹12,000.00 on a limit of three. The member is charged ₹3,354.00 for the fourth, ₹3,000.00 of it the base. Three are held, the fourth is dropped, and the plan ends. A sponsor that pays by invoice or wallet ends at ₹10,620.00, the three sessions held, in each case:

| The member's charge | It paid    | Its own refund | It bears   |
| ------------------- | ---------- | -------------- | ---------- |
| Paid, or not paid   | ₹11,160.00 | ₹540.00        | ₹10,620.00 |
| Lapsed              | ₹14,160.00 | ₹3,540.00      | ₹10,620.00 |

By licence it pays ₹0.00 whatever the member did. A session cancelled late returns [the refunded share of each part](07-credit-on-a-paid-invoice.md#who-has-paid-what-once-a-mentorship-closes).

- **What keeps the charge** is what keeps the organisation's: the session was held, waits for its verdict, or was cancelled by the learner too late for a full refund. A later ruling of our outage or of the expert's absence returns it, even when the organisation itself is owed nothing more.
- **One charge for two sessions, one of them held.** Only the other's part goes: ₹3,354.00 of ₹6,708.00, with its surcharge and GST. The paid charge stays `CHARGED`, a `REVERSED` event of its own records the part (`batchKey` `removed:<eventId>:…`), and a later full refund returns only the rest. An unpaid payment falls to ₹3,354.00.
- **An open Razorpay order asks the old amount**, so it is replaced as [a re-minted order](../10-money-in/06-holds-retries-and-deadlines.md) is: money that still arrives on it goes back in full, and the member pays ₹3,354.00 on a new order. The same holds for a charge cancelled whole.
- **Only once.** What we refunded on the member's payment by hand comes off what is owed. Two sessions given back before the first refund went out are one refund of both. If a refund of another kind is already owed on it, the difference is named for a person.
- **On an issued invoice of its own** a note without GST credits the base, as when the member pays late. The booking's line already carried the GST of the full price.
- The expert's pay the charge held is released, less the pay of the session never held. Where the bank already had it and a later ruling returns the charge, the expert keeps it for a session our outage took and owes it back for one they missed.

## When the booking was refunded while the base was back

**Decided** 28 December 2026 by the owner. **Enforced by** `restoredBaseWasRefunded` (`lib/payments/billing/overage-base-carve.ts`), asked by the retry route and by the capture, and by the trigger `payment_amount_vs_refunds`.

This is for money returned that leaves the member's charge as it is: goodwill, a lost chargeback, or a refund while a mentorship runs. Any other refund [lowers the charge by its share](#a-booking-refunded-in-part), so what is left always fits.

The base can come off the booking again only while refunds and lost chargebacks fit in what is left. Once they exceed the carved amount:

- a retry is refused (409) before a charge is made: "You don’t need to pay this. Most of this booking was already refunded.";
- a payment that arrives anyway is parked and goes back to the member in full, once, through the automatic refund. The member's event closes `REVERSED`, so nothing is asked again. The refund is sent after that commit; one that fails stays owed on the payment and `retry-auto-refunds` sends it again;
- the booking, its legs, the wallet or receivable, the journals and the earnings stay as they were, on a wallet, an accrual, a draft or an issued invoice.

| Step                                                         | Booking payment | Refunded  |
| ------------------------------------------------------------ | --------------- | --------- |
| A ₹3,000.00 seat carved at checkout; the member owes ₹600.00 | ₹2,400.00       | none      |
| The member's charge fails and the base goes back             | ₹3,000.00       | none      |
| ₹2,800.00 of goodwill                                        | ₹3,000.00       | ₹2,800.00 |
| The member's ₹600.00 arrives late and is returned            | ₹3,000.00       | ₹2,800.00 |

The organisation bears the ₹200.00 that was not refunded. The simple rule was chosen because money can never go out twice; an exact split of the late payment is kept for later. With ₹2,400.00 or less refunded the payment is kept and the base comes off as before.

## Where in code

| Concern                                     | File                                                                                            |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Putting a base back and taking it off again | `lib/payments/billing/overage-base-carve.ts`                                                    |
| The member's payment, on time or late       | `lib/payments/webhooks/overage-handlers.ts`, `app/api/overage/[overageEventId]/order/route.ts`  |
| A late payment whose webhook was lost       | `scripts/payments/reconcile-payment-status.ts` (`settleClosedSidePayment`)                      |
| The two jobs                                | `scripts/cleanup/sweep-abandoned-overage-charges.ts`, `jobs/billing/timeout-member-overages.ts` |
| A booking its member pays whole             | `lib/payments/billing/paid-by-member.ts`, `lib/payments/operations/member-paid-refund.ts`       |
| A session never held                        | `lib/payments/billing/member-charge-return.ts`, `lib/payments/billing/removed-sessions.ts`      |
| Refunds and credit notes                    | `lib/payments/operations/refund.ts`                                                             |
| Voiding an invoice to bill again            | `lib/payments/billing/invoice-bookings-release.ts`                                              |

## Deprecated & Superseded Approaches

- Keeping what a member paid for a session that was never held, unless their whole booking was refunded, and asking an unpaid one for 14 days after the plan had closed.
- Giving the whole base back whatever the booking's refunds had already returned. An organisation with half its booking refunded was still billed the whole base.
- Asking a person for a credit note when a refund followed an invoiced base. The refund makes the note itself.
- Leaving a base the member paid late on the booking its invoice billed. A later refund returned it to the organisation a second time.
