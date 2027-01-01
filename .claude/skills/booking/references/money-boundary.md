---
name: booking-money-boundary
description: Where the booking subsystem touches money — the tentative hold and Payment.expiresAt, mock and zero-amount payments, the one price derivation, the one refund quote, the three funding rails, EXPIRED versus REJECTED versus CANCELLED, the earnings healer, and everything checkout re-validates inside its lock. Load when changing checkout, a payment hold, a refund amount or rail, a cancellation quote, earnings accrual, or anything under lib/payments/pricing/, lib/payments/operations/, or app/api/checkout.
---

# Booking Money Boundary

Booking and money meet at four seams: the hold that reserves a slot before the
money lands, the price the buyer is charged, the amount a cancellation returns,
and the earnings that accrue afterwards. Each seam has exactly one implementation
on purpose, because two implementations of a number is how a quote and a charge
come to disagree.

## 1. The hold is a tentative slot plus `Payment.expiresAt`

Checkout writes a `Payment` and its slot atoms together. When real money is
involved the payment is `PENDING`, the slots are created with `isTentative:
true`, and `expiresAt` is set thirty minutes out. That window is
`DIRECT_CHECKOUT_HOLD_MS` in `lib/payments/constants.ts`, applied in
`lib/payments/checkout/orchestrate.ts`. The
abandoned-payments sweep mirrors it independently with a 35-minute buffer for
legacy rows that carry a null `expiresAt`. `Payment` is indexed on
`[expiresAt, paymentStatus]` for exactly this cohort.

A paid trial holds the learner's picked time the same way: a tentative session
while the trial is `AWAITING_PAYMENT`, with `Trial.paymentDueAt` and the order's
`expiresAt` both at `payWindowEnd` (24 hours, never later than 15 minutes before
the session). The capture webhook confirms it (`confirmExistingAppointment`, then
`transitionTrial` to `SCHEDULED`), and the expire-unpaid-trials sweep cancels
and tombstones a lapsed one (`bookTrialInTx` in `lib/trials/book-trial.ts`).
The hold occupies its time until `paymentDueAt` passes; the sweep then ends the
row (`references/availability.md` §5).

A webinar or class seat holds for 15 minutes instead: a 12-minute gateway
window plus a 3-minute capture grace (`SEAT_CHECKOUT_HOLD_MS`; see
`references/concurrency.md` §11).

Checkout resumes or supersedes the same buyer's open orders before it mints
(`lib/payments/checkout/order-reuse.ts`). It supersedes only a lapsed hold, a
released seat, or a same-window order at a stale price, stamping the old row
`EXPIRED` with `expiresAt: new Date()` so its hold dies immediately. A live order
for a **different** 1:1 window is another booking and is neither resumed nor
superseded, so one buyer can hold two checkouts in two tabs. A mentorship is held
once per buyer, so a live order of the same plan at another start or under another
payer is superseded (`start-changed`, `payer-changed`). A replay under the
same idempotency key must match the priced inputs it was minted with: the
`Payment.requestFingerprint` is compared, and a mismatch mints a fresh attempt
instead of replaying (`replayByIdempotencyKey` in
`lib/payments/operations/checkout-replay.ts`).

A reload or second tab prices as if the buyer's own open order for the same item
were released: `ownOpenOrderHolds` adds the credit that order holds to the
available credit and subtracts its code use before the exhausted check, so the
amount equals the open order's and it is reused (`classifyOpenOrders`). The same
item is the same plan and exactly the same window for a 1:1; for a mentorship,
the same plan and exactly the same first cycle for a chosen later start, or any
live "start now" order of the plan when the start is absent or already past
(renewals keep the exact rule); and the same event with the seat still HELD for a
webinar or class; another 1:1 window is never counted, and a mentorship order the
sale would supersede is. The commit-time credit CAS
still decides (`CREDIT_SHORTFALL`, `DISCOUNT_EXHAUSTED`). Every unpaid exit also
returns the organisation engagement with `reverseBookingUtilization`, beside the
credits and the code use. `PaymentStatus` has exactly
four values — `PENDING`, `SUCCEEDED`, `FAILED`, `EXPIRED` — with no `CAPTURED`;
`SUCCEEDED` is the success terminal and `EXPIRED` means timed out rather than
gateway-rejected. See `references/availability.md` for when such a hold stops
occupying its slot.

## 2. Mock, zero-amount and org-funded payments share one bypass

`isMockPayment` is read from the **raw request body**, not from `checkoutSchema`,
and is gated by `body.isMockPayment === true && process.env.NODE_ENV ===
"development"`. That is a strict equality, so it is unavailable in production and
also in `test` and preview builds; a client cannot set it anywhere that matters.

Inside checkout it feeds `skipPayment = isMockPayment || isZeroAmountPayment ||
isOrgSponsoredPayment`, and that one flag drives the whole bypass: the payment
is written `SUCCEEDED` rather than `PENDING`, `expiresAt` is null, slots are
created non-tentative (`isTentative: !skipPayment`), the gateway call is skipped
and earnings are created inline instead of by webhook. `skipPayment` is not the
column: `writeCheckoutPayment` stores `Payment.isMockPayment` only for a
development mock order (a `CARD` row with an `order_mock_` id), and a zero-amount
or org-funded sale stores `paymentMethod: NONE` with the flag false, even under
Mock Pay. Rows written before that rule carry the flag on `NONE` too, so read
"is a development mock" through `isDevelopmentMockPayment` (or
`NOT_DEVELOPMENT_MOCK_WHERE`) and "has a real gateway order" through
`GATEWAY_ORDER_WHERE`, all in `lib/payments/operations/mock.ts`; never the bare
column.

A zero-amount order is one with nothing left to charge after credits, a full
discount or both (`isZeroAmountOrder` in `lib/payments/checkout/zero-amount.ts`).
It takes this no-gateway rail and succeeds at birth, because gateways reject an
amount of 0; it never mints a ₹0 order. A discount code's use is consumed at
checkout and given back only when that PENDING payment ends unpaid
(`returnDiscountUse` in `lib/payments/checkout/discount-use.ts`, called on the
caller's PENDING → EXPIRED or FAILED CAS win). A paid booking keeps its use, even
when it is later refunded.

## 3. One price derivation

As of 2026-09-19 (#1583 C-P0-01, owner decision Q3) `deriveCheckoutAmount` has a
second production call site: `createApprovalPaymentIntent`
(`lib/payments/operations/approval-payment.ts`) mints an approval pay-link
through the same function, so an expert-minted pay-link charges the same
GST a direct checkout would, instead of the plan's raw pre-tax price with
`taxAmountPaise` frozen at 0. Every buyer is taxed as a buyer in India; no
`discount` and no `useReferralCredits` are passed, so a pay-link is tax-only —
discount codes and referral credits on the approval rail are a deliberate
follow-up, not an oversight. `originalAmountPaise` stays the pre-tax list price
(what earnings read as the expert's base) and the CARD leg carries the
taxed `amount`, matching the leg-sum identity checkout already keeps. A
re-mint always re-derives; it never copies a prior mint's frozen figure.

The list price a pay-link starts from is the price the request was made at, not
the plan's price today: `calculateAmount` reads `Consultation.agreedPricePaise`
through `agreedConsultationPricePaise` and `Trial.agreedPricePaise` through
`agreedTrialPricePaise` (`lib/booking/sold-terms.ts`), and reads the plan only for
a row whose column is null. A plan edit therefore never re-prices a pending
request or re-mints a live link. Example: a ₹500 (50,000 paise) 60-minute 1:1 is
requested, then the plan becomes ₹2,000 and 30 minutes; the link is ₹500 plus
18 % GST (59,000 paise) and the booking stays 60 minutes, because its length is
read from the held session (`bookedSessionMinutes`), not stored. Any new reader
of a booking's price goes through the two `agreed*` helpers, never the plan row.
`freezeConsultationPrice` and `freezeTrialPrice` stamp still-null rows in the
plan edit's transaction before the plan's price changes.

`deriveCheckoutAmount` (`lib/payments/pricing/derive-checkout-amount.ts`) is the
only place a checkout price is computed, with two production call sites now,
both inside a transaction. It works in **integer paise as plain `number`**,
not BigInt. The fixed order of operations is why it is centralised: list price,
discount, tax on the discounted base, then referral credits against the
tax-inclusive total. It returns `originalAmount`, `discountPaise`,
`discountedAmount`, `taxAmount`, `taxRate`, `taxedAmount`, `creditsApplied`,
`amount` and `tax`. Its helpers
`computeDiscountPaise` (which multiplies before dividing, and throws outright on
a negative `maxDiscountPaise`, or a code whose `percentBps` or `amountPaise` does not
match its type (`isWellFormedDiscount`), since either would raise the price
above list or price in the wrong unit) and `isCreditRedemptionEligible` are exported only so the parity
suite can drive them; neither has a production call site outside the module, and
neither should be reimplemented.

## 4. One refund quote

As of wave 5 (#1327), `quoteBookingRefund` in
`lib/payments/operations/cancellation-policy.ts` is the only refund
calculation, and both the cancel POST route and the `cancel/preview` GET route
call it. It returns `refundPct`, `tierRefundPct`, `noticeHours`,
`proratedBasePaise`, `prorated`, `refundPaise` and `creditRestoresInFull`. Unlike
the price derivation it **does** use BigInt for its two multiplications, on the
stated grounds that the products can leave the safe-integer range long before the
amounts stop being real money. A booking that was never scheduled has
`noticeHours` of positive infinity, so it sits in the top tier rather than the
already-started floor. `PLATFORM_DEFAULT_TIERS` is 100% at 24 hours, 50% at 2
hours, 0% below.

An expert, admin or host-org cancel refunds 100 % on every ladder
(`EXPERT_INITIATED_PCT`); the org policy route pins it and the engine ignores
any stored value below it. A mentorship quote nets out per-session refunds
already paid under `occ:` keys and money-only refunds no one marked as goodwill
(`alreadyRefundedPaise`, from `readPlanAdvancesPaise`); a session support or an incident refunded by count is in
`sessionsRefunded` instead, never both. A plan session voided as `PLATFORM_OUTAGE` that the
plan has not made up is priced at 100 % on every ladder: the outage voids not
refunded by name (an incident's cash, or a support removal that names that
session: `takenOffByName`), never more than the sessions still undelivered, so it
re-prices sessions the quote already counts and cannot add one. Unplaced ones
go first, then the placed one that really runs last (`startsAt` beside
`noticeAt` in `scheduledStarts`), never the one with the most notice. Every caller of
the quote on a plan passes it; the preview returns it as `outageSessions`, and
the refund's reason carries the count and the whole amount that the email, bell
and receipt read back (`outageRefundNote`), silent on a payment of less. The public `/refund` page renders its tiers from these
same constants, so the policy text cannot drift from the engine.

A quote that restates the rule is a rule that can drift from the charge. If you
change a tier, a proration denominator or a clamp, change it here.

**The cancel window comes before any quote.** `cancelWindowState`
(`lib/booking/session-window.ts`) reads the booking's live sessions: a confirmed
SCHEDULED session inside `[start − 15 min, end]` makes the booking IN_PROGRESS,
and a delivered session (held, or past its end and not yet swept) with nothing
still owed makes it DELIVERED. The cancel route, its preview and trial cancel
refuse those with 409 `SESSION_IN_PROGRESS` or `SESSION_ALREADY_DELIVERED`
(`cancelWindowRefusal`), with nothing committed, so a delivered consultation or
paid trial can never quote 100 %. The host is told to end the call and let the
outcome sweep settle it. A class session under way counts as delivered for an
attendee who leaves and as refundable for a host who cancels.

**The notice floor is the learner's own, per session.** The tier's notice is
the hours to the next live session, floored by the shortest notice the learner
gave when they released that same session (by ordinal) in an earlier reschedule.
The floor is read from `RescheduleRequest.releasedSessions` through
`countedReleases` (`lib/booking/released-sessions.ts`), counting only
learner-initiated requests that really moved sessions (not withdrawn, not
restored), and timed from the request's `createdAt`. An expert's reschedule never
lowers the buyer's refund. A released session whose original time passed with no
replacement counts as full notice (past every tier), unless the learner
released it, in which case the recorded floor still applies. A plan cancel
prices one start per session on the calendar (`scheduledStarts`): each confirmed
session, and each session released for a move, at its original start and capped
by the same floor, before and after it gets a new time. A released session is
never "never scheduled", so releasing a session and then cancelling the plan
cannot refund it at 100 %; an expert's release or unanswered proposal leaves the
session priced at its original start. A plan session awaiting its verdict keeps its
row and counts as held (`awaitingVerdictIds`); `oweCancelledPlanVoidTx` owes it later. A booking with no live session left gets no notice
figure at all, so it never falls back to the floor; the window refuses it first
(`resolveBookingRefundContext` in `lib/booking/cancellation-scope.ts`). Preview
and POST resolve the actor through one function, `resolveCancelActor`
(`lib/booking/cancel-actor.ts`), so their tiers agree.

The dialog speaks to who is cancelling (`CancelConfirmationDialog`,
`viewerRole`). The expert's copy is "{client} gets a full refund of ₹X.
Cancelling a paid booking counts against your reliability.", with the buttons
"Keep booking" and "Cancel and refund"; the learner's confirm button is
"Cancel booking".

**The tiers are typed rows, not a Json snapshot (#1499).** `CancellationPolicy` +
`CancellationPolicyTier` hold one published, immutable version of a ladder;
`Appointment.cancellationPolicyId` points at the version that governed the sale.
Refund terms come from the
typed rows via `cancellationPolicyId` alone. Loading and publishing live
in `lib/payments/operations/cancellation-policy-store.ts`
(`POLICY_TERMS_INCLUDE`, `termsFromPolicyRow`, `ensurePlatformCancellationPolicy`,
`resolveCheckoutCancellationPolicyId`, `publishOrgCancellationPolicy`); the maths
module above stays Prisma-free. Checkout resolves the version once inside the
booking transaction, and an org's ladder governs only the bookings that **org
funds** — a personal booking merely tagged to an org keeps the platform ladder.
Webinar and class seats always use the platform ladder, because one shared
`Appointment` serves every registrant. Editing a ladder publishes a new version
and archives the old one under `withSerializableRetry`; nothing updates a version
in place.

A learner leaving a class is priced on that platform ladder before and after
the first session alike (`classSeatQuote` in `lib/booking/seat-leave.ts`):
each remaining session at its own notice, delivered sessions not at all. Only a
webinar seat obeys the host's `refundWindowHours` (409 `REFUND_WINDOW_CLOSED`);
a class seat neither reads nor stamps it. What a class seat is sold, live
sessions ahead plus misses still owed a make-up whatever their time, is
`classSessionsSold` in `lib/booking/class-enrolment.ts`, shared by the quote
and the checkout, and the checkout stores the numbers on the seat
(`AppointmentParticipant.sessionsSold`). The checkout page names the session
numbers it showed (`classSessionsShown`, required for a class), and
`handleClassCheckout` sells exactly that set inside the commit transaction or
answers 409 `CLASS_PRICE_CHANGED` with nothing written; a make-up keeps its
session's number, so it passes. A class attempt is identified by that list:
the page's key, `checkoutRequestFingerprint` and the open-order match in
`findReusablePendingOrderPayment` all carry it, so a replay or a resume returns
only an order whose seat stores the list the page shows, and any other open
order is superseded through `releaseSupersededHolds`. That release commits before
the sale does, so `assertNewSaleStands` (`lib/payments/checkout/new-sale.ts`)
judges the new sale first and a refused checkout leaves the open order `PENDING`
with its seat `HELD`. A new refusal in the commit that an earlier read could show
is added there too. Every refund and holding
reader reads that list; a paid class seat with none is refused with
`SEAT_SESSIONS_UNKNOWN`, never guessed from its join time.

## 5. Refunds travel on three rails, and the rail is named before the click

`FundingRail` is `"GATEWAY" | "INTERNAL" | "CREDITS"`, decided from the payment
intent prefix: `org_` is `INTERNAL` (an in-ledger reversal against the org's
wallet, invoice or licence), `free_` is `CREDITS` (referral credits restored,
no gateway money), everything else is `GATEWAY`. The two front doors are
`refundBookingPayment` and `refundWholeEventPayments`, plus
`refundRemovedAttendeeSeat` for one seat; see the booking doctrine in `../SKILL.md`.
`refundBookingPayment` refuses a partial `amountPaise` on the credits rail with
`RefundValidationError` / `INVALID_AMOUNT`.

**The credits rail cannot pay a fraction, so #1500 rounds the tier, not the
rail.** A booking funded entirely by credit (`free_` intent **and** amount 0)
restores its credit IN FULL inside any tier above 0%, and restores NOTHING inside
a 0% tier — a late cancel bites a credit buyer exactly as it bites a card buyer.
The whole rule is one predicate in `quoteBookingRefund`
(`isFreeCreditFunded && refundPct > 0`) surfaced as `creditRestoresInFull`; the
cancel route calls `refundBookingPayment` with no `amountPaise` when it is true
and falls through to `POLICY_ZERO` when it is not. There is no `MANUAL_REVIEW`
status any more. A `free_` intent with a NON-zero amount is a mixed payment that
still settles on the money arm and is still refused `INVALID_AMOUNT`; both halves
of the predicate are load-bearing.

A mentorship paid wholly in credit follows the same rule only while nothing
was delivered: then the credit restores in full. Once a session was delivered,
restoring the whole credit would also reverse that session's earnings, so the
quote shows 0 % with `creditReturnNeedsReview` and the undelivered share goes to
ops by hand (`lib/payments/operations/credit-plan-return.ts`; the admin closes a
queued return that owes nothing, a plan's or a seat's, through
`app/api/admin/refunds/credits/close/route.ts`). A seat's item holds the expert's
earnings until it is answered (`lib/payments/operations/partial-credit.ts`).

As of wave 5 (#1325) the rail is also computed **ahead of the refund** by
`fundingRailForIntent` (`lib/payments/operations/booking-refund.ts`), so the
cancel dialog can say which way the money comes back. `GET
/api/appointments/{appointmentId}/cancel/preview` surfaces it as `fundingRail`,
and the cancel POST response carries `rail`. Both readings come from the same
two prefixes, which is the point: the dialog used to promise every learner that
their card would be credited in five to seven working days, including learners
whose card was never charged. For a whole-event cancellation `fundingRail` is
deliberately `null` — the seats of one event may be funded through several rails
at once, so no single sentence is true of the aggregate.

## 6. EXPIRED, REJECTED and CANCELLED are three different stories

`EXPIRED` means a window lapsed: nobody paid in time, or an approved request was
never allocated. `REJECTED` means the expert declined, and reads that way on
every surface. `CANCELLED` means a party with standing ended a live booking.
Picking the wrong one is a user-facing lie even when the row state is otherwise
correct, and it changes which refund path runs.

A decline is only for a request that was never confirmed. Every REJECTED door
(the consultation and mentorship list and `[id]` PATCH routes) calls
`assertNotBeingMoved` (`lib/booking/request-route-guards.ts`) inside its
transaction: a booking with an open `PENDING_REVIEW` reschedule answers 409
`USE_RESCHEDULE_RESPOND` (respond or withdraw instead), and one with live
released sessions (tentative `RESCHEDULED`) and no proposal answers 409
`USE_CANCEL_ENDPOINT` (place a new time, or cancel, which quotes the refund and
records the strike).

## 7. The earnings healer has no age window

`scripts/earnings/sync-payment-earnings.ts` repairs payments that are
`SUCCEEDED` but carry no `ExpertEarnings`, accruing the earning and its
balanced `booking:<paymentId>` ledger journal. As of wave 5 (#1327) its cohort
has **no `createdAt` filter at all**: it used to look back thirty days, so a
payment unaccrued for a month left the cohort silently and the expert was
never paid for a session they had delivered. There is no age at which money
stops being owed. Runtime is bounded instead by `MAX_PAYMENTS_PER_RUN` (500),
oldest first, so a backlog drains across runs. An age threshold survives only
for _alerting_: `UNACCRUED_ALERT_AFTER_HOURS` is 24, after which a payment that
resolves no expert is escalated as `EARNINGS_UNACCRUABLE_NO_EXPERT`.
A payment refunded before it accrued is healed too: the accrual mints the full
shares and takes the refunded part back in the same transaction
(`settleLateAccrualTx`). Only a returned dispute, or goodwill that covered money
owed, keeps a payment out.

## 8. What checkout re-validates inside the lock

Everything that could have changed between the pre-flight read and the write is
re-asserted after the lock is held, because a gate that ran before the lock is a
gate a concurrent writer walked through:

- The slot window against the union of published availability rows, atom by
  atom (see `references/availability.md`), **and** against the plan's own
  length: `assertWindowMatchesPlanDuration` (`lib/booking/slot-validation.ts`)
  refuses a window whose length differs from the plan's duration with 400
  `WINDOW_DURATION_MISMATCH`. Request-for-approval, direct checkout and the trial
  route all call it, so a 6-hour window can no longer be sold at a 1-hour price.
- A paused expert (`isAcceptingRequests = false`) refuses direct checkout and
  trials with 409 `NOT_ACCEPTING_BOOKINGS`; existing bookings are unaffected.
- An expert who is not verified refuses direct checkout (pricing and the
  in-lock re-read), trials, requests and every approval or trial pay-link mint
  with 409 `EXPERT_NOT_VERIFIED` (`assertExpertVerified` in
  `lib/booking/booking-rule-error.ts`); paid bookings already made are
  unaffected, and plan rows are never unpublished for it. Approving an unpaid
  request for them is refused too (`assertUnpaidApprovalVerified`). A
  moderation reject ends their unpaid sales right after it commits, as Request
  again closes an order (`endUnverifiedExpertSales`): the gateway is asked
  first and a live payment keeps its sale open, then one transaction
  (`endUnpaidSalesInTx`) expires approved links through `lapseApprovedRequest`,
  declines unanswered unpaid requests and releases unpaid trial holds and group
  seats, every open order expired by CAS with its spend returned, and stages
  each learner notice in that transaction; each closed gateway order is
  re-read after commit and a capture found is refunded. An unanswered first
  read leaves its sale open; a failed re-read closed the sale but does not
  know whether a capture landed, so it is reported as unresolved, as is a re-read that still finds a live payment. Never close
  an unread order, and never treat a failed re-read as settled: until the
  reconciler of #2934 runs, a webhook is the only automatic refund for it.
  Every sale writer, including the pay-link fill after the gateway call,
  re-reads standing under a share lock (`assertExpertStandsInTx`).
- A review-first expert (`bookingMode = REQUEST`) refuses a direct consultation
  checkout with 409 `REQUEST_APPROVAL_REQUIRED` on every rail (card,
  zero-amount, organisation-funded), before any gateway order; plans, trials and
  event seats are unaffected. The approved request's pay link
  (`createApprovalPaymentIntent`) never passes through checkout pricing.
- Slot conflicts, via `validateSlotAvailability`, checkout's own in-transaction
  re-check. It subtracts `buildDeadHoldFilter(new Date())` from the occupancy
  query so a lapsed hold no longer blocks, and the learner-side conflict reads
  beside it use the same subtraction for parity.
- The buyer's own calendar for a webinar or class seat, under the lock and again
  in the commit (the one that closes the race). `seatSessionsToClear`
  (`lib/payments/checkout/seat-sessions.ts`) names the sessions: those the seat
  is sold. The capture reads the seat's stored
  `sessionsSold` and asks about the same ones.
- A consultation or trial over the buyer's own seat (`lib/booking/seat-clash.ts`)
  answers 409 `SEAT_CLASH_UNCONFIRMED` until the body carries `acceptSeatClash`;
  capture reads that yes from the opening history row. See
  `docs/finance/10-money-in/01-checkout-and-pricing.md`.
  `findLearnerOverlaps` asks about all of them in one read and returns the ones
  that clash. Checkout must never accept a clash the capture
  (`heldSeatRefusal`) refuses: the buyer would pay and be refunded.
- A class payment the gateway took after the hold lapsed keeps the seat and owes
  back one share per sold session that had started by then, in the capture's
  transaction, under `occ:<session>:pay:<payment>` with the seat kept
  (`lib/payments/webhooks/late-class-sessions.ts`). The class is read as it stood
  at the capture: a session voided afterwards still counts. Inside the hold nothing
  changes. When every sold session had started, the seat is released and the
  payment refunded in full. Rules: `docs/booking/24-late-joiners.md`.
- The lock grant, renewed at the top of every Serializable attempt; lost
  ownership aborts the attempt.
- The **org funding context**: the org's `status` and `canSponsor` and the
  caller's membership status, re-read by id under the lock. The credit limit
  is re-checked inside the Serializable booking transaction.

## 9. The pay-link mint is its own atom

The mint has its own guarded key nested under the approval lock, in the order
approval → mint; see `references/concurrency.md` §1.

**The pay window ends before the session starts.** `payWindowEnd`
(`lib/payments/operations/approval-payment.ts`) sets `holdExpiresAt` to the
earlier of 24 hours from now and 15 minutes before the first live session. A
window shorter than 30 minutes (`MIN_PAY_WINDOW_MS`) is not minted:
`ApprovalTooCloseToStartError` (409 `TOO_CLOSE_TO_START`), and the approval is
lapsed to EXPIRED with its holds released and the learner told once
(`lapseTooCloseApproval` in `lib/booking/lapse-approved-request.ts`). The
approving transaction itself refuses an unpaid approval whose first session is
under 2 hours away (`assertUnpaidApprovalFits` in `lib/booking/lead-time.ts`).
A capture that arrives after the first session started never confirms: the
capture commit closes the request as EXPIRED, releases its holds, and the payment
takes the late-capture path and is refunded in full
(`closeStartedBeforePayment` in `lib/payments/webhooks/handlers.ts`).

**A paid trial whose time went to someone else is never booked.**
`confirmExistingAppointment` re-checks a trial's session as it does a
consultation's: inside the pay window it yields to a confirmed session of either
party, past it also to another booking's live hold. A refused trial ends
`CANCELLED` in the capture's own commit with its session, seats and appointment
released (`closeTrialAtCapture`), both parties get the `trial-session-cancelled`
notice, and the payment is refunded in full once through the double-booking
marker. The orphan-confirmation sweep closes a refused trial the same way and
leaves the refund to `retry-auto-refunds`; it never re-drives a payment that
already carries a refund marker. A trial a sweep does confirm moves to
`SCHEDULED` in the same commit (`scheduleTrialAtCapture`).

**A wrong-amount capture frees the time it held.** The commit that marks it for
refund releases a consultation's, mentorship's or trial's unpaid hold
(`releaseRefusedHold`). A webinar or class payment points at the shared event
appointment, so nothing there is released.

**A trial converts only when the plan is paid.** `convertCompletedTrial`
(`lib/trials/conversion.ts`) moves the learner's COMPLETED trial with the same
expert (any plan) to CONVERTED and stamps `convertedToMentorshipId`, by CAS,
only when the plan is paid within 30 days of `Trial.completedAt`
(`TRIAL_CONVERSION_WINDOW_MS`); a later purchase is not its conversion.
It runs in `confirmApprovalStatus` at capture (`lib/payments/webhooks/handlers.ts`)
and at a no-gateway mentorship checkout that settles at once (`skipPayment` in
`lib/payments/checkout/handlers/mentorship.ts`), never at checkout start, so an
abandoned checkout leaves the trial COMPLETED. A lost CAS never fails the capture.

**The row exists before the order does.** `createApprovalPaymentIntent`
(`lib/payments/operations/approval-payment.ts`) writes a PENDING `Payment` whose
`paymentIntent` is a `premint_` placeholder (`lib/payments/pre-mint-intent.ts`)
before calling the gateway, stamps that row's id into the order's `notes` as
`familiarisePaymentId` (first key, so Razorpay's 15-key cap never drops it), and
then fills the real order id into the row by CAS on the placeholder. A crash
between the two writes leaves a placeholder row that the lapsed pay-link sweep
retires. If the fill fails, the minted order is recorded as an EXPIRED tombstone
(`tombstoneAbortedGatewayOrder` in `lib/payments/checkout/gateway-intent.ts`, `appointmentId: null`) and the
placeholder row is expired, so a later capture on that order is auto-refunded
instead of landing on no row. A re-mint reuses the same row in place
(`claimRowForRemint`), keeping its id, user and appointment, and tombstones the
**old** intent so a payment on the old order is still matched.

**A capture on an order with no row is adopted, not guessed.** When
`handlePaymentSuccess` (`lib/payments/webhooks/handlers.ts`) finds no row for the
captured order, `verifiedPreMintAdoption` fetches the order from Razorpay
server-side (a client's notes are never trusted; a gateway failure throws so the
webhook is retried) and reads `familiarisePaymentId`. `adoptPreMintRow` then
swaps the placeholder for the order id by CAS, only for a row still carrying its
placeholder, at the order's exact amount and currency, and moves the CARD leg's
`sourceRef` with it.

**A seat re-buy never 500s.** Group-event seats share one appointment and
`@@unique([userId, appointmentId])`, so `findPriorSeatPayment` and
`assertSeatRemintable` (`lib/payments/checkout/seats.ts`) re-mint an EXPIRED or FAILED row in place
and tombstone its old intent in the same transaction. A PENDING row answers
`PAYMENT_ALREADY_EXISTS`; a removed seat, a fully refunded seat and a left
credit-funded or paid seat answer `SEAT_REBUY_UNSUPPORTED` (paid rebuy is
**planned**). All are typed refusals, never a 500. A price-free seat its holder
left (`priorSeatStanding` answers `REJOINABLE`) revives on its earlier
`SUCCEEDED` ₹0 payment: no payment insert, no re-mint, no tombstone, and the
commit skips the legs, the utilisation meter and the synchronous earnings, so a
rejoin moves no money and writes no money row. Its booked notice is staged in
the commit's own transaction (`stageSeatNoticeTx`), keyed on the join's own SEAT
row (`readSeatJoin`), so the notice commits or rolls back with the seat. A removed seat refuses
before its EXPIRED, FAILED or PENDING row is looked at, so a removal outlasts
its lapsed checkout, and the rejoin gate reads the event price under the lock.

**A conduct removal refunds only the order it ended.** The re-mint keeps the
`Payment` id, so a removal case never trusts the seat's current order. The
removal records the seat's paid gateway order id (`paymentIntent`) on the case's
`CREATED` event, and a joined removal on its `REOPENED` event, as `fromValue`
`removal-order:<order id>`. The lapse (`stampRemovalRefundTx`), the refund-first
gate of an overturn or appeal (`removalRefundOutstandingTx`) and support's
recommendation, review and execution (`removalCaseRefundsPaymentTx`, refusing
`PAYMENT_AFTER_REMOVAL`) act on the seat's payment only while it still carries
that order; the old order's own late capture lands on its tombstone and is
auto-refunded there. A case from before the record falls back to the seat's
history: a `registered` or `rejoined` SEAT row after its latest removal means the
seat was bought again (a re-bought seat's capture writes `registered` in
`handlePaymentSuccess`), so the case owes nothing on the current order. An order
unpaid at the removal that captures later, with no re-mint, is still the case's
to refund.

## 10. A refund owed is never lost, and the quote is bound to the click

Every door that ends a booking and then refunds (the cancel route, trial
cancel, rejection, moderation, the maintenance freeze, an expert no-show and
a whole-event cancel) is **state-as-outbox**. In the same transaction that ends
the booking it stamps the per-payment marker `Payment.refundOwedPaise`,
`refundOwedKey` (unique), `refundOwedReason`, `refundOwedAt`,
`refundOwedAttempts` and `refundOwedNextAt` through `stampRefundOwed` or `stampRefundsOwed`
(`lib/payments/operations/refund-owed.ts`). After the commit the door calls
`driveRefundOwed`, which runs `refundBookingPayment` under the marker's key
(`cancel:<appointmentId>:<paymentId>`, `trial-cancel:<trialId>:<paymentId>`,
`rejection:<requestId>:<paymentId>`, `moderation:<appointmentId>:<paymentId>`,
`freeze:<appointmentId>:<paymentId>`, `expert-no-show:<paymentId>`,
`event-cancel:<eventId>:pay:<paymentId>`, `class-end:<classId>:pay:<paymentId>`,
`parked-consultation:<consultationId>:<paymentId>`)
and clears the marker by CAS on the key once the refund is not PENDING. The first
writer wins, so a second door cannot overwrite the amount owed. A death between
commit and drive leaves CANCELLED plus SUCCEEDED plus a marker, and the
`retry-auto-refunds` sweep (`scripts/payments/retry-auto-refunds.ts`) re-drives
every marker older than 15 minutes whose `refundOwedNextAt` is null or past,
fewest attempts first. A drive that fails counts an attempt by CAS on the key
and the prior count, and sets `refundOwedNextAt` 1 hour out after the first
failure and 4 hours out after the second, so a gateway outage of a few hours
does not page. At `MAX_REFUND_OWED_ATTEMPTS` (3), about 5 hours after the stamp,
the sweep stops and records one system error ("refund by hand"). A marker
unresolved after six hours is reported once a day from the persisted amount. Do not pre-create a `Refund` row
to mark intent: a PENDING row reduces the refundable balance and makes the
credits rail refuse. The older `Auto-refund pending:` family means "booking not
confirmed, refund the whole capture" and is a different thing.

A declared platform incident is one more door on this pattern. The
`settle-platform-incidents` sweep (`scripts/appointments/settle-platform-incidents.ts`)
writes one `IncidentRemedy` per seat and session, and a consultation, paid-trial
or webinar remedy calls `refundIncidentSeat`
(`lib/payments/operations/incident-refunds.ts`): it stamps the marker under
`incident:<incident>:<occurrence>:<user>` for the full remaining balance
(`amountPaise: null`), cancels a paid trial in that same commit, then drives the
refund. A payment that already owes a different key is a marker conflict: the
remedy counts an attempt and, at `MAX_REMEDY_ATTEMPTS` (3), is dead-lettered
with the `dead-letter:` prefix for an operator, whose Settle now on the incident
(`replayCapped`) tries it again. The refund re-checks under the
appointment lock that the session is still lost (`standsLost`), and the un-void is
refused while a marker or a refund names the session (`assertUnvoidable`).

A plan session is extended only while `planIsExtendable`
(`lib/booking/platform-incidents.ts`) says so; the void that records the remedy
and the worker that applies it both ask it, under the appointment lock and then
the tranche lock. On a plan past its end or closed, the session's one-session
share is stamped under the same incident key in the transaction that records
`REFUND_NOW`, and `refundIncidentSeat` drives only that marker (`oneSession`): a
missing one was settled by hand, never re-stamped as the whole balance. That
commit also takes the session off a plan still approved (`takeRefundedSessionOff`),
so a reopened plan never offers it. A void older than the plan's close is owed
nothing more, since a plan end or an expert-side cancel returns its full share
(`closePricedVoid`); a learner's cancel stores its quote (`recordPlanCancelQuote`),
and `lateOutageShortfall` (`lib/booking/late-outage.ts`) pays what that quote left
short once a session void at the cancel is named an outage, less every
advance live at that moment. What counts as an advance has one reader,
`lib/booking/plan-advances.ts`, for the cancel, the plan end and a late outage: a
refund marked `GOODWILL` never does, one with no purpose does. A plan's close
calls `lockBookingPayments` first in its transaction (order: Redis booking lock,
payments by id, the plan, its sessions and earnings), and a hand refund's
insert waits on that lock and restarts; neither holds one across a gateway call. Goodwill is
the platform's cost, so a door that caps what a plan owes at its balance also calls
`coverWithGoodwill` with the uncapped figure, in the same transaction, or the expert
keeps the share of sessions never held; goodwill of the whole price is such a close
itself (`endPaidBackBooking`). Match a refund to
a session through `refundPaidForPaise`, never by its outer key alone: a hand
refund keeps an `ops:` key and names the session in its record. A class seat's
counterpart is `oweReleasedSeats` (`lib/booking/released-seat-outage.ts`): every
door that makes a class session's void final calls it, and each seat is priced on
its own payment (`docs/booking/30-pay-for-a-session-not-held.md`). A session of a cancelled class
judged `HOST_ABSENT` or `CUT_SHORT` is never refunded automatically: every door that
writes or confirms a class verdict calls `settleCancelledClassMissTx`
(`lib/booking/cancelled-class-miss.ts`), which leaves each seat's share to a person
and takes the question back when a later verdict no longer blames the expert. A cancel that prices a session as
delivered must leave that session's row live, or no later door can find it
(`deliveredUnjudgedWhere`). Any new
door that ends a plan on its own terms stores its quote too. The plan-end
settlement nets the incident's refund. A plan session's refund keeps the
seat while money is left (`keepSeatIfPartial`).
Once nothing stays paid on a consultation, mentorship or trial, the booking ends too: a path that
stamps a learner `REFUNDED` calls `endPaidBackBooking` in the same transaction, with no strike.
Never add a refund-key family without teaching `returnsUndeliveredSessionsOf`
(per session and per seat: `occ:`, `seat-leave:`, `seat-exit:`, `class-end:`) or
`namesKnownObligation`: a key neither knows counts as an advance on a plan.
`voidRefundExists` stays per session, so a per-seat family never belongs there; a
class asks `paymentsRefundedForSession`, which answers per payment.

How a gateway failure is classified decides who finishes the job
(`refundBookingPayment` and `isDefinitiveRefundRefusal`). A **definitive**
refusal (our own pre-checks, or Razorpay's 4xx validation class such as
`BAD_REQUEST_ERROR`, or a 404) proves no gateway refund exists, so the
reservation row is FAILED at once and frees the key and balance for a retry. An
**ambiguous** failure (timeout, 5xx, an in-flight idempotency key) may have moved
money, so the reservation stays PENDING with the original gateway idempotency key
and `reconcile-refunds` resolves it by lookup. The owed sweep skips any payment
with a PENDING refund for exactly that reason.

**A door that cannot own the marker refuses.** A payment carries one marker at
a time and the first writer wins, so a door that finds another door's marker
already on the payment commits nothing and answers through `heldMarkerRefusal`:
409 `REFUND_IN_PROGRESS` while that marker is still retrying, or 409
`REFUND_NEEDS_SUPPORT` once it has spent `MAX_REFUND_OWED_ATTEMPTS` or a live
dispute holds the payment. The cancel route, trial cancel, seat leave and the
whole-event cancel all follow this rule, so no door drives a refund it does not
own and none leaves its own refund undurable. `stampWholeEventRefundsOwed` stamps
the roster in one statement, accepts a replay of its own key, and throws the
refusal (subject `class` or `webinar`) on any seat whose marker is not its own,
so the cancel route, the ADMIN `cancel-series` door and the moderation cancel
commit nothing; `refundWholeEventPayments` then drives only the event's own keys. A `REFUND_NEEDS_SUPPORT` refusal writes one audited
`SystemEvent` per payment and marker (`recordRefundNeedsSupport`), and support
settles the marker through an operator refund door.

**A door that proceeds anyway holds the money for a hand top-up.** Rejection,
moderation of a 1:1 booking or a removed attendee, an expert no-show, the
maintenance freeze and the overage credit-back end the booking even when another
door's partial marker holds the payment (a full-balance one already covers
them). `stampOwedOrHeld` / `heldInsteadOf` then records one
`owed-already-held:<payment>:<key>` `SystemEvent` with the top-up amount and
places an `OPERATOR` `EarningsHold` keyed on it, in the door's transaction; a
hold race refuses with a retryable 409 and rolls the door back.
`readOwedAlreadyHeld` lists it in the Refunds tab while the money is unpaid
(later refunds, oldest row first, minus any share that settled the holding
refund; the balance), then until the hold is released. Operators (ADMIN or
STAFF) read a held-marker refusal through `opsHeldMarkerMessage`: the payment,
the holding key and their own door's next step. The miss ledger's class lock
is `FOR NO KEY UPDATE`, compatible with the key-share lock history-row foreign
keys take.

**A door that leaves a refund to a person holds the earnings with the row.** No
marker is stamped, so `holdForPersonsAnswer` (`lib/payments/payouts/payment-hold.ts`)
places an `OPERATOR` hold keyed on the row in the same commit, and only the
row's answer ends it. A new kind of row needs all three: that hold, its release in
every way it closes, and a place in the send gate's read (`awaitsPersonsAnswer`),
which holds a payout claimed earlier. A held top-up counts in a
released seat's figure as if it had been sent: `settleTopUpsIntoSeatSharesTx`
settles that part and leaves the rest owed.

**An operator's refund settles the owed refund by hand**, unless its key
[names another obligation](../../../../docs/finance/30-refunds-disputes/05-one-refund-per-obligation.md). Every operator door
passes `settlesOwedByHand` to `refundBookingPayment`: the issue and ladder
override door (`app/api/admin/refunds/issue/route.ts`), the admin single-payment
refund (`app/api/admin/refunds/route.ts`) and the approved support remedy
(`executeApprovedRefund` in `lib/support/case-actions.ts`); the credit-return
door (`restoreSessionCredits`) always does. Inside the transaction that creates
the operator's `Refund` row, `settleOwedByHand` compares the hand refund with
what the marker owes (a null amount reads as the refundable balance before it),
by CAS on the key and the owed amount. A hand refund that covers it clears the
marker, `refundOwedNextAt` included. A smaller one lowers `refundOwedPaise` by
its amount and leaves the attempts and backoff alone, so the next drive pays
only the remainder. The outcome is written to the Refund row's
`metadata.settledOwed` (`key`, `reason`, `owedPaise`, `settledPaise`,
`stillOwedPaise`, `note`), returned as `settledOwed`, and the refund dialog shows
its note: "The owed ₹Y is fully settled." or "Settled ₹X of the owed ₹Y; ₹Z
still owed and retrying." A marker whose own refund is PENDING refuses it (409
`OWED_REFUND_IN_FLIGHT`). Every marker drive, the door's
own first drive included, carries the marker as `owedMarker`, and each rail's
transaction checks the marker still holds the payment at that amount
(`assertOwedMarkerHeld`). A drive whose marker was cleared ends `settled`, and
one whose marker was reduced ends `blocked`; neither moves money. A partial
credit return against a whole-restoration marker is refused with
`OWED_RESTORATION_WHOLE`. A hand refund that moves to FAILED, from the front
door, `reconcile-refunds` or the `refund.failed` webhook, gives back what it
settled in that same transaction (`failRefund`, `restoreOwedOnFailedRefund`).
A live marker grows back by CAS, and a cleared one is re-stamped under
`<key>:restored:<refundId>` with `refundOwedNextAt` 15 minutes out. Both are
capped at the refundable balance and made once-only by `settledOwedRestored` on
the refund. A late gateway success on that FAILED row takes it off again
(`resettleOwedOnLateSuccess`). A seat leave or removal stamps its marker in
the commit that releases the seat.

**A cancel cannot race a capture into a free cancellation.** The cancel's
request CAS is pinned to the status it read inside the transaction, and the same
commit expires the live PENDING payment (`expirePendingPaymentsInTx` in
`lib/booking/pending-payment-expiry.ts`). A capture that commits first makes the
cancel re-run and re-quote (409 `REFUND_QUOTE_CHANGED`); a capture that lands
after finds the payment EXPIRED and is parked and refunded.

The cancel route binds the quote to the click. `quoteBookingRefund` runs inside
the cancel transaction, then `assertQuoteMatchesClick` compares it with the
dialog's `expectedRefundPaise` (and `expectedCreditRestoresInFull` on the credits
rail). A difference commits nothing and answers 409 `REFUND_QUOTE_CHANGED` with
the new `refundPaise`, `refundPct`, `lessEarlierRefunds` and `creditRestoresInFull`; the
client (`lib/appointments/cancel-requote.ts`) shows the new figure and re-asks.
Never print `refundPct` beside a quote whose `lessEarlierRefunds` is set: earlier
refunds or disputes lowered it, so word it with `refundTermsNote` or `refundRailLine`,
and never call that money returned, because a refund can still be pending. A body
without `expectedRefundPaise` on a payment that carries money or credit answers
409 `REFUND_QUOTE_REQUIRED` with the same fields, also before any write; an unpaid
or price-free (`isPriceFreePayment`) booking needs no figure, and a webinar or
class cancel has none. Every dialog therefore offers no confirm until its preview
has loaded. A retry
after a lost response gets the committed result, not `NOT_CANCELLABLE`:
`replayCommittedCancel` answers `replayed: true` for a booking this caller already
cancelled, reading the keyed `Refund` row or the owed marker rather than
requoting. The platform absorbs the gateway fee, so the learner receives
exactly the quoted percentage.

## 11. Returning a session, reschedule caps and strikes

A learner returns one live mentorship session to the plan with `POST
/api/appointments/[appointmentId]/occurrences/[occurrenceId]/return`
(`returnSessionToPlan` in `lib/booking/session-return.ts`; replayed by
`Idempotency-Key`). It requires the plan's own buyer, an APPROVED mentorship, a
SCHEDULED non-tentative occurrence starting at least 24 hours after the database's
`now()`, no open reschedule proposal and no active dispute. The occurrence moves
to CANCELLED through `transitionOccurrenceCompletion` with reason
`RETURNED_TO_PLAN`, `Mentorship.sessionsReturned` rises by one (at most two per
plan, backed by the `subscription_sessions_returned_range` CHECK) and
`Mentorship.planEndsAt` moves seven days later in the same conditional write. No
money moves. Refusals are typed: `RETURN_WINDOW_CLOSED`, `RETURN_CAP_REACHED`,
`RETURN_RESCHEDULE_OPEN`, `DISPUTE_ACTIVE`, `SESSION_NOT_RETURNABLE`. Inside 24
hours a missed session counts as delivered, and no learner door can hand it
back: a return needs 24 hours of notice (`returnBlock` in
`lib/booking/session-return-rules.ts`), a reschedule release needs 24 hours of
notice on every session it moves (`RESCHEDULE_MIN_LEAD_HOURS` in the reschedule
route), the only single-session cancel is the class host's, and a learner who
does not join is `LEARNER_ABSENT`, written as COMPLETED (a mentorship's earning is not
held for the unconfirmed verdict). Plan-end settlement
therefore counts such a session as delivered and never refunds it; only host- or
platform-caused misses (voided, never placed, or a release by the expert that was
never re-placed) stay refundable.

Reschedule caps count the release records on `RescheduleRequest`, not occurrence
rows, because the allocator hard-deletes the occurrences a re-allocation replaces
(`priorReschedules` in `lib/booking/reschedule-caps.ts`, over `countedReleases`).
Every party release opens a request and records the sessions it released in
`releasedSessions`; a request that was withdrawn, or whose ending restored the
booking (`restoredAt` set), moved nothing and costs nothing. A learner may move
each session (by ordinal) twice (`MAX_LEARNER_RESCHEDULES`; 422
`MAX_RESCHEDULES_EXCEEDED`), and so may the expert (`MAX_EXPERT_RESCHEDULES`,
`expertCapReached`; the third move of one session answers 409
`EXPERT_RESCHEDULE_CAP`). Staff are exempt.

The plan's expert drops one upcoming session back to the plan ("I can't make this
session") with `POST
/api/appointments/[appointmentId]/occurrences/[occurrenceId]/drop`
(`dropSessionToPlan` in `lib/booking/session-drop.ts`, body `{ acceptsStrike }`
parsed by `SessionDropSchema`). It shares the return's read, guards and release
(the appointment lock, a Serializable transaction, no open reschedule, no active
dispute), refuses once the session has started (re-checked on the database clock as the
release lands, `releaseToPlan`, whose one reading also decides the strike), and counts the drop
(`Mentorship.sessionsDroppedByExpert`) in the write that moves `planEndsAt`
seven days. A drop less than 24 hours ahead records an `EXPERT_SHORT_NOTICE_DROP` strike, a plan's
third and later one an `EXPERT_REPEAT_DROP` strike whatever the notice (`dropStrike`), and either
is refused (`SESSION_DROP_STRIKE_UNCONFIRMED`) unless the confirm the expert saw
named it. Both sides get a bell and an email (`PLAN_SESSION_DROPPED`). No money
moves; the session is undelivered and dates no tranche.

An expert's confirmed no-show on a plan session (`HOST_ABSENT`, `VOIDED`, confirmed
by the window-close pass, ops Confirm or ops set-outcome) runs `applyPlanNoShowTx`
(`lib/booking/plan-no-show.ts`) in the confirming transaction, with the door's confirmation time: a live plan whose
money for the session is still held (`planNoShowEffect`, `lib/booking/plan-no-show-rules.ts`)
reopens until 7 days after the later of its end and the confirmation, by
compare-and-set; a `EXPERT_NO_SHOW` strike is written, and both
sides get a required bell and email (`PLAN_SESSION_MISSED`, kind `NO_SHOW_CONFIRMED`)
that says the plan's new end, or what happens to the session's money. Ops Set outcome
records the absence on a session a cancelled or completed plan counted as held, as
a void stamped `seatsSettledAt`, and owes that session's share once, less any refund
naming it, capped at the balance, under `expert-absent:<occurrence>:pay:<payment>`
(`oweLateNoShowRefundTx`), so neither settlement sweep pays it again. It runs once per session: a
`plan-no-show:<occurrenceId>` event written with the strike, which the event purge
keeps, stops a later confirmation repeating the strike, the extension and the notices;
the session's own refund key decides the money, so a repeat ruling after the plan
closed still owes it. The late marker carries the session's whole share and its
drive rests while another refund naming the session is in flight, then nets what
such refunds paid. On a live plan nothing is refunded then;
an undelivered session is refunded by the plan-end settlement. An
operator's later overturn undoes neither, as no door removes a consultation's strike.

A trial is one session, and each side may move it once
(`MAX_TRIAL_RESCHEDULES_PER_SIDE`, `trialCapReached`), with the same two codes. A
trial reschedule always names its one new window and has no allocator behind
it: `confirmTrialProposal` (`lib/booking/trial-reschedule.ts`) moves the
released session in place and closes the request in one transaction, at once
for a learner's time inside open hours and on the learner's Accept for an
expert's. No money moves on a trial reschedule.

A published webinar is never rescheduled; its host re-times it
(`POST /api/appointments/[appointmentId]/retime`, `retimeWebinar` in
`lib/booking/event-retime.ts`). The session row moves in place and is stamped
`movedAt`, and the move needs the new time at least 24 hours out and on the half
hour (409 `RETIME_TOO_SOON`). The host and every ACCEPTED co-host must be free, and
the time inside every such co-host's published hours (409 `COHOST_OUTSIDE_HOURS`);
an attendee already busy then is flagged and notified, never a reason to refuse.
The move opens a free leave: every seat bought before it may leave with a full
refund of what is undelivered until `Webinar.retimeDeadlineAt`, which is the earlier of 7
days after the move and the new start, and is only ever lengthened
(`retimeLeaveUntil` and `extendRetimeLeave` in `lib/booking/retime-leave.ts`). A
class make-up opens the same leave on `Class.retimeDeadlineAt`. Seat leave reads it
through `inRetimeFreeLeave`.

An operator of the plan's host org who cancels is recorded as the actor and
strikes nobody; the buyer still gets 100 %.

An expert-side cancel of a confirmed booking or seat (free or paid), an expert's
cancel of a confirmed trial (free or paid, through trial DELETE), or an expert
no-show claim, writes one reliability strike in the same transaction: a
`SystemEvent` on the `expert-reliability:<expertProfileId>` correlation
(`recordExpertStrike` in `lib/booking/expert-reliability.ts`). A platform-caused
miss records nothing. Strikes never reach a public page: the expert reads their
own through `GET /api/user/experts/[id]/strikes` (`readOwnStrikes`), and ops
reads one expert's on User 360's Expert tab (the same `readOwnStrikes`), where 3
in 90 days (`EXPERT_STRIKE_THRESHOLD`) marks the expert for review. No money is
taken from the expert.

No strike lands inside a declared platform incident. `classifySessionOutcome`
returns `PLATFORM_OUTAGE` first when the booked interval overlaps a declared
window at all (`overlapsDeclaredIncident` in `lib/booking/session-outcome.ts`);
the no-show detector claims only `HOST_ABSENT`, and `countExpertStrikes` and
`readOwnStrikes` drop any strike on an appointment that has a session
overlapping a declared incident, even one recorded before the declaration,
but never a strike for a drop (`DROP_STRIKE_CAUSES`).

## 12. A doubtful session holds its money for a human

`AWAITING_HUMAN` in `lib/booking/misses.ts` is the one definition of a past
session that waits for ops: an `INCONCLUSIVE` verdict, a declined consultation
host no-show, a maintenance-cut call, and a `NOBODY_JOINED` or `OFFLINE` verdict
on a booking with a `SUCCEEDED` payment on any rail. `auto-complete-appointments`
will not complete its booking, `release-earnings` keeps its earnings `PENDING`
(`RELEASABLE_PAYMENT`), and the ops card lists it through `needsHumanWhere(now)`
(`AWAITING_HUMAN`, a voided paid trial, a negative verdict whose 48-hour window
closed unconfirmed, and `REPORTED_VERDICT`: an unconfirmed negative verdict with a
linked non-org case whose reason disputes or agrees with it). The exit is `session.set-outcome`; nothing is refunded or
released automatically. A free session where nobody joined has no money to hold and
completes. Widen this predicate, never a caller's copy of it.

A negative verdict (`NEGATIVE_MONEY_OUTCOMES`: `HOST_ABSENT`, `CUT_SHORT`,
`LEARNER_ABSENT`) is written with `outcomeConfirmedAt` null. Four money readers wait
for that stamp. `release-earnings`: `UNCONFIRMED_LEARNER_ABSENT` inside
`RELEASABLE_PAYMENT` keeps the earning `PENDING` (never `HELD`), scoped like
`EARNINGS_HOLDING_MISS`, so a mentorship is excluded. `confirmClosedOutcomes`
(`lib/booking/session-outcome-sweep.ts`, run by `auto-complete-appointments`, candidates
from `confirmableVerdictWhere`, which the idle probe shares) stamps a verdict by CAS 48
hours after `outcomeAt`, or earlier on an agreeing report from the harmed party, only on
strong evidence (`judgeOutcomeEvidence`). It first runs `judgeReports`: a counted
dispute (the accused party's `*_join_issue` or `*_attended` reason) means it never
stamps, and `disputed` is counted in its run. A report counts only from a non-org case
whose reporter is on the reason's side, answered (`flowReasonAt`, not `createdAt`)
between `endsAt` and `outcomeAt` + 48 h (`countedEffect`); each row's stamp CAS repeats
the dispute check in that row's window (`disputeSinceReadWhere`), so a dispute committed
before the stamp's statement holds it; one committed after is fixed by `session.set-outcome`; `REPORT_EFFECT` is the one table of which reason disputes or agrees.
A weak, disputed or reported verdict stays for ops, who confirm it with
`session.confirm-outcome` (`confirmSessionOutcome`, which leaves `outcomeAt` alone)
or decide it with `session.set-outcome` (a negative outcome is stamped at once, any
other clears the stamp). On a class or webinar both doors need `confirm: "REFUND"` for an
outcome that voids the session (`assertGroupVoidConfirmed` in `lib/backoffice/group-void.ts`).
Never let a reader treat a null stamp as confirmed.

The expert no-show is the second reader. `detect-expert-no-shows` only
proposes (every judged session `UNVERIFIED` with its verdict, unconfirmed, which
`AWAITING_HUMAN` holds); confirming a strong proposal, at the close or on the
learner's agreement, runs `claimNoShowTx` (`lib/booking/expert-no-show.ts`) from
the pass, or from ops Confirm in the door's transaction. One transaction CASes the
consultation to `CANCELLED` (its `WHERE` carries the payment, the strike session and
`CLAIM_VETO` over every other live session), moves the proposed sessions to
`CANCELLED` with the strike session's stamp, stamps the `expert-no-show:<paymentId>`
owed marker and writes the strike, after re-reading outages under the cancel's row
lock (an overlapping one rolls the claim back); the refund is driven after the commit. A declined
claim (`noShowClaimOf` null) leaves the row for ops. The third is the void refund:
`settle-cancelled-sessions` keeps an unconfirmed negative void out of its cohort
(`SETTLEABLE_VOID_VERDICT`, explicit about a null outcome). The fourth is the class
series ledger, which counts no unconfirmed negative void, so the exit right and the
reliability flag wait for `onClassVoidConfirmed` in the stamp's transaction. Every
class remedy that prices or refunds a void (the series exit and an ordinary leave,
`EXIT_WAITS_FOR_VERDICT`; the host's whole-class cancel, `CANCEL_WAITS_FOR_VERDICT`;
a make-up skip's refund, `MAKEUP_SKIP_WAITS_FOR_VERDICT`, rechecked under the
appointment lock) refuses while a void it covers is pending, through
`pendingVoidRefusal` (`lib/booking/pending-void-gate.ts`). The pass
reads outages with `readOverlappingOutages` (no row cap). The notices and the corrected
"automatic full refund" copy are planned in
`docs/decisions/2026-11-23-session-outcome-report-window.md` (step 5).

A parked session cannot wait silently. After 72 hours `alertStaleNeedsHuman`
records a standing finding; after 7 days (`NEEDS_HUMAN_ESCALATE_DAYS`,
`agedNeedsHumanWhere` in `lib/booking/misses.ts`) `escalateAgedNeedsHuman` in
`lib/booking/session-outcome-sweep.ts`, run by `auto-complete-appointments`,
records one standing finding and one Sentry warning per new session id per day
(`reportStandingFinding`), naming how many sit on a plan whose end has passed,
because plan-end settlement waits on them. `readSessionsNeedingHuman` lists
those sessions first, oldest first, marked "Waiting over 7 days", so the list's
cap never hides them.

## 13. A mentorship settles at its fixed plan end

A mentorship's terms are fixed at purchase by `purchaseTermsOf`
(`lib/booking/entitlement.ts`): the weekly cap (`Mentorship.sessionsPerWeek`),
the session length (`sessionMinutes`), the sessions sold (`sessionsTotal` =
weeks × sessions a week, where a months plan counts `durationInMonths × 4`
weeks) and the plan end (`planEndsAt`). A weeks plan ends at the zone midnight
that closes its last plan week, `durationInWeeks × 7` zone-days after the start
day (`weeksPlanEndOf`, so there is no stub week); a months plan ends on the same date
`durationInMonths` later, clamped to the month's last day (`planEndOf`),
exclusive. Every sweep, admin view, incident extension, document and renewal
reads the end through `mentorshipPlanEnd` or `mentorshipIsOver`; an incident
extension or a returned session moves the stored value. Readers of a sold plan's
cadence use `soldTermsOf` / `soldSessionsPerWeek` / `soldSessionMinutes`, which
fall back to the plan only for a row sold before the freeze, and a plan edit
stamps those rows first (`freezeSoldTerms`), so an edit applies to new buyers
only.

A support partial refund of k sessions (the `REVIEW_REFUND` door with a
session count) refunds `min(floor(paid × k / sessionsTotal), refundable)` and,
in the approval's commit, adds k to `Mentorship.sessionsRefunded` by CAS on
the count read (`removePlanSessions`, `lib/booking/plan-refund.ts`). Those
sessions leave the schedulable total (`sessionsTotal − sessionsRefunded`), so
the expert never delivers a session whose earnings were already reversed. A
void of that approval puts them back (`restorePlanSessions`) while the plan is
live; a settled plan refuses the void. Only an open plan (live, before its end, no
owed marker) gives up sessions. Every other door nets them: the cancel quote
(`quoteUnusedSessions`) owes `T − sessionsRefunded − delivered` sessions over a
denominator of `T`, and `alreadyRefundedPaise` adds money-only refunds not marked as goodwill;
the plan end waits while such a remedy's refund is failed or unsent. Once the
plan settled without those sessions, their refund is still owed: a retry pays it
and a void is refused. The cancel's mentorship CAS is pinned to the
`sessionsRefunded` it quoted, so an approval landing mid-cancel re-quotes it.
Earnings tranches keep the allocation minted at capture (over `sessionsTotal`),
but once every session the buyer kept is delivered, every tranche left has
matured: `settleMentorshipCycle` stamps them all, including the retained part
of one the refund cut short, and auto-complete runs that stamp in the commit
that marks the plan COMPLETED, so a refund that ends the entitlement with no
delivery left never strands an earned tranche.

At the plan end the `settle-cancelled-sessions` sweep
(`scripts/appointments/settle-cancelled-sessions.ts`) settles once: every
session not delivered (voided, returned or never placed) is refunded pro rata
through `refundBookingPayment`, under a durable owed marker keyed
`plan-end:<mentorshipId>:pay:<paymentId>` stamped in the commit that completes
the plan. While that marker is set, the tranches stamped in the same commit
stay `PENDING` (`RELEASABLE_PAYMENT`), so a refund that keeps failing never
releases them. The share is `floor(paid × (T − delivered) / T)` less what the
payment already returned, with `T = sessionsTotal` (the sessions sold, not the
schedulable count): on a ₹15,600 plan of 78 sessions, a ₹1,800 support refund
of 9 sessions in week 10 and a plan end with 61 delivered settle
`floor(15,600 × 17 / 78) − 1,800` = ₹1,600, so no session is paid twice.

The pass resumes each tick from a checkpoint, so plans that must wait
never starve the ones behind them. A void in the middle of a plan is not paid
back while the session can still be re-booked; it waits for the plan end.

## 14. A class settles its never-placed sessions when it completes

A class completes once every placed session has ended and been decided and the
class is finished: every sold session is placed (counted by ordinal; a
host-cancelled session counts as answered for), or its scheduling period has
ended (`classIsFinished` in `lib/booking/class-completion.ts`, checked inside
the completing transaction after the status compare-and-set). A class between
batches stays `SCHEDULED` and nothing is refunded
(`completeClasses` in `scripts/appointments/auto-complete-appointments.ts`), and
the same transaction that moves it to COMPLETED stamps class-end settlement
(`stampClassEndRefundsOwed` in `lib/payments/operations/event-refunds.ts`).
Every live paid seat is owed the prices of its unplaced sessions
(`SeatLedger.unplacedPaise`) less any class-end refund already sent, clamped to the refundable balance. `heldCount` is
the sessions the seat bought (`sessionsPurchased`, so N for an on-time seat and
fewer for a late joiner), and `unplaced` is the bought sessions with no row at
all: `SeatLedger.unplaced` in `lib/booking/class-series.ts` counts distinct
ordinals that were delivered, are live, or were missed (host-cancelled or
voided), because a missed session is already answered by its make-up or its
`occ:` unit refund. A released row that was never re-placed counts as unplaced.
A ₹100 seat of a 10-session class that ran 8 is owed ₹20.

The marker is keyed `class-end:<classId>:pay:<paymentId>` and goes through
`stampWholeEventRefundsOwed` with `basis: "unplaced"`, so a payment that already
owes another door's refund refuses the completion and the class waits for the
next run. A credit-funded seat owed part of its value is queued for a human
(`partial-credit:<paymentId>`) in the same commit. Auto-complete moves no money
itself: the `retry-auto-refunds` sweep, a financial job that pauses in DEGRADED
maintenance, drives the markers, and each marker holds its payment's earnings
(`RELEASABLE_PAYMENT` waits for `refundOwedKey: null`) until the refund settles
and reverses the refunded share.

**A host who ends a class early** (`endClassEarly`, `lib/booking/class-end-early.ts`)
owes under the same key, sized as a released seat at that instant
(`stampClassEndedEarlyRefundsOwed`), so missed sessions are in it and get
`seatsSettledAt`. A `class-end:` refund keeps the seat while it leaves anything of
the payment (`keepSeatIfPartial` in `driveRefundOwed`).

**A class session the learner took back is not charged again.** When a seat ends,
that session is neither delivered nor remaining: `sessionReturnsBeyondSharePaise`
(`lib/booking/class-series.ts`) keeps its own refund off the other sessions, at
most that session's price, inside the sizing every releasing door shares.

**One session's share, one key, one item.** A skipped make-up, a moved session
given up and the 14-day job all refund `occ:<session>:pay:<payment>`
(`refundSeatSession`, `lib/booking/seat-session-refund.ts`), for what the session
still owes (`sessionOutstandingPaise`): its price from `sessionPrices`, whose
highest number carries the seat's rounding remainder, less the parts a person
returned (`metadata.paysSession`, under a key of their own). For a credit seat
all three write one item per session number through `queueCreditSessionTx`
(`lib/booking/credit-session-item.ts`).

**A session returned in full closes its room to that seat**
([the rule](../../../../docs/stream/20-video/02-joining-and-access.md#the-seat)). A new
door that admits a class seat to one session's room asks
`readSessionsReturnedToSeats` too.

## Deprecated & Superseded Approaches

- **A session priced at the plain floor, and a part refunded under the session's
  own key.** Sessions refunded one by one left the rounding remainder with the
  platform, and any part of a session closed it for every other door.
- **A returned session netted against the others.** The seat's share once
  subtracted a session's own refund even after the class held that session, so
  the learner paid for it twice.
- **One calendar check per class session.** Checkout once looped over every
  non-cancelled session, held ones included, at two reads each: a late joiner was
  refused for a session already over, and a long class could run out of time.
  Pass the whole list to `assertLearnerHasNoOverlappingSession`.
- **The unbound older client.** A booking cancel without `expectedRefundPaise` was
  once accepted at the server's own quote. It is refused with
  `REFUND_QUOTE_REQUIRED` now, as a seat leave and a trial cancel are.
- **`Payment.isMockPayment` as "confirmed at checkout".** Checkout once stored
  the flag for every zero-amount and org-funded sale, so the back office labelled
  them "Mock" and readers used it as the no-capture signal. The flag now means a
  development mock only; the rail is `paymentMethod: NONE`.
- **The notice floor from history.** The floor once read `BookingStatusHistory`
  timed from `updatedAt`, counted expert reschedules, and was used when no live
  session remained, which let a delivered booking quote 100 %. It now reads the
  learner's own release records and never runs without a live session.
- **History-counted reschedule caps.** Caps once counted distinct RESCHEDULED
  history instants per side, so a declined or expired proposal that restored
  the booking still cost a reschedule. They count release records now.
- **A sold plan reading the live plan row's cadence.** A plan edit once changed
  the weekly cap and session length of plans already sold; they are frozen on
  the mentorship now.
- **A plan end derived from the scheduling period.** Readers once treated
  `schedulingPeriodEndsAt` as the plan end, so a void mid-plan was refunded while
  still re-bookable. Read `mentorshipPlanEnd`.
- **₹0 gateway orders.** A fully discounted order once still minted a gateway
  order, which the gateway rejects. It takes the no-gateway rail now.
- **"Unschedule" for webinars and classes.** The host once pulled an event's date
  and left attendees with no time; re-time and the free leave replaced it.
- **`linkCompletedTrialToMentorship` at checkout start.** It stamped CONVERTED
  before any payment, so abandoned checkouts counted as conversions. Replaced by
  `convertCompletedTrial` at capture or no-gateway settle.
- **Decline as an implicit cancel.** A REJECTED PATCH on a booking being moved
  once cancelled every session, refunded in full and recorded no strike;
  `assertNotBeingMoved` refuses it now.
- **A passed, never-replaced released session quoted from its old start.** Its
  notice once came out negative, the lowest tier; it now counts as full notice.
- **A whole-event cancel that committed without owning every seat's marker.** It
  logged the seats another door held and drove whatever marker it found; it now
  refuses, and a losing door that proceeds holds the earnings for a top-up.
- **A class completing short with no settlement.** Auto-complete once moved a
  class to COMPLETED after its last placed session whatever it had sold, so the
  never-placed sessions were neither delivered nor refunded and the earnings
  released in full. Class-end settlement owes them now.
- A pending 1:1 request or trial priced from the live plan at approval, with a live pay-link re-minted at the new amount: replaced by `agreedPricePaise` read through `agreedConsultationPricePaise` / `agreedTrialPricePaise`.
- **A released plan session quoted as never scheduled.** A plan cancel left a
  session released for a move out of the on-the-calendar list, so it came back
  at 100 % whatever notice the learner gave. It is priced at its original start,
  capped by the learner's release notice.
- **A class completed one hour after its last placed session.** It closed a
  class between batches and refunded the sessions not yet placed.
  `classIsFinished` decides now.
