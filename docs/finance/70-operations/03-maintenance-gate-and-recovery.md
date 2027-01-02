---
title: Maintenance gate and recovery for money
type: reference
audience: engineers and operators who open or close a maintenance window
status: live
last-reviewed: 2026-12-24
---

# Maintenance gate and recovery for money

Maintenance has two blocking phases, and each treats money differently. In **DEGRADED** the site stays readable with a banner, the money and booking writes below are refused, and only the money jobs are held. In **OFFLINE** every page and API answers 503 except a short exempt list, and every job is held, because the database may be mid-migration. The window lives in Postgres and is copied to Redis for the edge ([maintenance architecture](../../maintenance/01-architecture.md)). Repeating an activation keeps the window's reason, ETA and bypass secret and records the new reason in the audit.

## What each phase does to money

| Phase      | Buyer and organisation writes                     | Admin money doors                     | Money jobs                       | Webhooks                                     |
| ---------- | ------------------------------------------------- | ------------------------------------- | -------------------------------- | -------------------------------------------- |
| `OFF`      | Normal                                            | Normal                                | Normal                           | Processed                                    |
| `DEGRADED` | 503 with `phase: "DEGRADED"` on the listed routes | Refused, except the two payout brakes | `FINANCIAL_JOB_NAMES` answer 503 | Processed                                    |
| `OFFLINE`  | Every non-exempt route answers 503                | Refused                               | Every job answers 503            | Accepted, but the handlers need the database |

Webhooks, the health check, the auth routes and the maintenance admin API are exempt in every phase, so a Razorpay capture that arrives during a window is still received. If the database is unreachable, the Razorpay route answers 503 before storing anything, so Razorpay delivers again. An event that was stored but whose handler failed stays unprocessed until `sweep-stuck-webhook-events` re-drives it.

**Example.** An admin starts a DEGRADED window on Tuesday 12 January 2027 at 22:00 IST. At 22:05 Charlotte's cancel answers 503 with `phase: "DEGRADED"`. Priya's Razorpay capture arrives at 22:06 and is processed. At 22:10 `retry-auto-refunds` answers 503 and refunds nothing, while `sweep-stuck-webhook-events` still runs.

## Who enforces it

Look at where a request can still be refused after the edge has let it through.

```mermaid
flowchart TB
  accTitle: How maintenance refuses a request
  accDescr: The edge checks exemptions, the bypass and the phase. A request it passes can still be refused by a door that checks the phase itself, or by the job gate.
  R["Request"] --> E{"Exempt or<br/>bypass?"}
  E -->|"yes"| H["Handler"]
  E -->|"no"| P{"Phase"}
  P -->|"OFF"| H
  P -->|"OFFLINE"| N["503"]
  P -->|"DEGRADED"| W{"Write on the<br/>blocked list?"}
  P -->|"unreadable"| U{"Write on the<br/>blocked list?"}
  W -->|"yes"| N
  W -->|"no"| H
  U -->|"yes"| N
  U -->|"no"| H
  H --> G{"Money door or job<br/>with its own check?"}
  G -->|"phase not allowed"| N
  G -->|"allowed"| Run["Runs"]
```

| Layer          | What it checks                                                                                                                                                                                                                                                         | Where                                                               |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Edge gate      | Every request: exemptions, OFFLINE, the DEGRADED write list, and the closed list when the phase cannot be read. A request with the bypass secret (header `x-maintenance-bypass` or the signed cookie) passes.                                                          | `handleMaintenance` in `middleware.ts`, `lib/maintenance-edge.ts`   |
| Job gate       | A cleanup route answers 503 in OFFLINE, and in DEGRADED for a job named in `FINANCIAL_JOB_NAMES`. The Postgres window decides (cached 15 s); Redis answers only if Postgres cannot.                                                                                    | `assertNotInMaintenance`, `lib/maintenance-cron.ts`                 |
| Door gate      | The support case doors, support refund approval, staff platform cancel and class-wide cancel refuse outside `OFF` and when the phase is unreadable.                                                                                                                    | `assertMoneyDoorsOpen`, `lib/backoffice/maintenance-gate.ts`        |
| In-route reads | The "Run check now" runner and the incident "Settle now" door refuse in DEGRADED, OFFLINE and on an unreadable or lagging mirror. The system-jobs runner refuses money jobs in DEGRADED, every job in OFFLINE and an unreadable phase, before it stores a run request. | `assertMoneyEffectMayRun`, `app/api/admin/system-jobs/run/route.ts` |

A bypass passes the edge only; the door and job checks still refuse. Some actions refund **after** their commit, so their handlers read the phase first and answer 503 `MAINTENANCE` or `MAINTENANCE_STATE_UNREADABLE`: overturning a conduct removal in support (`performCaseAction`), a ban or suspension from a moderation report, and the Team page's suspend (`moneyEffectRefusal`, `lib/maintenance-money-gate.ts`).

`FINANCIAL_JOB_NAMES` (`lib/cron/financial-jobs.ts`) leaves out `sweep-stuck-webhook-events`, `reconcile-orphaned-confirmations`, `sweep-orphaned-topup-captures` and `abandoned-org-top-ups`, which only finish money that already arrived. It includes `auto-complete-appointments`, because a class completion records refunds owed in the same commit, so ordinary completions wait too. The [money jobs table](01-scheduled-jobs.md#the-money-jobs) marks each job. A money job the gate lets through logs one line first, `[<job>] money flags: ENABLE_LIVE_PAYOUTS=… PAYMENTS_LIVE_FROM=… ENABLE_DUNNING_SUSPEND=… TDS_ENGINE=…`, so a variable missing where the job runs shows in its log. What each setting does is on [its own page](09-turning-a-money-setting-on-or-off.md).

The edge reads the phase through a 15-second cache. A failed refresh keeps the last confirmed phase for one minute. For up to 15 minutes after that, money and booking writes answer 503 `MAINTENANCE_STATE_UNREADABLE`, while pages and other writes follow the kept phase, so they stay refused under a kept OFFLINE. A change is not an instant barrier: work already running is not cancelled.

## Which routes DEGRADED blocks

Only writes are refused; reads pass, except `GET /api/checkout/verify?sync=true`, which can confirm a capture. A `*` matches one path segment, and a pattern also covers everything under it. The list is `WRITE_BLOCKED_IN_DEGRADED`. `__tests__/maintenance/money-write-coverage.test.ts` fails when a new money write is neither on it nor on a short, reasoned exemption list.

| Group                   | Patterns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Buyer and payee money   | `/api/checkout`, `/api/payments/disputes`, `/api/payments/*/recover`, `/api/overage/*/order`, `/api/digital-products/*/purchase`, `/api/digital-products/*/claim`, `/api/digital-products/purchases/*/verify`, `/api/incidents/remedies/*/rebook`, `/api/expert/payouts/instant`, `/api/expert/payout-accounts`                                                                                                                                                                                                                                                                                                                                                                                                          |
| Admin money             | `/api/admin/payouts`, `/api/admin/payout-controls`, `/api/admin/refunds`, `/api/admin/tds`, `/api/admin/billing-accounts`, `/api/admin/org-payouts`, `/api/admin/earnings`, `/api/admin/disputes`, `/api/admin/payout-accounts`, `/api/admin/experts/*/debt`, `/api/admin/reconcile-ledgers`, `/api/admin/referrals/credits`, `/api/admin/organizations/*/invoices`, `/api/admin/organizations/*/billing-account`, `/api/admin/organizations/*/overages`                                                                                                                                                                                                                                                                 |
| Admin class and outcome | `/api/admin/class-series/*/cancel-series`, `/api/admin/class-series/*/cancel-session`, `/api/admin/class-series/*/make-up`, `/api/admin/class-series/*/skip-make-up`, `/api/admin/class-series/sweeps`, `/api/admin/sessions/*/confirm`, `/api/admin/sessions/*/outcome`                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Organisation            | `/api/organizations/*/billing-account`, `/api/organizations/*/programs`, `/api/organizations/*/contracts`, `/api/organizations/*/rate-cards`, `/api/organizations/*/payouts`, `/api/organizations/*/payout-account`, `/api/organizations/*/expert-payout-routing`                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Bookings and sessions   | `/api/appointments/*/cancel`, `/api/appointments/*/reschedule`, `/api/appointments/*/retime`, `/api/appointments/*/retime-series`, `/api/appointments/*/move-sessions`, `/api/appointments/*/add-sessions`, `/api/appointments/*/extra-sessions`, `/api/appointments/*/documents`, `/api/appointments/*/feedback`, `/api/appointments/*/occurrences`, `/api/bookings/consultations`, `/api/bookings/mentorships`, `/api/bookings/webinars`, `/api/bookings/classes`, `/api/bookings/*/allocate`, `/api/bookings/*/abandon`, `/api/bookings/*/request-again`, `/api/trials`, `/api/meetings/*/join`, `/api/meetings/*/end`, `/api/meetings/*/extend`, `/api/participants`, `/api/organizations/*/appointments/*/allocate` |
| Profile and membership  | `/api/plans/*/materials`, `/api/stream/meetings`, `/form/onboarding`, `/onboarding/gate`, `/api/verification/documents`, `/api/verification/submit`, `/api/verification/resubmit`, `/api/scheduling/request-for-approval`, `/api/scheduling/availability`, `/api/newsletter`, `/api/referrals`, `/api/collaborations`, `/api/organizations/*/members`, `/api/organizations/*/invitations`                                                                                                                                                                                                                                                                                                                                |

Four writes under those prefixes stay open (`OPEN_IN_DEGRADED`), because they only hold money: the payout brakes `/api/admin/payout-controls/stop` and `/api/admin/payout-controls/experts/*/pause`, and the conduct removals `/api/participants/*/*/remove` and `/api/meetings/*/remove`. A removal releases the seat and holds its earnings, and any refund waits for a support decision.

Exempt from every phase: `/api/webhooks/`, `/api/stream/webhooks`, `/api/health`, `/api/auth/`, `/api/admin/maintenance`, `/maintenance`, `/_next/`, `/favicon`, any path ending in a file extension, and exactly `/api/admin/system-jobs/fleet-switch`, so jobs can be paused or resumed during OFFLINE.

### A payee cannot freeze payouts during a window

The "this wasn't me" button in the payout-account change email posts to `/api/expert/payout-accounts/freeze` or `/api/organizations/*/payout-account/freeze`. Both sit under blocked prefixes, so DEGRADED, OFFLINE and an unreadable phase answer 503 and nothing is frozen. Payout jobs are held in the window but resume after it. If a payee reports a change they did not make:

1. In DEGRADED or when the phase is unreadable, pause an expert with `POST /api/admin/payout-controls/experts/[expertProfileId]/pause`. For an organisation, use Stop (`POST /api/admin/payout-controls/stop`), which stops every payout on both rails.
2. In OFFLINE both brakes are refused. Note the report and act the moment the window ends, before the next `process-payouts` run at the top of the hour.
3. After the window, ask the payee to press the button again. Once it has answered, lift the pause (`POST /api/admin/payout-controls/experts/[expertProfileId]/resume`) or the Stop (`POST /api/admin/payout-controls/resume`). Both need a fresh sign-in and a reason, and both are refused during DEGRADED.

A changed account also waits 48 hours before it can be paid ([why](../40-payouts/04-razorpayx.md#why-every-change-of-payout-details-waits-48-hours)).

## Unreadable maintenance state

A missing, malformed or unreachable Redis phase is unknown at the edge, which cannot read Postgres. A mirror behind its recorded intent (a committed change whose publish failed) counts as unreadable too. Every write on the DEGRADED list, and `GET /api/checkout/verify?sync=true`, answers 503 `MAINTENANCE_STATE_UNREADABLE` with `Retry-After: 30`. Every other write proceeds. A request with the bypass secret passes, and webhooks, auth, health and maintenance control stay exempt. The job gate reads Postgres, so a money job is held only if the window row says DEGRADED or OFFLINE, and it is refused only when Postgres and Redis both cannot answer.

Restore a readable state through the maintenance control. An absent key on production is rewritten at the next server-side phase read, such as the monitor's `GET /api/health`. A deploy that is not production never writes it, so a fresh Redis there needs the [bootstrap](../../maintenance/05-pre-maintenance-checklist.md#first-deployment-prerequisites).

## Re-driving money after maintenance ends

Held jobs resume on their next slot and the sweep re-drives failed webhooks, so you can simply wait. Run them by hand only to close the gap faster. A calendar-window job (payouts, invoices, the GST register) may otherwise wait for its next window. Use the All jobs tab of System health, or `POST /api/cleanup/<slug>?limit=10` ([running a job by hand](01-scheduled-jobs.md#running-a-job-by-hand)). Run one bounded pass, read its answer, then continue. The order follows dependency: what the gateway knows, then bookings, then money owed.

1. Confirm the phase is `OFF` and `GET /api/health` is healthy.
2. `sweep-stuck-webhook-events`. Also read the Razorpay dashboard's webhook delivery log for the window and note any delivery that failed outright.
3. `reconcile-payment-status`, so a capture whose webhook was lost is confirmed.
4. `reconcile-orphaned-confirmations`, `sweep-orphaned-topup-captures` and `reconcile-orphaned-payments`, which repair captures that became no booking or wallet credit.
5. `sync-payment-earnings`.
6. `reconcile-refunds`, then `retry-auto-refunds`.
7. `reconcile-disputes`.
8. `reconcile-payout-status` and `handle-stuck-payouts`, if the window overlapped the Monday 20:05 to 22:50 UTC batch or an hourly send.
9. `reconcile-gateway-settlements` runs in its own morning window. `reconcile-ledgers` advances hourly at `:55`; for an answer sooner, start an audit and repeat until the report is `COMPLETED` ([ledger drift](06-ledger-drift-runbook.md#step-4-verify)).

**Stop and ask** if a job answers 500 twice, or its `errors` list keeps the same ids after a second pass. Then take those ids to [the money runbooks](05-money-runbooks.md). Before filing anything, inspect the GST outward register, the IRP queue, the quarter's TDS draft and the ledger findings.

## Where in code

| Concern                      | File                                                    |
| ---------------------------- | ------------------------------------------------------- |
| Phase read, patterns, bypass | `lib/maintenance-edge.ts`                               |
| Edge decision                | `middleware.ts` (`handleMaintenance`)                   |
| Job hold list and gate       | `lib/cron/financial-jobs.ts`, `lib/maintenance-cron.ts` |
| Door gates                   | `lib/backoffice/maintenance-gate.ts`                    |
| Refusal before a late refund | `lib/maintenance-money-gate.ts`                         |
| Payout-account freeze routes | `app/api/expert/payout-accounts/freeze/route.ts`        |

## Deprecated & Superseded Approaches

- DEGRADED ran every cron job, and left the admin money doors, the digital product sale writes and the payout-account writes open.
- An unreadable Redis phase refused every write and every guarded job. Now only the DEGRADED list closes, and jobs read Postgres.
- A recovery step in a Stripe dashboard. Razorpay is the only gateway.
