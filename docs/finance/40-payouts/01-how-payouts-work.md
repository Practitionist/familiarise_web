---
title: How payouts work
type: explanation
audience: new engineers, the owner, support and finance operators
status: live
last-reviewed: 2026-12-24
---

# How payouts work

This page explains how the money a session earns reaches the expert, or the host organisation that hosted it. The detail is in [the earnings lifecycle](02-earnings-lifecycle.md) (statuses and holds), [expert payouts](03-expert-payouts.md) (batch, approval, send), [RazorpayX](04-razorpayx.md) (the bank rail), [organisation payouts and clawbacks](05-org-payouts-and-clawbacks.md), [TDS withholding](06-tds-withholding.md) and [failed and lost payouts](07-failed-and-lost-payouts.md).

Two ideas hold it together. An earning is a promise, not money in the bank: it moves through a hold and a set of statuses before any rupee leaves. And the platform pays in batches: it collects what an expert is owed into one payout, a rule or a person approves it, and a separate step sends it to the bank. One status tells you where an expert's money is.

Payouts go to Indian residents only, in rupees. A non-resident expert cannot be paid: eligibility answers `NON_INDIA`, and the send refuses the row (`payoutEligibilityReason`, `lib/payments/payouts/payout-requirements.ts`).

## 1. The parts

Look for the two places a payout waits: at a risk gate and in the hourly send.

```mermaid
flowchart TB
  accTitle: Parts of the expert payout rail
  accDescr: A confirmed payment creates an earning. A job releases it after its hold. A weekly batch or Get paid now builds a payout. Risk gates send it to an administrator or approve it. An hourly job sends it through RazorpayX to the expert's account, and webhooks and repair jobs apply the outcome to the payout and its earnings.
  Pay["Confirmed payment"]
  Earn["Earning, held<br/>PENDING"]
  Rel["release-earnings<br/>READY"]
  Batch["Weekly batch or<br/>Get paid now"]
  Gate{"A risk gate<br/>holds it?"}
  Admin["Administrator<br/>approves"]
  Send["process-payouts<br/>hourly"]
  RZPX["RazorpayX"]
  Bank["Expert's account"]
  Settle["Webhook and<br/>repair jobs"]
  Pay --> Earn --> Rel --> Batch --> Gate
  Gate -->|"yes"| Admin --> Send
  Gate -->|"no"| Send
  Send --> RZPX --> Bank
  RZPX -->|"outcome"| Settle
  Settle -->|"PAID, or back to READY"| Earn
```

## 2. From a session to an earning

When a payment is confirmed, the platform keeps its fee and records the rest as an earning. The fee is the marketplace rate of the latest approved `PlatformFeeSchedule`, 20 percent when none is approved, and an `ExpertFeeWaiver` can zero it for a set number of sessions. A host organisation's share is split by its rate card ([earnings lifecycle](02-earnings-lifecycle.md)).

For example, Priya Anderson pays ₹5,000.00 (500,000 paise), before GST, for a consultation with Hannah Anderson. At a 20 percent fee, the platform keeps ₹1,000.00 (100,000 paise) and Hannah's earning is ₹4,000.00 (400,000 paise).

## 3. An expert's money, step by step

| Earning   | What it means                                                                 | Who moves it on                              |
| --------- | ----------------------------------------------------------------------------- | -------------------------------------------- |
| `PENDING` | In its hold, so a cancellation, refund or no-show can still be handled        | `release-earnings`, every 15 minutes         |
| `HELD`    | At least one hold is active: chargeback, ban, operator, unpaid overage, claim | The owner of that hold releases only its own |
| `READY`   | Released, and nothing is owed back on the payment                             | The weekly batch or "Get paid now"           |
| `BATCHED` | Promised to one payout, not yet sent                                          | The payout's outcome                         |
| `PAID`    | The bank confirmed the transfer                                               | A bank return reopens it as `READY`          |

**The hold** runs from the later of the capture and the end of the last live session (`computeHoldUntil`, `lib/payments/payouts/earnings-hold.ts`): 48 hours after a consultation or a webinar, 7 days after each class session, 7 days for a mentorship week and 7 days after a digital product sale. A new expert waits 3 days longer, while their first paid earning is under 30 days old or their lifetime share after refunds is under ₹10,000.00 (`withNewExpertHold`). The date is stamped when the earning is created, or, for a mentorship, when each week is delivered, so a changed constant never moves an existing earning. A mentorship is paid week by week: each delivered week's share is released 7 days after that week's last session, while later weeks are still on the calendar.

**Release.** `release-earnings` leaves an earning `PENDING` while money is owed back on its payment (a refund in flight, an owed-refund marker, an active chargeback or an unpaid member overage) or while a session of the booking is undelivered or unresolved. A mentorship week does not wait for later weeks' sessions.

**Batching.** Early on Tuesday in India, `create-payout-batch` gathers each expert's `READY` earnings into one payout if they total at least ₹250.00 (`MINIMUM_PAYOUT_AMOUNT`), taking whole earnings, oldest first, up to the cap per payout. What does not fit waits. A debt the expert owes the platform is netted from the payout, and an expert whose payout account is new, frozen or unverified, or whose payouts are paused, is skipped.

**Approval.** A payout is approved without a person only when no risk gate holds it ([the gates](03-expert-payouts.md#why-a-payout-is-approved-by-rule-only-past-the-gates)). The automatic-approval limit starts at ₹0.00, so until the owner raises it every payout waits for an administrator, who approves or rejects it with a reason.

**Sending.** `process-payouts` runs every hour. It takes approved payouts, works out TDS, and sends the rest through RazorpayX. The payout becomes `PROCESSING`. One that would pass the platform's daily cap or the expert's daily cap stays `APPROVED` and goes with the first run after midnight India time.

**Outcome.** `COMPLETED` means the bank confirmed, and the earnings become `PAID`. `FAILED` means the bank refused, and the earnings return to `READY`; [what happens next depends on the reason](07-failed-and-lost-payouts.md#failure-classes-and-what-each-one-does). `REVERSED` means the bank returned money it had confirmed: the earnings reopen, and the account is made unverified or frozen so the next batch does not pay the same destination again.

**Get paid now** is the expert's on-demand button. It pays their `READY` earnings at once, free of charge, at most once per India day, under the same gates and caps. A payout no gate holds is sent in the same request; a held one joins the administrator's queue, and the expert is not told why.

### A worked example

Hannah has three `READY` earnings of ₹4,000.00 (400,000 paise) each and has never been paid. The stored controls are at their starting values.

| When (IST, January 2027) | What happens                                                                                             |
| ------------------------ | -------------------------------------------------------------------------------------------------------- |
| Tuesday 19, 01:35        | The batch takes only her oldest earning, because two would be ₹8,000.00 and the cap is ₹5,000.00         |
| Tuesday 19, 01:35        | The payout is created `PENDING` with `FIRST_PAYOUT` and `ABOVE_AUTO_LIMIT`; the earning is `BATCHED`     |
| Tuesday 19, 11:00        | An administrator approves it                                                                             |
| Tuesday 19, 11:30        | `process-payouts` checks the stop switch, the pause, money owed on the payment and both daily caps       |
| Tuesday 19, 11:30        | She is under the ₹5,00,000.00 yearly TDS threshold, so nothing is withheld and ₹4,000.00 is sent by IMPS |
| When RazorpayX reports   | `payout.processed` makes the payout `COMPLETED` and the earning `PAID`                                   |

The journal is `payout:<payoutId>`: `Dr EXPERT_PAYABLE 400,000 / Cr CASH 400,000`. Her other two earnings wait for the next batch. Once the owner raises the limit to ₹5,000.00, a later payout of up to that amount to the same account goes without a person.

### Why payouts are batched and run weekly

**Decided** by the owner (weekly cadence on 11 November 2026). **Enforced by** the Monday window of `create-payout-batch` (`TARGET_WINDOWS`, `lib/cron/schedule.ts`) and `createPayoutBatchSlice`.

Tax is reckoned on the payee's running total for the financial year, so one payout per person per period means one tax computation and one rounding. It also means one idempotency key per payout and far fewer gateway calls, so fewer failures and fewer payouts left queued on a low RazorpayX balance. The price is that money waits for Tuesday, so the pages promise no fast payout. The once-a-day "Get paid now" is a single-expert batch under the same lock and tax path; it is free, and the daily limit bounds the transfer fees the platform absorbs.

| Considered                                 | Why not                                                                       |
| ------------------------------------------ | ----------------------------------------------------------------------------- |
| One transfer per earning as it is released | Tax per transfer, many small transfers, a failure surface per earning         |
| Stream, and merge only the small amounts   | Both costs at once, plus a period boundary anyway                             |
| Pass the transfer fee to the expert        | Fee lines on every payout and invoice for a cost the daily limit already caps |

**Example.** Charlotte Brown's three ₹800.00 earnings release on Monday, Wednesday and Friday. They go out as one ₹2,400.00 (240,000 paise) transfer on the next Tuesday, unless she uses "Get paid now" first.

**Look again when** real-time payout becomes a product requirement, or instant payouts become a large share of the RazorpayX bill. The trigger and the current value are kept in Notion (Familiarise / Finance and Pricing / Finance Lever Register). A twice-weekly cadence is **(planned)** only as a later change.

### Why a consultation is held for at least the claim window

**Decided** 11 November 2026 by the owner. **Enforced by** `PAYOUT_CONSTANTS.HOLD_PERIOD_HOURS.CONSULTATION` (`lib/payments/payouts/constants.ts`).

The platform tells buyers they can raise a scope claim within 48 hours of a session. If the earning were payable inside that window, the platform could pay out money it may owe back, so the hold covers the window. Nothing in code yet makes a claim countable **(planned)**; claims are handled by hand.

| Considered                                 | Why not                                                                     |
| ------------------------------------------ | --------------------------------------------------------------------------- |
| Make hold lengths an administrator setting | A wrong hold releases money early, so a change should pass review and tests |

**Example.** Grace Anderson's consultation ends on Monday 11 January at 17:00 IST. Her expert's earning cannot be released before Wednesday 13 January at 17:00 IST, three days later again if the expert is new.

**Look again when** claims are recorded as typed events, so that the hold can follow an open claim instead of a fixed window.

## 4. A host organisation's money

An organisation that hosts sessions earns a share into `OrganizationEarnings`, with a stricter approval rule ([organisation payouts](05-org-payouts-and-clawbacks.md)).

1. Its `READY` earnings are gathered into one `PENDING` payout, by the same weekly job or by a person with `payouts.manage` in the organisation.
2. Someone with `payouts.approve` approves it, and it must be a second person when the organisation has one.
3. A platform administrator also co-approves a payout that takes the organisation above ₹50,000.00, counting approved payouts not paid yet and those paid in the last 30 days, or one created within 7 days of the organisation changing its payout account.
4. The same hourly run sends approved, un-held organisation payouts.

The organisation can cancel a payout only while it is `PENDING`. The platform cancels a payout on either rail when a refund, a chargeback or a support hold lands on a payment in it before its request to the bank has started, and the other earnings go with the next payout ([the rule](../30-refunds-disputes/05-one-refund-per-obligation.md#money-owed-back-stops-a-payout-not-yet-sent)). A failed organisation payout is never sent again; a new batch pays the earnings.

## 5. The operator controls

One stored row holds five settings ([rules and routes](03-expert-payouts.md#the-stored-controls)): a stop switch, an automatic-approval limit (₹0.00), a cap per payout (₹5,000.00), a platform daily cap (₹25,000.00) and an expert daily cap (₹10,000.00). Stop holds new payouts and sending on both rails at once, and a pause does the same for one expert; neither rejects anything. Stop and pause need no fresh sign-in, so the brake is never slowed. Loosening changes need a fresh sign-in, a reason and an ops log row. Staff can read the settings but change none.

Every submission of payout details waits 48 hours, and so does making a saved account the default ([payout details](04-razorpayx.md#why-every-change-of-payout-details-waits-48-hours)). The payee is emailed a link that freezes payouts, and only a platform administrator lifts that freeze. Each payout records the account it was created for and is sent only there; if that account is submitted again after the payout was created, the payout fails and its earnings join a batch after the wait. Only a payee's first account, added before any money is owed, skips the wait. For example, an expert who has an account ending 3333 and adds a second one at the same branch with the same ending waits 48 hours, because the last four digits do not prove it is the same account.

## 6. What the expert is told

Every date on the Earnings page is an India date (`PAYOUT_ZONE`, `lib/dashboard/earnings-state.ts`). The batch window opens Monday 20:00 UTC, which is Tuesday 01:30 IST, so the pages say weekly payouts go out on Tuesday, and never that money arrives on Tuesday: the send takes at most five payouts per rail an hour, and a gate or a daily cap can delay one. Money released before the window closes at 04:30 IST names that same Tuesday, and money released later names the next one.

- **A free session.** It settles an earning of ₹0. The lists, their counts and the export leave it out (`LISTED_EARNINGS`), and every sum is what refunds left.
- **When you get paid.** The section on the Activity tab (`GET /api/expert/earnings/schedule`) lists everything unpaid and what was paid or refunded in the last 90 days, and projects the batches as the mint runs them (`deriveEarningsSchedule`, `lib/dashboard/earnings-schedule.ts`): oldest first up to the cap, only once ₹250.00 is reached, and one batch payout per expert per window, with a note that weekly payouts start at ₹250.00 while the balance is below it. So ₹100.00 available for Tuesday 12 January and ₹150.00 leaving its hold on Wednesday 13 January both read Tuesday 19 January. One row can split across Tuesdays, and a single earning over the cap names this Tuesday, where a person decides. When the cap leaves money behind, the line under "Available" says how much Tuesday takes.
- **A mentorship week** not yet delivered says it becomes available 7 days after that week's sessions, with no date.
- **When no day is named.** No date appears while live payouts are off (the money is "reserved until payouts begin"), while a gate refuses every payout (no verified account, a new or frozen one, a non-resident), while the stop switch or a pause holds payouts (the page never says which, and a gate the expert can fix is shown instead), while money is owed on that payment, or while a failed payout waits for its retry, when the row says the problem is temporary.
- **Payout rows.** A batched earning reads as its payout does. A `PENDING` payout reads "Being reviewed", an `APPROVED` one "Approved". A `PROCESSING` payout reads "Sent to your bank" only when RazorpayX's stored status says processing or processed, never because the platform asked; queued or scheduled reads "Approved", and a terminal status the row has not followed yet reads "Being sent". With no status stored yet, "Sent to your bank" appears once RazorpayX holds the payout, except for a retry. No gateway id leaves the server, only a `submitted` flag (`withSubmittedFlag`).
- **Failed rows.** The full sentence for the reason shows only while the money still waits for the step it names, and only its first sentence after that ([failures](07-failed-and-lost-payouts.md#failure-classes-and-what-each-one-does)). The expert is never told which gate held a payout.
- **Refunded money.** A settled earning shows what was refunded before payment and what was taken back after it, from the reversal rows ([earnings lifecycle](02-earnings-lifecycle.md)). For example, a ₹1,000.00 earning refunded ₹200.00 while available, paid ₹800.00, then refunded ₹100.00 reads "Paid" ₹800.00, "Taken back" ₹100.00 and "Refunded" ₹200.00. Where the rows do not cover the amount, it compares the refund time with the payment time instead. While the expert owes the platform, one line says how much, and that each payout still sends at least ₹250.00.
- **The bell.** When `release-earnings` makes earnings `READY`, one "earnings available" bell is staged per expert per India day in the same transaction. None is staged while live payouts are off, or when a trust release or a lifted hold makes money `READY`.

## 7. When the answer never arrives

A request that times out is never marked `FAILED` on a guess, because the money may have left. The payout stays `PROCESSING` while jobs ask RazorpayX. It is sent again only when RazorpayX confirms it holds nothing for it, and otherwise waits for a person ([lost answers](07-failed-and-lost-payouts.md#a-lost-answer-send-again-in-place-or-park)).

## 8. What switches live sending

`ENABLE_LIVE_PAYOUTS` (`lib/feature-flags.ts`) decides whether money leaves. Turning it on also needs the RazorpayX settings and a static-egress proxy ([RazorpayX](04-razorpayx.md)). While it is off, earnings release, batches are created and administrators approve, but no payout is sent: approved payouts wait as `APPROVED`, "Get paid now" is refused, and no TDS record exists. See [why the flag freezes only the send](03-expert-payouts.md#why-the-live-flag-freezes-only-the-send) and the [go-live checklist](../70-operations/07-go-live-checklist.md).

## Rules and their enforcers

| Rule                                           | Enforcer                                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------- |
| A `BATCHED` earning always names a payout      | CHECKs `expert_earnings_batched_has_payout` and `org_earnings_batched_has_payout`         |
| A payout moves only from the status read       | Conditional `updateMany` in both payout services                                          |
| An unknown gateway answer never fails a payout | `isDefinitiveGatewayRejection`, `classifyPayoutStatusRead` (`shared-lifecycle.ts`)        |
| New payout details wait 48 hours               | `payoutAccountHold` (`payout-requirements.ts`)                                            |
| A frozen account is never paid                 | `payoutAccountHold` (`PAYOUT_ACCOUNT_FROZEN`)                                             |
| A payout a gate held is approved by a person   | CHECK `expert_payout_held_never_auto_approved`                                            |
| Nothing is sent while the live flag is off     | `decidePayoutSend`, `processApprovedPayouts`, `processOrgPayout`                          |
| Money from before the go-live moment pays none | `lib/payments/go-live.ts` ([practice money](11-practice-money-and-the-go-live-moment.md)) |
| Stop holds minting and sending on both rails   | `readPayoutControlsForMint`, the send-start lock (`payout-controls.ts`)                   |

## Where in code

- `lib/payments/payouts/payout-service.ts`, the expert rail; `org-payout-service.ts`, the organisation rail.
- `lib/payments/payouts/scheduled-runs.ts`, `runCreatePayoutBatches` and `runProcessPayouts`.
- `lib/payments/payouts/payout-controls.ts`, `payout-risk-gates.ts`, `constants.ts`, `earnings-hold.ts`, `payout-account-change.ts`.
- `scripts/earnings/release-earnings.ts`, `lib/dashboard/earnings-state.ts`, `lib/dashboard/earnings-schedule.ts`.

## Related

[Money map](../00-overview/01-money-map.md), [scheduled jobs](../70-operations/01-scheduled-jobs.md), [admin money doors](../70-operations/02-admin-money-doors.md).

## Deprecated & Superseded Approaches

- **Stripe Connect transfers** for experts paid abroad. Stripe was removed and non-resident experts are not paid, so code or text that routes an expert through Stripe is dead.
- **Automatic approval by amount alone.** A batch payout below ₹5,000.00 (`AUTO_APPROVE_THRESHOLD`) and an instant payout up to an environment variable (`INSTANT_PAYOUT_AUTO_APPROVE_PAISE`) were approved at mint. The stored limit and the gates decide now, for both doors.
- **RTGS as a payout mode.** The code selects only UPI, IMPS and NEFT.
- **One transfer per earning**, and **marking a payout `FAILED` when the gateway call times out**: the second released earnings into the next batch and paid twice.
- **"Sent to your bank" from the payout id alone**, and **splitting a reversal by refund timestamps** when the reversal rows are complete.
