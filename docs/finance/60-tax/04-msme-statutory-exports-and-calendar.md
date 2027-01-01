---
title: MSME deadlines, statutory exports and the job calendar
type: reference
audience: engineers and finance staff who run or read the scheduled compliance jobs
status: live
last-reviewed: 2026-12-24
---

# MSME deadlines, statutory exports and the job calendar

Four scheduled jobs produce the platform's statutory outputs: the monthly GST register, the quarterly TDS draft, the e-invoice uploader and the MSME payment alert. This page states the MSME rule, when each job runs, and the dates they are timed against. The tax rules are in [GST invoices and credit notes](02-gst-invoices-and-credit-notes.md) and [TDS rules and returns](03-tds-rules-and-returns.md).

## The MSME payment deadline

Section 43B(h) of the Income-tax Act lets an expense owed to a micro or small enterprise be deducted only if it is paid within the time section 15 of the MSMED Act allows: 15 days, or 45 with a written agreement. A later payment is deductible only in the year it is paid. The platform pays experts and host organisations, so such a payee puts a deadline on the payout.

`computeMsmePaymentDeadline` (`lib/compliance/msme.ts`) returns the date. Section 15 counts from the day the service is accepted or deemed accepted; the platform records no acceptance date and uses the payout's creation instead.

| Payee's MSME status | Written agreement on file | Deadline from the payout's creation |
| ------------------- | ------------------------- | ----------------------------------- |
| `MICRO` or `SMALL`  | No (the default)          | 15 days                             |
| `MICRO` or `SMALL`  | Yes                       | 45 days                             |
| `MEDIUM` or `NONE`  | Either                    | 60 days                             |

A longer payment term cannot extend the 15 and 45 days. The agreement flag defaults to false, so a forgotten flag errs toward the shorter deadline. The status comes from the payee (`msmeStatus` and `writtenAgreementWithFamiliarise` on an expert, the organisation's MSME information), never from the buyer. `isValidUdyamNumber` checks the `UDYAM-XX-NN-NNNNNNN` format. Both rails stamp `mustPayByAt` on the payout at creation (`resolvePayoutMsmeDeadline`), and a payee with no status counts as `NONE`, so every payout has one. The days are India calendar days (`addIstDays`), whatever the server's time zone.

Two points of law to check with the accountant. A missed deadline carries compound interest under section 16 of the MSMED Act, with monthly rests at three times the RBI bank rate; the platform computes none. From 1 April 2026 the Income-tax Act 2025 renumbers section 43B(h) as section 37(2)(g), while code and alert text keep the old number.

**Example.** LearnPro Academy declares itself a small enterprise with a written agreement. A payout created on Tuesday 20 October 2026 gets 4 December 2026; without the agreement, 4 November; with status `NONE`, 19 December.

### The alert job

`msme-payment-alerts` (`jobs/compliance/msme-payment-alerts.ts`) runs once a day, at 03:45 UTC (09:15 IST). It has one slot on purpose, because the digest email is not idempotent.

1. It reads expert and organisation payouts whose status is not `COMPLETED` and whose `mustPayByAt` is within 5 days or past, earliest first, up to 21 a rail. Failed and cancelled payouts are included and stay listed.
2. It sends a compliance alert and an email to every administrator, and a direct email to `COMPLIANCE_ALERT_EMAIL` (`lib/company.ts`) if that address is not an administrator. The link opens the Compliance page, tab `msme`.
3. It logs `msme.payout.at_risk` with the count.

The lock is fail-open, and the job runs while maintenance is DEGRADED.

## The statutory jobs

All four run from the five-minute Netlify ticker, inside calendar windows, in bounded slices (`lib/cron/schedule.ts`).

| Job                           | When (UTC)                                            | When (IST)                           | Lock        | Held while DEGRADED | Output                                                             |
| ----------------------------- | ----------------------------------------------------- | ------------------------------------ | ----------- | ------------------- | ------------------------------------------------------------------ |
| `gst-outward-register-export` | 2nd of each month, hourly at :45 from 04:45 to 22:45  | 10:15 on the 2nd to 04:15 on the 3rd | fail-closed | Yes                 | `compliance/gst/<first day>_<last day>.csv` for the previous month |
| `tds-return-draft`            | 5th of Jan, Apr, Jul, Oct, 01:55 and 02:55            | 07:25 and 08:25                      | fail-closed | No                  | The return CSV, its record ids and a masked draft in the log       |
| `irp-uploader`                | Daily, hourly at :25 from 03:25 to 19:25, ten a slice | 08:55 onward                         | fail-closed | Yes                 | IRN, acknowledgement and QR on the organisation invoice            |
| `msme-payment-alerts`         | Daily at 03:45                                        | 09:15                                | fail-open   | No                  | A digest to administrators                                         |

Fail-closed means the job does nothing if it cannot take its lease, because two runs could break a gapless number series, register an e-invoice twice or write the same TDS file. Fail-open means it runs unlocked when the lease fails for a reason other than a lost database connection. Run any of them by hand with `POST /api/cleanup/<slug>` and `Authorization: Bearer $CRON_SECRET` (the MSME digest may be sent twice).

What each needs:

- **GST register:** the platform GSTIN, or it records a skip.
- **TDS draft:** `TdsRate` rows and the private bucket, which creates itself.
- **IRP uploader:** the platform GSTIN, `CLEARTAX_API_KEY` and `CLEARTAX_GSP_TOKEN`, or it records a skip.
- **MSME alerts:** payouts with a deadline and `COMPLIANCE_ALERT_EMAIL`.

## The statutory dates the jobs are timed against

The code enforces none of these; the jobs run so that the output is ready before them. The accountant owns the filing.

| Date                                                                        | What it is                                                                                        | Job that feeds it                               |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| 11th of each month                                                          | GSTR-1 for the previous month                                                                     | The register is ready on the 2nd                |
| 31 July, 31 October, 31 January, 31 May                                     | Quarterly TDS return for the quarter ending June, Sept, Dec, March (unchanged under the 2025 Act) | The draft is ready on the 5th after the quarter |
| 7th of the following month (March: 30 April, for a non-government deductor) | Deposit of TDS deducted                                                                           | No job                                          |
| 15 or 45 days after a payout's creation (`MICRO`, `SMALL`); 60 others       | Section 43B(h) payment deadline, statutory for `MICRO` and `SMALL`                                | `msme-payment-alerts`, five days before         |

Advance tax, the half-yearly MSME-1 return and annual GST returns are obligations too, but no job produces them.

## Rules and their enforcers

| Rule                                                       | Enforcer                                                      | Test                                                          | Repair                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------- | -------------------------------------------- |
| A micro or small payee's deadline is at most 15 or 45 days | `computeMsmePaymentDeadline`                                  | `__tests__/enterprise/msme-deadline.test.ts`                  | Correct the payee's status or agreement flag |
| Every payout has a deadline                                | `resolvePayoutMsmeDeadline`, called by both batch builders    | `__tests__/enterprise/msme-deadline.test.ts`                  | Stamp the date by hand                       |
| The digest is sent once a day                              | A one-slot window in `TARGET_WINDOWS`                         | `__tests__/maintenance/cron-tick-targets.test.ts`             | None needed                                  |
| A register slice leaves no gap in the invoice series       | Fail-closed lock; numbers taken inside the mint's transaction | `__tests__/compliance/gst-register-upload-then-stamp.test.ts` | Re-run the job                               |
| A register row is stamped only after the upload            | Upload-then-stamp order                                       | `__tests__/compliance/gst-register-upload-then-stamp.test.ts` | Re-run the job                               |

## Where in code

- `lib/compliance/msme.ts`, `lib/compliance/ist-period.ts`.
- `jobs/compliance/`: `msme-payment-alerts.ts`, `gst-outward-register-export.ts`, `tds-26q-draft-export.ts`, `irp-uploader.ts`.
- `lib/cron/schedule.ts` (`TARGET_WINDOWS`, `TARGET_EVERY_MINUTES`), `lib/cron/cleanup-registry.ts`.

## Deprecated & Superseded Approaches

- **Compliance jobs run by GitHub Actions.** No workflow names a money or compliance job; they run on the ticker.
- **`ENABLE_IRP_UPLOADER`.** Does not exist; the GSTIN and ClearTax settings gate the uploader.
- **A `quarterly-return-prep` job and a Form 16A generator.** Neither exists.
- **A 03:40 UTC slot for the MSME digest.** The job file's comment says so; the ticker runs it at 03:45.
- **A shipping checklist and a roadmap of compliance phases.** Done or obsolete and retired.
