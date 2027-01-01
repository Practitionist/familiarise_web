# Familiarise finance subsystem audit

15 December 2026 · Default worktree · `76d38c62b3056b5708e499511a1d5a909c36b4c4`

> **Historical audit.** The findings, line numbers, test results and release recommendation describe the [December 15 checkout](https://github.com/Practitionist/familiarise_web/tree/76d38c62b3056b5708e499511a1d5a909c36b4c4). Recheck each finding against current `dev` before scheduling work.
>
> Later changes include [PR #3815](https://github.com/Practitionist/familiarise_web/pull/3815) for the skipped class refund in FIN13 and [PR #3591](https://github.com/Practitionist/familiarise_web/pull/3591) for the licence invoice and reminder checks in FIN19 and FIN28.

## 1. Executive summary and financial launch readiness

**Hold general financial launch.** There are **20 P1 and 8 P2** findings. Of the 28, 21 are confirmed by the checked-in implementation and seven are strongly supported under explicit timing, policy or provider conditions. No confirmed P0 meets the requested catastrophic-impact threshold. Several P1s are independent reasons to withhold particular products. The immediately actionable distinction is which business flows can safely operate.

| Release decision | Evidence and minimum exit condition |
|---|---|
| Hold automatic enterprise terms and licence sales | The renewal transaction conflicts with its own unique index. The final aligned period cannot enter the invoice cohort. Zero-seat months can turn into retroactive bills. Prove one successor and complete dated period coverage on migrated PostgreSQL. |
| Hold affected paid class returns and mixed-credit refunds | One skipped make-up can reduce a later refund twice. A full return with referral tender can leave fee, promotion and tax records standing. Compare customer recovery and each individual financial account. |
| Gate sponsor credit, overage collection and wallet closeout | Draft paperwork changes exposure. An overage can increase the charge after the check. Prior returns can strand refundable principal. Require a reconciled statement for each affected account. |
| Hold affected payout and chargeback automation | Gross withholding can use the wrong base. A tax reversal can leave a stale liability. A disputed side payment may never offset its original capture. Verify by party, payment, payout and tax adjustment. |
| Stage lower-impact release work | The eight P2s chiefly concern recoverable parks, narrow rounding differences, notices, aged tax exceptions and reporting. A financial close covering those cohorts still needs an explicit discrepancy review. |

The platform has meaningful controls. It uses integer paise, separately attributable journals, conditional transitions, row locks, duplicate handling and explicit recovery. A matching payment amount can coexist with incorrect allocations. An atomic transaction can enforce an invalid billing sequence. Neither the severity count nor a passing unit suite establishes the absence of a catastrophic interaction.

### Scope and evidence convention

I refreshed GitHub refs and fast-forwarded the default checkout from `5b783323a` to the commit above on `perf/join-loading-f2-longtail`. That commit includes `origin/dev` at `db4a03bb49720023aeaaf3f85108cf981b40ff68`. The refreshed `origin/prod` was `e2c87c0230eb22c135bf8872021053e4ca6858ae`. All findings target the default checkout. No branch is evidence of an applied migration, a running release or the enabled configuration of an account.

Confirmed means a reachable source path and data conditions imply the described result. Strongly supported means a remaining assumption is identified. No actual customer loss is asserted. Examples use hypothetical amounts. Locations are repository-relative and line numbers are one-based. IDs are local to this report. The [booking report](booking-subsystem-audit.md) uses F-prefixed finding IDs, distinct from the finance topic tags. Both reports count a shared problem in their own product context. The overlap table in section 6 identifies which to track once.

### Money flow and authority

| Stage | Record and writer | Decision and downstream dependency |
|---|---|---|
| Offer → quote | Plan, instance, effective rates, discount and attribution. `lib/payments/pricing/derive-checkout-amount.ts:1-65`, `lib/payments/checkout/pricing.ts:164-274`. | Apply at most one pre-tax discount. Tax the resulting supply under the stamped regime. Apply referral credit as tender subject to the promotional cap. Use the buyer-facing preview as a comparison point. FIN18 concerns the purchase revision. |
| Quote → reservation or immediate booking | `lib/payments/checkout/orchestrate.ts:217-348,724-759`, `lib/payments/checkout/commit/index.ts:46-115,148-275,314-350`, `lib/payments/checkout/commit/payment-row.ts:36-79,118-152`. | Payment records the order amount and intent. PaymentLeg records funding. An appointment or held seat is separate. Internal and zero-value decisions can settle synchronously. An open external order still needs an outcome. |
| Provider → captured money and entitlement | `lib/payments/webhooks/handlers.ts:363-405,1807-1840,2016-2067,2158-2288,2508-2536,2857-2896`. | Success must be attributed to the correct order and compatible booking. An expired or displaced hold needs recovery. The late-capture path, parked receipts and refund markers have separate lifecycles. A failed checkout does not prove the absence of a later receipt. |
| Booking → earning → journal | `lib/payments/payouts/earnings-service.ts:190-266,307-325,768-802,1552-1655,1734-1810`, `lib/collaborators/revenue-split.ts:5-48`. | Determine eligible team at the relevant time, effective scope and rate card, fee or waiver, host share, tranches, tax and party liabilities. LedgerTransaction and its entries are the accounting history. Earnings record settlement eligibility. The wallet balance is a separate controlled cache. |
| Sponsor → collection | `lib/payments/checkout/org-funding.ts:53-99`, `lib/payments/billing/invoice-rollup.ts:149-192,292-346`, `lib/payments/billing/org-invoice-settlement.ts:38-112,208-228`, `jobs/billing/generate-subscription-invoices.ts:66-92,168-219`. | Wallet spends funded balance. Invoice accrues an organizational receivable before roll-up. A licence can carry a zero funding leg with a nonzero economic price and is billed separately by contract period. Program use, sponsor identity and host earnings are distinct. |
| Reversal and loss | `lib/payments/operations/refund.ts:461-490,1248-1296,1463-1507,1860-1884,2065-2155`, `app/api/webhooks/utils.ts:2080-2110,2510-2547,3100-3147`. | Separate refund request, pending commitment, actual provider return, lost amount, credit note, restored tender, earnings reversal and clawback. An owed marker is work to complete. A dispute may require a later deduction figure. |
| Eligibility → disbursement | `lib/payments/payouts/payout-service.ts:2485-2509`, `lib/payments/payouts/org-payout-service.ts:178-199`, `lib/payments/payouts/shared-lifecycle.ts:83-118`, `lib/payments/payouts/clawback-recovery.ts:95-159`. | Pending and trust-parked earnings require release. Independent holds survive until their own resolution. Select eligible shares, net attributable debt and withholding, then distinguish acceptance, completion, failure and bank reversal. Recoveries must stay traceable to the original payee. |
| Provider clearing → bank and reporting | `jobs/reconcile/reconcile-gateway-settlements.ts:379-424,516-577,798-876,1019-1056`. | Individual recon rows check identity and economic amounts. Net settlement moves clearing to cash. Bank confirmation, issued tax documents and dashboard aggregation each answer different questions. FIN17, FIN20, FIN23 and FIN27 expose those differences. |

**Reachability.** `docs/decisions/2026-11-09-payment-gateways-one-rail.md` identifies Razorpay as the current rail. No active Stripe lifecycle was established. `lib/feature-flags.ts:6-25` gates host organizations, live payouts, TDS admin, dunning suspension, saved cards and EMI. Gross TDS defaults on unless explicitly disabled. `lib/payments/core/razorpay-key-mode.ts:4-23` distinguishes collection mode and payout egress requirements. No runtime secrets or merchant configuration were inspected. Registered GST, eligible mixed tender, CHARGE_MEMBER, CHARGE_ORG, verified membership and funded contracts are conditions specific to their findings. A personal mentorship purchase or renewal is a term purchase and allocation. Enterprise licence invoicing has its own recurring clock. No independent automatic personal card mandate is presumed.

## 2. Findings by priority and topic

Only the primary topic counts. A zero can indicate shared handling under another topic. Secondary tags in section 4 identify those connections.

| Primary topic | P0 | P1 | P2 | IDs |
|---|---:|---:|---:|---|
| F01 Pricing and calculations | 0 | 1 | 0 | FIN18 |
| F02 Payment lifecycle | 0 | 0 | 0 | — |
| F03 Gateway integration | 0 | 0 | 0 | — |
| F04 Ledger and accounting | 0 | 2 | 0 | FIN11, FIN10 |
| F05 Commission and revenue sharing | 0 | 0 | 0 | — |
| F06 Refunds and cancellations | 0 | 2 | 0 | FIN13, FIN14 |
| F07 Disputes | 0 | 1 | 0 | FIN08 |
| F08 Payouts and settlement | 0 | 0 | 2 | FIN21, FIN25 |
| F09 Wallets and enterprise | 0 | 4 | 0 | FIN05, FIN06, FIN15, FIN16 |
| F10 Discounts, credits and referrals | 0 | 0 | 0 | — |
| F11 Recurring billing | 0 | 5 | 1 | FIN01, FIN02, FIN04, FIN03, FIN19, FIN28 |
| F12 Tax and documentation | 0 | 2 | 2 | FIN12, FIN09, FIN24, FIN26 |
| F13 Concurrency | 0 | 0 | 0 | — |
| F14 Reconciliation | 0 | 1 | 2 | FIN17, FIN23, FIN27 |
| F15 Financial approvals | 0 | 1 | 0 | FIN07 |
| F16 Reporting | 0 | 0 | 1 | FIN20 |
| F17 Database integrity | 0 | 0 | 0 | — |
| F18 Operations | 0 | 1 | 0 | FIN22 |
| **Total** | **0** | **20** | **8** | **28 distinct roots** |

## 3. Master prioritized backlog

### P0

None established. FIN01 affects all applicable automatic renewals under the checked-in index. Treat it as critical to that product launch. The affected population, contract sizes and recovery window do not establish catastrophic platform loss.

### P1

| Order | ID | Topic | Finding | Evidence |
|---:|---|---|---|---|
| 1 | [FIN01](#fin01) | F11 | Automatic renewal collides with its own active term | Confirmed |
| 2 | [FIN02](#fin02) | F11 | The final aligned licence period cannot become billable | Confirmed |
| 3 | [FIN13](#fin13) | F06 | A skipped replacement is deducted twice on class cancellation | Confirmed |
| 4 | [FIN11](#fin11) | F04 | Mixed-credit reversals leave offsetting fee and promotion balances | Confirmed |
| 5 | [FIN12](#fin12) | F12 | A mixed-payment credit note reverses only the cash | Confirmed |
| 6 | [FIN05](#fin05) | F09 | Rolling unpaid bookings into draft releases credit headroom | Strongly supported |
| 7 | [FIN06](#fin06) | F09 | Organization overage increases exposure after the credit check | Confirmed |
| 8 | [FIN15](#fin15) | F09 | A reversal spanning program periods charges the original assignment | Confirmed |
| 9 | [FIN16](#fin16) | F09 | One earlier wallet return can strand refundable top-up money | Confirmed |
| 10 | [FIN07](#fin07) | F15 | Wallet closeout can exceed the amount shown for approval | Strongly supported |
| 11 | [FIN08](#fin08) | F07 | Member overage chargebacks look for the wrong journal | Strongly supported |
| 12 | [FIN10](#fin10) | F04 | Post-payout tax reversals leave liability accounts stale | Confirmed |
| 13 | [FIN09](#fin09) | F12 | Gross withholding blends different expert share ratios | Confirmed |
| 14 | [FIN14](#fin14) | F06 | Split partial refunds can exceed an individual accrual leg | Confirmed |
| 15 | [FIN04](#fin04) | F11 | A new licence agreement can inherit an unusable billing reference | Confirmed |
| 16 | [FIN03](#fin03) | F11 | Zero-seat periods stay open and later acquire a charge | Confirmed |
| 17 | [FIN18](#fin18) | F01 | Plan edits can separate charged price from purchased service | Strongly supported |
| 18 | [FIN22](#fin22) | F18 | An entire failing page can prevent later session refunds | Confirmed |
| 19 | [FIN17](#fin17) | F14 | A settlement amount match can be treated as cash before settlement | Strongly supported |
| 20 | [FIN19](#fin19) | F11 | Licence billing can commit a stale seat quantity | Strongly supported |

### P2

| Order | ID | Topic | Finding | Evidence |
|---:|---|---|---|---|
| 1 | [FIN23](#fin23) | F14 | Commercial credit can leave tax collectible after gross reversal | Strongly supported |
| 2 | [FIN21](#fin21) | F08 | A hold can outlive the first-paid-invoice trust release | Confirmed |
| 3 | [FIN20](#fin20) | F16 | Outstanding on the organization dashboard ignores collections and credits | Confirmed |
| 4 | [FIN27](#fin27) | F14 | Reconciliation can match a refund whose local status disagrees | Confirmed |
| 5 | [FIN28](#fin28) | F11 | Ended agreements can receive upcoming renewal notices | Confirmed |
| 6 | [FIN24](#fin24) | F12 | Organization notes give odd GST paise to the opposite head | Confirmed |
| 7 | [FIN26](#fin26) | F12 | Consumer note and refund journal round partial GST differently | Confirmed |
| 8 | [FIN25](#fin25) | F08 | Split host clawbacks can retain a paise of withholding | Confirmed |

## 4. Detailed findings by topic

The first bullet states the affected workflow, preconditions and expected invariant. Each acceptance test is proposed unless specifically identified as executed in section 11. Dependencies include shared validation and corresponding booking IDs. A topic without a primary item is covered in section 10.

### F01 · Pricing and calculations

#### FIN18

**P1 · Plan edits can separate charged price from purchased service**

F01 / F02, F11, F13 · Strongly supported, medium-high confidence

- **Expected and trigger.** Consultation or mentorship checkout with an offer edit committed after pricing and before materialization. Charge and frozen terms should belong to one accepted offer.
- **Implementation and cause.** `lib/payments/checkout/orchestrate.ts:217-237,290-348,724-759` carries earlier pricing from `lib/payments/checkout/pricing.ts:164-235`. `lib/payments/checkout/handlers/consultation.ts:41-93` writes agreedPricePaise from the later plan. `lib/payments/checkout/subscription-demand.ts:30-89` combines a window with purchaseTermsOf from a new read. `lib/booking/entitlement.ts:343-361` and `lib/payments/checkout/handlers/subscription.ts:35-51,126-142` freeze those terms. `lib/payments/checkout/commit/payment-row.ts:67-79,118-152` uses carried amounts.
- **Effect and safeguards.** An earlier ₹5,000 offer can acquire a new lower allowance or an inconsistent agreed amount. Existing-sale protection in `app/api/plans/subscriptions/[subscriptionPlanId]/route.ts:316-357` and an immutable snapshot help once the sale exists. Actual exposure depends on edit timing and fields changed.
- **Design direction.** Use one material offer revision, including duration, weekly quota, tax and discount basis. Requote a changed offer or honor all its earlier terms. Resolve any order already opened.
- **Regression acceptance.** Pause after pricing and edit only amount, then duration and allowance, including zero-to-paid. Accepted charge, terms, window and invoice must all match or the attempt must stop without a live entitlement.
- **Dependencies.** Booking F05. Recheck credit headroom in FIN06.

### F04 · Ledger and accounting

#### FIN11

**P1 · Mixed-credit reversals leave offsetting fee and promotion balances**

F04 / F05, F06, F10 · Confirmed, high confidence

- **Expected and trigger.** Personal booking paid partly by a still-restorable referral credit. A full reversal should return each funding and revenue account to its pre-booking position, except for any explicit retained cost.
- **Implementation and cause.** `lib/referrals/service.ts:324-353,427-438,660-737` reduces the liability on spend and restores it separately. `lib/payments/payouts/earnings-service.ts:1552-1582,1613-1655,1734-1775` debits PLATFORM_PROMO for the credit tender. `lib/payments/operations/refund.ts:1091-1106,1485-1507,1982-2036,2065-2136,2184-2212` filters REFERRAL_CREDIT when positive legs exceed cash. The refund journal plugs funding minus shares and tax to PLATFORM_FEE. There is no matching promotional credit in that filtered list.
- **Effect and safeguards.** For ₹1,000 service plus ₹180 tax, ₹100 credit and ₹1,080 card, assume ₹800 expert and ₹200 fee. Reversing the card, ₹800 and ₹180 debits only ₹100 of fee. Restoring the credit reinstates its liability but leaves ₹100 extra fee and expense. The net can balance while revenue and promotion reports are both overstated. The credit-only path at `lib/payments/operations/booking-refund.ts:1268-1301` is distinct.
- **Design direction.** Separate restored noncash tender from cash reimbursement and reverse its booking debit once. Keep the referral liability movement distinct from the sale reversal.
- **Regression acceptance.** Full and cumulative partial reversals must restore original account-by-account balances, including promo, fee, liability and clearing, without returning credit as cash. Include expired and previously revoked awards.
- **Dependencies.** FIN12 for matching documentation.

#### FIN10

**P1 · Post-payout tax reversals leave liability accounts stale**

F04 / F06, F07, F08, F12 · Confirmed, high confidence

- **Expected and trigger.** Already paid expert or host share followed by refund or loss with positive withholding returned. Tax subledger, party payable and recovery amount should agree.
- **Implementation and cause.** `lib/payments/payouts/shared-lifecycle.ts:83-118` books withholding on completion. `lib/payments/tax/tds-service.ts:283-392,490-528` records negative tax adjustments. `lib/payments/payouts/paid-consultant-clawback.ts:89-151` and `lib/payments/operations/refund.ts:1727-1759,2143-2155` combine net recovery with gross reversal. `docs/finance/40-payouts/06-tds-withholding.md:93-103` explicitly identifies the absent journal on both rails.
- **Effect and safeguards.** For an ₹800 share settled as ₹790 cash and ₹10 withholding, reversing ₹800 and recovering ₹790 leaves a ₹10 party debit and stale ₹10 tax liability after the tax record reverses. Each journal balances. The bank-return path has its own entry and does not repair a sale refund.
- **Design direction.** Link an offset between tax and party accounts to each actual tax reversal. Reconstruct historical differences by adjustment ID and original payout before any controlled correction.
- **Regression acceptance.** Reconcile gross, cash, receivable, party payable, TDS record and TDS payable after partial then full refund, lost dispute, filed quarter and bank reversal. Replays add nothing.
- **Dependencies.** FIN09 and FIN25 determine the correct amount.

### F06 · Refunds and cancellations

#### FIN13

**P1 · A skipped replacement is deducted twice on class cancellation**

F06 / F02, F04, F11 · Confirmed, high confidence

- **Expected and trigger.** Four sold class sessions cost ₹400. The first is cancelled, one learner takes ₹100 back in lieu of the replacement, others attend the replacement, then the remaining three are cancelled. That learner is owed ₹300 more.
- **Implementation and cause.** `lib/booking/class-sessions.ts:1280-1356` skipUnderLock keeps the seat and uses the source occurrence key. `app/api/appointments/[appointmentId]/cancel/route.ts:1249-1263` enters whole-event refund handling. `lib/booking/class-series.ts:135-167,192-212,221-247,540-562,629-643` seatLedgerFrom counts the ended replacement by sold number. `lib/payments/operations/event-refunds.ts:1064-1138` subtracts sessionsOwedPaiseFrom again, including the skip.
- **Effect and safeguards.** ₹400 − ₹100 classwide delivery − ₹100 prior skip gives ₹200 new, or ₹300 lifetime despite no service to that learner. The ordinal guard prevents two sends for a miss, while the balance cap prevents excess. Neither proves the minimum due.
- **Design direction.** Attribute delivered and returned units to the same learner and sold number. Subtract a previous return only against an obligation included in the release base.
- **Regression acceptance.** Cancel before and after the replacement and after another delivered session. Compare skipper and attendee. The example yields ₹400 and ₹300 lifetime respectively, even on repeated cancellation or delayed completion.
- **Dependencies.** Booking F02. FIN22 for safe recovery.

#### FIN14

**P1 · Split partial refunds can exceed an individual accrual leg**

F06 / F04, F09, F17 · Confirmed, high confidence

- **Expected and trigger.** Two positive invoice legs, base and invoiced overage. Cumulative reversals should equal the one-shot result and never exceed a sibling leg.
- **Implementation and cause.** `lib/payments/operations/refund.ts:1282-1296,1463-1507,1575-1598` applyRefundCascade orders legs by creation time, floors each per call, then assigns the entire leftover to the last leg. Reversal siblings accumulate. `prisma/migrations/0_baseline_05_payment_guards/migration.sql:276-318` rejects any sibling overrun. For already paid invoices `lib/payments/operations/refund.ts:2474-2486` mintRefundCreditNote separately sums floors without distributing the remainder.
- **Effect and safeguards.** 5,001 and 4,999 paise, refunded twice at 5,000 each. In that order each split is 2,500 and 2,500. The second reversal becomes 5,000 on a 4,999 leg and the database blocks settlement. Reversing order makes the last leg receive 5,002 on 5,001. On the paid branch the two notes can total just 9,998. The whole-payment limit is respected.
- **Design direction.** Calculate cumulative target by original leg, distribute residual deterministically within capacity and post deltas from prior reversals. Use the same amounts for the note.
- **Regression acceptance.** Exercise both orders, issued and unbilled and paid states, uneven partials, one-paise remainder and replay. The terminal original and reversed vectors must match exactly and all valid calls commit.
- **Dependencies.** FIN06 produces the compound leg. FIN24 for note heads.

### F07 · Disputes

#### FIN08

**P1 · Member overage chargebacks look for the wrong journal**

F07 / F03, F04, F14 · Strongly supported, medium-high confidence

- **Expected and trigger.** CHARGE_MEMBER side payment captured by card with a provider loss. The chargeback must offset the accounts actually credited at capture. Reach assumes this optional collection path produces a disputed charge.
- **Implementation and cause.** `lib/payments/billing/overage-settlement.ts:508-535` creates the side payment. `lib/payments/webhooks/overage-handlers.ts:187-225,323-356,415-417` posts overage:<id>. `app/api/webhooks/utils.ts:1620-1641,1694-1710,2082-2110` checks for the ordinary booking journal on a first loss. For an existing case see `app/api/webhooks/utils.ts:2510-2547,2918-2963,3128-3147` and applyB2cChargebackReversal. Its absent booking branch reports and returns.
- **Effect and safeguards.** A loss arriving first can wait on a journal never created. A prior open case can reach the loss path without an offsetting clearing credit. A ₹500 loss can leave ₹500 of unsupported clearing. Discovery at `lib/payments/discovery/dispute-discovery.ts:106-155,215-236` drives the same handlers. Standard booking replay protection cannot map another journal family.
- **Design direction.** Resolve origin and reversible accounts from the actual receipt. Preserve unresolved losses as financial work until the offset is posted. Review parked receipts separately.
- **Regression acceptance.** Post a side capture followed by loss first, open then lost, zero deduction, prior partial refund and replay. Net cash must fall by the actual deduction once, with no permanent wait for a booking entry.
- **Dependencies.** FIN17 and FIN27 for detection.

### F08 · Payouts and settlement

#### FIN21

**P2 · A hold can outlive the first-paid-invoice trust release**

F08 / F09, F13, F18 · Confirmed, high confidence

- **Expected and trigger.** An unverified invoice sponsor's first payment occurs while a related earning has an independent hold. Releasing the last hold should respect the now-satisfied trust condition.
- **Implementation and cause.** `lib/payments/payouts/earnings-service.ts:768-802` checkSponsorTrustPark requires zero paid invoices. `lib/payments/billing/org-invoice-settlement.ts:208-228` updates only PENDING_TRUST on matching or unlinked payments. `lib/payments/payouts/earnings-holds.ts:148-155,284-310` restores HELD to preHoldStatus. `lib/payments/payouts/trust-park.ts:23-81` treats the stored state during verification.
- **Effect and safeguards.** A HELD earning with PENDING_TRUST beneath it misses settlement and resumes waiting after release. A new earning would qualify. Another invoice's linked earning can also be missed by the filter. `scripts/reconcile/reconcile-ledgers.ts:1599-1613` flags stale parks but does not free them. Verification or intervention can recover.
- **Design direction.** Use the same sponsor-wide eligibility on first payment and verification, including the state beneath an independent hold. Preserve genuine holds.
- **Regression acceptance.** Pay invoice A with both rails held, then release them, and reverse the order. Include B-linked earnings and multiple holds. Only eligible rows progress and none become payable twice.
- **Dependencies.** No prerequisite. Reconcile eligibility separately from FIN10.

#### FIN25

**P2 · Split host clawbacks can retain a paise of withholding**

F08 / F06, F12 · Confirmed, high confidence

- **Expected and trigger.** Completed organization payout and multiple share reversals. A full aggregate reversal should return the same tax as a single complete reversal.
- **Implementation and cause.** `lib/payments/operations/reversal-engine.ts:232-253,258-298` orgClawbackNetOfTds passes each gross slice over netPayoutPaise. `lib/payments/tax/tds-service.ts:490-528` recordOrgTdsReversal floors that slice before capping by tax left. `lib/payments/payouts/org-payout-service.ts:178-199` documents the payout identity.
- **Effect and safeguards.** For a 1,001,000 paise payout basis with 1,001 withheld, two equal gross reversals give back 500 + 500. One paise of original TDS remains and cash recovery is one paise high. The cap protects only against excess reversal.
- **Design direction.** Calculate cumulative tax attributable to all reversed shares and subtract prior adjustments. Allocate the remaining tax at final closure.
- **Regression acceptance.** Compare one, two and many reversals including different quarters. On full reversal total tax given back equals 1,001 and collectible clawback equals original cash for a payout without prior netting.
- **Dependencies.** FIN10 for postings.

### F09 · Wallets and enterprise

#### FIN05

**P1 · Rolling unpaid bookings into draft releases credit headroom**

F09 / F02, F13, F14 · Strongly supported, medium-high confidence

- **Expected and trigger.** Registered invoice-funded sponsor. Assume the open-exposure policy in `docs/finance/50-b2b/01-funding-rails-and-permutations.md:69` continues during a paperwork hold. Moving an accrual to draft changes no cash.
- **Implementation and cause.** `lib/payments/billing/invoice-rollup.ts:171-192,292-322,340-346` rollupOrgInvoiceAccruals attaches payments even if address, PO or LUT leaves the invoice DRAFT. `lib/payments/checkout/org-funding.ts:53-99` readInvoiceExposurePaise sums only unlinked net legs plus ISSUED and OVERDUE face values. `lib/payments/checkout/commit/index.ts:101-115` uses that total again.
- **Effect and safeguards.** ₹50,000 of unpaid usage on a ₹50,000 line can become zero exposure and admit another ₹50,000 before issue. The roll-up is atomic. Both gates agree on the omission. Independent program limits may still constrain sales. `__tests__/payments/checkout-open-order-reuse.test.ts:569-634` covers net unlinked usage.
- **Design direction.** Count held draft accruals once until issue or explicit release. Reconcile draft-linked legs separately from collectible issued debt.
- **Regression acceptance.** At the limit, roll to draft, retry, issue, credit and partially collect. Require continuous headroom across each noncash reclassification and a single change for each economic event.
- **Dependencies.** FIN06 and FIN20. Same root as booking F22.

#### FIN06

**P1 · Organization overage increases exposure after the credit check**

F09 / F01, F02, F13 · Confirmed, high confidence

- **Expected and trigger.** Invoice rail with CHARGE_ORG, a positive uplift and otherwise eligible program. Newly committed exposure should fit the approved account limit.
- **Implementation and cause.** `lib/payments/checkout/commit/index.ts:101-115,314-350` checks the base before `lib/payments/checkout/commit/org-utilization.ts:213-238` records usage. `lib/payments/billing/overage-settlement.ts:186-218,811-881` recordOrgOverageCharge carves the base then adds marginal plus surcharge tax and increments payment by chargedPaise − carved. See `docs/finance/50-b2b/03-rate-cards-and-overage.md:86-101`.
- **Effect and safeguards.** ₹1,000 of headroom admits ₹1,000 of base, then a ₹100 uplift plus applicable tax. Leg equality still holds after the increment. A program cycle cap and a locked balance do not check the final account exposure.
- **Design direction.** Evaluate the final net leg change inside the same controlled write, including tax, lazy allocations and child accruals. Refuse or route to explicit approval before any effect commits.
- **Regression acceptance.** Exact headroom passes. One paise less rolls back usage, seat, accrual and journal. Repeat for zero uplift, short base, two simultaneous placements and tax both on and off.
- **Dependencies.** FIN05 for the starting exposure.

#### FIN15

**P1 · A reversal spanning program periods charges the original assignment**

F09 / F06, F11, F13 · Confirmed, high confidence

- **Expected and trigger.** Sponsored mentorship consumes one unit on assignment A and another on successor B against one payment. Reversal should restore one unit to each.
- **Implementation and cause.** `jobs/billing/advance-program-cycles.ts:384-408` creates the next assignment. `lib/booking/allocation/commit/subscription-cap.ts:75-116,129-153` selects the active assignment per allocation. `prisma/schema.prisma:1902-1938` gives BookingUtilization payment scope. `lib/api/organizations/program-helpers.ts:462-496,524-561,598-654,675-715` increments the original summary, sums currentSaleLedger by payment and applies reverseBookingUtilization to the original assignment. `lib/payments/operations/refund.ts:1644-1654` consumes it.
- **Effect and safeguards.** A tries to return two units, B zero. An insufficient original counter can block the return. If A has unrelated use, A can instead be overstated in availability and B understated. A nonnegative counter and immutable usage history do not validate period attribution.
- **Design direction.** Use debit-level assignment attribution through all returns, including overage, money and unit values. Compare historical ledger totals before correcting summaries.
- **Regression acceptance.** Allocate on both sides of a rollover, partially return then fully reverse. Both periods should equal their independent pre-sale balances. Keep unrelated use intact and retry without further movement.
- **Dependencies.** Booking F03. Check replacement consumption in booking F04.

#### FIN16

**P1 · One earlier wallet return can strand refundable top-up money**

F09 / F03, F06, F18 · Confirmed, high confidence

- **Expected and trigger.** Administrative closeout of a wallet with a prior failed or partial return and remaining top-up principal. Final failure should permit controlled retry and a later distinct balance should be recoverable.
- **Implementation and cause.** `lib/payments/operations/wallet-refund.ts:264-290,350-404,418-467` listTopUpRefunds finds a prior by static top-up key. bookPriorRefunds reuses it. issueNewRefunds skips any prior before calculating remaining room. `app/api/admin/billing-accounts/[billingAccountId]/refund-remaining/route.ts:66-97` can finish with no stoppedOn and a frozen wallet.
- **Effect and safeguards.** One ₹10,000 top-up funds a ₹4,000 booking. Return ₹6,000, then restore the booking's ₹4,000. The only source is skipped on the next closeout. A failed matching attempt can have the same effect. The available calculation does net successful and pending refunds, but is never reached for this source. Late-capture retry at `lib/payments/operations/wallet-refund.ts:299-335` has different treatment.
- **Design direction.** Track the remaining economic obligation and terminal attempt state. Reuse pending identity, advance only after definitive failure or a distinct residual and surface remaining refundable principal.
- **Regression acceptance.** Exercise success then booking restoration, terminal failure, unknown result, partial prior, two sources and grant-only remainder. Return exactly eligible principal and report unresolved value until settled.
- **Dependencies.** FIN07 before automated re-drive.

### F11 · Recurring billing

#### FIN01

**P1 · Automatic renewal collides with its own active term**

F11 / F09, F13, F17 · Confirmed, high confidence

- **Expected and trigger.** Enterprise · finite ACTIVE contract, autoRenew, end reached, no successor. The scheduled handoff should preserve one active term and continuous program coverage.
- **Implementation and cause.** `jobs/contracts/auto-renew-contracts.ts:129-138,207-274,340-352` claims by stamping autoRenewedAt, then inserts ACTIVE on the same billing account before expiring its predecessor. `prisma/migrations/0_baseline_08_organisation_guards/migration.sql:79-82` defines the immediate partial unique index contract_one_active_per_billing_account_idx. The broad P2002 handler treats the collision as another renewal. `lib/cron/cleanup-registry.ts:515-539,870-892` registers both jobs. `schemas/contracts.ts:32` defaults the option on.
- **Effect and safeguards.** One worker suffices. The transaction rolls back, the next attempt repeats that order, and `jobs/contracts/expire-contracts.ts:129-146,211-238` can close access after grace. Serializable isolation preserves the contradiction. Every eligible term under this schema is exposed. Manual succession can mitigate before expiry.
- **Design direction.** Stage a successor as in `app/api/organizations/[orgId]/contracts/[contractId]/supersede/route.ts:258-301`, retiring before activating in one transaction. Identify the actual violated index and require evidence of a winning successor before recording a skip.
- **Regression acceptance.** With the real index, run one renewal, competing renewals, an interrupted renewal and a concurrent expiry. Exactly one successor, one active term, continuous assignments, old invoice links intact and one notification set.
- **Dependencies.** FIN02 before enabling rollover. Same root as booking F21.

#### FIN02

**P1 · The final aligned licence period cannot become billable**

F11 / F04, F09, F14 · Confirmed, high confidence

- **Expected and trigger.** Enterprise flat fee or occupied per-seat plan. A completed full period in a finite term should be billed once, even on nonrenewal.
- **Implementation and cause.** `app/api/organizations/[orgId]/contracts/route.ts:217-244` initializes nextInvoiceAt to the cycle end. `jobs/billing/generate-subscription-invoices.ts:66-78,114-125,199-219,269-315` uses dueSubscriptionWhere with nextInvoiceAt ≤ asOf but effectiveTo > now and ACTIVE, repeats the term check at claim and bills currentCycleStart through currentCycleEnd. Normal windows start no later than now. `jobs/contracts/auto-renew-contracts.ts:247-262` resets the clock to the next term. `jobs/contracts/expire-contracts.ts:211-238` closes without a final invoice.
- **Effect and safeguards.** For January 1 through February 1 with one monthly ₹50,000 fee and cycle end February 1, no normal tick can satisfy both predicates. A one-period term can miss its entire fee. The unique cycle guard and retries only protect selected rows. This survives a repair of FIN01.
- **Design direction.** Separate earned-period closure from eligibility for new service. Preserve the old period and economics until billed or explicitly waived. Drain outstanding periods before rebinding the subscription.
- **Regression acceptance.** Run immediately before, at and after the boundary, also several days late, with renewal on and off. One old-term liability and no overlap with the successor. Leave short-period policy explicit.
- **Dependencies.** FIN01, FIN03 and FIN19.

#### FIN04

**P1 · A new licence agreement can inherit an unusable billing reference**

F11 / F09, F17 · Confirmed, high confidence

- **Expected and trigger.** LICENSE account with an ended agreement, followed by fresh contract creation on the same account. The replacement needs its own effective billing terms or an explicit block.
- **Implementation and cause.** `prisma/schema.prisma:1646-1666` makes BillingSubscription unique per billing account and links a particular contract. `app/api/organizations/[orgId]/contracts/[contractId]/route.ts:341-364,427-430` looks up by contract and ends the old subscription without removing it. POST `app/api/organizations/[orgId]/contracts/route.ts:110-171,201-244` refuses supplied economics if any subscription exists, accepts omission in that case and creates a subscription only with supplied fields.
- **Effect and safeguards.** The operator following the error's termination advice remains blocked. Omitting fee fields can leave a new contract with no billable subscription. `lib/api/organizations/seat-count.ts:63-81` cannot count seats on the new contract and `jobs/billing/generate-subscription-invoices.ts:66-78` excludes the old one. Supersession has its own transfer, which ordinary creation lacks.
- **Design direction.** Require a matching live subscription when activating a licence. Explicitly support restart with historical period preservation or refuse the new contract with a working transition.
- **Regression acceptance.** Terminate then restart and separately expire then restart. Check both fee models with supplied and omitted economics. No active unbillable licence, no silent reuse of old rates and no loss of historic invoices.
- **Dependencies.** FIN01–FIN03.

#### FIN03

**P1 · Zero-seat periods stay open and later acquire a charge**

F11 / F01, F09, F13 · Confirmed, high confidence

- **Expected and trigger.** Per-seat enterprise subscription still in term. Zero seats throughout a closed month should produce zero liability for that month.
- **Implementation and cause.** `jobs/billing/generate-subscription-invoices.ts:123-143,168-218,297-314` computes rate × activeSeatCount. The nonpositive subtotal branch continues before advancing the cycle. `lib/api/organizations/seat-count.ts:54-106` updates the current count. The next sweep prices the old dates with the new quantity. Compare `__tests__/enterprise/contracts-per-seat.test.ts:102-157` for ordinary billing.
- **Effect and safeguards.** January closes empty. A February activation at ₹2,000 per seat creates a positive January invoice dated against the untouched cursor. The skipped counter records no durable closure. Invoice uniqueness permits the first erroneous bill.
- **Design direction.** Persist a zero-value period disposition and advance atomically. Keep a cutoff quantity or reconstruct it from dated assignments. Distinguish zero seats from missing fee terms.
- **Regression acceptance.** Close two empty months, add a seat, retry the sweep twice. No liability for either empty month, exactly one for the occupied one, and a reason for each skipped period.
- **Dependencies.** FIN02 and FIN19.

#### FIN19

**P1 · Licence billing can commit a stale seat quantity**

F11 / F01, F13 · Strongly supported, medium-high confidence

- **Expected and trigger.** Per-seat invoice with a committed seat correction between cohort read and claim. Assume corrections effective for the billed period should be reflected when the claim wins.
- **Implementation and cause.** `jobs/billing/generate-subscription-invoices.ts:123-143,168-218,297-314,343-355` reads subscriptions and computes the subtotal outside the serializable write. The predicate checks ID, due range and term, while line quantity and money use the old sub.activeSeatCount. `lib/api/organizations/seat-count.ts:54-106` can update it independently.
- **Effect and safeguards.** A corrected ten-seat count of eight at ₹1,000 still yields ₹10,000 instead of ₹8,000. The transaction starts after the stale read. The job lease and cycle uniqueness prevent duplicates, not a stale price. A contractual period-end snapshot would change which quantity wins.
- **Design direction.** Establish a durable cutoff with dated entitlement changes and validate the selected period version under claim. Re-read mutable inputs in the transaction if claim time is authoritative.
- **Regression acceptance.** Pause after selection and commit a correction, change term status or change organization eligibility. One bill should use the documented cutoff and no closed organization should be billed accidentally.
- **Dependencies.** FIN02 and FIN03.

#### FIN28

**P2 · Ended agreements can receive upcoming renewal notices**

F11 / F16, F18 · Confirmed, high confidence

- **Expected and trigger.** Billable organization with a recently terminated flat-fee subscription, reminder still null and next invoice date inside the window. An ended agreement should not promise another charge.
- **Implementation and cause.** `jobs/billing/generate-subscription-invoices.ts:82-92,477-510,529-552` renewalReminderWhere checks date and organization status only. The claim checks reminder nullity. The invoice cohort at `jobs/billing/generate-subscription-invoices.ts:66-78` also checks active term. `app/api/organizations/[orgId]/contracts/[contractId]/route.ts:341-364,427-430` retains the subscription on termination.
- **Effect and safeguards.** The owner can receive a fee notice for an agreement excluded from billing. Claim-first suppression prevents duplicate notices but allows the first misleading one. This finding establishes a communication error only.
- **Design direction.** Share upcoming-period eligibility between notice selection and claim. Use a different communication for final accrued charges.
- **Regression acceptance.** Terminate before selection and between read and claim, and include an expired term, draft and active control. Only the eligible term gets one renewal notice.
- **Dependencies.** FIN02 for distinguishing final charges.

### F12 · Tax and documentation

#### FIN12

**P1 · A mixed-payment credit note reverses only the cash**

F12 / F06, F10, F16 · Confirmed, high confidence

- **Expected and trigger.** Registered personal sale with invoice, usable referral credit and full timely refund. A reversed supply should leave no remaining issued value when all consideration is restored.
- **Implementation and cause.** `lib/payments/billing/consumer-invoice.ts:302-325` mintConsumerInvoice adds original credit usage to cash. `lib/payments/operations/refund.ts:1860-1878` passes only input.amountPaise to mintConsumerCreditNote. `lib/payments/billing/consumer-invoice.ts:476-496,540-562,590-604` proportions the invoice heads on that figure. `lib/payments/operations/refund.ts:2083-2096` instead uses the cash fraction of payment to reverse journal GST.
- **Effect and safeguards.** On FIN11's ₹1,180 invoice, a full ₹1,080 cash refund plus ₹100 restored credit yields a ₹1,080 note and ₹100 residual invoiced. At ₹180 IGST the residual tax is ₹15.25 while the journal reverses all ₹180. Row locks and unique trigger IDs cap over-crediting but cannot reconstruct missing consideration.
- **Design direction.** Pass a cumulative supply reversal including the applicable noncash component into the document path, retaining the provider amount as a separate figure.
- **Regression acceptance.** Require invoice less notes, journal tax and remaining supply to agree after full refund, split refund, reversal with a loss, and a replay. The gateway returns exactly ₹1,080 in the example.
- **Dependencies.** FIN11 and FIN26.

#### FIN09

**P1 · Gross withholding blends different expert share ratios**

F12 / F05, F08, F13 · Confirmed, high confidence

- **Expected and trigger.** Gross-engine consultant payout with multiple partially reversed earnings and heterogeneous commission or fee waiver. The standing gross should be the sum of the standing amounts of the selected earnings.
- **Implementation and cause.** `lib/payments/payouts/consultant-tds.ts:54-74` earningsGrossPaise aggregates gross, share and refunded share before calling `lib/payments/payouts/earnings-reversal.ts:63-78` grossStandingPaise. `lib/payments/payouts/payout-service.ts:2485-2509` uses this base. The per-earning allocation in `lib/payments/tax/tds-service.ts:245-270` and `docs/finance/40-payouts/06-tds-withholding.md:85-103` retains individual attribution.
- **Effect and safeguards.** Two ₹1,000 gross earnings yield shares ₹800 and ₹1,000. Returning ₹400 on the first leaves ₹1,500 gross. Pooling returns ₹2,000 × (1 − 400/1,800) rounded to ₹1,555.56. A cap limits withholding but cannot fix the base. Uniform commissions mask the defect. Live disbursement is separately gated.
- **Design direction.** Compute the remaining gross by earning before summing. Reuse that decomposition for subsequent reversals and year-to-date reporting.
- **Regression acceptance.** Mix waived and paid fees, reverse either share, vary batching and verify ₹1,500 in the example. An unchanged set of earnings must give the same base under any payout partition before statutory thresholds.
- **Dependencies.** FIN10, FIN25. Tax policy needs review separately.

#### FIN24

**P2 · Organization notes give odd GST paise to the opposite head**

F12 / F06, F16 · Confirmed, high confidence

- **Expected and trigger.** Intra-state invoice with an odd tax total reversed in full while still eligible for tax credit. Reversal by head should reproduce the issued heads.
- **Implementation and cause.** `lib/compliance/gst.ts:221-233` floors CGST and gives SGST the remainder. `lib/payments/operations/refund.ts:2533-2536,2696-2705` mintRefundCreditNote and mintInvoiceRefundCreditNote floor SGST and give CGST the remainder.
- **Effect and safeguards.** An invoice with 181 paise tax splits 90 and 91. The note splits 91 and 90. Grand total and cap pass despite one head over-reversed and one under-reversed. Repeated partials can accumulate differences.
- **Design direction.** Use cumulative targets per original head and consume only remaining head balances.
- **Regression acceptance.** Test odd and even tax, one full and many partial notes, both entry points and IGST. Each head closes exactly and never crosses its own remaining amount.
- **Dependencies.** FIN14 for gross leg allocation.

#### FIN26

**P2 · Consumer note and refund journal round partial GST differently**

F12 / F04, F06, F16 · Confirmed, high confidence

- **Expected and trigger.** Timely partial card refund, registered consumer invoice, no credits or discounts. The tax note and posted GST movement should agree at the same cutoff.
- **Implementation and cause.** `lib/payments/billing/consumer-invoice.ts:476-496` deriveConsumerCreditNoteAmounts rounds cumulative tax per head to nearest. `lib/payments/operations/refund.ts:2083-2096` calculates cumulative tax with default prorate. `lib/payments/utils/money.ts:17-39` defaults to floor.
- **Effect and safeguards.** ₹50 refunded from ₹1,180 with ₹180 IGST reverses 763 paise on the note and 762 in the ledger. Later full reversal can wash out the difference. It persists on a partial and can move between reporting periods. Both calculations independently cap tax.
- **Design direction.** Share the cumulative tax allocation between the document and posting. Keep explicitly approved commercial exceptions separate.
- **Regression acceptance.** Compare a ₹50 partial, repeated small refunds and full closure across reporting periods. Sum of statutory heads matches each posted delta after retries.
- **Dependencies.** FIN12 for the common consideration basis.

### F14 · Reconciliation

#### FIN17

**P1 · A settlement amount match can be treated as cash before settlement**

F14 / F03, F04, F08 · Strongly supported, medium-high confidence

- **Expected and trigger.** Razorpay reconciliation when a complete set of lines references an entity still created or later failed. This relies on the timing of the recon feed. No such production entity was inspected.
- **Implementation and cause.** `jobs/reconcile/reconcile-gateway-settlements.ts:102-108,863-876,1019-1056` fetchSettlementAmount checks identity, currency and amount. postSettlementJournals moves the matched net between gateway clearing and CASH without using the entity state. [Razorpay settlement entity](https://razorpay.com/docs/api/settlements/fetch-with-id/) and [settlement lifecycle](https://razorpay.com/docs/payments/settlements/) distinguish creation, processing and failure.
- **Effect and safeguards.** If ₹90,000 of matching lines becomes visible before success, a durable cash debit can precede actual transfer. An amount equality check, a watermark and a unique key cannot establish bank receipt. Even a processed transfer needs a defined in-transit policy. The feed timing is the remaining uncertainty.
- **Design direction.** Record provider state alongside amount. Require a supported movement state and keep unsettled versus bank-confirmed amounts distinguishable. Revisit failures and reversals without duplicating the original posting.
- **Regression acceptance.** Replay a fixed recon page with created, failed and processed entities, then a late bank mismatch. No failed transfer increases cash. Exactly one successful advance and explicit unresolved bank variances.
- **Dependencies.** FIN27. Confirm feed guarantees before rollout.

#### FIN23

**P2 · Commercial credit can leave tax collectible after gross reversal**

F14 / F04, F06, F12 · Strongly supported, medium-high confidence

- **Expected and trigger.** Open issued organization invoice with a booking refund past the configured tax cutoff. The code says the platform bears retained GST. Reach requires an unpaid invoice still open then.
- **Implementation and cause.** `lib/payments/operations/refund.ts:1999-2005,2083-2097,2526-2573` credits gross ORG_RECEIVABLE, retains tax and frees cnTotal plus unreversedTaxPaise on the PO. The commercial note carries only the subtotal. `lib/payments/billing/org-invoice-settlement.ts:47-68` subtracts just issued totalPaise and receipts.
- **Effect and safeguards.** Reversing ₹1,180 can free ₹1,180 and clear that receivable but leave ₹180 in collectible balance after a ₹1,000 commercial note. A tax cutoff preserves liability to government. The billing calculation independently presents residual debt to the customer. A manual write-off could intervene.
- **Design direction.** Define the amount economically released independently of tax-document value. Reconcile invoice, receivable and PO under the approved bearer policy.
- **Regression acceptance.** Before and after cutoff, fully and partially reverse an open billed sale. Compare remaining payable, freed PO and net receivable. If the platform bears the tax, no residual is charged to the buyer.
- **Dependencies.** FIN20. Accounting sign-off on the bearer.

#### FIN27

**P2 · Reconciliation can match a refund whose local status disagrees**

F14 / F03, F06, F07 · Confirmed, high confidence

- **Expected and trigger.** A provider refund debit is present but local processing is still pending or failed on a booking. A positive reconciliation result should distinguish financial completion from reference agreement.
- **Implementation and cause.** `jobs/reconcile/reconcile-gateway-settlements.ts:401-417,498-516,543-574,798-853` loadPageLookups selects refund ID and amount without status. matchLine returns amountCheck for a known refund. The unresolved rematcher processes exceptions. Top-up and invoice refunds instead consult journal movement.
- **Effect and safeguards.** A ₹2,000 provider debit and ₹2,000 failed local record can match identifiers and value without confirming the return cascade. Separate webhook or refund recovery may resolve it. A matched line alone does not reveal this exception. Dispute face versus actual deduction is a separate open mapping question.
- **Design direction.** Retain amount matching but expose a separate outcome and journal discrepancy. Recheck unresolved business effects even on amount-equal lines.
- **Regression acceptance.** Supply same ID and amount with pending, failed and successful states, then delayed success. Only the final reconciled effect clears the discrepancy. No new refund is sent by the checker.
- **Dependencies.** FIN08 and FIN17.

### F15 · Financial approvals

#### FIN07

**P1 · Wallet closeout can exceed the amount shown for approval**

F15 / F09, F13, F18 · Strongly supported, medium-high confidence

- **Expected and trigger.** Administrative wallet return with two active admins and a finite proposal above ₹25,000. The assumed control is approval of the recorded amount. A signed mandate for the whole changing balance would require a different explicit policy.
- **Implementation and cause.** `lib/backoffice/ops-proposals.ts:15,49-58` sets the threshold. `lib/backoffice/ops-action-log.ts:442-484,502-520` stores and replays priced.amountPaise. `app/api/admin/billing-accounts/[billingAccountId]/refund-remaining/route.ts:32-65,80-121` prices balance less grants but invokes execution without that amount. `lib/payments/operations/wallet-refund.ts:386-404,418-460` recomputes spendable funds during the walk. Compare `docs/decisions/2026-12-12-held-event-refund-pays-at-most-approved.md` for the related event policy.
- **Effect and safeguards.** A ₹30,000 proposal followed by an ordinary ₹10,000 top-up can return ₹40,000. The drift check, actor separation, freeze and available-funds cap all pass. The risk is a different approved outflow, not evidence of a negative wallet or an unauthorized actor.
- **Design direction.** Bind the decision to a finite cumulative refund amount, or require a new decision when the basis grows. Surface the approved and executed totals side by side.
- **Regression acceptance.** Approve after a top-up, a restored booking, a grant and a balance decrease. Total newly sent plus relevant pending value stays within the reviewed decision, or the decision is refreshed. Retry without duplicate movement.
- **Dependencies.** FIN16 for prior attempts.

### F16 · Reporting

#### FIN20

**P2 · Outstanding on the organization dashboard ignores collections and credits**

F16 / F09, F14 · Confirmed, high confidence

- **Expected and trigger.** An ISSUED or OVERDUE invoice has a partial bank receipt or issued credit. The outstanding figure should agree with what remains payable.
- **Implementation and cause.** `app/api/organizations/[orgId]/billing/route.ts:99-106,203-206` sums totalPaise. `app/dashboard/organization/[orgId]/billing/InvoicesPanel.tsx:100-110,138-154` labels the result Outstanding and uses it for limit usage. `lib/payments/billing/org-invoice-settlement.ts:38-84` outstandingPaiseByInvoice deducts issued notes and receipts for actual collection.
- **Effect and safeguards.** ₹10,000 face, ₹2,000 credited and ₹3,000 received still shows ₹10,000 instead of ₹5,000. The payment path nets the balance, limiting the defect to the read model. Whether to reserve the gross credit line is separate.
- **Design direction.** Display collectible, face value, pending accruals and policy-defined exposure distinctly. Use the settlement arithmetic for collectible.
- **Regression acceptance.** Compare dashboard, detail and payment quote after each receipt, note, full payment and repeated event. No negative collectible value or double counting.
- **Dependencies.** FIN05, FIN23.

### F18 · Operations

#### FIN22

**P1 · An entire failing page can prevent later session refunds**

F18 / F06, F13, F14 · Confirmed, high confidence

- **Expected and trigger.** Active classes with ten oldest outstanding cancellations each throwing repeatedly and an eleventh payable. Independent obligations should continue to progress.
- **Implementation and cause.** `lib/cron/cleanup-registry.ts:2643-2678` runs settleCancelledSessions. `scripts/appointments/settle-cancelled-sessions.ts:129-209,289-321,405-423,790-803,1134-1229` selects oldest startsAt with take limit. refundAndTell can aggregate the fault and return null. The pending seat prevents the settlement stamp. The separate plan cursor does not advance this page.
- **Effect and safeguards.** Each tick reselects the same failures. Later customers wait indefinitely while this condition persists. A handled failure need not increment the run error count. The lease prevents duplication and aggregate telemetry helps diagnosis, but neither schedules the eleventh refund.
- **Design direction.** Separate due work from retry deadlines and record per-obligation outcomes. Guarantee bounded progress and escalate persistent cases under their existing identity.
- **Regression acceptance.** Ten persistent failures plus one valid obligation must complete the latter within a bounded number of runs. Recover the ten and verify a single return each, with honest failed, pending and successful counts.
- **Dependencies.** Booking F09. FIN13 before replay.

## 5. Violated financial invariants

These are engineering checks derived from the implementation. “Inferred” indicates the policy choice still needing confirmation. Monetary examples use INR and integer paise throughout.

| Check and source | Required relationship and exception | Findings |
|---|---|---|
| Units and precision · `lib/payments/settlement-currency.ts:1-10`, `lib/payments/utils/money.ts:1-39`, `AGENTS.md` | Postgres money is BigInt paise. Normal client reads map to numbers. Group sums must preserve safe integer range. Exact integer prorating has explicit rounding. Do not infer that two valid rounding modes reconcile. | FIN14, FIN24–FIN26 |
| Checkout · `lib/payments/pricing/derive-checkout-amount.ts:1-65`, `lib/payments/billing/consumer-invoice.ts:302-325` | For a personal sale, taxable base = accepted list − applicable pre-tax discount. Gross = base + assessed tax. Cash due = gross − applied credits. One version must supply the amount and entitlement. Mixed credit is consideration. The original discount is separate. | FIN11, FIN12, FIN18 |
| Funding and reversals · `prisma/migrations/0_baseline_05_payment_guards/migration.sql:232-327`, `lib/payments/operations/refund.ts:1463-1507,1982-2066` | Positive non-referral cash or accrual funding must reconcile to payment under the trigger's scope. Pure licence and referral tender have explicit treatment. Reversal siblings stay nonpositive and bounded by their respective sources. A full reversal should close every source regardless of partition. | FIN06, FIN11, FIN14 |
| Available return · `lib/payments/refundable-balance.ts:11-52,80-131`, `prisma/migrations/20261213090000_refund_guard_records_outcomes/migration.sql:1-33` | New refund room = max(0, payment − counted pending/successful refunds − applicable dispute returns). Use actual deducted amount including zero when known. An unknown figure can block issuance while the owed marker waits. Recording a return that already happened has an intentional exception. Customer entitlement must also set a lower bound on recovery. | FIN08, FIN13, FIN16, FIN22 |
| Double entry · `lib/payments/ledger/post.ts:9-26,122-166`, `prisma/migrations/0_baseline_06_ledger_guards/migration.sql:4-52` | Sum of debits equals sum of credits by journal. The economic identity must agree on replay. Attributable balances after a full return equal opening balances plus explicitly retained fees, tax or recoveries. Balanced postings alone do not prove that last condition. | FIN08, FIN10, FIN11, FIN17, FIN23 |
| Commission · `lib/collaborators/revenue-split.ts:5-48`, `lib/payments/payouts/earnings-service.ts:266-325,1734-1775`, `lib/payments/pricing/platform-fee.ts:76-112` | Calculate eligible team slices at the applicable time. Each collaborator takes the floor of its basis-point slice and the owner gets the remainder. Exclude self-purchases where specified. Apply the applicable rate, waiver and host policy. Party liabilities + platform allocation + tax must reconcile to funded and subsidized debits. No single commission percentage was assumed. | FIN09–FIN11 |
| Disbursement · `lib/payments/payouts/org-payout-service.ts:178-199`, `lib/payments/payouts/earnings-reversal.ts:63-78`, `lib/payments/payouts/earnings-holds.ts:284-310` | For the org payout, cash + withheld + recovered = netPayoutPaise. Eligible earnings exclude unresolved holds. A consultant's outstanding gross is the sum of the remaining per-earning gross. Return of a paid share must separately settle the cash recovery and the tax release. | FIN09, FIN10, FIN21, FIN25 |
| Exposure and collection · `docs/finance/50-b2b/01-funding-rails-and-permutations.md:63-69`, `lib/payments/billing/org-invoice-settlement.ts:38-84` | Limit test uses open exposure plus this booking. Counting net accrued work continuously during draft is inferred. Collectible = max(0, invoice − issued credits − receipts) under the current reader. It must also reconcile to remaining economic debt. | FIN05, FIN06, FIN20, FIN23 |
| Wallet · `lib/payments/operations/wallet-refund.ts:190-208,264-290,386-404`, `lib/backoffice/ops-proposals.ts:15,49-58` | New return ≤ spendable balance less grants and pending amounts, and ≤ remaining top-up principal. A finite approval as an additional bound is inferred. Failed attempts do not consume principal. | FIN07, FIN16 |
| Contract and allocation · `prisma/migrations/0_baseline_08_organisation_guards/migration.sql:79-82`, `jobs/billing/generate-subscription-invoices.ts:66-92,168-219,297-314`, `lib/api/organizations/program-helpers.ts:524-561` | At most one active contract per account. A valid renewal should yield one successor. Every completed billable period is closed once with attributable quantity. Per assignment, usage = attributable debit less its own reversals. Notices should reflect charge eligibility. | FIN01–FIN04, FIN15, FIN19, FIN28 |
| Settlement · `jobs/reconcile/reconcile-gateway-settlements.ts:498-577,1019-1056` | Reconcile signed movements to the provider's net, then require an eligible transfer state and separately track bank receipt. Matching an external reference cannot establish that the local cascade completed. | FIN17, FIN27 |

## 6. Cross-subsystem dependencies

### Shared root causes across reports

| Booking | Finance | Single work item and required boundary |
|---|---|---|
| F21 | FIN01 | Renewal handoff. Preserve program access and past invoices. |
| F22 | FIN05 | Draft exposure. Check both committed seat and organizational limit. |
| F02 | FIN13 | Per-learner class delivery and refund attribution. |
| F03 | FIN15 | Utilization attribution through rollover. |
| F05 | FIN18 | Commercial quote version through frozen entitlement. |
| F09 | FIN22 | Refund selection and fair progress. |

Booking F04 concerns returning a retained cancellation and consuming another sponsored unit. FIN15 concerns debit attribution between assignments. They share test data but have distinct remedies. Booking F13 concerns what the customer is told about asynchronous completion. FIN22 concerns which refunds the worker actually reaches. FIN11 changes account allocations and FIN12 changes the document basis. One can remain wrong when the other is corrected.

### Incident-informed failure review

Public incidents supplied scenarios. Neither the existence nor the frequency of a Familiarise failure was inferred from another company.

| Research input | Applied review and additional acceptance scenario |
|---|---|
| The [CFPB consent order concerning ACI Worldwide](https://files.consumerfinance.gov/f/documents/cfpb_aci-worldwide-corp_consent-order_2023-06.pdf#page=11) records payment instructions from testing that resulted in multiple debits. | Follow order creation, gateway mode, approval replay and retry identity separately. The local key-mode guard and related tests reduce exposure. No live mode assessment was made. Before disbursement, require a non-transacting environment check, inert fixtures and proof that a retry cannot create a new economic payment. FIN07 and FIN16 need both amount and identity checks. |
| [Square's September 2023 incident](https://developer.squareup.com/blog/incident-summary-2023-09-07/) describes offline payments reaching processing after service returned. [Stripe's retry engineering article](https://stripe.com/blog/idempotency) describes ambiguous network outcomes. | Simulate success before response loss, expired reservation before notification, a customer starting again and an operator retry during recovery. Require every provider receipt to map to one booking, an explicit parked liability or a completed return. Trace order reuse, pre-mint adoption, late capture, wallet closeout and payout retry. A newly generated provider request ID alone is insufficient evidence of a new obligation. |
| [Razorpay webhook guidance](https://razorpay.com/docs/webhooks/best-practices/) covers redelivery and ordering. | Reorder refund success, failed notification, capture and dispute loss. Repeat first-loss versus open-first on the overage rail (FIN08). Duplicate an identical webhook and separately deliver two different notifications describing the same business outcome. Compare refund, credit note, earning, ledger, exception and notice counts. |
| [Razorpay settlement reconciliation](https://razorpay.com/docs/api/settlements/fetch-recon/) covers different transaction kinds, debits, credits, fees and tax. [Razorpay settlement states](https://razorpay.com/docs/payments/settlements/) distinguish an unsent record, a transfer sent to the bank and a failure. | Reconcile a multi-page day with a refund on the next day, one missing line, a zero-net group, a partial dispute deduction and an equal-amount failed transfer. Require explicit exceptions for status mismatches, no duplicate cash movement and separate bank evidence. FIN17 and FIN27 separate two failure layers. |
| [Cal.com's incident report](https://cal.com/blog/incident-review-database-load-cascading-failures-what-we-learned-january-27-2026) connects database pressure to cascading failure. | Exercise a full failing page, interrupted ticker, lease expiry and a second runner. Check which transaction committed before a timeout. Verify fair progress for new liabilities without blindly replaying old payments. FIN22 reproduces the selection problem without needing load. |

### Reconciliation and recovery plan

1. **Establish scope with read-only comparisons in an approved environment.** Compare active contracts to periods, ended agreements to issued dates, assignment IDs to usage rows, and draft-linked net legs to exposure. Separate missing obligations, duplicated amounts and timing differences.
2. **Build a per-payment account reconciliation.** Tie captured amount, promotional tender, pending and final returns, dispute deduction, supply notes, journal by account, party recovery and any unposted tax adjustment to their IDs. Mark ambiguous external outcomes for evidence gathering. No refund should be sent solely because one local row is absent.
3. **Reconcile each payout and provider movement.** For each original payout and retry chain compare eligible earnings, withheld, recovered, cash and provider status. For each settlement compare signed detail, fees, tax, entity status, transfer reference and bank receipt. Show age, owner and last successful comparison for unresolved differences.
4. **Remediate only after proving forward behavior.** For already-completed effects prefer attributable corrections under financial review. Retain existing transaction and document history. Distinguish a compensating journal from a new customer disbursement. No repair, backfill or external comparison was run here.

## 7. Recommended remediation order

| Stage | Scope and suggested design | Exit criteria |
|---|---|---|
| 1 · Preserve existing obligations | FIN01–FIN04 and FIN19 together. Establish the old period's durable disposition before switching economics or clock. In parallel prevent additional under-refunds in FIN13 and stalled work in FIN22. | Migrated-database boundary and failure tests. No duplicate active term, skipped full period, retrospective empty-period charge or blocked later customer. |
| 2 · Bind amounts before committing | FIN18, FIN05–FIN07 and FIN15. One accepted offer and one net exposure change under the applicable transaction. Retain allocation identity and explicitly constrain the reviewed wallet amount. | Pause at pricing, seat count, approval, program rollover and commit. Compare both competing results and all committed records. |
| 3 · Reverse original economics | FIN11–FIN14, FIN16, FIN08. Restore only attributable money, credit, overage and supply. Calculate cumulative targets before deltas. Match retries to the outstanding amount. | Compare one full return with all partitions of a small sale. Include odd paise, payment plus credits, failed and delayed attempts, and an unplaced session. |
| 4 · Protect payouts and close | FIN09, FIN10, FIN17, then FIN21, FIN23–FIN27. Prove why a payout is available and why cash moved. Match each withholding reversal and outstanding debt to a journal. | Independent per-account and per-head reconciliation, holds and release permutations, and explicit non-success settlement treatment. Confirm the gate status before enabling any live rail. |
| 5 · Finish operating surfaces | FIN20, FIN28 and follow-up on earlier exceptions. Keep dashboard, notification, receivable and payment quote consistent. | Same account at the same instant produces explainable gross, outstanding, exposure, next charge and recovery figures. |

Use small implementation PRs grouped by these business invariants, with a failing regression and an explicit review of historical treatment in each. Avoid coupling a pure report review to migrations or money-moving repairs. No PR was created.

## 8. Unverified hypotheses

Excluded from severity totals. Each needs a different observation to establish impact.

- **Alert delivery after an earnings hold failure.** The combined runs failed `__tests__/payments/refund-owed.test.ts:1204-1241` while the single case passed. `lib/observability/row-failures.ts:149-169,325-354,418-478` hands a held claim back by shifting its timestamp by a lease, then selects strictly older rows. Within one clock tick equality can differ from a real later run. Verify with controlled time at equality, immediately after and after a restart. The symptom concerns paging after the marker cleared. It does not prove a missing transfer.
- **Parked receipts and losses.** `lib/payments/ledger/unapplied-receipts.ts:18-39` supplies a different journal family and `lib/payments/operations/refund.ts:1439-1459` recognizes parked money. Establish the disputed-receipt path through the complete recovery lifecycle before extending FIN08 beyond side charges.
- **Partial dispute reconciliation.** The adjustment comparison at `jobs/reconcile/reconcile-gateway-settlements.ts:568-574` uses face value. Compare an actual provider contract example with a smaller final deduction and a subsequent reversal before treating all adjustments as the deducted figure.
- **Large-wallet history.** `lib/payments/operations/wallet-refund.ts:350-365` requests 100 prior refunds. Provider pagination, practical per-source caps and any secondary discovery must be resolved before claiming a missed historical refund.
- **Post-commit crash and stale delivery.** A confirmed external transfer followed by a local timeout requires evidence from provider identity and the subsequent replay. No reproducible duplicate bank payout or systemic double capture was demonstrated. Verify normal, held, failed and ambiguous results with controlled adapters.
- **Legacy identifiers and missing snapshots.** Validate a migration rehearsal against representative permitted synthetic data before assuming all old appointments, rate cards, invoice series and external metadata are reconstructible. No live cohort was examined.

## 9. Accounting, tax and product decisions requiring human verification

- Finance and the CA should confirm taxable supply with promotions, restored versus expired tender, recognized revenue on returned services, the party bearing tax after cutoff, the treatment of negative adjustments in filed periods and the applicable withholding base and threshold. FIN09, FIN10, FIN12 and FIN23–FIN26 compare competing software representations. They do not assert a statutory rate or legal conclusion.
- Define whether CASH means a provider-processed transfer or confirmed bank funds and how to account for transit, rejected transfer and bank fees. Confirm provider visibility of unsuccessful settlement IDs. A transaction reference helps trace funds but does not itself prove credit.
- Confirm whether an approval covers a fixed maximum or a variable-balance mandate, the disposition of residual operator grants, and when a frozen wallet can resume service. State whether unpaid linked drafts continue consuming credit and whether issued credit notes and receipts immediately restore limit headroom.
- Confirm the per-seat census instant, correction grace, partial periods, trial conversion, early termination, rate changes, and the final invoice timing. Specify the treatment of an unverified sponsor paying one invoice while another remains outstanding. Define whether a prepaid plan's remaining usage follows the member across contract rollover.
- Confirm GST registration regime, export/LUT handling, supplier and buyer state, rounding policy, TDS exemption evidence, TCS applicability and statutory filings with the responsible advisors. No independent legal opinion, tax return validation or conclusion that an additional tax rail is required is offered.

## 10. Coverage matrix

Inspected means a concrete producer and consumer or invariant were traced. Partial means selected branches, not every entry point or data permutation. Blocked refers to verification requiring a database, runtime configuration, external account or integration outside this read-only audit. N/A means no active implementation was established for the specified alternative.

| Area | Status | Inspected and remaining boundary |
|---|---|---|
| F01 Pricing | Inspected core, partial edges | Paise, safe conversion, exact proration, pre-tax promotion, gross credits, rate changes and terms. No exhaustive numeric range generation or every display converter. |
| F02 Payments | Inspected core | Initial, open order, grant, expired, late, failed and recovery states, provider association and parked receipt paths. External replay blocked. |
| F03 Providers | Partial, Stripe N/A | Razorpay order, event mapping, duplicate and out-of-order cases, test/live guard, settlement entity and RazorpayX paths. No runtime mode or account access. |
| F04 Ledger | Inspected core | Posting identity, balances, residuals, clearing, promotional liability, debt, compensation and reversals. No historical trial balance or independent rebuild. |
| F05 Commission | Partial | Team and owner allocation, scoped rates, fee waiver, platform residual, organization share and reversal. Rate-card combinations, deleted collaborators and backdated plans sampled only. |
| F06 Refunds | Inspected core | Full, partial, prior return, owed marker, gateway event, customer credit, invoiced and unbilled, cancellations and paid clawback. Policy/deadline variants partial. |
| F07 Disputes | Partial | First loss, open then terminal, deduction, earlier refund, non-booking receipt, held earnings and replay. No evidence submission or network execution. |
| F08 Payouts | Partial, live blocked | Expert and organization rails, available and held state, gateway failure classes, maker/checker, retry linkage, debt, withholding and release. No disbursements, bank statement or settlement fee verification. |
| F09 Enterprise | Inspected core, partial variants | Sponsor, host and hybrid roles, wallets, top-ups, grants, account freeze, invoice and licence funding, assignments, overages, dated periods and contract continuity. Institutional variants share these paths. No distinct general balance-transfer product assumed. |
| F10 Incentives | Partial | Discount recheck, cap, nonstacking, credit usage, restoration, promotional journal. Invitation attribution, reward fraud review, every campaign and expiry permutation excluded. |
| F11 Recurrence | Inspected core | Personal terms and session entitlements, trial fallback, recurring B2B billing, reminder, seat changes, supersession and expiry. Full proration and automated card mandates unestablished. |
| F12 Compliance | Partial | Regime stamp, invoice and credit note, odd heads, cutoff, withholding, reversal, exemption tests. No statutory certification, filing, external tax table or independent TCS implementation verified. |
| F13 Concurrency | Partial, DB blocked | CAS, transaction boundaries, immediate uniqueness, stale cohort reads, lease, dedupe keys, split reversals and retries. No real locks, process crash injection or pool saturation. |
| F14 Reconciliation | Inspected core, provider blocked | Lookup, match, missing rows, failed status, amount and fee, rematch, settlement total and stale trust watchdog. No live exceptions, bank confirmation or actual discrepancies measured. |
| F15 Financial authority | Partial | Ordinary actor, sponsor, beneficiary and administrative proposal contracts, amount derivation, maker/checker and threshold. No live identities, adversarial testing, complete permissions matrix or deployed configuration review. |
| F16 Reporting | Partial | Organization summary and collectible detail, posted revenue, earnings and tax documents. Customer and expert view parity, exports, all date filters and timezone cutovers were not systematically exercised. |
| F17 Schema | Partial, migration execution blocked | Prisma money fields, identity, relations, baseline payment, ledger, organization and earnings guards, subsequent outcomes, payout retry and earning reversal migrations. No complete deletion graph, migration replay, production backfill or applied schema inspection. |
| F18 Reliability | Partial | Cron registration, claims and progress, alert budgeting, duplicate job, failure recovery, staged notices and finite pages. No production logs, monitoring, latency or load measurements. |

**Other subsystem boundaries.** Using the inventory in `README.md:39-68`, the main flows directly involve checkout, pricing, ledger, payouts, refunds, enterprise, collaborators, credits, backoffice, workers and observability. Profiles, authentication, tenancy, offering terms, scheduling, booking, email, referral growth, compliance and deployment were considered through their financial inputs or outputs. Digital product entitlements, meeting evidence, support and moderation, reviews, chat and document storage received limited or no independent review. A passing dependency test is not product certification.

## 11. Residual risks and audit limitations

### Verification performed

All runs below used the local Jest binary in band with CI mode, no coverage or Jest cache, a network restriction and blocked writes under the worktree. The booking rerun permitted local Unix sockets for the TypeScript test runner. The runs overlap and are not additive. Jest warned of a duplicate package name in the existing Netlify build tree.

| Post-refresh selection | Result and interpretation |
|---|---|
| 25 payment suites, four enterprise suites and cancelled-session settlement | **29 of 30 suites passed, 701 of 702 tests passed.** The failure expected one later alert and observed zero in refund-owed. |
| Nine additional suites covering row failures, contract expiry and ended-state display, numbering, overage capture, invoice healer, serialization retry, credit note tax remainder and cutoff | **9 of 9 passed, 88 of 88 tests passed.** The ended-contract test concerns presentation. It cannot exercise the active-contract unique index. |
| Booking, scheduling and refund-owed cross-check | **247 of 248 suites passed, 2,805 of 2,806 tests passed** after permitting local IPC. Same alert assertion. The focused case on its own passed with 51 others skipped. Treat the suite failure as unresolved. |

**Independent arithmetic check.** I recalculated the numerical examples for FIN09, FIN12–FIN14, FIN25 and FIN26 in memory using integer arithmetic. For FIN14 I enumerated positive leg amounts from 1 through 100 paise each, with every possible first positive partial followed by its positive complement. Holding the leg order fixed, the per-call floor and last-leg remainder overshot the second leg in **978,920 of 1,000,000** ordered cases. This tests the arithmetic directly. It neither measures real invoice frequency nor invokes the application, provider or database. For two legs, the overshoot is exactly one paise whenever the first leg's initial proportional allocation is fractional. The database limit then matters much more than that nominal amount.

The first selection used the following existing suites. File stems in this table have the suffix `.test.ts`.

| Directory | Stems |
|---|---|
| `__tests__/payments/` | refund-discount-reversal, refund-dispute-deduction, refund-ledger-clearing, tds-reversal, payout-194o-individual-exempt, dispute-terminal-change-and-zero-deduction, gateway-settlement-recon, overage-member-capture-journal, checkout-open-order-reuse, pricing-levers-invariants, checkout-price-parity, paid-consultant-clawback, consultant-payout-clawback, org-invoice-w4b, pending-trust-hold-release, payout-failure-classify, clawback-recovery-netting, refund-webhook-status-guard, webhook-replay-matrix, payout-controls, rate-card-scoped-settlement, razorpay-test-key-guard, checkout-discount-recheck-at-commit, refund-owed, earning-reversal-rows |
| `__tests__/enterprise/` | refund-credit-note, wallet-doors, wallet-journal-atomicity, contracts-per-seat |
| `__tests__/scripts/` | settle-cancelled-sessions |

No production, remote database, real provider account, real money, real messages or deployed environment was accessed. No new tests, application fixtures, migrations or configuration were created. The suggested examples are source-derived acceptance cases. The review cannot establish volume, affected balances, historic remediation, deployed branch parity, legal compliance or runtime concurrency outcomes. It is a broad static audit supported by selective local tests. A launch decision still needs migrated-database, controlled-provider and end-to-end verification.

## Deprecated & Superseded Approaches

| Prior review or decision | Current disposition |
|---|---|
| `.claude/audits/2026-10-19-finance-productionization/spec-w0.md:7-11` | The historical FIN-01 example involved a CUID-only metadata rule. `schemas/webhooks/metadata.ts:10-21` now delegates to the shared identifier contract. The original writer assumption has changed. No carryover of the older P0 classification. Legacy data compatibility is unverified. |
| `.claude/audits/2026-10-19-finance-productionization/spec-w4b.md:34-41` | The old FIN-20 gross-payment mismatch is resolved on the inspected payment path. `app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/pay/route.ts:104,171,317` uses invoiceOutstandingPaise. FIN20 in this report is a surviving reporting inconsistency outside that path. |
| `docs/finance/40-payouts/06-tds-withholding.md:93-103` | Existing acknowledged gap, FIN10. Separate new checks of gross attribution and cumulative return precision produced FIN09 and FIN25. A successful full bank reversal does not prove a refund-driven reversal. |
| `prisma/migrations/20261213090000_refund_guard_records_outcomes/migration.sql:1-33` | The later database definition takes precedence over a baseline-only interpretation. A recorded gateway outcome may exceed what the current system would initiate. The distinction preserves the observed event for review. |
| `prisma/migrations/20261215110200_expert_payout_retry_of_unique/migration.sql:1`, `lib/payments/payouts/payout-failure-class.ts:41-106` | The refreshed tree adds explicit retry uniqueness and failure classification. A general claim of unbounded duplicate retries would overlook those safeguards. Independent provider acceptance is still unverified. |
| Earlier booking report at `f411d6aab` | Three earlier findings were retired in the companion report. The surviving skipped-return and queue defects are FIN13 and FIN22. The other findings are newly recorded in this comparison unless identified as existing above. That classification does not date their introduction or imply a search of every historical PR. |
