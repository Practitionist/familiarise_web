---
title: TDS withholding on payouts
type: reference
audience: engineers changing payout tax code, and finance operators checking a withholding
status: live
last-reviewed: 2026-12-24
---

# TDS withholding on payouts

This page answers what is withheld from a payout. When the platform pays an expert or a host organisation, it withholds income tax at source (TDS) as an e-commerce operator under section 194-O of the Income-tax Act 1961, which is section 393(1) Table Sl. 8(v) of the Income-tax Act 2025 (payment code 1035) from 1 April 2026. Only Indian residents are paid, so a non-resident is refused at disbursement. The statutory rules and the quarterly return are in [TDS rules and returns](../60-tax/03-tds-rules-and-returns.md).

## The expert rail at a glance

Look for the three things that decide the figure: the base, the tax already assigned this year, and what the payout can carry.

```mermaid
flowchart TD
  accTitle: How an expert payout's TDS is decided
  accDescr: The base is this payout's gross, or zero or the whole year's gross for an individual or HUF with a verified PAN. Earlier tax and carry are netted, then the result is withheld, carried or credited.
  A["Gross of this payout,<br/>after refunds"] --> B{"Individual or HUF<br/>with verified PAN?"}
  B -->|"no"| C["Base: this gross"]
  B -->|"yes"| D{"Year's gross with it<br/>above ₹5 lakh?"}
  D -->|"no"| E["Base: zero"]
  D -->|"yes"| F["Base: the whole<br/>year's gross"]
  C --> G["Due: tax on base"]
  E --> H["Due: tax on base less<br/>tax already assigned"]
  F --> H
  G --> I["Add carried tax"]
  H --> I
  I -->|"more than the payout"| J["Withhold all of it,<br/>carry the rest"]
  I -->|"zero or more"| K["Withhold"]
  I -->|"below zero"| L["Credit it in cash"]
```

## Which engine runs

`planExpertPayoutTds` (`expert-tds.ts`) reads `process.env.TDS_ENGINE ?? "194O"`.

- **194-O (default).** The rules on this page.
- **`TDS_ENGINE=LEGACY`.** A ₹50,000 yearly threshold (`TDS_THRESHOLD_PAISE`, 5,000,000 paise) on the cumulative net share of completed payouts, taxing only the part above it, at the 194-O rate. It is a flag-only fallback. `tds-service.ts` is still imported by the live engine for its financial-year arithmetic and record writers, so it is not dead code.
- **Shadow mode.** With `ENABLE_TDS_194O_GROSS=false` (on by default), the planner withholds on the net share and records `TDS_194O_GROSS_SHADOW_DIFF` when the gross-based figure would differ.

The organisation rail has no engine switch.

## The base: gross consideration

Section 194-O taxes the gross amount of the sale, not the platform's commission. The base is therefore the gross of the earnings in the payout, after pro-rated refunds, without GST. `ExpertEarnings.grossAmountPaise` is the list price before discounts, credits and tax (`Payment.originalAmountPaise`, or a collaborator's slice of it). `earningsGrossPaise` sums it and takes off the part matching the refunded share, on the payout's totals. For example, three ₹5,000 sessions of Hannah Anderson's have a gross of 1,500,000 paise although her share after the platform fee is 1,200,000, and 1,500,000 is the base.

## The rate

`computeTdsForPayout` (`lib/compliance/tds.ts`) picks it, using the latest `TdsRate` row in force for 194O or its 2025 equivalent `393-8(v)`, with built-in defaults if there is none. The table is append-only (`tds_rate_append_only`).

| Situation      | Rate                   |
| -------------- | ---------------------- |
| PAN on file    | 10 basis points (0.1%) |
| No PAN on file | 500 basis points (5%)  |

A PAN is on file for an expert only when an encrypted PAN is stored and `isPanVerified` is true (`expertPanOnFile`). A furnished but unverified PAN is withheld at the no-PAN rate and loses the yearly exemption until an administrator verifies it ([the holder name check](04-razorpayx.md#the-holder-name-must-match-the-pan) covers the PAN door). An organisation needs only an encrypted PAN. The other sections in the constants (194J, 194C, 195) are not used by payouts.

## The yearly exemption

`resolve194OTaxablePaise` (`lib/compliance/tds-194o.ts`) applies the ₹5,00,000 exemption (`TDS_194O_EXEMPTION_PAISE`, 50,000,000 paise) only when all three hold:

1. the payee is an individual or a HUF (`taxEntityType` `INDIVIDUAL` or `HUF`; a company, firm, LLP or unknown type is taxed from the first rupee);
2. a verified PAN is on file;
3. the financial year's gross, including this payout, is at most ₹5,00,000.

Without it, the base is this payout's gross. Within it, the base is zero. When the year's gross first goes above ₹5,00,000, the base is the whole year-to-date gross, not only the excess (pending confirmation by a chartered accountant). The financial year runs April to March in India time (`getIndianFinancialYear`).

## Year-to-date, catch-up and carry

`planExpertPayoutTds` works in five steps.

1. **Prior gross** (`priorFyGrossPaise`): the gross of earnings in the expert's other `PROCESSING` or `COMPLETED` payouts stamped with this financial year (an unstamped one counts by `paidAt`).
2. **Required tax** is the rate on the year-to-date base.
3. **Assigned tax** is what the expert's other live payouts this year withheld at the with-PAN rate, plus carry, less credits, with refund reversals netted. Payouts withheld at the no-PAN rate are left out.
4. **Due** is required less assigned.
5. **Catch-up** is flagged when tax is required and nothing is assigned yet. The database allows one catch-up payout per expert per financial year (`expert_payout_one_tds_catch_up_per_fy`, a partial unique index over `PROCESSING` and `COMPLETED` payouts). If two payouts race for it, the loser re-plans with `allowCatchUp` false and withholds what the winner left, but never more than the tax on its own gross.

`settle194OWithholding` then adds the tax carried from earlier payouts and caps the result at the whole payout amount, so the net is never negative. What does not fit is carried in `tdsCarryPaise`, a signed change to the running carry: positive when this payout leaves tax for later, negative when it consumes it. A negative result, which happens when refunds pull the year back to ₹5,00,000 or less after a catch-up, is a credit (`tdsCreditPaise`) paid out in cash.

### Worked examples

Hannah is an individual with a verified PAN, so the rate is 10 basis points. All figures are paise.

| Case                                                         | This gross | Year's gross after | Tax due | Share paid | Cash to bank |
| ------------------------------------------------------------ | ---------- | ------------------ | ------- | ---------- | ------------ |
| Within the exemption, ₹1,20,000 earned before                | 1,500,000  | 13,500,000         | 0       | 1,200,000  | 1,200,000    |
| Crossing: ₹4,90,000 earned before, a ₹20,000 gross payout    | 2,000,000  | 51,000,000         | 51,000  | 1,600,000  | 1,549,000    |
| After the crossing, a ₹10,000 gross payout (assigned 51,000) | 1,000,000  | 52,000,000         | 1,000   | 800,000    | 799,000      |
| Same ₹15,000 gross, PAN not verified                         | 1,500,000  | not used           | 75,000  | 1,200,000  | 1,125,000    |
| An expert registered as a company, ₹15,000 gross             | 1,500,000  | not used           | 1,500   | 1,200,000  | 1,198,500    |

In the crossing row the whole ₹5,10,000 is taxed, so TDS is ₹510, not ₹10. The next payout pays only ₹10, which is the rate on its own gross, because 51,000 of the year's 52,000 is already assigned.

**A credit.** After the crossing payout, a refund reverses ₹20,000 of the year's gross, and its 2,000 paise of tax is reversed, leaving 49,000 assigned. The next payout, a ₹5,000 gross with a share of 400,000, brings the year to ₹4,95,000. Nothing is required, so 49,000 paise comes back: the bank receives 449,000 (₹4,490). The reversed share is separately recovered as a clawback.

**A carry.** With ₹4,99,900 earned before, a ₹300 payout owes 50,020 of catch-up. It withholds all 30,000, carries 20,020 and sends nothing. The next payout, ₹1,000 gross with a share of 80,000, owes 100 of its own plus the carried 20,020, withholds 20,120 and sends ₹598.80.

A debt recovery on the same payout gives way to this tax at the send ([how much a payout gives to a debt](05-org-payouts-and-clawbacks.md#how-much-a-payout-gives-to-an-experts-debt)).

## What is written, and when

The plan is staged on the payout row just before the gateway call: `tdsAmountPaise`, `netAmountPaise`, `tdsRateAppliedBps`, `tdsFinancialYear`, `tdsCatchUpFy`, `tdsCarryPaise` and `tdsCreditPaise`, so a completion webhook that arrives at once posts the right cash leg. On the expert rail the planning year, the rate date and the deduction date `tdsDeductedAt` are one instant, taken as the send begins, so a send starting at 23:59:58 IST on 31 March files under that year even if it stages after midnight. A payout that is cancelled, returned before completion, or released unsent has every staged field cleared. A `FAILED` payout keeps them for a late confirmation; they count toward nothing until then, because history reads only `PROCESSING` and `COMPLETED` payouts.

Nothing is recorded as a deduction until the bank confirms, or, when tax leaves nothing to send, until the payout completes without the gateway. `completeExpertPayoutInTx` writes, in the completion transaction:

- the journal `payout:<id>`: `Dr EXPERT_PAYABLE`, `Cr CASH` for the cash sent and `Cr TDS_PAYABLE` for the tax (a debit for a credit payout);
- a `TDSRecord` for section `194O` with the rate and the amount credited so far in the year, counting earlier payouts by their own deduction date (by completion when they carry none). The financial year and quarter come from the deduction date, which is the first submission and never moved by a retry, not from the batch time or the bank's confirmation. A payout submitted on 31 March and confirmed on 1 April files in the January to March quarter; one with no deduction date files under its completion. Which attempt's date should count for a retried payout is an open question for the accountant;
- for a credit, a negative `TDSRecord` and a `TdsAdjustment` that says why.

A record names exactly one deductee (`tds_record_deductee_xor`) and only its own rail's payout (`tds_record_payout_rail_matches`). If a failed payout is confirmed after another has taken the catch-up, its catch-up stamp is cleared.

## Refunds and reversals

A refund after tax was recorded writes a negative `isReversal` record with a `TdsAdjustment` in the refund's transaction (`recordTdsReversal`).

- A paid earning gives back the payout's rate on the gross its reversed slice carried: the rate on the earning's gross standing before the slice, less the rate on what stands after (`earningTdsGivenBack`). It reads the payout's own record for the rate, so the slices after a payout add up to exactly what was withheld on the earning, and a year-to-date catch-up on the payout stays withheld.
- Example: a ₹1,000 sale with an ₹800 share, half refunded before its payout. The payout pays the remaining ₹400, withholding 5 percent of ₹500, ₹25, and sends ₹375. When the other half comes back, the earning gives back the ₹25 and the expert owes the ₹375. In two refunds of ₹170 and ₹330 it gives back ₹8.50 and then ₹16.50.
- A plan's weekly earnings absorb a refund unevenly, unpaid weeks first. A ₹6,000 plan of four weeks at ₹1,500 gross and ₹1,200 share, weeks one and two paid with ₹150 withheld at 5 percent: ₹4,500 comes back, the unpaid weeks and all of week two absorb it, so week two gives back ₹75 and the expert owes ₹1,125, which it was paid net. The receivable for a paid share is the share reversed less the tax given back on it, whatever else the payout held.
- The total reversed is capped at the original withholding, so a refund followed by a lost chargeback cannot reverse twice.
- An unfiled quarter is corrected in place. A filed one (`isReportedInForm26Q` or a challan number) is adjusted in the current quarter, because correcting a filed return is a manual accountant action.
- A bank return of a completed payout reverses the whole record, and any credit it paid is owed again.
- The unique key allows one reversal row per payout and quarter, so a second reversal in a quarter decrements the unfiled row by compare-and-set. Each reversal still writes its own `TdsAdjustment`.

The reversed TDS is **not journaled** on either rail: `TDS_PAYABLE` moves only on payout completion and bank return, so after a refund-driven reversal the payable keeps a residual debit equal to the tax reversed.

### A corrected ruling

When staff correct who lost a session, [its pay moves again](../../booking/30-pay-for-a-session-not-held.md#staff-correct-whose-fault-it-was) and its tax with it (`moveWithheldTax`), always in the **current** quarter, on both rails. An earlier quarter is never touched, filed or not. If the tax was given back in the current quarter already, that quarter's unfiled `isReversal` row is updated; once that row is filed, the correction is refused and nothing changes. **The accountant has still to confirm this.**

- Pay given back to its payee: the tax given back with it is recorded again, up to what had been given back. Example: ₹75 of tax was given back in Q3 with ₹1,125 of pay. In Q4 the ruling changes: ₹75 is recorded in Q4, and the ₹1,125 debt ends. The return draft credits that pay again in Q4 too, as it took it off in Q3 (`lib/compliance/tds-credit.ts`).
- Pay taken once more: the same tax is given back again.
- The record is the payout's `isReversal` row of that quarter, so its amount can be above zero and the cap still counts it.
- A refund that took a share not sent yet had given no tax back, so giving that pay back records none, and staff send it whole. Whether tax is due on it is an open question for the accountant.

## The organisation rail

An organisation payout withholds 194-O at 10 basis points (500 without an encrypted PAN) on `netPayoutPaise`, the share after the platform fee and refunds, from the first rupee, with no exemption or catch-up ([organisation payouts](05-org-payouts-and-clawbacks.md#tax-on-this-rail)). The base differs from the expert rail's gross and is pending confirmation by a chartered accountant. The deduction date is the first submission (`tdsDeductedAt`, written at the send boundary, never at a claim that is held): a ₹9,000 payout claimed at 23:50 IST on 31 March and first sent on 2 April files under the year that starts 1 April. The record is written at completion (`recordOrgTDSDeduction`).

`recordOrgTdsReversal` reverses in full on a bank return, and pro rata on a refund, a lost chargeback, a credit-funded cancellation or a completion shortfall (the reversed share over `netPayoutPaise`, `orgClawbackNetOfTds`). Its filed test is `isReportedInForm26Q` alone.

## Rules and their enforcers

| Rule                                                                     | Enforcer                                                    | Test                                                        |
| ------------------------------------------------------------------------ | ----------------------------------------------------------- | ----------------------------------------------------------- |
| The 194-O engine runs unless `TDS_ENGINE=LEGACY`                         | `resolveDueTds` in `expert-tds.ts`                          | `__tests__/payments/dispute-payout-block.test.ts`           |
| The exemption needs an individual or HUF, a PAN and at most ₹5L          | `resolve194OTaxablePaise`                                   | `__tests__/payments/payout-194o-individual-exempt.test.ts`  |
| One catch-up per expert per financial year                               | `expert_payout_one_tds_catch_up_per_fy`; the loser re-plans | `__tests__/payments/payout-194o-individual-exempt.test.ts`  |
| A payout never withholds more than it pays                               | `settle194OWithholding` capacity cap                        | `__tests__/compliance/audit-1132-regressions.test.ts`       |
| A reversal never exceeds the original withholding                        | The cap in `recordTdsReversal`                              | `__tests__/payments/tds-reversal.test.ts`                   |
| A paid earning gives back what its payout withheld on the slice          | `earningTdsGivenBack` in `tds-service.ts`                   | `__tests__/db/booking/dispute-lost-paid-payouts.db.test.ts` |
| A record has one deductee and its own rail's payout                      | `tds_record_deductee_xor`, `tds_record_payout_rail_matches` | None (database constraint)                                  |
| A catch-up is stamped with its payout's year, a credit is never negative | `expert_payout_tds_threshold_sane`                          | None (database constraint)                                  |
| A non-resident payee is not paid                                         | `processSinglePayout`, `NON_INDIA` eligibility              | `__tests__/enterprise/payout-eligibility-reason.test.ts`    |

## Where in code

- `lib/payments/payouts/expert-tds.ts`: `planExpertPayoutTds`, `earningsGrossPaise`, `mostOwnTdsPaise`.
- `lib/compliance/tds-194o.ts`: the exemption and `settle194OWithholding`.
- `lib/compliance/tds.ts`: `computeTdsForPayout`, `resolveEffectiveTdsRate`, the rate constants.
- `lib/payments/payouts/earnings-reversal.ts` (`grossStandingPaise`) and `lib/payments/tax/tds-service.ts`: reversals and records.
- `lib/payments/payouts/payout-service.ts` (`completeExpertPayoutInTx`) and `org-payout-service.ts`: staging and completion.
- `prisma/seedFiles/15a-create-tds-rates.ts`: the `TdsRate` rows.

## Deprecated & Superseded Approaches

- **Expert TDS as section 194J at ₹50,000 and 10 percent** (20 percent without PAN). The expert rail withholds under 194-O. The ₹50,000 threshold survives only under `TDS_ENGINE=LEGACY`, at the 194-O rate. The header comments of `tds-service.ts` and `tds.ts` still describe the old plan.
- **A base on the net share.** It survives only as shadow mode.
- **Reversing a fraction of the payout's withholding** (the refund over the payment, or what a plan week absorbed over its share). After a refund before the payout, that fraction is of a sale the payout never taxed, so it asked the expert for more than they were paid.
- **A quarterly draft that stamps records reported.** The export deliberately does not; see [TDS rules and returns](../60-tax/03-tds-rules-and-returns.md).
