---
title: Practice money and the go-live moment
type: reference
audience: the owner, the accountant, and engineers who change payouts, the wallet, tax documents or referral credit
status: live
last-reviewed: 2027-01-01
---

# Practice money and the go-live moment

Before launch, production takes payments on Razorpay test keys. A test payment looks like any other in the database, but no real rupee came in for it. Once payouts are live, paying an expert for it would send real money. `PAYMENTS_LIVE_FROM` holds the moment that separates the two: a payment from before it is **practice money**, and practice money never pays anyone.

A payment is dated by its capture, or by its creation when it has no capture time, such as a booking paid from a wallet. The one place that reads the setting and holds the rule is `lib/payments/go-live.ts`.

**A test payment can be processed after the moment,** when a stored webhook runs again. Our own clock would then date it as real, so for an order from before the moment `captureStamp` (`lib/payments/webhooks/capture-time.ts`) decides by the gateway:

| What Razorpay says                                                | Result                                                                                           |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Taken before the moment                                           | Practice money                                                                                   |
| Taken, or only started, after it, such as an old order paid again | Real money                                                                                       |
| Only started before it, or nothing at all                         | Counts as practice money, and one `CAPTURE_TIME_UNPROVEN` system event asks a person to check it |

If that person finds in Razorpay's live dashboard that the money is real, an engineer corrects `capturedAt`, and the next batch pays it.

**An invoice paid by card** follows the same table. Its payment (`OrganizationInvoiceReceipt`) stores only the India day, so `hasPaidAnInvoice` asks for the exact time on the day of the moment alone: an invoice made after the moment, or a stored signed event, proves it. Without either it is practice money, and verifying the sponsor releases the held pay. The inbox keeps an event for one year, so a payment that only its event proved counts as practice money again after that. A bank transfer is always real, because staff saw it arrive.

## The setting

| Value                                                                                                                                                 | Payouts                                                                          | GST turnover         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------- |
| `2027-01-10T18:00:00+05:30`: a date, a time in whole seconds and a zone                                                                               | Only payments from that moment on are paid out                                   | Counts only those    |
| Not set, live payouts off                                                                                                                             | As before: batches are made, nothing is sent                                     | Counts every payment |
| Not set, live payouts on                                                                                                                              | Nothing is sent; `RAZORPAYX_LIVE_SETTINGS_MISSING` names it, once per payout run | Counts every payment |
| Wrong: no zone, a part of a second, another format, or before 31 December 2026, when the platform still ran on test keys, so the year was typed wrong | No earning can be batched, and nothing is sent                                   | Counts every payment |

**Set it with the live keys, in the same change, to a time shortly after that deploy is up.** A payment taken on live keys before the moment would count as practice, and one taken on test keys after it would count as real. So nobody buys anything between the deploy and the moment. Nothing practice is taken away before the moment comes, and once a real payment exists, never move it.

`RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION` is the other side of the same switch. It lets production run on test keys before launch, and is deleted in the change that sets this one. The two are never set together: a test key after the moment makes test payments that count as real. If [test keys go back in](../70-operations/07-go-live-checklist.md#18-rollback-that-keeps-the-live-keys), which is allowed only while no live payment exists, delete `PAYMENTS_LIVE_FROM` with the live keys.

## What practice money cannot do

| Money                                                                                             | Rule                                                                                                                                                       | Enforced by                                                                     |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| An expert's or a host organisation's earning, digital products included                           | In no weekly batch, no "Get paid now" and no retry of a failed payout                                                                                      | `batchableEarnings`, `payableOrgPayment`                                        |
| A payout made before the moment was set                                                           | Fails with `BEFORE_GO_LIVE`, before the balance is checked, so it holds no real payout back. Its earnings return, and the real ones go with the next batch | `decidePayoutSend`, `practicePayoutIds`, `practiceOrgPayoutIds`                 |
| The same, when its first send had no answer                                                       | Parked for a person, never sent again                                                                                                                      | `retryStagedExpertPayout`, `retryStagedOrgPayout`                               |
| A sponsor's wallet balance at the moment                                                          | Cannot be spent; a booking that needs it is refused for insufficient balance. A top-up after the moment is spent as always                                 | `practiceWalletPaise`, read by `walletDebit` through `heldForOpenDisputesPaise` |
| A wallet refund of a practice booking, or a top-up opened before the moment and credited after it | Practice money too                                                                                                                                         | The same                                                                        |
| Any payment before the moment                                                                     | Not in the GST turnover                                                                                                                                    | `financialYearPaymentWhere`                                                     |
| An invoice a sponsor we have not verified paid before the moment                                  | No first real payment: its experts' new pay is held until it pays one after the moment, or we verify it                                                    | `hasPaidAnInvoice`                                                              |

**Example.** Grace pays ₹1,000.00 for a practice session on 3 January and Charlotte ₹1,000.00 for a real one on 12 January; the moment is 10 January, 18:00 IST. The expert's share is ₹800.00 of each. The batch on 19 January pays ₹800.00, not ₹1,600.00. If a payout of ₹1,600.00 was already approved, it fails at its send and the next one pays the ₹800.00.

**What is left in a wallet** has one definition, `readWalletReserve` (`lib/payments/wallet-practice-money.ts`). It replays the wallet's journal in order and never goes below zero:

- It starts with the whole balance at the moment, credit we granted included.
- It grows with the refund of a practice booking, and with a top-up opened before the moment.
- It shrinks with an administrator's debit, which takes practice money first. What the debit takes beyond it was real, and counts for nothing later.
- After a top-up is refunded or lost in a dispute, it is at most what the wallet still holds.
- A booking or a real top-up does not change it.

Where the journal cannot tell which money left, it holds too much, never too little. To free the wallet, staff debit the practice money with a wallet correction. Refunding the rest of a wallet to its cards leaves the practice money and the granted credit in it, each once.

## Tax documents

A test sale is no supply, so it gets no tax invoice. `saleKind` (`lib/payments/go-live.ts`) decides, and it is stricter than the payout rule: **while no moment is set, every sale is a test**, and under a wrong value no invoice is made or numbered until the value is right. A refund of an invoice that exists still gets its credit note then. Setting the GST number early is therefore safe. A person's sale must be real by our record and by its [supply date](../60-tax/02-gst-invoices-and-credit-notes.md#personal-tax-invoices), which is Razorpay's signed time: a capture taken at 17:59 and recorded at 18:01 is a test. Once live Razorpay keys are in, a missing moment counts as a wrong one, and the invoice repair and the GST register fail, so a real sale without an invoice is never silent.

| Document                                      | For a test sale                                                                                                                                                                                                                    |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A person's invoice, at capture or by a repair | None. The payment page says "Test payment, not a tax invoice."                                                                                                                                                                     |
| A person's credit note                        | None                                                                                                                                                                                                                               |
| An invoice or credit note of an organisation  | Works as always, so the flow can be tried, but its number is `TEST_` and eleven characters, from no series. Its PDF is headed "Test invoice, not a tax invoice"                                                                    |
| A booking not billed when the moment comes    | Never billed, and no part of what the organisation owes or of its credit limit                                                                                                                                                     |
| A draft invoice from before the moment        | For test bookings it can't be issued; for a fee it takes a real number when it is issued                                                                                                                                           |
| An unpaid invoice when the moment comes       | Can't be paid, gets no reminder and is not owed. The daily `dunning` run voids it as a test invoice, and it stays in the records. One with money or used credit on it is left for staff, with one `TEST_INVOICE_LEFT` system event |
| GST register and e-invoice portal             | Left out, and not counted as "without invoice"                                                                                                                                                                                     |
| GST turnover                                  | Left out once the moment is set. Until then every payment counts, because this figure only warns us to register: a warning too early costs nothing, one too late breaks the law                                                    |

**A test sale that already has a real number** keeps it: a number is never deleted or given again. The register leaves it out and returns it in `practiceDocuments`, for [the accountant](../70-operations/07-go-live-checklist.md#12-keys-and-the-test-key-guard).

**Example.** The GST number is set on 5 January and the moment is 10 January. Priya's practice booking of ₹1,180.00 on 6 January gets no number. Her real one on 12 January gets `FAM-2026-00001`.

## Referral credit

Credit earned through a practice purchase can't be spent from the moment on: `spendableCreditsWhere` leaves it out wherever credit is shown or used (`practiceCreditIds`, `lib/referrals/practice-credit.ts`). Within the hour `vest-referral-credits` closes the referral, [takes the unspent rest back](../20-ledger/07-referral-credits.md#7-credit-from-a-practice-purchase) and emails the person once if it took something back. The referrer's total and the yearly and weekly limits stop counting it. Nobody vests a reward from a practice purchase afterwards.

## First purchases

A practice purchase is no first purchase. From the moment on the buyer can use a friend's code (`applyReferralCode`), even if an earlier code went with a practice purchase, and gets the welcome offer on the first real booking (`resolveCheckoutAttribution`). The expert's fee for that buyer follows the first real sale (`readRelationshipSource`, `recordExpertCustomerRelationship`). The limit on free trials is unchanged: there a practice purchase only ever allows more trials.

**Example.** Priya made a practice booking through Grace's own link on 6 January. Her real booking on 12 January comes from the marketplace, so Grace pays the marketplace fee, not the lower one of her link.

An unpaid order from before the moment keeps the buyer's one welcome offer until it is paid or given up, because it can still become a real payment.

## What the pages say

- **Expert.** The row stays in the earnings list, marked "Practice", with "A practice booking from before our payments went live. It isn't paid out." Its money is in no total, no chart and no payout date, and no "earnings available" bell counts it. A payout that failed for it says so.
- **Host organisation.** The same mark on the earnings list; the totals, the home figure and "ready to pay out" leave it out.
- **Sponsor.** The wallet page shows how much of the balance is practice money and that it cannot pay for a booking.

## What the setting does not cover

These stay with the [go-live checklist](../70-operations/07-go-live-checklist.md), because nothing on a later booking shows where the money came from, or because the rule would be a new one.

| Practice value                                              | What it would do after the moment                                                                        | What to do before                                                    |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| A licence or an invoice contract made for practice          | A later booking on it earns real money for the expert, whether or not the practice invoice was ever paid | End the contract and its programs                                    |
| Credit left on a practice invoice that was paid             | Pays part of a later real invoice                                                                        | Nothing voids a paid invoice; the empty production database has none |
| Referral credit an administrator granted in practice        | Pays part of a later real booking, and the platform pays the expert for it                               | Reverse the credit                                                   |
| A wallet shortfall owed from practice                       | The next real top-up repays it first                                                                     | Settle it                                                            |
| Practice rewards in the referral programme's monthly budget | Real rewards of the launch month find less budget left                                                   | Nothing, or raise the budget for that month                          |
| An earning or payout row itself                             | Nothing is paid, but it stays in the lists and the ledger                                                | The empty production database that Gate 1 asks for                   |
| A new expert's first practice earning                       | Starts the 30 days after which the longer hold of a new expert ends                                      | Nothing; the empty production database has none                      |

### Why one moment for every payment

**Decided** 31 December 2026 by the owner, as an exception to the rule against new environment variables. **Enforced by** `lib/payments/go-live.ts` and the functions above.

Only a checklist stood between a practice booking and a real payout, and a checklist can be skipped. The moment is one value, set once on launch day, and live payouts refuse to run without it.

| Considered                         | Why not                                                    |
| ---------------------------------- | ---------------------------------------------------------- |
| The checklist alone                | Nothing stops a payout when a step is missed               |
| Keep the key mode on every payment | A schema change, and the rows already written have no mode |

**Look again when** practice payments are needed on the production database after launch.
