# Review defect classes

This is the catalogue the `independent-reviewer` agent hunts through, and a checklist for any reviewer of money, state or access code. Each class gives the pattern in one sentence, where it bites in the current code, and a concrete way to look for it in a diff. In the commands, `<base>` is the pull request's base branch and `<head>` the commit under review, never the worktree's `HEAD`.

**Keep it current.** A builder who fixes a review finding that fits none of the classes below adds a new class here in the same pull request, in the same three parts. The reviewer's report ends with a "Defect class to record" section for exactly this.

## a. A grant written before its safety re-check can read what it needs

**Pattern.** A write that grants access runs before the reads its re-check depends on, so a failed read leaves the grant in place and unchecked.

**Where it bites now.** `grantEventChannelMember` in `lib/stream/event-channel-service.ts` adds a chat member that `fenceSeatGrants` (`lib/stream/access-revocation.ts`) must be able to take back. The fence is keyed by the event's appointment, so that appointment is read before any member is added, and a failed read returns `member_not_added` with nothing written.

**How to look for it.** For each grant write in the diff (`addMembers`, `upsertUsers`, a seat or role insert), list every value its re-check reads, and ask: is each one read before the write, and does a failed read stop the write? `git diff origin/<base>...<head> -- lib/stream | grep -nE 'addMembers|fenceSeatGrants|finally'` finds the writes and the fences to compare.

## b. An exception between a write and its re-check skips the re-check

**Pattern.** An `await` that can throw sits between a write and the re-check that guards it, so the re-check never runs on that path. The re-check must cover every write that completed before the exception, including writes from earlier iterations of a loop, not just the last one.

**Where it bites now.** `addPaidSeatsToOpenCalls` in `lib/meetings/seat-call-members.ts` adds every paid seat to the appointment's open calls, and a vendor call can throw partway through. Its `finally` runs `fenceSeatGrants` over every seat it read, so an early throw still takes back every grant that completed.

**How to look for it.** For each write in the diff, list every `await` between it and its re-check and ask which of them can throw (a vendor call, a typed refusal, a timeout). Then ask whether the re-check runs in a `finally`, and whether it reads an accumulated list of what was written rather than only the current item. A re-check inside the loop body, or after the loop without a `finally`, is the defect.

## c. One shared function fed by several readers, one of which does not select what it needs

**Pattern.** A function that decides a status, a label or a permission is called from several screens, and one screen's Prisma `select` omits a field the function reads, which then arrives as `undefined` and reads as "no", with no compile error.

**Where it bites now.** `appointmentStatusChip` in `lib/appointments/occurrences.ts` and the money state in `lib/dashboard/money-state.ts` read view models built by `mapExpertAppointments` (`lib/appointments/map-expert.ts`), `mapLearnerEvents` (`lib/appointments/map-learner.ts`) and `mapAppointmentDetail` (`lib/appointments/map-detail.ts`). Each mapper is fed by its own reader, such as `lib/data/expert-appointments.ts`.

**How to look for it.** When the diff makes a shared function read a new field, list every caller (`git grep -n '<functionName>(' -- lib app components`), follow each one back to its reader, and check that the reader's `select` names the field. A field added to one reader's `select` but not to the others is the defect.

## d. A control that sends a shape or a unit the route rejects

**Pattern.** A button, picker or form sends a value whose shape or unit the route's zod schema or its own precondition check does not accept, so the action fails for real users while each side's tests pass. Typical mismatches are sessions against half-hour slots, rupees against paise, and local time against UTC.

**Where it bites now.** The Requests inbox computes `tentativeSlotCount` in `lib/data/requests-inbox.ts`. The approval posts it as `expectedTentativeSlotCount` (`components/dashboard/shared/requests/request-decision.ts`), and the allocator re-asserts it against the tentative rows it counts in `assertExpectedTentativeSlotCountInTx` (`lib/booking/allocation/guards.ts`). Both sides count rows. The inbox's own approvable check compares half-hours with half-hours in `lib/dashboard/requests-inbox-state.ts`.

**How to look for it.** For every control the diff touches, write down the exact body it sends and run it through the route's zod schema and its precondition guards in a contract test. Ask of every number: what unit does the sender count in, and what unit does the receiver count in?

## e. A fix proven only against mocks or hand-built input

**Pattern.** A test feeds the fixed function an object the test author wrote by hand, so it proves the function but not the screen, which only ever receives what its reader's `select` returns.

**Where it bites now.** The mappers in class c are tested in `__tests__/` suites that call `mapExpertAppointments`, `mapLearnerEvents` and `mapAppointmentDetail`. A test that builds their input by hand passes even when the real reader in `lib/data/` never selects the field the fix depends on.

**How to look for it.** For each test the diff adds, ask where its input comes from. `git diff origin/<base>...<head> -- __tests__ | grep -nE 'mockResolvedValue|as unknown as'` shows hand-made returns. A state fix needs at least one test whose input is shaped by the real reader's `select`, or a preview case listed as not verified.

## f. A status transition that reads and then updates instead of comparing in the WHERE

**Pattern.** A status write on a `Payment`, `Appointment`, `Refund` or `Payout` is a `findUnique` followed by an `update` keyed by id, so a concurrent writer's status is overwritten. It must be an `updateMany` whose `where` names the expected prior status, followed by a check of `count`.

**Where it bites now.** The overage side-charge handlers in `lib/payments/webhooks/overage-handlers.ts` do it the right way: `handleOverageMemberFailure` moves a payment to `FAILED` only from `PENDING`, and returns before any side effect when `count` is zero. A capture that lands first therefore keeps `SUCCEEDED`.

**How to look for it.** `git diff origin/<base>...<head> | grep -nE '\.(update|upsert)\(\{' ` and, for each hit on one of the four models, ask whether the `where` holds the prior status and whether `count === 0` is handled before anything else happens.

## g. A helper inside `prisma.$transaction` that uses the global client

**Pattern.** A helper called from a `$transaction` callback queries the global `prisma`, which deadlocks under `PG_POOL_MAX=1` on Netlify, because the open transaction holds the only connection. A local dev server has a bigger pool and never shows it.

**Where it bites now.** `checkConsent` in `lib/compliance/dpdp.ts` takes the client as a parameter (`db = prisma`) because slot validation calls it inside the checkout transaction. `__tests__/payments/checkout-pool-1-nesting.test.ts` pins this with a global client that throws while a transaction is open.

**How to look for it.** For each function the diff calls from inside a `$transaction` callback, follow it down and check that every query runs on the `tx` it was handed. `git diff origin/<base>...<head> | grep -nE '^\+.*\bprisma\.'` lists new global-client calls to check against the transactions they sit under.

## h. A lock wait or a retry that lets a request skip a consent or freshness check

**Pattern.** A check that depends on the clock or on another party's state (a notice period, a pay window, a consent, an open status) runs before a lock wait, a Serializable retry or a long await, so it can be stale when the write commits. It must be re-decided inside the transaction that writes.

**Where it bites now.** `tryAutoConfirmProposal` in `lib/booking/reschedule-auto-confirm.ts` reads the proposal and checks that it is `PENDING_REVIEW` before `withAppointmentLock`. That status is re-decided inside the allocation transaction's `inTx` callback by `closeConfirmedProposal` (`lib/booking/reschedule-confirm.ts`), which only moves a proposal from `PENDING_REVIEW`. Any rule added before the lock needs the same re-decision inside `inTx`.

**How to look for it.** For each guard the diff adds, ask whether its inputs can change between the check and the write's commit (the clock, the other party's answer, a row another request can move). If they can, look for the same decision inside the transaction's callback, and for a test that changes the input during the lock wait.

## i. A second writer of a status that skips the effects every other writer of it runs

**Pattern.** A status has a canonical set of effects that must commit with it, and a newer or rarer path writes the same status with its own compare-and-set and returns, so the effects never happen on that path.

**Where it bites now.** A refund moved to `FAILED` must give back the owed refund a hand refund settled and count a marker's own failed drive in the same transaction (`restoreOwedOnFailedRefund` and `countOwedDriveFailure`, run together by `failRefund` in `lib/payments/operations/refund-owed.ts`). `bindGatewayRefundToPlaceholder` in `scripts/refunds/reconcile-pending-refunds.ts` binds a lost-reply placeholder that the gateway lists as failed through `failRefund`, as the front door, the real-id poll and the `refund.failed` webhook do.

**How to look for it.** For each status the diff writes, `git grep -nE "status: (RefundStatus\.)?\"?FAILED" -- lib scripts app` (or the status in question) lists every writer of it; check that each one runs the same shared function on its successful compare-and-set, and that the new path does not write the status in a generic update whose other branches return early.

## j. A gate written as a status-scoped hold that a status it does not list walks around

**Pattern.** A rule ("this earning waits for X") is enforced by placing a hold on rows in the statuses the author thought of, so a row parked in another status never carries it and a later transition moves it past the rule. The rule belongs in the payment predicate every release and batch path already reads.

**Where it bites now.** The member-overage hold (`holdParentEarningsForMemberOverage` in `lib/payments/billing/overage-base-carve.ts`) holds PENDING earnings only, and an invoice-funded earning parked `PENDING_TRUST` never got it. `NO_MEMBER_OVERAGE_UNPAID_PAYMENT`, part of `NO_MONEY_OWED_PAYMENT` in `scripts/earnings/release-earnings.ts`, keeps such a row from the release job, the trust release (`releaseSponsorTrustPark`) and both batch writers whatever its status.

**How to look for it.** For each hold or gate the diff adds, list the statuses its `where` admits and every status the guarded rows can take (`EarningStatus` and the like), and for each status it omits, follow the transitions out of it (`git grep -n 'status: EarningStatus.READY' -- lib scripts`) to see whether one of them skips the rule.

## k. A completion mark written by predicate instead of by what the work covered

**Pattern.** After an export, a send or a batch, the rows are marked done with the same broad predicate the work read earlier, so a row that started matching between the read and the mark is marked though the work never covered it.

**Where it bites now.** `runGstOutwardRegisterExport` in `jobs/compliance/gst-outward-register-export.ts` stamps `gstr1ExportedAt` only on the ids `collectRows` read for the uploaded file, so a credit note issued in the period while the file uploaded stays unstamped. When a person marks the work done days later, the ids have to be stored with it: the TDS return export writes, after its CSV, one list that names the CSV and the ids in it (`tdsReturnCoverageSchema`), the download follows that list, and recording the filing in `app/api/admin/tds/route.ts` marks those ids and names the export it is for.

**How to look for it.** For each `updateMany` the diff adds after a read-then-act sequence, compare its `where` with the read's: a period window, a status set or a "not yet marked" filter alone is the defect; `id: { in: <ids the work used> }` is the fix. A test should create a matching row between the read and the mark.

## l. A notice that announces an outcome its state has not reached

**Pattern.** A door sends "done" copy (refunded, paid, confirmed) from a result that can also mean "started", or sends a notice another path already sends on the real outcome, so the recipient hears it early or twice.

**Where it bites now.** A refund door's settle announces a settled refund, and the `refund.processed` webhook or `reconcile-pending-refunds` a `PENDING` one when it settles. The expert no-show claim in `lib/booking/expert-no-show.ts` words its cancellation line through `refundNoticeText` (started while `PENDING`) and sends its own processed notice only for a gateway refund answered with no settlement status.

**How to look for it.** For each notice the diff sends after a money call, list the statuses the call can return (`DrivenRefund.status`, a payment's `paymentStatus`) and the copy each one gets, and `git grep -n 'notifyRefundProcessed\|stageRefundProcessedEmail'` to see whether the outcome's own settle path already sends the same notice.

## m. An accumulator keyed coarser than the document it feeds

**Pattern.** An aggregation keyed by one dimension (the payee) keeps the first value of another (the section, the currency, the rate) for the whole group, while the document it feeds groups by both, so later records are filed under the first one's value.

**Where it bites now.** `accumulateByDeductee` in `jobs/compliance/tds-26q-draft-export.ts` keys by deductee and section, as the return builder (`buildTdsReturnDraft` in `lib/compliance/tds-return.ts`) groups, while the PAN lookup and the earlier-quarter baseline stay keyed by deductee (`tdsDeducteeKey`).

**How to look for it.** For each accumulator in the diff, compare its map key with the grouping key of whatever consumes its output, and look for a field set once when the entry is created (`createEmpty...(x, r.field)`) but read per line downstream. A test with two records of one payee and two values of that field shows it.

## n. An effect keyed on a row's stored status while the call holds the vendor's fresher answer

**Pattern.** A reconciler reads the vendor's current status for an object and then runs a status-specific money effect from the local row's stored status instead, so a stale local row (a FAILED row whose money later left) drives an effect the vendor's answer contradicts.

**Where it bites now.** The collision branch of `bindGatewayRefundToPlaceholder` in `scripts/refunds/reconcile-pending-refunds.ts` merges a placeholder onto the webhook's own row through `retireSupersededPlaceholderTx` (`lib/payments/operations/refund-placeholder.ts`); when that row is stored FAILED, the gateway status in hand decides: failed runs the failure effects, processed or pending returns the row to PENDING, and processed is then settled through `settleAdoptedLateSuccess`.

**How to look for it.** For each effect a reconcile or webhook handler runs, note which status decides it. If the handler holds a vendor status (`nextStatus`, a fetched object's `status`) and the branch reads a stored column (`winner.status`, `row.status`), write a test where the two disagree.

## o. A seeded row whose `createdAt` is left to the database default contradicts the timeline it models

**Pattern.** A test fixture seeds a session in the past but leaves a row's `createdAt` to `now()`, so the row appears to have been created after the session it belongs to. Nothing reads that column until a rule starts comparing it with the session's time, and then every suite on that fixture fails, or passes for the wrong reason.

**Where it bites now.** `seatHeldSession` in `lib/booking/seat-session.ts` counts a learner seat for a session only when the seat's `createdAt` is before the session's start. It decides report intake (`buildSupportContext` in `lib/support/context.ts`), the verdict judgement (`reportParties` in `lib/booking/session-outcome-sweep.ts`) and the notices. `seedOneToOne` in `__tests__/db/booking/harness.ts` therefore sets both seats' `createdAt` a day before the session's start, as checkout would.

**How to look for it.** When the diff makes a rule read `createdAt` (or any column that defaults to `now()`), list the database-tier harnesses that create that model (`git grep -nE '<model>\.(create|createMany)\(' -- __tests__/db`) and check that each one sets the column to a time consistent with the sessions it seeds.

## p. A rule takes the later of several timestamps, and one of them is written after the instant the decision used

**Pattern.** A decision is made at one instant, and a row a later statement in the same transaction inserts carries its own `@default(now())`. A downstream rule that takes the later of both then dates the decision by the row's time instead. Prisma fills `now()` in the client when each query runs, not once per transaction.

**Where it bites now.** Checkout decides a seat sale at one instant and stamps it as `AppointmentParticipant.holdStartedAt`; the `Payment` row is inserted later in the same commit. `seatJoinedAt` in `lib/booking/seat-session.ts` therefore returns `holdStartedAt` alone when it is set, and only an unstamped row falls back to the later of the seat and payment rows.

**How to look for it.** For each instant the diff passes from a decision into a stored column, list every other column the same rule reads (`git grep -n 'Math.max\|seatJoinedAt(' -- lib scripts`), and ask which statement writes it and whether that statement runs after the decision. A rule that should use the decided instant reads only the stamped column.

## q. One definition of a fact is introduced, and some readers keep their own copy of the old rule

**Pattern.** A helper becomes the single definition of a fact, but some readers still compute the fact inline from the old fields. They compile and their tests pass, so nothing flags them.

**Where it bites now.** "When did this seat join" is `seatJoinedAt` (`lib/booking/seat-session.ts`), with its query form `seatHeldSessionWhere`. Every seat-time reader calls it: settlement, the class ledgers, leave quotes, the make-up skip, incident remedies, the series-cancel and release ledgers in `lib/payments/operations/event-refunds.ts`, the operator's per-session refund guard in `lib/backoffice/refund-doors.ts` and the recording floor in `lib/stream/recording-slots.ts`.

**How to look for it.** When a diff adds a canonical helper, grep for the old expression's shape across the whole tree, not only the files the diff touches (`git grep -nE 'createdAt (>|<) [a-z.]*createdAt|Math.max\(\s*[a-z.]*createdAt' -- lib scripts app`, and every importer of the module the old rule lived in). Each hit either calls the helper or states why it does not.

## r. A safe-side stand-in for an unknown figure drives a step that cannot be undone

**Pattern.** While a figure is not known yet, a reader substitutes a stand-in that is safe for a cap (count the whole amount), and a one-way step (clearing a marker, netting it, settling a plan) acts on that stand-in, so when the real figure arrives there is nothing left for it to correct.

**Where it bites now.** `disputeReturnedPaise` and `RETURNED_DISPUTE_WHERE` in `lib/payments/refundable-balance.ts` count a decided dispute with no `deductedAmountPaise` at its whole disputed amount, which keeps a refund from being too large. The owed-refund drive (`driveRefundOwed` in `lib/payments/operations/refund-owed.ts`) reads the condition itself (`awaitsDisputeFigure`) before refunding, inside the refund's transaction and before a zero balance clears the marker, and every door that stamps a marker stamps it on `owedBalancePaise`, which leaves a figure-less dispute out, so the marker waits whole; the fill that records the figure nets the marker once (`netOwedOfDisputeReturn`, through `applyDisputeVerdictToBooking`).

**How to look for it.** For each fallback in the diff that stands in for a missing value (`?? amountPaise`, a null read as "all" or "none"), list every consumer and mark the ones that clear, net, end or settle something once. For each of those, ask what happens when the real value arrives later: is the step re-run or corrected, or was the stand-in final? `git diff origin/<base>...<head> | grep -nE '^\+.*\?\? |=== null \?'` finds the fallbacks to follow.

## s. A check made just outside the transaction that authorises the money step

**Pattern.** The last read that says a payout may go runs before, and outside, the transaction whose write authorises the send, so another writer can change what the read saw. Rule: the gating read and the authorising write share one transaction on `tx`, or the write's `WHERE` re-states the read; when the other writer commits at a lower isolation level, take a row lock on what it changes.

**Worked example.** An organisation's payout of ₹8,550.00 (855,000 paise) is eligible at 10:00 IST because the last eligibility read finds no unpaid overage. At 10:01 IST a member retries an unpaid ₹2,000.00 overage (200,000 paise) and it commits. At 10:02 IST the write that stamps the payout's first send runs, because its read was made before 10:01, and ₹8,550.00 goes out, ₹2,000.00 more than the organisation is owed once the overage is netted off.

**Where it bites now.** `processOrgPayoutClaim` (`lib/payments/payouts/org-payout-service.ts`) does it the right way for the destination account, the dispute and refund gates and the `APPROVED` to `PROCESSING` claim: all of them run inside one Serializable `$transaction` on `tx`, and the claim's `updateMany` names the prior status. Its balance read, `holdOrgPayoutOnShortBalance`, runs before that transaction, which is safe only because the balance is advisory: a stale "short" answer leaves the payout `APPROVED`, and a stale "enough" answer lets the claim go on to a send that RazorpayX queues while the balance is low (`queueIfLowBalance: true` on `createPayout`), so neither authorises a send the in-transaction gates refused. A check that can authorise must not be made that way.

**How to look for it.** For each read in the diff that decides whether money may go (an eligibility, a balance, an overage, a hold), find the write that authorises the send and ask whether the read runs on the same `tx`. If it does not, ask whether the write's `WHERE` re-states it, and whether the other writer commits at a lower isolation level than Serializable, in which case look for `SELECT ... FOR UPDATE` on the row it changes. A test that commits the other writer between the read and the write is the proof.

## t. A gateway record's creation time used as its capture time

**Pattern.** A rule that depends on when money was taken reads the gateway record's `created_at`, which is when the payment was started, not when it was captured. Rule: decide time-sensitive money rules on the signed event's own time; a door that only fetches the record treats the capture time as unknown.

**Worked example.** A ₹500.00 (50,000 paise) webinar starts at 10:00 IST. The buyer starts the payment at 09:59 IST and the card is captured at 10:01 IST. Razorpay's payment `created_at` reads 09:59, so a rule written against it sees a sale made before the start. Only the signed `payment.captured` event's own time reads 10:01 and shows the sale was captured after the start.

**Where it bites now.** `captureClock` (`lib/payments/webhooks/capture-time.ts`) takes typed evidence: `signed_event`, the webhook's own event time, which is the capture time, or `payment_started`, which every door that only fetched the payment passes (`app/api/checkout/verify`, `app/api/checkout/verify-signature`, the admin recover door, `scripts/payments/reconcile-payment-status.ts`, each from `gatewayPaymentTime(entity.created_at)` in `schemas/webhooks/razorpay.ts`). A start time puts a capture inside a seat's hold only while the hold is still live; past a lapsed hold and a closed webinar sale or class enrolment (`classEnrolmentClosesAt`) it proves a capture late only when the payment started after both, and otherwise the door answers pending until a signed event is stored or 15 minutes pass. A new rule that needs the capture moment reads it through `captureClock`, never from `created_at`.

**How to look for it.** `git grep -nE 'created_at|gatewayCapturedAt|gatewayPaymentTime' -- lib app` lists where a gateway time enters. For each use in the diff, ask whether the rule is about when the payment was started or when it was captured, and whether the value comes from a signed event or from a fetched record. A test needs a fixture whose start and capture straddle the boundary, as 09:59 and 10:01 do above.

## u. A batched path calls a one-item helper per item, and the helper re-reads what the batch already read

**Pattern.** A batch reads the facts for every item in a fixed number of statements, then on its write branch calls an existing one-item helper per item that begins with its own read of the same facts, so the statement count is fixed only while no item takes the write branch.

**Where it bites now.** The whole-event doors size every seat through `releasedSeatSharesTx` (`lib/payments/operations/event-refunds.ts`) in a fixed number of statements, and settle each seat's held top-ups through `settleTopUpsIntoSeatSharesTx` (`lib/backoffice/top-up-hold.ts`). Its hold releases are decided from one top-up read, one open-claims read, one earnings read and one `releaseEarningsHolds` per side for every settled top-up (`releaseSettledTopUpHoldsTx`), never by calling the operator's one-top-up `releaseTopUpHold` per item, which re-reads the top-ups, the claims and the earnings each time. Pinned by the statement counter in `__tests__/db/booking/event-release-doors-batch.db.test.ts`, on a roster where every seat carries a held top-up.

**How to look for it.** For each batch function in the diff, list the helpers it calls inside a loop over items (`git diff origin/<base>...<head> | grep -nE '^\+\s+for \(.*\bof\b'`, then the calls in each loop body), read each helper's first statements, and check whether they re-read what the batch already holds. Pin it with a statement counter (`pg` `Client.prototype.query`) on a roster where every item takes the write branch, not only the clean case, and give the counter a lower bound so a counter that sees nothing fails.

## v. A skip on a row many people share, decided by one of them

**Pattern.** A session, an event or an invoice line carries several payers, and a door skips the whole row when it finds one payer already refunded or settled, so the others are never looked at. Judge each payment on its own refunds; only a row with one payer may be skipped whole.

**Where it bites now.** `answeredSeats` in `lib/booking/platform-incidents.ts` names the payments an earlier void already answered for on a class, and `releasedSeatsOwed` (`lib/booking/released-seat-outage.ts`) prices every released seat whatever happened to the seats beside it.

**How to look for it.** For each early return or `none:` filter in the diff that reads a refund, a marker or a settled stamp, ask how many payments the row can carry. A test needs two seats in different states on one session.

## w. A sweep that ends a row its own quote counted as done

**Pattern.** A door prices a row one way ("this session was delivered") and then a broad status write in the same commit treats it another way (cancelled and tombstoned), so every later reader that would correct the price no longer finds it.

**Where it bites now.** A class cancel leaves the sessions `isDelivered` counts but no verdict has judged (`deliveredUnjudgedWhere` in `lib/booking/class-series.ts`), in the cancel route and in a ban of the host.

**How to look for it.** For each cancel or release in the diff, compare the set the quote counts as delivered with the `where` of the sweep, at the same instant, and ask which later job still reads the rows in the difference.

## x. A vendor write decided on a database read that is not read again after the write lands

**Pattern.** A writer reads who may hold access, then sends the vendor a grant or a removal, and another request can commit and finish its own vendor work between the two. Rule: after the write, read the same fact again; if it changed, repair in the new direction and check once more; if the read or the repair fails, leave it owed to the existing sweep. It holds in both directions, for a grant and for a removal.

**Where it bites now.** `driveCollaboratorRevocation` in `lib/stream/collaborator-access.ts` compares the room roles it wrote with a fresh read and re-arms the intent when it cannot settle them. Room creates and reopens call `fenceRoomGrant`; writes that lower someone for their seat's sake call `restoreTeamPlaces` (both in `lib/stream/access-revocation.ts`); `driveConductCallBlock` re-arms through its `rearm` callback; the stage route reads its target again.

**How to look for it.** List the vendor writes (`git grep -nE 'updateCallMembers|updateUserPermissions|getOrCreateSystemCall|blockUser|kickUser' -- lib app actions`). For each one name the fact that decided it, and find the read of that same fact after the write, on the error path too. Prove it with a vendor stand-in that runs the other request while the write is in flight (`fakeRooms.during` in `__tests__/db/stream/harness-call-roles.ts`).

## w. A local flag cleared before the vendor confirms what it stands for

**Pattern.** A route clears its own flag to claim a stop, or treats a failed start as "never started", and only then hears from the vendor. Every restriction that rests on the flag is lifted while the vendor may still be doing the thing. Rule: the flag changes when the vendor confirms; an unconfirmed start or stop is an order owed in the queue the sweep already drains; a lost answer to a start counts as "may have started".

**Where it bites now.** `Meeting.isRecording` decides who may be heard (`mustStaySilent`). Only `recordRecordingStopped` in `lib/stream/recording-stop.ts` clears it for a stop, together with the room's `RECORDING_STOP` and `RECORDING_START_CHECK` orders, and `confirmRecordingStart` settles a start after a second look at the answers.

**How to look for it.** For each local flag that mirrors a vendor's state, list its writers (`git grep -n 'isRecording: false' -- lib app actions`) and ask of each: has the vendor answered yet, and what does a timeout mean here? A test makes the vendor act and then lose its answer (`startAnswerLost`, `stopsDown` in `__tests__/db/stream/harness-call-roles.ts`).

## y. A second door to the same record with a lighter check than the first

**Pattern.** One route guards a change fully (the role, the member's standing, a fresh sign-in), and another route, or a side effect of an unrelated field, makes the same change with part of that check, most often by comparing an owner id on its own. An absent id on both sides also compares equal.

**Where it bites now.** `payoutRecipient` changes through `expert-payout-routing` and through the member PATCH, by name or because the persona changed; the PATCH compares the value it writes with the stored one and asks for the same fresh sign-in. An organisation plan's expert is admitted through `managedAsNamedExpertWhere`, `managedByExpertUserWhere` or `mayHostSession` on every door, never by `expertProfileId` alone.

**How to look for it.** For each guarded write in the diff, list every other writer of the same column (`git grep -n 'payoutRecipient' -- app/api lib`) and compare their guards line by line. Then `git grep -nE 'expertProfileId(:| ===) session\.user\.expertProfileId' -- app lib` lists owner comparisons: ask of each whether the plan can belong to an organisation, and what happens when both sides are undefined. A handler with no guard at all fails `__tests__/security/every-route-has-a-guard.test.ts`.
