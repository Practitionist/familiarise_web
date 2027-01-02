---
title: Gateway clearing and settlement
type: reference
audience: engineers changing the ledger, gateway reconciliation or the books
status: live
last-reviewed: 2026-12-24
---

# Gateway clearing and settlement

Razorpay keeps a learner's money for a day or two, takes its fee, and settles the net to the bank. `GATEWAY_CLEARING` holds that gap: captures, gateway refunds and chargebacks move it instead of `CASH`, and a daily job moves the settled net to `CASH` once Razorpay's own report confirms it. RazorpayX payouts and [their fees](../40-payouts/04-razorpayx.md#razorpayxs-own-fee-on-a-payout) post against `CASH` directly.

## Where card money is

```mermaid
flowchart TB
  accTitle: Money through gateway clearing
  accDescr: Captures enter clearing. Fees, refunds and chargebacks leave it, and the settlement journal moves the net to cash. A capture with no booking is owed back through unapplied receipts.
  CAP["Capture"] -->|"booking journal"| GC(("GATEWAY_<br/>CLEARING"))
  PARK["Capture with<br/>no booking"] --> GC
  PARK -.-> UR["UNAPPLIED_<br/>RECEIPTS"]
  GC -->|"fee"| FEE["GATEWAY_FEE,<br/>GST_INPUT_<br/>CREDIT"]
  GC -->|"refund, chargeback"| OUT["buyer"]
  GC -->|"settlement"| CASH["CASH"]
```

**Example.** Charlotte pays ₹1,180.00 for Hannah's consultation on Monday 11 January 2027 at 10:00 IST. The fee is illustrative; the real one comes from Razorpay.

| Step            | Journal                | Lines (paise)                                                                | Left in clearing |
| --------------- | ---------------------- | ---------------------------------------------------------------------------- | ---------------: |
| Capture         | `booking:<paymentId>`  | Dr `GATEWAY_CLEARING` 118,000 / Cr fee, payable and GST                      |          118,000 |
| Fee of ₹23.60   | `gatewayfee:<pay_id>`  | Dr `GATEWAY_FEE` 2,000, `GST_INPUT_CREDIT` 360 / Cr `GATEWAY_CLEARING` 2,360 |          115,640 |
| Settled, Wed 13 | `settlement:<setl_id>` | Dr `CASH` 115,640 / Cr `GATEWAY_CLEARING` 115,640                            |                0 |

## The fee journal

`postGatewayFee` (`lib/payments/ledger/gateway-fee.ts`) books the fee once per capture. The capture webhook calls it when the event carries the fee; the settlement job calls it for any capture the webhook missed, before it stores the page's lines, so a failed posting leaves them unstored and they are read again.

- **The first booking stands.** A later or racing writer posts nothing and gets the booked total back. The line reads `FEE_MISMATCH` only when the webhook booked first and the report differs. When the settlement job booked first, a later webhook with other figures is never flagged.
- The GST split is clamped to between zero and the fee. A different split of the same total is not flagged.
- Moving the books to Razorpay's figure is a person's separately authorised journal under its own key, naming `gatewayfee:<pay_id>`.

## The settlement job

`reconcile-gateway-settlements` (`jobs/reconcile/reconcile-gateway-settlements.ts`) is due hourly at :55 between 06:30 and 12:30 UTC, which is 12:25 to 17:25 IST. It holds a fail-closed cron lease, is held while maintenance is `DEGRADED`, and finishes as skipped when Razorpay is not configured.

```mermaid
%%{init: {"sequence": {"actorMargin": 8, "width": 100}}}%%
sequenceDiagram
  accTitle: One scheduled settlement run
  accDescr: The job reads report days from where it stopped, keeps going past one unreadable date, stores and matches lines, and books a settlement only when its lines add up.
  participant J as Settlement job
  participant R as Razorpay
  participant D as Postgres
  J->>D: read where it stopped
  loop unread IST days, last two again
    J->>R: one day, page by page
    alt the read throws
      J->>D: keep in failedDays
    else rows
      J->>D: fees and matched lines
    end
  end
  J->>D: re-match unresolved lines
  loop each unposted settlement
    J->>R: settlement amount?
    alt stored lines add up to it
      J->>D: post settlement journal
    else
      J->>D: hold, raise a finding
    end
  end
  J->>D: save where it stopped
```

### Reading the report

- The position is kept in the job's checkpoint. A missing or unreadable one restarts the walk from the stored lines.
- The walk goes one IST day at a time, from the day after the last day read in full to yesterday. A missed day is caught up, and `daysBehind` counts what is left.
- A day is read in pages until a short page. One cut by a bound or the deadline resumes at the same page.
- Once nothing older is unread, the last two days are read again for late rows.
- A date that cannot be read does not end the run. The first one is passed over, kept in `failedDays` and retried first on a later run. A retry cut short keeps its page in `failedSkips` and the next retry goes on from there, so the date leaves the list only once it is read to its end. A second failing date, or a full list, stops the walk there; the later steps still run.
- A row that fails validation is counted and not stored. A line is stored once per `[provider, entityId, type]`.
- A row that is **not in INR** books no fee and is not stored. Its settlement is held on every later run until an operator posts the `settlement:<setl_id>` journal by hand. The hold is saved before any INR row of the same page is stored, so a run that fails or is killed afterwards, one started by hand for an old date included, still leaves it held.

### When a settlement is booked

The journal moves credits less debits from clearing to `CASH`, the other way round if negative, and only when the stored lines add up to the settlement entity's amount. Otherwise the settlement is held, including when the entity cannot be read. A net of zero posts no journal, and only if the entity's amount is zero too. A held settlement stays eligible past the 60-day lookback.

A posted journal is never edited. If the lines later differ from it, the run reports `posted-differs` and a person posts the correcting journal. A standing finding alerts only for a new id within 24 hours, so read `settlementsHeld` in the run's result: no new alert does not mean the hold cleared.

### Bounds

| Per run             | Limit       | When it is hit                          |
| ------------------- | ----------- | --------------------------------------- |
| Days of report      | 10          | the next run goes on                    |
| Pages of one day    | 20 of 1,000 | the day resumes at the next page        |
| Settlements fetched | 50          | the next run goes on after the last     |
| Lines re-matched    | 200         | the same                                |
| Failed dates kept   | 5           | the walk stops at the next failing date |
| Held ids kept       | 100         | the overflow is named in `stoppedShort` |
| One report page     | 8 seconds   | counts as a failed read                 |

A bound is never silent: `stoppedShort` in the result names it, and every bound but the deadline also raises a finding.

**By hand.** `/api/cleanup/reconcile-gateway-settlements?date=YYYY-MM-DD` reads one past IST day from its first page and keeps no position. A failed read fails the run and is not retried. A run cut short answers `resume`: send it as `&skip=N` (the report row to read from) or `&after=<settlement id>` (the report was read in full; examine the settlements after that one, or from the first when empty), and the next run goes on from there.

## Settlement lines

Each report row is a `GatewaySettlementLine`, matched to a payment, top-up, invoice, refund, dispute, parked capture or parked refund. A refund of a top-up or an invoice has no `Refund` row, so it is matched to its journal. A dispute's line is explained by any figure the books hold for it: the disputed amount, what the bank took, a fee, or money booked as owed back by the gateway; a refund's line counts the part booked as `GATEWAY_RECEIVABLE` too.

```mermaid
stateDiagram-v2
  accTitle: Settlement line status
  accDescr: A line is stored matched or unresolved. Unresolved lines are matched again on later runs.
  [*] --> MATCHED: agrees
  [*] --> UNMATCHED: no row
  [*] --> AMOUNT_MISMATCH: amount differs
  [*] --> FEE_MISMATCH: fee differs
  UNMATCHED --> MATCHED: booked later
  UNMATCHED --> AMOUNT_MISMATCH: differs
  AMOUNT_MISMATCH --> MATCHED: booked later
  UNMATCHED --> FEE_MISMATCH: fee differs
```

A parked refund's line reads `AMOUNT_MISMATCH` until the refund succeeds, and a `Payment` with the same `pay_` id is matched before a `ParkedCapture`. A run that stores disagreeing lines raises one Sentry warning.

What the report said is never edited; only the match changes. `FEE_MISMATCH` does not clear itself, because neither the booked fee nor the line changes.

## Parked captures

A capture that can no longer become a booking (the seat was released, the booking cancelled, the time taken, or no invoice can claim it) is not revenue. It posts Dr `GATEWAY_CLEARING` / Cr `UNAPPLIED_RECEIPTS` and touches no revenue, GST or earnings.

| Then                                           | Posts                                                   |
| ---------------------------------------------- | ------------------------------------------------------- |
| Refund of a parked booking payment             | the reverse, under `refund:<refundId>`                  |
| Refund of a capture with a `ParkedCapture` row | the reverse, under `unapplied-refund:<gatewayRefundId>` |

A parked payment can never earn: earnings creation refuses it. An organisation invoice stays owed in full when a short capture against it is parked and refunded.

## Rules and their enforcers

| Rule                                            | Enforcer                    | Test (`__tests__/`)                                   |
| ----------------------------------------------- | --------------------------- | ----------------------------------------------------- |
| One fee journal per capture, one per settlement | the unique `idempotencyKey` | `payments/gateway-settlement-recon.test.ts`           |
| The first fee booking stands                    | `postGatewayFee`            | `payments/gateway-fee-first-booking.test.ts`          |
| A settlement is booked only when complete       | `postSettlementJournals`    | `db/booking/settlement-recon-completeness.db.test.ts` |
| Two runs never overlap                          | `withCronLock`, fail-closed | `maintenance/cron-lock-registry.test.ts`              |

The ledger [auditor](06-integrity-and-reconciliation.md) does not check the clearing balance or unmatched lines; only this job does.

## Where in code

`jobs/reconcile/reconcile-gateway-settlements.ts`, `lib/payments/ledger/gateway-fee.ts`, `lib/payments/ledger/gateway-account.ts`, `lib/payments/ledger/unapplied-receipts.ts`, `lib/payments/operations/parked-capture-refund.ts`

## Deprecated & Superseded Approaches

The job once read only the last two days, one page a run, and booked a settlement from whatever lines it held, so a missed day was never read and a settlement could be booked short. Card captures once debited `CASH`. Do not add a second fee key for one capture.
