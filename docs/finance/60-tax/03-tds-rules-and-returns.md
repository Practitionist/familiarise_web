---
title: TDS rules and returns
type: reference
audience: engineers changing tax code, and finance staff preparing a quarterly return
status: live
last-reviewed: 2026-12-31
---

# TDS rules and returns

This page states the tax-deducted-at-source rules as the code encodes them and how the quarterly return draft is produced. A rule appears only if `lib/compliance/` or `lib/payments/tax/` implements it. How withholding works on a payout (catch-up, carry, reversals) is in [TDS withholding](../40-payouts/06-tds-withholding.md).

## Which regime applies

The platform withholds as an e-commerce operator when it pays a seller. The Income-tax Act 2025 applies from 1 April 2026 and renames the provisions; the code carries both labels.

| Concept                          | Income-tax Act 1961 | Income-tax Act 2025                              | In the code                                                      |
| -------------------------------- | ------------------- | ------------------------------------------------ | ---------------------------------------------------------------- |
| E-commerce operator withholding  | Section 194-O       | Section 393(1) Table Sl. 8(v), payment code 1035 | `TdsRate` rows `194O` and `393-8(v)`; records are stamped `194O` |
| No-PAN rate                      | Section 206AA       | Section 397(2)                                   | `noPanRateBps`, `NO_PAN_BPS_194O` fallback                       |
| Quarterly return, resident payee | Form 26Q            | Form 140 (from FY 2026-27)                       | `formLabel` in `buildTdsReturnDraft`                             |

## The rules as encoded

| Rule                             | Value                                                                                                              | Where                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| Rate with a PAN                  | 10 basis points (0.1 %), from 1 October 2024                                                                       | `TdsRate` rows, `TDS_SECTION_DEFAULT_BPS`                  |
| Rate without a PAN               | 500 basis points (5 %)                                                                                             | `noPanRateBps`, `NO_PAN_BPS_194O`                          |
| Sections 194J and 194C           | 1,000 and 200 basis points (2,000 with no PAN); only a caller of `resolveEffectiveTdsRate` that names them uses it | `TDS_SECTION_DEFAULT_BPS`, `PAN_FALLBACK_BPS`              |
| Taxable base                     | Gross consideration after refunds, without GST; the platform's commission is not deducted                          | `resolve194OTaxablePaise`, `earningsGrossPaise`            |
| Yearly exemption                 | ₹5,00,000.00 (50,000,000 paise) of gross, only for an individual or HUF with a PAN on file                         | `TDS_194O_EXEMPTION_PAISE`, `TDS_194O_EXEMPT_ENTITY_TYPES` |
| Above the exemption              | The whole year-to-date gross, not only the excess (pending accountant confirmation)                                | `crossingTaxablePaise`                                     |
| Company, firm, LLP, unknown type | Taxed from the first rupee                                                                                         | `resolve194OTaxablePaise`                                  |
| PAN on file                      | Expert: encrypted PAN and `isPanVerified`. Organisation: encrypted PAN                                             | `expertPanOnFile`, `createOrgPayoutBatch`                  |
| Financial year and quarter       | April to March in India time; Q1 is April to June                                                                  | `getIndianFinancialYear`, `getIndianFYQuarter`             |
| Rate lookup                      | The latest row in force for the section on the date; built-in defaults with no row                                 | `resolveEffectiveTdsRate`                                  |
| Rate rows are append-only        | A change is a new row; `tds_rate_append_only` refuses an update or delete                                          | migration `0_baseline_07_earnings_tax_guards`              |

The seeded rows (`prisma/seedFiles/15a-create-tds-rates.ts`) are 194-O at 10 basis points from 1 October 2024 to 31 March 2026, 194J at 1,000 and 194C at 200 under the 1961 Act, and from 1 April 2026 `393-8(v)` (code 1035) at 10, 194J (1027) at 1,000, 194C (1017) at 200 and section 195 (1057) at 2,000. Every row carries its no-PAN rate and, except section 195, a yearly threshold.

`computeTdsForPayout` (`lib/compliance/tds.ts`) takes one input from the payee, whether a PAN is on file, and always withholds under 194-O. A resident payee with a PAN and ₹10,000.00 of gross is withheld ₹10.00; without a PAN, ₹500.00. There is no section override, no section 197 lower-rate certificate and no treaty rate, and the expert profile carries no tax columns, so a certificate holder is withheld at the standard rate.

**Example.** Hannah Anderson, an individual with a verified PAN, has ₹4,90,000.00 of gross in FY 2026-27. A ₹20,000.00 sale in a new payout takes her to ₹5,10,000.00, above the exemption, so the base is the whole ₹5,10,000.00 and the tax ₹510.00 (51,000 paise), not ₹20.00.

## Not implemented

- **Non-resident payees (section 195; forms 144, 145, 146).** `payoutEligibilityReason` answers `NON_INDIA` and the send refuses with a message that section 195 is not implemented. Such a payout is processed by hand outside the platform, and `payoutRequirements` does not ask a non-resident for a PAN.
- **Form 15CA and 15CB, and cross-border remittance filing.**
- **Return filing.** No code builds the FVU file, a Form 131 (old 16A) certificate or a TRACES submission. The draft below is an input to a person's filing.
- **Challans and deposits.** Depositing withheld tax is not automated.
- **Excess found after the year closes.** TDS withheld in excess and found after the financial year ends goes to a Form 26B refund claim, made by a person (check with the accountant). Code does not detect this: it dates the reversal of a filed record to the current quarter.

## Quarterly return draft

`tds-return-draft` turns a quarter of `TDSRecord` rows into the deductee-wise draft an accountant works from (`runTdsReturnDraftExport`, `jobs/compliance/tds-26q-draft-export.ts`, also reachable at `/api/cleanup/tds-return-draft`). Look for what ends up in the private bucket and what a filing marks.

```mermaid
flowchart TD
  accTitle: Quarterly TDS return draft
  accDescr: On the fifth after a quarter the job groups that quarter's records by deductee, logs a masked draft, and writes a full-PAN CSV and the list of record ids to a private bucket. An admin downloads it, a person files it, and recording the filing marks exactly those ids.
  T["Ticker: 5th of Jan,<br/>Apr, Jul, Oct"] --> J["Read the closed<br/>quarter's TDSRecords"]
  J --> A["Group by deductee<br/>and section"]
  A --> L["Masked draft<br/>in the job log"]
  A --> C["Full-PAN CSV and<br/>record ids, private bucket"]
  C --> F["Admin downloads,<br/>person files"]
  F --> M["Record the filing:<br/>mark those ids"]
```

**When.** The fifth of January, April, July and October, at 01:55 and 02:55 UTC (07:25 and 08:25 IST); the second run normally rebuilds the same file. It builds the quarter that has just closed (`closedIndianFyQuarterOf`): on 5 April, January to March. For another quarter, call the twin with `?fy=2026-27&quarter=2` and the cron secret; each argument defaults to the closed quarter's value, and a malformed one answers 400 `INVALID_PERIOD`. The lock is fail-closed. The job runs while maintenance is DEGRADED.

**What goes in.** Experts and organisations, one line for each deductee and section, so a record keeps the section it was withheld under and a reversal lands on its own record's section; the PAN and earlier-quarter baseline are looked up once per deductee. Records already marked filed are excluded, and the draft says how many; a line whose records are all filed is left out whole, so a second export never repeats a filed credit. The amount credited on a line is the sum of the quarter's completed payout amounts for that deductee and section (the expert payout amount, or the organisation net payout), net of reversal base reductions. A record with no linked payout adds its own credit instead: the rise in the deductee's running total since the previous credit record, or, for the first record of the quarter, its tax divided by its rate (with no rate, its total less the earlier-quarter baseline). A deductee whose records are all unlinked and unfiled, in one section, is credited the highest total of the quarter's credit records less the highest of earlier quarters, net of reductions. A reversal never adds credit: its row repeats its original's running total, which can belong to an earlier year. One exception: a payout that gives back tax withheld too much (`tdsCreditPaise`) has only a negative record, so that record credits the payout in full and takes nothing off. For example, a ₹7,000.00 payout that withheld ₹505.00 and a ₹20,000.00 one that gives it back file ₹27,000.00 credited, ₹505.00 withheld and a ₹505.00 reversal. So a line that mixes linked and unlinked records can exceed its completed linked payouts without being an error. For example, ₹10,000.00 paid through a linked payout and an unlinked record whose total rose by ₹3,000.00 files ₹13,000.00.

**The TDS tab shows the same credit.** The tab and the draft read the amount credited through one module, `lib/compliance/tds-credit.ts`, so for a quarter with nothing filed the tab's figure is the sum of the deductee's lines in the draft. The tab keeps counting records already filed, because it shows the whole quarter and the draft only what is still due; a deductee's figure for the year is the sum of its four quarters.

A record's year and quarter come from the payout's deduction date, `tdsDeductedAt` (the first submission, never moved by a retry), and from completion only when it carries none.

**What comes out.** A masked draft in the job log (name, type, section, code, amounts, last four PAN characters), and a full-PAN CSV in the private `org-invoices` bucket at `compliance/tds/<FY>-Q<quarter>.a.csv` or `.b.csv`, whichever the current export does not name, so at most two files hold a quarter's PANs. The ids of its records are written beside it as `<FY>-Q<quarter>.records.json` after the CSV, so a run that stops partway leaves the previous export whole. The log gets only the path, and no decrypted PAN reaches a log or a log artifact. Columns: `deductee_type,pan,deductee_name,section,payment_code,amount_credited_paise,tds_deducted_paise,quarter,financial_year,is_reversal`. A reversed deductee gets a second row with `is_reversal` true, zero credited and a negative figure, because the return treats it as an adjustment. Cells are escaped against spreadsheet formula injection, but plain numbers are left so negatives import as numbers.

**Warnings to read before filing.** A deductee with no PAN must be withheld at the higher rate, so check those lines. From FY 2026-27 the draft flags a line with no payment code. The code comes from the newest `TdsRate` row in force at quarter end for the record's section or its equivalent (`194O` and `393-8(v)` are one section), so records stamped `194O` take 1035.

**Getting the file and recording the filing.** `GET /api/admin/compliance/tds-return?financialYear=2026-27&quarter=3` (admin only, because the file holds decrypted PANs) answers a signed URL valid for ten minutes, or 404 with no complete export. The "Record filing" dialog of the TDS tab (`POST /api/admin/tds`, admin only) marks exactly the records of the export named by `exportedAt` (`GET /api/admin/tds?view=export` shows its time and count). It answers 409 `EXPORT_MISSING` with no export and 409 `EXPORT_REPLACED` when a newer one replaced it. A record written after the export, such as a later reversal, stays due. The column `isReportedInForm26Q` keeps its name and means "a person filed this", for Form 140 too. The draft job never marks anything, so it is safe to re-run; re-run it after any change to the quarter's records, before downloading. `/api/admin/tds` also takes the filing date (today or earlier in India) and the challan, BSR, acknowledgement and certificate numbers, and answers 404 unless `ENABLE_TDS_ADMIN_VIEW` is on.

**Example, a refund across years.** A ₹10,000.00 payout filed in Q4 of FY 2025-26 withheld ₹10.00, when Hannah's running total was ₹8,00,000.00. A refund in May 2026 returns it, so Q1 of FY 2026-27 has a line under `194O` (code 1035) with nothing credited and a reversal of -1000 paise. A credit in Q2 is measured from this year's running total, not the ₹8,00,000 the reversal copies (`runningTotalsBefore` skips reversals).

**Example.** Hannah's two payouts are first sent in October to December 2026 (Q3 of FY 2026-27), withholding 51,000 and 1,000 paise. A refund then reverses 2,000 paise of the first. On 5 January 2027 the CSV has one row for her with `tds_deducted_paise` 52000 and a second with `is_reversal` true and -2000. LearnPro Academy, withheld 6,000 paise that quarter, is a separate `ORGANIZATION` line.

When the return is due, and when the tax must be deposited, are in the [statutory calendar](04-msme-statutory-exports-and-calendar.md#the-statutory-dates-the-jobs-are-timed-against).

## Rules and their enforcers

| Rule                                                        | Enforcer                                                       | Test                                                          | Repair                                    |
| ----------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------- |
| The 194-O base and exemption follow their three conditions  | `resolve194OTaxablePaise`                                      | `__tests__/payments/payout-194o-individual-exempt.test.ts`    | Correct the entity type or verify the PAN |
| The draft names Form 140 from FY 2026-27                    | `buildTdsReturnDraft`                                          | `__tests__/compliance/tds-return-draft.test.ts`               | None needed                               |
| The draft builds the closed quarter                         | `closedIndianFyQuarterOf`                                      | `__tests__/compliance/tds-return-draft.test.ts`               | Pass `?fy=` and `?quarter=`               |
| Reversals are separate lines and net against the quarter    | `buildTdsReturnDraft`, `buildTdsReturnCsv`                     | `__tests__/compliance/tds-return-draft.test.ts`               | None needed                               |
| A section keeps its own line, and a filed record its return | `accumulateByDeductee`, `buildSourceRows`                      | `__tests__/db/backoffice/statutory-exports.db.test.ts`        | None needed                               |
| A filing marks its export's records and no others           | `tdsReturnCoverageSchema`, `filedRecordIds`                    | `__tests__/db/backoffice/tds-filing-covers-export.db.test.ts` | Re-run the export, then record the filing |
| The full PAN never reaches a log                            | The draft carries four characters; decryption only for the CSV | `__tests__/compliance/tds-return-draft.test.ts`               | Rotate access to the private bucket       |
| A record has one deductee and its own rail's payout         | `tds_record_deductee_xor`, `tds_record_payout_rail_matches`    | None (database constraint)                                    | None needed                               |

## Where in code

- `lib/compliance/tds-194o.ts`, `tds.ts`, `tds-return.ts`, `tds-credit.ts`.
- `lib/payments/tax/tds-service.ts`, `pan-crypto.ts`; `lib/payments/payouts/expert-tds.ts`.
- `jobs/compliance/tds-26q-draft-export.ts`, `app/api/admin/compliance/tds-return/route.ts`, `app/api/admin/tds/route.ts`.
- `prisma/seedFiles/15a-create-tds-rates.ts`.

## Deprecated & Superseded Approaches

Nothing here is live; it exists so nobody re-implements it.

- **Equalisation levy** (2 % on e-commerce supply, abolished 1 August 2024; 6 % on advertising, 1 April 2025).
- **Section 206C(1H)** TCS on the sale of goods (omitted 1 April 2025, never applied to services) and **sections 206AB and 206CCA** non-filer rates (omitted 1 April 2025).
- **Section 206AA** citations in new code: cite 397(2).
- **GST TCS under section 52**, a GSTR-8 builder, `GstTcsBatch`.
- **An expert path at 194J, ₹50,000 and 10 %.** It survives only behind `TDS_ENGINE=LEGACY`, at the 194-O rate.
- **A `quarterly-return-prep` job, `getUnreportedRecordsForQuarter`** and the `TDS_RETURN_FY` and `TDS_RETURN_QUARTER` variables. None exists.
