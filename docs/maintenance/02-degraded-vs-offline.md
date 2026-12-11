# DEGRADED and OFFLINE

| Behavior                                 | DEGRADED                | OFFLINE                                         |
| ---------------------------------------- | ----------------------- | ----------------------------------------------- |
| Public browsing                          | Banner; reads available | Maintenance page on non-exempt navigation       |
| Selected booking and money writes        | Denied with 503         | Non-exempt APIs denied with 503                 |
| Financial cron jobs                      | Held                    | Held                                            |
| Other guarded cron jobs                  | Allowed                 | Held                                            |
| Existing Stream calls and group channels | No automatic drain      | Offline setup drains calls and freezes channels |
| Discount codes                           | Unchanged               | Original active snapshot paused                 |
| Booking cancellations                    | Never implicit          | Never implicit                                  |
| Better Stack                             | No new incident         | Best-effort incident with bounded request       |

`lib/maintenance-edge.ts` defines the current route exemptions and DEGRADED write patterns. Every money write is on that list: booking checkout, the digital-product purchase, free claim and capture verify, the expert payout-account writes, the organisation billing-account, payout and expert-payout routing writes, the admin session confirm and overturn (which can start a refund), the participant incident rebook, request again (which can refund a late capture), and the admin money doors. Overturning a conduct removal in support refunds the seat, and a moderation ban or suspension (or the Team page's suspend) cancels the account's bookings and refunds them after commit, so those handlers check the phase themselves before committing and refuse in DEGRADED, OFFLINE or unreadable state. This check refuses nothing else; the support money doors (refund review and payout-hold release) keep their own DEGRADED refusal, described below.

One recorded exception (owner decision, 7 December 2026): both conduct-removal doors, the live-room `POST /api/meetings/[meetingId]/remove` and the roster `POST /api/participants/{class,webinar}/[id]/remove`, stay open in DEGRADED and when the state is unreadable (`OPEN_IN_DEGRADED`). A removal is trust and safety: its transaction releases the seat, holds the seat's earnings and cancels that payment's payouts not yet sent, and moves no money out; any refund waits for the support decision above. `__tests__/maintenance/money-write-coverage.test.ts` fails when an `app/api` write whose path names money, or that directly imports a money or booking writer module, is neither on the list nor on its short, reasoned exemption list. The audited fleet-switch control (`/api/admin/system-jobs/fleet-switch`, that exact path) is exempt from every phase so operators can pause or resume the job fleet during OFFLINE. Auth, webhook ingestion, health and ADMIN maintenance control remain exempt. Bypass credentials are privileged operational access; browser cookies use signed expiry tokens. Keep the raw bypass secret out of browser cookie values.

DEGRADED also blocks the admin money-write surfaces: manual capture/refund/payout actions, wallet and earning repairs, financial freezes/releases, and support actions that move money or release payout holds. The current deny patterns and named support gates remain in lib/maintenance-edge.ts and the canonical support services. A maintenance bypass does not bypass those financial write guards.

See [the money gate and recovery reference](../finance/70-operations/03-maintenance-gate-and-recovery.md) for the current route patterns and money-worker admission rules.

## Unreadable state

A missing or malformed Redis phase is unknown, rather than OFF. Failed edge refreshes can retain the last known page presentation, but carry `unreadable`. While the state is unreadable, the edge refuses the money and booking writes DEGRADED blocks, and the capture sync `GET /api/checkout/verify?sync=true`, with 503 `MAINTENANCE_STATE_UNREADABLE`; every other write proceeds, because the edge cannot read Postgres. An edge that still holds a confirmed OFFLINE from before Redis failed keeps serving it for up to 15 minutes, so during that time non-money writes are refused too; only once that stale state lapses do they proceed. Cron guards read the Postgres `MaintenanceWindow` on every refresh, whether or not Redis answers, so with Upstash down and no active window every job runs, an active DEGRADED window holds the financial jobs and an OFFLINE window holds all; they refuse unknown state only when neither the window nor the Redis mirror can be read. The back-office money doors still refuse while the edge state is unreadable (`assertMoneyDoorsOpen`), and the money gate for refunds after commit (`moneyEffectRefusal`) refuses whenever the Redis mirror is unreadable or behind, even when the window reads OFF. A mirror whose revision is behind its recorded intent counts as unreadable: a transition committed but its publish failed, so the edge keeps money and booking writes closed until a publish confirms the mirror. A successful read is cached for 15 seconds, so every instance enforces a newly committed phase, or its lifting, within 15 seconds of the state reaching what it reads ([convergence decision](../decisions/2026-12-08-maintenance-phase-convergence.md)); the gate is not an instantaneous cross-host barrier. In-flight requests and jobs are not cancelled when phase changes. Wait for in-flight work to settle and inspect active execution leases before changing the schema.

## Remediation policy

If scheduled maintenance disrupted bookings, use the separate Booking remediation panel. Preview the exact interval and selected booking IDs, then type the confirmation. The server queues up to 20 whole-booking cancellations under a five-minute signed preview and records the ADMIN reason. The worker executes after maintenance ends, one booking at a time. Financial and notification obligations persist in the existing outboxes.

This retains the existing cancellation policy, including full refundable-balance refunds through canonical rails and subscription period extension. It does not introduce the different retrospective `PlatformIncident` remedy policy. Use the Incidents surface for an already-ended outage when that policy is intended.

## Ending maintenance

The ETA is informational. Only successful ADMIN recovery publishes OFF. Failed health checks, discount restoration or channel unfreeze leave the gate active. Check returned recovery errors, restore prerequisites, then retry. Repeated successful DELETE calls return already-ended without launching another recovery fleet.

## Deprecated & Superseded Approaches

An absent Redis phase used to be treated as OFF, and an unreadable cron phase allowed jobs to proceed. After that, unreadable state refused every guarded job and every non-exempt write; the Postgres fallback for jobs and the money-and-booking-only edge rule replaced it. The standalone sale and the payout-account writes were once open in DEGRADED; they joined the list with the coverage test. Active keys formerly expired after ETA plus grace. OFFLINE used to call the booking freeze automatically. These behaviors are replaced by explicit state, fail-closed mutation gates and separate confirmed remediation.
