# Familiarise booking and availability audit

15 December 2026 · Default worktree · `76d38c62b3056b5708e499511a1d5a909c36b4c4`

> **Historical audit.** The findings, line numbers, test results and release recommendation describe the [December 15 checkout](https://github.com/Practitionist/familiarise_web/tree/76d38c62b3056b5708e499511a1d5a909c36b4c4). Recheck each finding against current `dev` before scheduling work.
>
> [PR #3815](https://github.com/Practitionist/familiarise_web/pull/3815) subsequently addressed the skipped class refund in F02, also tracked as finance FIN13.

## 1. Executive summary and launch readiness

**Hold launch of paid classes and sponsored recurring sales until the relevant P1s pass integration tests. Preserve cancellation and refund access for existing customers.** This review finds 19 distinct issues, 10 P1 and 9 P2. Fourteen are confirmed and five strongly supported. A general launch across all products would include those affected paths. I found no evidence of platform-wide booking failure, catastrophic loss or irreversible corruption sufficient for P0. The per-account scope of interrupted enterprise renewal still warrants a release gate for that feature. No production frequencies or losses were measured.

A learner who received no service can lose one unit of refund (F02). A program can restore usage to the wrong period (F03). Even correct program consumption cannot preserve access across a renewal that collides with the active-contract constraint (F21). Large organizations can also regain credit headroom without paying a bill (F22). The time and capacity checks have useful independent defenses, but neither those checks nor good database constraints establish that an entire purchase remains coherent.

This supersedes the booking review at `f411d6aab`. I refreshed the remote refs and fast-forwarded the default checkout from `5b783323a` on `perf/join-loading-f2-longtail`. It includes fetched `origin/dev` at `db4a03bb4`. Local prod was updated to `origin/prod` at `e2c87c023`. All findings target the default checkout. No inference about production deployment follows from a Git branch. I preserved earlier IDs, retired F01, F10 and F14, and added F21 and F22 from the finance boundary. Shared findings in [the finance report](finance-subsystem-audit.md) describe the same obligations and should be tracked once.

**Evidence standard.** Confirmed means the source and reachable input or state imply the outcome, including deterministic arithmetic. It does not mean observed in production. Strongly supported identifies a trace with an explicit remaining assumption, such as an edit interleaving or active funding setup. Confidence reflects that distinction. Unverified cases are in section 7 and excluded from counts. Bare amounts in examples are illustrative paise. The ₹ symbol denotes rupees. Locations are repository-relative, one-based, at the reviewed checkout. Named functions and short expressions identify the deciding code. Dependencies refer to remediation or required joint verification. “None” means the defect stands alone.

## 2. Findings by priority and topic

One primary topic per finding. Secondary tags in section 4 show intersections. Zero means no independent backlog item under that heading.

| Primary | P0 | P1 | P2 | IDs |
|---|---:|---:|---:|---|
| B01 Availability and scheduling | 0 | 0 | 1 | F18 |
| B02 Capacity, quotas and allocation | 0 | 2 | 0 | F03, F04 |
| B03 Booking lifecycle | 0 | 2 | 3 | F21, F07, F11, F12, F20 |
| B04 Concurrency and transactional integrity | 0 | 1 | 0 | F05 |
| B05 Payment and booking coordination | 0 | 1 | 0 | F22 |
| B06 Product-specific flows | 0 | 2 | 0 | F06, F08 |
| B07 Rescheduling and cancellation | 0 | 1 | 0 | F02 |
| B08 Authorization and organization boundaries | 0 | 0 | 0 | See F03, F04, F06, F07 |
| B09 Workers and integrations | 0 | 0 | 3 | F15, F16, F17 |
| B10 Frontend and backend consistency | 0 | 0 | 2 | F13, F19 |
| B11 Database integrity and migrations | 0 | 0 | 0 | See F03, F07, F21 |
| B12 Operational reliability | 0 | 1 | 0 | F09 |
| **Total** | **0** | **10** | **9** | **19 distinct defects** |

## 3. Master prioritized backlog

### P0

None met the critical threshold.

### P1

| Order | ID | Release risk | Evidence |
|---:|---|---|---|
| 1 | [F02](#f02) | A refunded skip reduces the remaining series refund twice | Confirmed |
| 2 | [F21](#f21) | Automatic contract renewal fails and sponsored access lapses | Confirmed |
| 3 | [F03](#f03) | Cross-cycle reversals debit the original program assignment | Confirmed |
| 4 | [F22](#f22) | Draft invoices reopen credit for further sponsored bookings | Strongly supported |
| 5 | [F04](#f04) | Returning and replacing a sponsored session can consume a second unit | Strongly supported |
| 6 | [F05](#f05) | A plan edit can split the price and the entitlement across revisions | Strongly supported |
| 7 | [F06](#f06) | A timed draft can accept an event seat | Strongly supported |
| 8 | [F07](#f07) | A cancelled class can acquire a confirmed make-up | Confirmed |
| 9 | [F09](#f09) | A full page of failing settlements can block later refunds | Confirmed |
| 10 | [F08](#f08) | A past overlap prevents an otherwise valid late enrollment | Confirmed |

### P2

| Order | ID | Customer or operating effect | Evidence |
|---:|---|---|---|
| 1 | [F13](#f13) | Skip reports completion before money or credit is returned | Confirmed |
| 2 | [F11](#f11) | A free request can be approved after the meeting time | Confirmed |
| 3 | [F12](#f12) | A free approval can leave the learner outside confirmed-seat readers | Strongly supported |
| 4 | [F17](#f17) | A prior reminder suppresses new recipients or revised times | Confirmed |
| 5 | [F15](#f15) | Weekly planning reminders alone cannot wake the job | Confirmed |
| 6 | [F16](#f16) | Already reminded requests can crowd later requests out of the scan | Confirmed |
| 7 | [F18](#f18) | Earliest-fit scheduling can ignore today's remaining hours | Confirmed |
| 8 | [F19](#f19) | The profile can advertise an unusable next start | Confirmed |
| 9 | [F20](#f20) | Creation can publish a class without any time | Confirmed |

## 4. Detailed findings by topic

### B01 · Availability and scheduling

#### F18

**P2 · B01 / B02, B06 · Confirmed, high confidence · Manual invocation of Auto for a single session**

- **Expected and trigger.** With equal preferences and no conflicts the earliest legal block should win, as specified in `docs/booking/23-allocator-objective-earliest-fit.md:15-25`. Suppose the effective cutoff is Monday 10:10, weekly rows are Monday 09:00–12:00 and Tuesday 09:00–12:00, and a half-hour session fits today.
- **Trace.** `lib/booking/allocation/search/find-available-slots.ts:315-352` orders weekly rows through `sortWeeklyByNextOccurrence` in `lib/booking/allocation/search/recurrence.ts:14-26`. It searches for a projected **start** after the cutoff. The open Monday row sorts by next Monday. `utils/schedule/weekly-projection.ts:267-307` can project the usable tail, but `lib/booking/allocation/search/blocks.ts:163-205,216-249` takes the first fitting row without an earlier preference to satisfy.
- **Effect and safeguard.** Tuesday wins despite a valid Monday block. Per-block overlap, grid and lead checks still keep the chosen time legal. They cannot repair row order. This concerns a user-triggered search.
- **Direction and acceptance.** Compare first feasible starts including partially elapsed rows. Test the example with and without a block covering Monday's tail, a row ending at cutoff, and an overnight row. Choose Monday when legal and Tuesday only when Monday cannot fit. **Dependencies** — none.

### B02 · Capacity, quotas and allocation

#### F03

**P1 · B02 / B05, B08, B11 · Confirmed, high confidence · Organization-funded mentorship across program periods**

- **Expected and trigger.** Reversing a sale should restore only the balances it consumed. Allocate one unit against assignment A, roll the program, allocate another under B for the same payment, then fully reverse that utilization. Assume an active membership throughout and no prior reversal.
- **Trace.** `jobs/billing/advance-program-cycles.ts:384-408` creates the successor assignment. `lib/booking/allocation/commit/create-appointments.ts:278-304` and `lib/booking/allocation/commit/subscription-cap.ts:51-53,75-116,129-153` select the active assignment at each allocation. `prisma/schema.prisma:1907-1943` has one `BookingUtilization` per payment. `lib/api/organizations/program-helpers.ts:462-496` increments that summary without changing its original assignment. Usage entries retain the separate debits, but `currentSaleLedger` at `lib/api/organizations/program-helpers.ts:524-561` sums by `where: { paymentId }` without assignment. `reverseBookingUtilization` in `lib/api/organizations/program-helpers.ts:598-654,675-715` applies the combined reversal to the summary's assignment. Refund consumers include `lib/payments/operations/refund.ts:1644-1654` and `lib/payments/operations/booking-refund.ts:1547-1553`.
- **Effect and safeguard.** A is asked to give back two units, B none. A guarded decrement can fail the reversal when A consumed only one. With other usage on A, it can restore unrelated usage in that period and leave B overstated. An immutable ledger and nonnegative counters cannot prove the correct attribution.
- **Direction and acceptance.** Retain assignment attribution through reversal, including paise, overages and historical split sales. Verify A and B each return one unit, unrelated use is unchanged, partial then full reversal reaches the same totals and a repeated callback changes nothing. **Dependencies** — coordinate with F04 before recalculating historical utilization.

#### F04

**P1 · B02 / B03, B07, B08 · Strongly supported, high confidence · Sponsored session return and top-up**

- **Expected and trigger.** A timely return explicitly puts a session back into the plan. The inferred sponsor invariant is one net unit for that replacement, consistent with the existing substitution logic. Use a single active program with one unit of headroom before the initial booking. Return that session and place the restored entitlement through manual top-up.
- **Trace.** `app/api/appointments/[appointmentId]/occurrences/[occurrenceId]/return/route.ts:9-19` calls `returnSessionToPlan`. `lib/booking/session-return.ts:200-239,296-325` and `lib/booking/transitions.ts:494-500` set `CANCELLED` and retain the row without a deletion timestamp. `lib/booking/entitlement.ts:85-89,511-522` releases the session allowance. `lib/booking/allocation/modes/manual.ts:589-615` and `lib/booking/allocation/commit/create-appointments.ts:170-195,232-238,293-302` can append a fresh ID. `recordSubscriptionAllocationCap` reads occurrences by `deletedAt: null` alone in `lib/booking/allocation/commit/subscription-cap.ts:31-41,119-153,175-207`. The old ID remains in `trackedLive`, so `staleCount === 0` passes the new ID through as fresh consumption.
- **Effect and safeguard.** The learner can have a free session in their plan and be blocked by the sponsor cap, or consume twice under a permissive policy. The demonstrated effect concerns utilization. A second cash capture was not established. A delete-and-replace operation would be recognized. A retained cancellation is missed. Actual reach depends on a sponsored plan allowing the return and subsequent top-up.
- **Direction and acceptance.** Define consumption for a returned unit explicitly and reconcile tracked IDs within the same transactional change. Test return, retry, top-up and cancellation with both blocking and overage configurations. One replacement must leave one net engagement and no second overage. Check a genuinely additional placement still consumes another unit. **Dependencies** — F03 for restoration across a rollover.

### B03 · Booking lifecycle

#### F21

**P1 · B03 / B02, B09, B11 · Confirmed, high confidence · Corporate or institutional bookings under a finite auto-renewing agreement**

- **Expected and trigger.** A due active contract with auto-renew enabled should carry its program, seat subscription and active access through the term boundary. The schema defaults this option on in `schemas/contracts.ts:32`. This is enterprise renewal, distinct from a learner buying another mentorship.
- **Trace.** The registry in `lib/cron/cleanup-registry.ts:515-539,870-892` schedules the contract jobs. In `jobs/contracts/auto-renew-contracts.ts:129-138,207-274,340-352`, the claim stamps the predecessor but leaves it ACTIVE. Creating an ACTIVE successor on the same account immediately contradicts `contract_one_active_per_billing_account_idx` at `prisma/migrations/0_baseline_08_organisation_guards/migration.sql:79-82`. The predecessor would be retired only after that insert. The uniqueness handler treats this as a skipped race.
- **Effect and safeguard.** Even a single worker rolls back its own renewal. Serializable retries cannot change the ordering. After grace, `jobs/contracts/expire-contracts.ts:129-146,211-238` can close the term and assignments, interrupting subsequent sponsored placements. A manual successor offers a recovery route. This does not establish cancellation of already confirmed appointments.
- **Direction and acceptance.** Follow the staged succession in `app/api/organizations/[orgId]/contracts/[contractId]/supersede/route.ts:258-301`, retiring the old term before activating the successor atomically. Distinguish the exact collision from a true concurrent winner. On migrated PostgreSQL exercise one runner, two runners, rollback, expiry racing renewal and the first booking after rollover. Require one active contract, unchanged purchased rights, linked programs and exactly one bill for every completed cycle. **Dependencies** — finance FIN01 and FIN02, with F03 for subsequent reversals.

#### F07

**P1 · B03 / B01, B07, B08, B11 · Confirmed, high confidence · Class cancellation followed by a host make-up**

- **Expected and trigger.** Whole-event cancellation should stop new session creation. Cancel a future session, cancel the entire class while that miss is unsettled, then submit an already-open make-up form for a free time within the permitted window.
- **Trace.** `app/api/appointments/[appointmentId]/cancel/route.ts:1096-1102,1168-1178,1280-1306` cancels the class, settles specified voids and tombstones occurrences in `SLOT_RESCHEDULABLE_FROM` (`lib/booking/transitions.ts:427-430`). The previously cancelled row is outside that set. `app/api/appointments/[appointmentId]/occurrences/[occurrenceId]/make-up/route.ts:14-40`, `lib/booking/class-session-route.ts:48-75` and `lib/auth-helpers.ts:619-651` establish who can act. `readHostedClass` in `lib/booking/class-sessions.ts:182-210` selects no class status. `makeUpWindowRefusal` and `scheduleClassMakeUp` in `lib/booking/class-sessions.ts:854-887,919-1028` check the source, deadline, host and sibling. `createMakeUpOccurrence` in `lib/booking/class-sessions.ts:805-823` writes `isTentative: false` without requiring a scheduled parent.
- **Effect and safeguard.** The cancelled roster can gain a live occurrence. `utils/scheduling-engine/occupancyPolicy.ts:39,86-92` ignores the cancelled class while `prisma/migrations/0_baseline_04_booking_guards/migration.sql:30-35` excludes overlapping confirmed writes by occurrence alone. Another booking may see a free time and fail on commit. The appointment lock serializes both operations but accepts this order. A later settlement stamp closes the source only if it comes first.
- **Direction and acceptance.** Require a currently actionable parent in the same transaction as the new occurrence. Exercise both interleavings, a stale form and a normal active-class make-up. After cancellation expect no newly active occurrence, notice or blocked time. **Dependencies** — verify with F01 for already missed ordinals.

#### F11

**P2 · B03 / B01, B10 · Confirmed, high confidence · Consultation detail approval**

- **Expected and trigger.** A free request made with valid notice can still be pending after its proposed time, before stale-request cleanup. An approval now must require a fresh time.
- **Trace.** `app/api/scheduling/request-for-approval/route.ts:413,579,754-792` validates at request and persists tentative time. `scripts/appointments/expire-stale-requests.ts:106,643-650` uses request age. In the detail PATCH, `checkConsultationPayment` in `app/api/bookings/consultations/[consultationId]/route.ts:845-877` treats zero agreed price as settled. The same route at `app/api/bookings/consultations/[consultationId]/route.ts:360-404,426-442,461-469` approves and clears tentative flags. Only the pay-link branch invokes `assertUnpaidApprovalFits`. `lib/booking/approve-recheck.ts:14-57` calls the conflict-only recheck at `utils/scheduling-engine/ScheduleValidationService.ts:208-223` without checking elapsed time.
- **Effect and safeguard.** An approved record can describe a session already missed. The main allocator path in `lib/booking/allocation/modes/use-requested.ts:172,253-267` uses validation in `utils/scheduling-engine/ScheduleValidationService.ts:292-310,722-734`. That limits exposure to the separate approval entry point.
- **Direction and acceptance.** Apply a common decision-time check before committing approval. Advance a free request beyond its end while it remains pending. Both entry points should refuse or require a move without sending confirmation. An eligible future request still approves. **Dependencies** — test alongside F12.

#### F12

**P2 · B03 / B09, B10 · Strongly supported, high confidence · Free consultation roster and communications**

- **Expected and trigger.** After approval of a future zero-price request without an order, a learner should count as confirmed for calendar and live-session notifications.
- **Trace.** `app/api/scheduling/request-for-approval/route.ts:754-792` records `status: "HELD"`. `lib/booking/approve-request.ts:30-39`, `lib/booking/allocation/modes/use-requested.ts:424-460` and the detail route `app/api/bookings/consultations/[consultationId]/route.ts:395-442` allow approval without another payment and clear tentative occurrences. `lib/booking/transitions.ts:219-248` writes request state and history. None of these steps promotes the held seat. `paidParticipant` in `lib/booking/participants.ts:205-256` accepts a confirmed seat without payment but requires a succeeded payment for `HELD`.
- **Effect and safeguard.** `lib/appointments/calendar-links.ts:21-51` returns false for that learner. `stageHostLiveBell` in `lib/meetings/host-live.ts:36-60` can claim the occurrence and select no learner. Direct meeting admission uses a broader reader at `lib/meetings/access.ts:329-334`. The calendar route at `app/api/calendar/[appointmentId]/route.ts:32-39,99-100` can return a 404 even when meeting access remains available. The condition is a held, paymentless seat surviving until the reader runs. No capture callback is expected to promote it.
- **Direction and acceptance.** Promote eligible free seats atomically at approval with ordinary history. Test both paths with no payment row. The calendar predicate should match and exactly one host-live notification should reach the learner. Unpaid chargeable requests must stay held. **Dependencies** — F11 for time eligibility.

#### F20

**P2 · B03 / B06, B11 · Confirmed, high confidence · Create class with plan**

- **Expected and trigger.** A new class with no start should remain a draft. `prisma/schema.prisma:4366-4374,4461-4467` explicitly permits null dates for authoring while requiring a real session for publication. Submit otherwise valid class details with explicit `SCHEDULED` and omitted start.
- **Trace.** `app/api/bookings/classes/crud-with-plan/route.ts:108-115,275-309` accepts those fields independently. `status ?? ...` retains the explicit status, the generated list is empty and the count check depends on a start being present. `lib/booking/host-slot-batch.ts:157-169` proceeds with an empty batch. `app/api/bookings/classes/crud-with-plan/route.ts:407-453,474-502` creates a scheduled class with no appointment or roster.
- **Effect and safeguard.** Operations can see a live class that nobody can join. The editor and the draft publication check in `app/api/bookings/classes/crud-with-plan/route.ts:746-776` protect normal edits. The create branch bypasses that lifecycle check. Checkout's count refusal limits buyer impact.
- **Direction and acceptance.** Apply the publication prerequisite to creation. Test absent and null start with both statuses, a valid full schedule and later draft publication. No successful response should leave an empty scheduled class. **Dependencies** — F06 guards the consumer independently.

### B04 · Concurrency and transactional integrity

#### F05

**P1 · B04 / B05, B06 · Strongly supported, high confidence · Direct consultation and mentorship purchases during plan edits**

- **Expected and trigger.** Whether a quote is honored or renewed, the money and service sold must describe one coherent offer. Price an active plan, commit an ordinary price or duration edit, then finish the old checkout. No simultaneous writes to one row are required.
- **Trace.** `lib/payments/checkout/orchestrate.ts:218-237,290-348,361-389,627-655,726-761` obtains `priced` before locks and carries its figures into a later transaction. See `lib/payments/checkout/pricing.ts:165-189,194-234`. Writers include `app/api/plans/consultations/[consultationPlanId]/route.ts:158-176` and `app/api/plans/subscriptions/[subscriptionPlanId]/route.ts:316-355`. The latter protects existing sales and concurrent edits. An uncommitted purchase has no terms to freeze there.
- **Mismatch.** `lib/payments/checkout/handlers/consultation.ts:41-93` writes `agreedPricePaise: plan.pricePaise` from the later read. `lib/payments/checkout/subscription-demand.ts:36-82` combines a possible precomputed window with `purchaseTermsOf(plan, ...)` from a new read. `lib/payments/checkout/handlers/subscription.ts:36-51,126-142` freezes those terms. `lib/payments/checkout/commit/index.ts:76-94,176-209,284-320` and `lib/payments/checkout/commit/payment-row.ts:68-79,119-140,167-173` use carried amounts. The expert standing check at `lib/booking/expert-standing.ts:91-109` does not compare the two plan revisions.
- **Effect and safeguard.** A buyer can be charged the earlier price but receive a reduced session allowance or a contradictory agreed price. A stable post-sale snapshot preserves that mismatch. Impact depends on an edit in this interval. An event-specific amount check cannot validate these two products.
- **Direction and acceptance.** Commit a single version of material quote terms or stop for a requote. Pause after pricing, change price alone, then repeat with duration and weekly frequency. Verify order, payment, agreed terms, window and allowance agree, or that the stale attempt leaves no confirmed sale and any external order is dealt with. Repeat for zero-to-paid and discount cases. **Dependencies** — none.

### B05 · Payment and booking coordination

#### F22

**P1 · B05 / B02, B08, B11 · Strongly supported, high confidence · Invoice-funded sponsored checkout**

- **Expected and trigger.** Accrued, unpaid usage should continue consuming the account's credit headroom while missing billing details delay issue. This derives from the open-exposure rule in `docs/finance/50-b2b/01-funding-rails-and-permutations.md:69` and the inclusion of unbilled bookings in checkout. It assumes delayed paperwork does not forgive exposure.
- **Trace.** `lib/payments/billing/invoice-rollup.ts:171-192,292-322,340-346` can link those payments to a DRAFT when the address, purchase order or export documentation prevents issue. In `lib/payments/checkout/org-funding.ts:53-99`, `readInvoiceExposurePaise` adds unlinked usage to ISSUED and OVERDUE invoices. Linked drafts fit neither group. The commitment at `lib/payments/checkout/commit/index.ts:101-115` repeats that computation.
- **Effect and safeguard.** At an otherwise unused ₹50,000 limit, ₹50,000 rolled to draft can yield another ₹50,000 of apparent room. No receipt occurred. Locking and a second check preserve the wrong total. Program limits may reduce the reach.
- **Direction and acceptance.** Carry the net linked accrual while the draft is outstanding. Verify that roll-up, issue, reversal, partial payment and rerun each leave exactly the intended headroom. A booking rejected immediately before roll-up must remain rejected after the draft. **Dependencies** — finance FIN05 and FIN06 for the exposure base and final charge.

### B06 · Product-specific booking flows

#### F06

**P1 · B06 / B03, B05, B08 · Strongly supported, high confidence · Class and webinar seat sales**

- **Expected and trigger.** A published plan can contain an event that is still a draft under `prisma/schema.prisma:4366-4374`. The specific instance must be scheduled before enrollment. Assume an existing event reference, an otherwise purchasable plan, enough future tentative times to satisfy duration and count, and available capacity.
- **Trace.** `app/api/bookings/classes/crud-with-plan/route.ts:108-115,292-309,421-449` allows a specified status alongside dated occurrences and derives `isTentative` from it. `app/api/bookings/webinars/crud-with-plan/route.ts:372-412` also separates status from appointment creation. `lib/payments/checkout/pricing.ts:112-143,237-274,307-341` checks plan sale eligibility. `lib/payments/checkout/locks.ts:437-451` checks binding. Neither proves publication of the instance. `lib/payments/checkout/handlers/class.ts:33-53,86-130,141-160` derives a sale from session rows, including owed misses, without an instance-status gate. `lib/payments/checkout/handlers/webinar.ts:44-46,79-95,158-168` blocks only completed and cancelled states. The live-time reader at `lib/appointments/occurrences.ts:294-309` does not require confirmation.
- **Effect and safeguard.** `lib/payments/checkout/commit/index.ts:137-139` and `lib/payments/checkout/commit/payment-row.ts:134-140,267-296` allow synchronous success including zero-price and sponsored seats. Gateway capture has a later check in `lib/payments/webhooks/handlers.ts:2016-2037,2720-2739,2772-2789` that can turn the transaction into a refund case. The class listing limits ordinary discovery via `lib/booking/batch-cards.ts:54,153-157`. Reach through a retained reference was not exercised. A paid or confirmed seat for an unpublished time is materially different from a misleading listing.
- **Direction and acceptance.** Require active instance status and eligible committed time at reservation and commit, alongside plan checks. Test timed draft, untimed draft, scheduled, unpublished during checkout and terminal cases on personal, free and sponsored rails. Only the eligible scheduled event should gain a new seat or charge. **Dependencies** — share the publishability rule with F20.

#### F08

**P1 · B06 / B01, B02, B05 · Confirmed, high confidence · Class late entry**

- **Expected and trigger.** A class permits enrollment through session two. Session one ended yesterday. A learner attended another meeting at that time in a still-approved mentorship, is a live participant there and has no future conflict. The new sale covers only the remaining sessions under `docs/booking/24-late-joiners.md:22-24,54`.
- **Trace.** `lib/booking/class-enrolment.ts:90-180` groups by sold number, retaining owed misses and excluding already run sessions. `lib/payments/checkout/handlers/class.ts:107-176` determines purchased sessions. But `revalidateInsideLock` in `lib/payments/checkout/revalidate.ts:480-535` loops over **all** nondeleted, non-cancelled times. `lib/payments/checkout/commit/index.ts:245-274` repeats that wider check. `consulteeHasOverlappingSession` in `lib/payments/checkout/occupancy-validate.ts:391-450` compares the passed interval with occupied occurrences. `utils/scheduling-engine/occupancyPolicy.ts:31-49,58-94` includes an approved parent and a completed child without a future-only condition.
- **Effect and safeguard.** Yesterday's legitimate attendance rejects today's purchase. It also incurs a conflict read for historical times until a conflict is found. Capture already skips `s.endsAt <= now` in `lib/payments/webhooks/handlers.ts:2273-2282`. That check runs too late to recover a refused order.
- **Direction and acceptance.** Derive overlap checks from the same sale scope as pricing throughout checkout. The example should pass with the exact remaining-session price. A real future overlap should fail, a touching endpoint should pass, and a replaced time should not add a second obligation. **Dependencies** — none. Verify enrollment parity against class cards.

### B07 · Rescheduling and cancellation

#### F02

**P1 · B07 / B05, B06 · Confirmed, high confidence · Learner skips a make-up before whole-class cancellation**

- **Expected and trigger.** Four sessions cost 40,000. The host cancels the first, the learner accepts the offered 10,000 skip refund and keeps the seat for the other three. The replacement takes place for others, then the organizer cancels the remainder before another session is delivered. The learner is still owed 30,000.
- **Trace.** `skipUnderLock` at `lib/booking/class-sessions.ts:1226-1294,1307-1355` uses the source occurrence key after checking earlier refunds for the sold ordinal and `keepSeat: true`. `app/api/appointments/[appointmentId]/cancel/route.ts:1250-1259` calls `stampWholeEventRefundsOwed`. `lib/payments/operations/event-refunds.ts:301-336,467-479,1055-1073` sizes the refund for a released paid seat. `seatLedgerFrom` and `releasedSeatRefundPaise` in `lib/booking/class-series.ts:97-183,192-213` count any ended non-dead replacement after joining as delivered. No learner-specific skip is in that calculation.
- **Actual and safeguard.** The delivered count is one, giving 40,000 − 10,000 = 30,000. `lib/payments/operations/event-refunds.ts:1081-1093,1110-1139` and `lib/booking/class-series.ts:221-248,540-555,629-643` then subtract the prior `occ:` refund. Only 20,000 remains to pay, so total recovery is 30,000 for a learner who received no sessions. The balance cap prevents excess payment but cannot correct the shortfall. The ordinal guard cannot detect this arithmetic error. There is just one skip and one completed replacement.
- **Direction and acceptance.** Account for the skip once in the seat's delivered and returned units. Test cancellation before and after the replacement, with a second learner who attended, and after another unrelated delivered session. The skipper should receive 30,000 more in the example, the attendee 30,000 in total. Replays must preserve both amounts. **Dependencies** — preserve the purchase and ordinal attribution introduced since F01.

### B08 · Authorization and organizational boundaries

No additional independent finding. F03 and F04 concern assignment accounting for an eligible member. F06 and F07 concern the permitted state of an event even when the actor has a valid role. No claim of unauthorized access or cross-tenant data exposure follows from those cases. See sections 5 and 8 for the limits of the role review.

### B09 · Background jobs and external integrations

#### F15

**P2 · B09 / B02, B12 · Confirmed, high confidence · Weekly mentorship planning reminders**

- **Expected and trigger.** Under `docs/decisions/2026-11-19-booking-audit-decisions.md:14-17` a partially allocated approved plan can need a planning reminder on a designated day in the expert's waking hours. Assume a healthy, quiet ticker and no other stale requests, unpaid holds or overdue plans.
- **Trace.** `weekNudgeFor` and its candidates in `lib/booking/week-nudge.ts:68-109,128-140,202-258` cover this plan. `scripts/appointments/expire-stale-requests.ts:2554-2558` invokes `nudgeUnplacedPlanWeeks` inside the job. Its `hasStaleRequestWork` probe in `scripts/appointments/expire-stale-requests.ts:276-303,355-415` lacks this cohort. `lib/cron/cleanup-registry.ts:1030-1052`, `lib/cron/idle-probe.ts:49-52` and `netlify/functions/cron-tick.mts:883-885` allow an idle result to skip dispatch.
- **Effect and safeguard.** The replacement for automatic placement depends on unrelated activity. A busy tick, inconclusive probe or manual invocation can run the reminder, but quiet eligible periods can pass with no notice.
- **Direction and acceptance.** Include due weekly work in the existing dispatch decision. Send only once for a plan due on an otherwise idle day, including across a zone change. Fully placed plans must not receive it. Test the probe through dispatch, not just the helper. **Dependencies** — none.

#### F16

**P2 · B09 / B03, B12 · Confirmed, high confidence · Pending-plan and expiry notifications**

- **Expected and trigger.** More than one run's limit of paid, pending, unplaced plans reach a notification stage together. The oldest page stays pending after being reminded. Later eligible recipients should be reached while that stage is still relevant.
- **Trace.** `scripts/appointments/expire-stale-requests.ts:118-134,294-303,1855-1864,1895-1935` selects `orderBy: { requestedAt: "asc" }` and `take: limits.maxRequests` before checking reminder history. The default ceiling is 500 and a run can be smaller. `scripts/appointments/expire-stale-requests.ts:1959-2003` checks deduplication only within that page. `alertExpiringRequests` in `scripts/appointments/expire-stale-requests.ts:2103-2128,2145-2175` follows the same selection pattern.
- **Effect and safeguard.** Duplicate suppression succeeds but the next run reselects the same page. A later plan can age from the 12-hour stage to 24 or 36 hours without the earlier notice. The latest-stage function does not replay skipped stages. This requires a sufficiently large retained cohort.
- **Direction and acceptance.** Select outstanding stage work or advance fairly through eligible rows within the run budget. With limit two, five eligible plans and the first two already notified, repeated ticks must reach the other three before the stage changes. Verify deduplication and request expiry during the scan. **Dependencies** — none. F15 is a separate dispatch issue.

#### F17

**P2 · B09 / B07, B10 · Confirmed, high confidence · Event reminders after a seat is added or time changes**

- **Expected and trigger.** Stage a 24-hour reminder, add a confirmed attendee while the same window is open, then run the worker again. Alternatively, move an eligible session after the first staging to a later day, retaining its ID.
- **Trace.** `scripts/appointments/send-appointment-reminders.ts:46-64,140-168,186-198` excludes recently staged slot IDs. `lib/email/senders/booking.ts:353-358,390-407` builds the reference from occurrence and window. `scripts/appointments/send-appointment-reminders.ts:449-477,618-626,648-674` preloads outbox references without the first query's recency bound and skips the entire slot on any match, before recipient fan-out. `lib/booking/event-retime.ts:119-136,203-209` can update `startsAt` and `endsAt` on the same ID.
- **Effect and safeguard.** A newly eligible learner can miss both channels for that window. Even outside the short lookback the old row can suppress the new date's reminder while retained. Other windows, booking notices and move notices mitigate the effect. Recipient-level sender deduplication cannot restore a skipped slot.
- **Direction and acceptance.** Scope delivery to current time revision, recipient and window. Check two runs, a newly joined attendee, a released attendee, an unchanged retry and a qualifying retime. Each intended recipient gets the current reminder once and nobody receives a stale one. **Dependencies** — none.

### B10 · Frontend and backend consistency

#### F13

**P2 · B10 / B05, B07 · Confirmed, high confidence · Class make-up skip response**

- **Expected and trigger.** A skip initiating an asynchronous gateway refund should say it has started. A credit seat needing manual treatment must communicate that no credit was yet restored.
- **Trace.** `lib/payments/operations/refund.ts:226-229,305,1008-1025` preserves pending versus succeeded. `lib/payments/operations/booking-refund.ts:339-351` forwards the status. `skipUnderLock` in `lib/booking/class-sessions.ts:1333-1360,1382-1391` returns `{ ...refunded, status: "SUCCEEDED" }` on the normal return path. The zero-unit branch records a manual exception and returns zero with a null refund ID. `app/api/appointments/[appointmentId]/occurrences/[occurrenceId]/skip-make-up/route.ts:18-27` serializes the result and `components/appointments/detail/ClassSessionControls.tsx:164-167` shows “Session refunded” on success.
- **Effect and safeguard.** Customers can be told that money has arrived when it may still fail or need manual credit restoration. The in-flight exception path can preserve status and a system error can alert staff. Neither corrects the normal UI response.
- **Direction and acceptance.** Preserve the authoritative outcome through the route and render it. Verify pending, completed, repeated, failed and credit-review outcomes. Only completed value transfers should report completion. **Dependencies** — none, retest with the escalation that replaced F10.

#### F19

**P2 · B10 / B01 · Confirmed, high confidence · Expert profile next availability**

- **Expected and trigger.** An expert offers one priced, request-only consultation. A slot starts in 45 minutes and a later slot meets the request deadline. The profile should name the first time selectable in the displayed flow.
- **Trace.** `app/explore/experts/[consultantId]/ExpertProfileClient.tsx:89-98` passes duration and viewer context but no purpose or settlement state to `app/explore/experts/[consultantId]/use-next-available.ts:22-56`. `nextAvailableWindow` at `lib/scheduling/booking-windows.ts:87-98,150-164` defaults to the 15-minute booking lead (`lib/payments/constants.ts:36`). `app/explore/experts/[consultantId]/components/ExpertPricing.tsx:242-250` displays it. The picker supplies request mode and price in `app/explore/experts/[consultantId]/components/ConsultationPricingToggle.tsx:527-535`. `lib/scheduling/single-session-options.ts:73-80` and `lib/booking/lead-time.ts:9,45-57,130-142` require two hours, enforced by `app/api/scheduling/request-for-approval/route.ts:413`.
- **Effect and safeguard.** The advertised start disappears at selection. The preview also evaluates days separately while `lib/scheduling/single-session-options.ts:180-203,261-281` and `lib/scheduling/use-availability-window.ts:366-369,431-437` can include the next day's atoms for a crossing window. A fresh cache cannot repair different selection rules. The server still prevents premature requests.
- **Direction and acceptance.** Derive the preview from the actual picker inputs. Compare priced request, free request and direct booking at 45 minutes, around the exact deadline, and for an hour starting 23:30 on a month or year boundary. The first visible selectable start and label should agree. **Dependencies** — none.

### B11 · Database integrity and migrations

The database findings are assigned to their business effects. The live ordinal index permits cancelled history by design (F01), the utilization summary has a different grouping key than the ledger (F03), and a confirmed occurrence can continue to exclude time independently of event state (F07). No separate migration defect was established. Nullable draft times in F20 are intentional.

### B12 · Operational reliability

#### F09

**P1 · B12 / B09, B05 · Confirmed, high confidence · Cancelled-session settlement queue**

- **Expected and trigger.** A repeatedly failing payment should not block independent sessions. Suppose each of the oldest ten due sessions has one refund that keeps throwing and an eleventh session is payable. All are active classes with no live replacement. The same issue applies at any configured full page size.
- **Trace.** `lib/cron/cleanup-registry.ts:2643-2678` invokes `settleCancelledSessions`. `scripts/appointments/settle-cancelled-sessions.ts:129,144-177,184-221,230-253` defaults to ten and reads `orderBy: { startsAt: "asc" }, take: limit`. `refundAndTell` in `scripts/appointments/settle-cancelled-sessions.ts:790-803` can aggregate failure and return null. `scripts/appointments/settle-cancelled-sessions.ts:289-321,415-423` counts the seat as pending and skips the stamp. The next read is unchanged.
- **Effect and safeguard.** Later refunds can wait indefinitely while failures persist. The run can even report success because this handled path does not increment `result.errors`. Aggregate telemetry exists. A lease prevents duplicate runners and the checkpoint at `scripts/appointments/settle-cancelled-sessions.ts:1134-1229` advances a separate plan scan. Neither advances this page.
- **Direction and acceptance.** Let failed sessions yield to other due work with bounded retries, explicit failure counts and escalation. With ten persistent failures and a payable eleventh, verify bounded progress, truthful run reporting, no repeated successful payouts and eventual recovery after removing the failures. **Dependencies** — verify replay safety with F01 and F10.

## 5. Cross-subsystem dependencies

### Sources of truth and permitted movement

This map records the principal edges. A permitted status edge is necessary but does not by itself establish time eligibility, authorization, payment or capacity.

| Layer | Authority and transitions | Downstream dependency |
|---|---|---|
| Supply and time | `prisma/schema.prisma:3776-3821` separates recurring wall-clock hours from absolute custom intervals. Weekly projection uses the saved zone. A viewer's zone groups the resulting instants. `docs/booking/19-dst-and-timezone-posture.md:7-50` describes that contract. | Grid, profile, picker and Auto must agree on complete contiguous duration. Same-day grouping alone can lose a tail. Adjacent half-open intervals are compatible. No general inter-session break was assumed. |
| Grid and availability | `app/api/scheduling/availability-with-allocation/[consultantId]/route.ts:627-667,712-818,1078-1103` includes viewer, cohost, lead, horizon, quota and move exclusions in processing or cache identity. `lib/booking/lead-time.ts:18-30,46-58,88-94` defines a 90-day horizon where applicable and a strict lower cutoff. | A green cell is a read, never a reservation. The writer must recheck current holds, host and participant time, lead and capacity. F18 and F19 document different interpretations. |
| Request and sale | `prisma/schema.prisma:4150-4159` and `lib/booking/transitions.ts:163-179,219-248` allow pending → approved or approved pending payment, then approved on settlement. Awaiting payment can return to pending. Rejection is limited to pending or awaiting payment, completion to approved. Cancellation and scoped expiry also cover approved rows. | A pay-link order is not settlement. Consultation request, free approval and direct checkout create different combinations of parent, time, seat and payment. F05, F11 and F12 arise when only some are updated. |
| Mentorship | A direct purchase starts pending allocation. Approval and later placements share one entitlement. `prisma/schema.prisma:4062-4083` and `lib/booking/entitlement.ts:182-230,343-361,511-564` distinguish purchased end, initial period, total and current week. The current implementation computes plan-week occupancy and looks at the next week once full. | The explanatory fill-order language in `docs/booking/18-state-machines.md:74-84` should not be extrapolated to arbitrary future placements. Compare purchased, placed, returned and program-consumed units independently (F03–F05). |
| Events and seats | Draft → scheduled through publication. A live event can be retimed, completed or cancelled. Draft cancellation is allowed. See `lib/booking/transitions.ts:319-350`. A shared appointment is the roster boundary. `prisma/schema.prisma:4786-4815,4868-4874` separates held, confirmed, attended, cancelled and refunded participants. | Active holds count against capacity. Payment status, seat ownership, host exclusion and effective event versus plan capacity matter. A learner leaving releases their own seat. It does not cancel the group. F06, F08, F20. |
| Trials | Free → scheduled at creation. Paid → awaiting payment → scheduled on payment. Scheduled → completed → converted. Cancellation can end either waiting or scheduled. `lib/booking/transitions.ts:535-541` and `prisma/migrations/0_baseline_04_booking_guards/migration.sql:338-341` also constrain repeat trials per pair. | `scripts/trials/expire-unpaid-trials.ts:137-181,247-308` handles unpaid lapse and tombstones. Reuse after cancellation differs from a completed or converted trial. |
| Movement and outcomes | A session is independently scheduled, completed, unverified, cancelled, rescheduled or voided (`prisma/schema.prisma:5435-5447`). A proposal can auto-accept or move from review to accepted, declined, withdrawn or expired (`lib/booking/transitions.ts:599-609`). | Direct event moves update one occurrence. Proposals and released times have dedicated recovery. `app/api/appointments/[appointmentId]/reschedule/respond/route.ts:145-161` distinguishes full from partial restoration. Releasing pending a decision can require allocation if the old time is gone. A failed atomic move should preserve the source. F02, F07 and F17 concern distinct subsequent operations. |
| Money and recovery | `prisma/schema.prisma:6270-6288` separates pending, succeeded, failed or expired payments from refund records. Checkout creates holds or settles synchronously. Webhooks recheck late events and can park incompatible captures. The order, reservation, capture and return have separate retry boundaries. | `docs/booking/17-org-funded-checkout.md:29,52-60,76-84` distinguishes personal credits, internal wallet, invoice and license handling. The organization policy applies to sponsored sales subject to the documented shared-event exception. A refund request, an owed marker and a completed return have different meanings (F02–F05, F09, F13). |
| Completion and communication | `scripts/appointments/auto-complete-appointments.ts:122-151` and `scripts/appointments/detect-consultant-no-shows.ts:109-160,233-317` use time and outcome evidence. A meeting with no verified attendance is not automatically proof of a host no-show. | The calendar, meeting, reminders and operator surfaces read different subsets. `app/api/calendar/[appointmentId]/route.ts:32-39,99-106` depends on the seat predicate. The reminder worker consumes outbox history. F12 and F15–F17. |

### Invariants and counterchecks

- **Overlap and capacity.** `prisma/migrations/0_baseline_04_booking_guards/migration.sql:4-9,21-44` enforces positive intervals, one live ordinal and non-overlap for qualifying confirmed occurrences of the same expert. It also checks minimum capacity values. It does not count event participants, arbitrate tentative seats or cover every cohost and learner combination. Those depend on scoped locks and transaction checks. No independent double-booking or last-seat overfill was established. Concurrency stress remains open.
- **History and restoration.** The booking history guard at `prisma/migrations/0_baseline_04_booking_guards/migration.sql:234-247` protects existing entries. A valid history can still record an invalid business outcome. Replacing available hours should affect future selection without rewriting sold occurrences. Frozen terms and the cancellation-policy pointer at `prisma/schema.prisma:4681-4688` support that boundary. Null legacy snapshots, deleted policies and historical backfill values were not sampled.
- **Exactly once.** Identical requests, distinct attempts for one sold unit, and new obligations on a reused record require different treatment. F17 collapses different deliveries into one key. F09 and F16 repeatedly select work that cannot advance.
- **Money after cancellation.** Releasing a seat, returning an entitlement, reversing program usage, refunding payment and reversing earnings are separate effects. Customer-facing reconciliation should compare net delivered units with net settled amounts per purchase, then compare assignment usage separately. No direct arithmetic claim about tax, collaborator payout amounts or actual gateway settlements is made here.

### Comparison with earlier reviews

| Prior evidence | Current assessment |
|---|---|
| `docs/infrastructure/10-subsystem-obligations-sweep-2026-11.md:13,67-71` | **Existing** BK-1 and BK-4 remain F09 and F15. Severity was reassessed against this audit's rubric. BK-3's shared start deadline is present in `scripts/appointments/expire-stale-requests.ts:2453-2478,2536-2558`. This addresses the reported missing common deadline. Runtime completion was not measured. BK-2 concerned a closed, unmerged roll-forward. |
| Same review, BK-7 | **Changed path, unresolved historical comparison.** The current unpaid-trial selector at `scripts/trials/expire-unpaid-trials.ts:296-301` requires no linked payment and an awaiting-payment state. The prior unanswered paid-trial cohort was not reproduced. No inference that every historical refund was remediated. |
| `.claude/audits/2026-10-17-booking-productionization/plan.md:106-121` | **Recurring pattern.** October BK-08 described paging before filtering staged reminders. `scripts/appointments/send-appointment-reminders.ts:140-168` now prefilters recent staging. F16 is a different scan with the earlier failure pattern. F17 is a separate consequence of slot-level suppression. The event capture loop at `lib/payments/webhooks/handlers.ts:2273-2282` now checks the buyer, and the occupancy filter explicitly excludes host cancellations. Those older symptoms were not carried forward wholesale. |
| `docs/decisions/2026-11-19-booking-audit-decisions.md:10-24` | **Superseded or deferred.** `scripts/appointments/reconcile-occurrence-availability.ts:552-579` clears flags, detects conflicts and logs roster drift. It does not fill calendars. Regular-time roll-forward is deferred. User-triggered Auto remains. The current ordinal policy supersedes the earlier listing comparison. |
| Other findings | **Newly identified in this comparison** — F02–F08, F11–F13 and F17–F22 have no exact matching root cause established in the reviewed prior summaries. “New” means newly recorded here. It does not date introduction. The November decision summarizes 77 code and 16 documentation findings without reproducing a complete itemized ledger. |

### Revalidation of the previous booking report

| Earlier ID | Decision and counterevidence at this revision |
|---|---|
| F01 | Retired. `scripts/appointments/settle-cancelled-sessions.ts:618-637` and `lib/booking/class-sessions.ts:1319-1332` now ask `sessionNumberRefunded` in `lib/booking/session-number-refunds.ts:181-210` about other occurrences of the purchased ordinal. Keep the repeated cancellation scenario as a regression. F02 concerns allocation of a valid prior return between delivered and undelivered units. |
| F10 | Retired for the original loss of responsibility. `lib/payments/operations/owed-refund-failure.ts:349-403` explicitly handles escalation of failures through reportFailedSessionRefund, called by `app/api/webhooks/utils.ts:1152,1241`. A manual exception is still outstanding money. F09 can delay independent work even if that escalation works. |
| F14 | Retired. `lib/booking/class-enrolment.ts:90-180` and `lib/payments/checkout/handlers/class.ts:107-162` now share a sold-number interpretation. An owed miss can represent a replacement obligation. The checkout stores the actual list on the seat. Missing historical lists raise `SeatSessionsUnknownError` at `lib/booking/class-series.ts:108-128`. The old counterexample based on counting only non-cancelled rows no longer proves disagreement. |
| Other 17 | Retained after source comparison. The attribution change narrows the skipped-replacement case. At `lib/booking/class-series.ts:146-167,192-212,221-247` the stored list still includes that ordinal when determining delivery. At `lib/payments/operations/event-refunds.ts:1064-1138` incident money is filtered separately, while `sessionsOwedPaiseFrom` in `lib/booking/class-series.ts:540-562,629-643` still deducts the keyed skip. |
| F21 and F22 | New to this report after following program renewal and invoice funding beyond the local appointment transaction. No claim about when either defect first shipped. |

### Production incident research and additional failure tests

These incidents supplied questions to test. They give no evidence of local incidence.

| External evidence | Familiarise trace and additional release exercise |
|---|---|
| [Cal.com database incident](https://cal.com/blog/incident-review-database-load-cascading-failures-what-we-learned-january-27-2026) describes costly searches, database pressure and intermittent calendar errors. | F08 scans historical times. F09 and F16 show progress problems under bounded reads. On isolated infrastructure vary sold-session count and roster size, inject a slow calendar dependency, then check grid timeouts, successful writer rechecks, fair recovery and absence of duplicate holds. No saturation finding was inferred from source. |
| [Air Canada reservation cutover](https://globalnews.ca/news/6205990/air-canada-reservation-system/) included trouble locating confirmed bookings. | Compare the payment, participant, occurrence, calendar and meeting read models independently. F12 demonstrates disagreement even when approval is successful. Rehearse old seats missing lists, retained cancellations and replacement ordinals. Verify a paid seat stays discoverable and missing history goes to review before a refund. |
| [Square's outage account](https://developer.squareup.com/blog/incident-summary-2023-09-07/) describes payments arriving after the outage. [Razorpay delivery guidance](https://razorpay.com/docs/webhooks/best-practices/) covers duplicate and unordered notifications. | Delay capture past lapse and reallocation, duplicate it and deliver failure last. Require a single surviving customer obligation, either an eligible paid seat or explicit recovery of the incompatible receipt. Repeat across paid trials, full webinars and changed class ordinals. F13 makes pending state visible to this test. No new duplicate-charge conclusion. |
| [Microsoft's calendar guidance](https://support.microsoft.com/en-gb/outlook/daylight-saving-time-in-new-outlook-calendar) illustrates repeated and skipped wall times. | Use both instances of the autumn fold, the spring gap, a half-hour zone, an overnight multi-slot request and December 31 in another viewer zone. Compare UTC bounds, profile and allocator first choice, stored lead time, reminder and exported instant. F18 and F19 establish choice errors independently of DST. |

## 6. Recommended remediation order

1. **Protect existing obligations.** Reconstruct sold numbers, delivery and prior returns per learner (F02). Put progress and explicit retry ownership around F09 before replaying any failed cohort. Keep the ordinal guard and manual escalation. Reconcile historical cases without issuing a second refund.
2. **Preserve contract and credit continuity.** Resolve F21 together with final-cycle billing. Verify F22 before increasing a sponsor limit. Use one attribution per assignment in F03, then settle the replacement rule for F04. Check each program period and linked invoice independently.
3. **Gate sales and moves.** Bind quotes to purchase terms (F05), require a scheduled event and valid parent (F06, F07, F20) and use only purchased intervals (F08). A release limited to personal consultations still needs shared checkout verified.
4. **Align customer outcomes.** Preserve pending status in F13. Apply F11 and F12 to both approval routes. Prioritize these ahead of reminder wording. Then address F17, F15, F16 and first-fit parity F18, F19. These localized P2s can follow a scoped release with explicit manual checks.

Before a release decision, run isolated database tests with competing transactions for last seat, same learner across products, host and cohost conflicts, capture versus expiry, cancellation versus make-up and return versus placement. Exercise retries after each commit boundary with controlled payment outcomes. Require correct durable rows, audit history and net financial effects as well as correct HTTP responses. These proposed acceptance gates remain unexecuted.

## 7. Unverified hypotheses and product decisions

The following items carry no severity and are excluded from the backlog.

| Question | Evidence and uncertainty | What would settle it |
|---|---|---|
| Are sponsored sessions still covered when membership lapses after purchase? | `lib/booking/allocation/commit/subscription-cap.ts:60-112` returns without a new utilization charge if membership or current assignment is missing. Continuing previously purchased service may be intentional. | Specify whether rights vest at sale or each placement, including contract renewal, loss of eligibility and member transfers. Test both dates. |
| Must pooled credit consumption sum exactly to the base sale amount? | `lib/booking/allocation/commit/subscription-cap.ts:129-135,217-239` rounds per session. If the base is 100,001 for three, the three rounded units sum to 100,002. A unit-price contract and a total-price cap imply different answers. | Establish the program's rounding and tax basis and verify the final unit, cap boundary and reversal under that policy. |
| Can a delayed trial capture occupy released time? | `scripts/trials/expire-unpaid-trials.ts:137-181,247-308` guards cancellation and holds. The ordinary pending trial can still occupy time before cleanup. No complete sequence defeating both the ordinary occupancy check and the expiry transition was established. | Run a local database race with a captured, expired and subsequently rebooked trial. Establish the exact order of hold release, capture parking and refund. |
| Can a stale hold or collaborator edit survive an unchanged grid marker? | The ETag includes a lead bucket, quota and user context. The previous review included selected conditional-read tests. That does not prove every mutation changes the marker or that all clients invalidate in time. | Compare conditional and unconditional reads after hold expiry, cohost acceptance, a role change, soft cancellation and an availability edit across DST. |
| What should happen if the old time is taken during a released proposal? | The response route expressly represents partial recovery. Treating every such case as an atomic-move failure would invent a stronger guarantee. | Distinguish release-by-consent from a failed attempt to move in place. Verify copy, original status, retained hold, remaining allowance and the path to a replacement. |
| Are separate blocked-date exceptions, configurable breaks or inbound external busy calendars required? | The inspected writer and scheduling model centers on weekly and custom windows, occupied intervals, lead times and outbound calendar links. No general promise of all three features was established. | Identify an active product contract and writer before considering absence a defect. A completion grace period is not a required interval between bookings. |

## 8. Coverage matrix

**Inspected** means the named path was traced through the relevant producer and consumer. **Partial** means selected branches or contracts only. **Blocked** denotes runtime verification outside this audit's read-only scope. **N/A** denotes an inapplicable case or no active path established. These labels do not imply every file in a directory was read.

| Area | Review level | Work examined and remaining limits |
|---|---|---|
| B01 Availability | Inspected core, partial edges | Weekly and custom projections, day slicing, duration, lead and horizon, busy intervals, cohosts, ETags, picker, DST and IST week cases. Partial midnight and historical zone transitions. No full timezone database sweep. |
| B02 Capacity and quotas | Inspected core, partial variants | Active seats and holds, parent versus instance capacity, full refusal, waitlist, heatmap quota, requested/manual/Auto allocation, class preplacement, top-up and program caps. Capacity reduction against existing sales and all institutional overage variants remain partial. |
| B03 Lifecycle | Inspected core | Direct, held and request flows, rejection, payment link, expiry, event publication, approval, attendance evidence, unverified and voided outcomes. No long-running cohort observation. |
| B04 Concurrency | Partial, runtime blocked | Host and buyer lock scope, transaction boundaries, claim predicates, retries, uniqueness, exclusion and idempotency. No live lock testing, serializable conflict injection or real pool saturation. |
| B05 Payment | Inspected core, partial rails | Quote, order, checkout commit, credits, internal funding, capture and replay, expired order, cancellation, partial and whole refunds, reconciliation. No vendor calls, real settlements, external chargebacks or full invoice/payout recalculation. |
| B06 Products | Inspected core, partial variants | Consultation, mentorship and renewal rules, class, webinar, free and paid trial, organization-funded wallet, invoice and license, collaborator time. Corporate and college scenarios assessed at the common membership/program boundary. No separate institutional product implementation presumed. |
| B07 Cancellation and moves | Inspected core, partial exceptions | Direct retime, requested times, decline, withdrawal, restoration, host cancellation, seat leave, return, skip and make-up. Partial review of policy versions, exact deadlines, move counts, dispute and staff overrides. |
| B08 Authorization | Partial | Ordinary ownership, actor versus seat, membership, sponsored funding, host versus learner and selected administrative flows. No complete role-by-operation matrix, live identities, intrusive testing or assessment of deployed access rules. |
| B09 Async effects | Inspected core, partial integrations | Ticker, registry, idle probes, lapse, no-show, completion, settlement, notices, calendar export, meeting access and host-live staging. Room provisioning, actual push delivery and external calendar behavior were not exercised. |
| B10 Clients | Partial | Profile availability, booking picker, class cards, skip toast, action dispatch and response semantics. No browser run, complete dashboard parity, mobile traversal, slow-network rendering or systematic optimistic rollback testing. |
| B11 Storage | Partial, runtime blocked | Prisma relations, defaults and enums, baseline booking constraints, partial indexes, payment and organization relationships, soft deletion and history. No migration execution, production schema comparison, legacy row sampling or complete foreign-key cascade rehearsal. |
| B12 Operations | Partial | Bounded scans, failure aggregation, checkpoint and retry semantics, transaction placement and repeated reads. No production logs, SLO measurements, query plans, load tests or incident frequencies. |
| N/A and deferred | N/A | Autonomous booking by the reconciliation worker, deferred Regular time roll-forward were excluded from active defect counts. No distinct booking server-action implementation was established in the searched application and library paths. The reviewed mutations are route/service based. |

### Boundary inventory

The 28 entries in `README.md:39-68` are grouped below to make the 27 boundaries around booking explicit. A dependency inventory is not a full audit of those systems.

| Inventory entries | Boundary inspected or scope limit |
|---|---|
| Authentication and account onboarding, authorization and tenancy | Actor, participant and membership inputs to booking. Account creation and full tenancy enforcement were outside the review. |
| Profiles and expert verification, offerings/catalog/search | Expert standing, accepting requests, sale terms, availability labels and publication. Search indexing partial. |
| Scheduling and calendar, booking lifecycle | Main review area, including time projection, calendar seat, movement and terminal states. |
| Checkout and payments, pricing and discounts | Amount and quote, seat grant, order lifecycle and capture. Discount and tax combinations sampled. |
| Ledger and earnings, payouts, refunds/disputes/chargebacks/clawbacks | Refund obligations and utilization traced. Earnings holds, dispute branch and reversals sampled. Payout disbursement and bank reconciliation excluded. |
| Digital products | N/A to session occupancy. Separate digital purchase fulfillment excluded. |
| Chat, video and recordings | Meeting eligibility and live notices sampled. Chat membership, retention and recordings excluded. |
| Notifications and email, growth including waitlist and referrals | Outbox identity, stage eligibility, reminders and event waitlist. Newsletter and announcements excluded. |
| Documents and storage | No independent booking claim tested. Attachment and storage behavior excluded. |
| Enterprise and organizations, collaborators, referrals and credits | Active assignments, internal rails, funding boundaries, cohost occupancy, fan-out, credit restoration. Contract-specific rates and full referral attribution excluded. |
| Support, feedback and reviews, moderation and abuse, compliance/privacy/consent | Considered as downstream consumers of history, participation, cancellation and remediation. No full workflow review of these four areas. |
| Backoffice and admin, background jobs/maintenance/recovery, observability and incidents, infrastructure/deployment/CI | Selected class controls, registry, lease and dispatch, error reporting and runtime constraints. No deployed scheduler, monitoring, pipeline or host inspection. |

## 9. Residual risks and limitations


### Verification and decision gates

At the refreshed checkout I ran the existing `__tests__/booking-algorithm/*.test.ts`, `__tests__/booking/*.test.ts`, `__tests__/schedule/scheduling-timezone.test.ts` and `__tests__/payments/refund-owed.test.ts` suites in band, without coverage or Jest cache. The sandbox blocked network access and repository writes. The first attempt also prevented local TypeScript test processes from opening their Unix pipes. That attempt reported 245 of 248 suites and 2,800 of 2,806 tests passing. The rerun permitted local Unix sockets and passed **247 of 248 suites, 2,805 of 2,806 tests**. Jest warned that the existing Netlify build tree contains a duplicate package name.

The remaining failure in `__tests__/payments/refund-owed.test.ts:1204-1241` expected one later alert after a trial's earnings hold failed and the refund marker cleared. It observed zero. The same assertion failed in the broader finance selection, then passed in isolation with 51 other tests skipped. `lib/observability/row-failures.ts:149-169,325-354,418-478` uses a strict timestamp comparison for a lapsed report. Distinguish same-clock-tick behavior from a later scheduled run before classifying the alert issue. This result does not establish loss of a refund.

The current pass used the previous report as the starting inventory, compared changed dependencies, followed new enterprise paths and checked selected tests. Earlier test counts belong only to the earlier revision. A passing mock of a transaction cannot verify the immediate unique index in F21. For remediation, capture pre-state, winning write, retry response, post-state and every side effect. Test competing last-seat requests, abandoned holds, confirmation after expiry, and a reschedule interrupted between the source and target writes against a migrated disposable database. No such database was created here.

### Deprecated & Superseded Approaches

Use the stable IDs above for historic correspondence. Occurrence-only refund matching, the earlier class-card counterexample and an assumption that a failed async refund has no owner are superseded by the revalidation evidence. The old report remains a record of its own snapshot. The current release decision uses the revised backlog above.

### Limits of the conclusion

No production data, hosted database, provider account or live environment was queried. No schema changes, migrations, application edits, builds, deployments, seeded scenarios or live message sends were performed. Database-enforced behavior was inferred from the checked-in schema and migrations. No assurance is offered about applied schema parity, historical backfills, active platform settings, production distribution of affected cohorts, actual financial loss or vendor retry behavior. Database integration, end-to-end and load suites were deliberately excluded. This is a broad source audit with targeted automated verification. It is not exhaustive runtime certification.
