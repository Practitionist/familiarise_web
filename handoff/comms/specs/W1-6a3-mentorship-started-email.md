# W1-6a-3 — The "mentorship started" email and bell commit with the approval that starts the plan

Worktree: `/home/user/worktrees/comms-plan-started` · Branch: `claude/comms-plan-started` (from `origin/dev` AFTER the W1-6a-2 cycle-settle pull request has merged; it adds `stageSubscriptionLifecycleEmailOrAbort` and the required-render error guard this PR reuses) · Deliver: one DRAFT PR into `dev`, about 12 changed files.

Read first, and treat as binding: `/tmp/claude-0/s/560398072242/scratchpad/specs/_common-rules.md`, root `AGENTS.md`, `lib/booking/AGENTS.md`, `lib/payments/AGENTS.md`, `prisma/AGENTS.md`, `docs/email/README.md`, `.claude/skills/notifications/SKILL.md`, `.claude/skills/booking/references/concurrency.md`, and the sibling spec `/tmp/claude-0/s/560398072242/scratchpad/specs/W1-6a2-mentorship-cycle-settle.md`.

Line numbers below are on `origin/dev` at `3e49c8437`.

## Read this first: the email is not sent where plans are actually approved

The brief assumes `SUBSCRIPTION_STARTED` is sent when a mentorship request is approved. In the code it is sent by one door only, and that door has no caller in the product:

- The only sender is the detail route's `PATCH { status: "APPROVED" }` (`app/api/bookings/subscriptions/[subscriptionId]/route.ts:529-563`). No client code sends that body. The request inbox approves through the allocator (`approveRequestedTimes`, `components/dashboard/shared/requests/request-decision.ts:104-135`, which calls `PATCH /api/bookings/subscriptions/<id>/allocate` with `useRequestedSlots: true`); the only status `PATCH` the client sends for a plan is `REJECTED` (`:150-161`).
- Every real approval goes through `allocate()` (`lib/booking/allocation/allocate.ts:47`), whose subscription arm moves the plan to `APPROVED` (`updateEventStatus` → `approveByMoney`, `lib/booking/allocation/event-data.ts:224-246`, `:86-142`). That path stages the booked bell, and the booked email only when it created the plan's first session rows (`firstPlacementConfirmation`, `lib/booking/allocation/notify.ts:345-393`, which returns nothing when no rows were placed). It never stages `SUBSCRIPTION_STARTED`. So a learner whose requested times the expert approves gets a bell and no email at all; `docs/booking/06-booking-lifecycle.md:1209` says the allocator sends `subscription-started`, which is not true.

So moving the existing send into its transaction, as briefed, fixes a door nobody uses and leaves the real approval with no started email. This spec does both, with one helper and one once-only gate, and asks the owner to confirm the allocator part (open question 1, P0). If the owner answers no, build only "Door 1" below and the tests marked D1.

No door is unsafe for the move. No door that activates a plan runs inside a payment webhook: the capture moves no plan status ("A plan is paid at checkout: the capture moves no status, and allocation approves it", `lib/payments/webhooks/handlers.ts:2494-2503`). The one money-adjacent write is the organisation overage carve the allocator can make inside its own transaction; it is Postgres-only and exists only because of that allocation (see "Money and vendors" and open question 4).

## Goal

When a plan is approved for the first time, the approval, the learner's required `SUBSCRIPTION_STARTED` email and the `subscription-started` bell commit in one transaction, or none of them commit, so a crash after the commit can lose no started email. A re-approval of the same plan (a re-allocation, a whole-plan reschedule accepted, a retried request) stages nothing, because the plan's own status history says it was approved before.

## Every door that makes a mentorship `APPROVED`

`SUBSCRIPTION_ALLOWED_FROM.APPROVED` is `["PENDING"]` (`lib/booking/transitions.ts:256-268`); the allocator widens it with `fromIn` (`ALLOCATION_APPROVABLE_FROM`, `PENDING`, `APPROVED_PENDING_PAYMENT`, `APPROVED`: `:195-199`). Every `transitionSubscriptionRequest` caller and every raw `tx.mentorship.updateMany` was checked; these are the ones that can land `APPROVED`:

| Door | Reachable from | From → to | Transaction | Started email and bell today |
| --- | --- | --- | --- | --- |
| D1. Detail approve, `PATCH /api/bookings/subscriptions/[id]` with `APPROVED` (`route.ts:183-670`) | API only: the expert or a privileged non-party with the platform grant (`:241-260`, `validateDetailRequestStatusPatch`, `lib/booking/request-route-guards.ts:143-176`); no client caller | `PENDING` → `APPROVED` (default from-set), `:389-396` | Redis `lockSubscriptionApproval` (`:309-318`), then `withSerializableRetry` around a **Serializable** `prisma.$transaction`, `maxWait` 10 s, `timeout` 30 s (`:322-488`) | **After commit**, with the global client: `notifySubscriptionStarted(..., { deferAttempt: true })` and `stageSubscriptionLifecycleEmail(prisma, ...)` (a non-required stager), each inside `.catch()` (`:529-555`), then `flushNotificationsAfter` (`:556-562`) |
| D2. Allocation, all three modes, through `handleAllocate` (`lib/scheduling/allocate-route.ts:105-230`; route `app/api/bookings/subscriptions/[subscriptionId]/allocate/route.ts`) | The request inbox's Approve (requested times), the scheduler's manual and auto placement; actor the expert, a host-org operator (`hostActor`), or staff | `PENDING` → `APPROVED` on a first approval; `APPROVED` → `APPROVED` self-edge on every later allocation (`approveByMoney`, `event-data.ts:110-117`) | `bookingTransaction` (**Read Committed**, one replay on deadlock, `lib/db/booking-transaction.ts:16-29`), `timeout` `ALLOCATION_TX_TIMEOUT_MS` 30 s, `maxWait` 8 s (`lib/prisma.ts:98-105`): `use-requested.ts:301-506`, `manual.ts:508-687`, `auto.ts:525-738` | **None.** Booked bell to expert and learner staged in the transaction (`stageAllocationNotices`, `notify.ts:29-339`), booked email only on a first placement; attempted after commit by `allocate()` (`allocate.ts:53-71`) |
| D3. Reschedule accept and auto-confirm (`lib/booking/reschedule-respond.ts:137`, `lib/booking/reschedule-auto-confirm.ts:90,193`) | A party accepts a proposal; the auto-confirm sweep | Through `allocate()` with the default from-set, so `PENDING` → `APPROVED` after a whole-plan release (`app/api/appointments/[appointmentId]/reschedule/route.ts:889-896` moves an approved plan back to `PENDING`), or, for a never-approved plan with a partial proposal, its first approval | Same as D2, with the appointment lock handed over (`heldAppointmentLock`) | None (same as D2) |
| D4. Reschedule restore (`lib/booking/reschedule-restore.ts:195-223`) | A whole-plan proposal lapses or is withdrawn | `PENDING` → the origin status (only when the release record says the plan was approved) | The caller's | None; a re-activation, never a start. Stays so |

Not doors (checked): the organisation sponsor's allocate route allocates only an `APPROVED` plan (`approvableFrom: [APPROVED]`, `app/api/organizations/[orgId]/appointments/[appointmentId]/allocate/route.ts:146-180`), so it is always a self-edge; checkout and the legacy webhook create plans `PENDING` (`lib/payments/checkout/handlers/subscription.ts:126-130`, `lib/payments/webhooks/legacy-appointment-creation.ts:270-274`); the capture moves no plan status (above); `bookingMode` (instant booking) applies to consultations only (`lib/booking/booking-mode.ts:11-21`, `app/api/scheduling/request-for-approval/route.ts:402`); trial conversion keeps the plan `PENDING`; incident rebook reopens consultations and trials only (`lib/booking/incident-rebook.ts:298-321`). No auto-approval exists for plans.

D2 and D3 share one code path (`allocate()` → a mode → `updateEventStatus` → `stageAllocationNotices`), so "the allocator door" below covers both.

## Who receives it today (keep all of it)

- The learner (`Mentorship.requestedBy.user`): the only email recipient, required. `buildSubscriptionLifecycleEmail` passes `serviceSpec(args.userIds)` (`lib/email/senders/booking.ts:1257-1288`, `:99-105`), so `requiredFor` is the learner, the email has no unsubscribe link and `traceRenderFailure` is on; `SUBSCRIPTION_STARTED` is service mail (`lib/notifications/required-notices.ts:126`). The bell goes to the learner only and follows their switches (no `required` option at `route.ts:535-546`).
- Organisation-funded learner: the same; the attending member is `requestedBy`, and only they are told (the email README's service-mail rule, `docs/email/README.md:288`).
- Organisation owner or maintainer: not recipients. Keep.
- The expert: not a recipient of this notice (they made the approval). Keep.
- Collaborators or co-presenters: none can exist; collaborators attach to webinar and class plans only (`lib/collaborators/recipients.ts:1-25`, `assertCollaboratorsFree` is a no-op for plans), and `MentorshipPlan` has no collaborator relation.

## Target flow

### One helper, one gate

New file `lib/booking/subscription-started.ts`, exporting two functions and nothing else:

- `prepareSubscriptionStarted(args)`: renders the email before a transaction, `prepareBuiltSpec` through a new `prepareSubscriptionLifecycleEmail = defineLifecyclePreparer(buildSubscriptionLifecycleEmail)` in `senders/booking.ts`. Used by D1 only.
- `stageSubscriptionStartedTx(tx, args, pre?)`: on `tx` only, (1) reads the gate, (2) if this is the plan's first approval, stages the bell with `notifySubscriptionStarted(learnerUserId, payload, "sub:<id>:started", { tx })` and the email with `stageSubscriptionLifecycleEmailOrAbort(tx, { kind: "SUBSCRIPTION_STARTED", ... }, pre)`, and returns a `StagedNotificationBundle` (`{ bells, emails: [{ rows, emailType: "SUBSCRIPTION_STARTED" }] }`); otherwise returns `{}`.

`args`: `mentorshipId`, `learnerUserId`, `learnerName`, `planTitle`, `consultantName`, `organizationId`. The dashboard link is `buyerBookingsHref(organizationId)` (`lib/novu/resolve-href.ts`), the allocator's link for the learner; D1 today uses `goHref("client", "appointments")`, which is the same page for a personal booking and the wrong one for an organisation booking.

The gate (the "first approval" test), one statement on `tx`, run after the status write:

```ts
const rows = await tx.bookingStatusHistory.findMany({
  where: { entity: "MENTORSHIP", entityId: mentorshipId, OR: [{ toStatus: "APPROVED" }, { fromStatus: "APPROVED" }] },
  select: { fromStatus: true },
  take: 2,
});
const firstApproval = rows.length === 1 && rows[0].fromStatus !== "APPROVED";
```

Why this and not "the compare-and-set moved the row from `PENDING`": a plan returns to `PENDING` on a whole-plan reschedule release and is approved again (D3), and the allocator's write also matches `APPROVED` itself, so "moved from `PENDING`" would re-send the started email on every whole-plan reschedule. Every transition appends exactly one history row in the same transaction (`appendHistory`, `transitions.ts:291-313`), including the self-edge. A plan approved before has either an earlier row into `APPROVED` or a row out of it (a release `APPROVED → PENDING`, a self-edge `APPROVED → APPROVED`), so it fails the test; a plan approved before history existed fails it on its first self-edge or release. History is kept for years (`scripts/cleanup/prune-audit-logs.ts:339-356`); `EmailOutbox` is not usable as the gate because sent rows are deleted after 30 days (`scripts/cleanup/prune-system-job-executions.ts:11,236-249`) and plans run for months. The table has `@@index([entityId, createdAt])`. The repo already gates on these rows (`scripts/appointments/expire-stale-requests.ts:1478-1487`).

### Door 1: the detail approve (D1)

1. Before the transaction, only when `status === APPROVED`: `preparedStarted = await prepareSubscriptionStarted(argsFrom(existingSubscription))` from the read at `route.ts:218-232` (it already has the plan title, the expert's name and the learner's id and name). Wrap it as `prepareApprovedRequestNotice` does (`lib/payments/checkout/booked-notice.ts:225-260`): a failed prepare reports one warning and returns `null`, and the transaction then renders inside. This mirrors the consultation route's approved-request notice (`app/api/bookings/consultations/[consultationId]/route.ts:333,478-486`).
2. Inside the transaction, in the `APPROVED` branch after the occurrence flip (`:454-464`), and only there: `startedNotice = await stageSubscriptionStartedTx(tx, argsFrom(subscription), preparedStarted)`; return it with the result. The duplicate branch (`:355-362`) stages nothing.
3. After the commit: `flushNotificationsAfter(result.startedNotice, "subscriptions.started")` beside the decline flush (`:492-497`). Delete the block at `:524-564` and the `stageSubscriptionLifecycleEmail`, `notifySubscriptionStarted` and `goHref` imports if nothing else in the file uses them.
4. Rendering before the transaction matters here more than anywhere: the transaction is Serializable and `withSerializableRetry` reruns the whole callback on a serialization failure, so an in-transaction render would run again on every retry. `stageBuiltSpecOrAbort` uses the prepared copy when the in-transaction arguments are identical (`lib/email/senders/shared.ts:129-140,178-190`) and renders inside otherwise (a plan renamed in the gap).
5. A required render failure throws `RequiredEmailRenderError` out of the transaction; the outer catch answers 500 after one `Sentry.captureException` (`:657-668`). The approval does not commit. That is the rule #3610 set for request doors ("a request answers 500", `docs/email/README.md:278`).

### Door 2: the allocator (D2 and D3)

1. In `stageAllocationNotices`' subscription branch (`lib/booking/allocation/notify.ts:116-160`), widen the existing read by `requestedBy.user.name` (already selected) and nothing else; after `context` is built, call `stageSubscriptionStartedTx(tx, {...}, null)` and merge its bells and emails into the returned bundle (`:330-338`). The function already runs inside every mode's write transaction, after `updateEventStatus` wrote the status and its history row (`use-requested.ts:425,490`, `manual.ts:641,673`, `auto.ts:672,698`), and returns `{}` before any read for an awaiting-payment outcome (`:49`), which a plan never reaches.
2. No mode file changes. `allocate()` already attempts every staged bell and every staged email after the commit (`allocate.ts:55-71`); update only the comment at `allocate.ts:64` ("only a first placement stages an email" is no longer true: "a first placement or a plan's first approval stages an email").
3. The email renders inside the transaction, with no prepared copy: only the landed write says whether this is the first approval, and it happens once per plan. This is the owner's earlier choice for the cycle email ("Render inside"); open question 3 offers a prepared copy instead.
4. A required render failure throws out of the mode's transaction; `bookingTransaction` does not replay it (it replays only deadlocks), and `allocate()`'s catch reports it once and answers its indeterminate 500 copy (`allocate.ts:88-140`, `allocationFailureCopy` `:178-203`). Nothing is written; the expert's retry renders again.
5. A same-key replay (`guardAllocationInTx`, `lib/booking/allocation/guards.ts:36-60`, and `findIdempotentAllocation` before the transaction) returns before any write, so it stages nothing.

Update `notify.ts`'s two-line header to say it also stages the plan's started notice on its first approval.

### Senders

`lib/email/senders/booking.ts`: add `prepareSubscriptionLifecycleEmail` (`defineLifecyclePreparer`). After W1-6a-2, `stageSubscriptionLifecycleEmail` (`:1290-1293`) has no caller once D1 moves; delete it (root `AGENTS.md` §1.2). Keep `buildSubscriptionLifecycleEmail` and `stageSubscriptionLifecycleEmailOrAbort`.

## Lock order, before and after

| Door | Before | After |
| --- | --- | --- |
| D1 | Redis approval lock (`subscription-approval:<id>`) → Serializable tx: plan read → `assertUnpaidApprovalVerified` read → `assertNotBeingMoved` read → `Mentorship` row (CAS) → `BookingStatusHistory` insert → re-read → checkout-hold read → settled count → held-time recheck (reads) → `AppointmentOccurrence` rows (`updateMany`) → commit; bell and email rows written later, outside any transaction | The same, then: history read → `User` read (bell policy) → `NotificationOutbox` upsert on its own new key → `User`/preference read → `EmailSuppression` read → `EmailOutbox` insert → commit |
| D2/D3 | Redis: checkout (webinar/class only) → appointment → auto-allocate (consultant) → consultee → slot batch (`allocate.ts:205-213`, `use-requested.ts:128,286,299`) → Read Committed tx: host-time try-locks (`lockAllocationTimesInTx`, first statement) → `initial-allocation:subscription:<id>` advisory (`guards.ts:48`) → (plan row lock: webinar/class only) → re-reads → session rows written or flipped → `Mentorship` row (CAS) → history insert → idempotency stamp on `Appointment` → `inTx` (audit, freed-window notices) → booked-notice reads → `NotificationOutbox` upserts → (first placement) `EmailOutbox` insert → commit | The same, then, inside `stageAllocationNotices`: history read → (first approval only) `User` read → `NotificationOutbox` upsert on `sub:<id>:started` → `User`/preference read → `EmailSuppression` read → `EmailOutbox` insert → commit |

Why nothing inverts:

- Every new statement is appended after every lock either door already takes. The new reads (`BookingStatusHistory`, `User`, `EmailSuppression`) take no row locks under Read Committed, and under Serializable only SIRead predicate locks, which never block.
- The only new lock is the unique-index entry of the new `NotificationOutbox` row (`transactionId` derived from `sub:<id>:started`, `lib/novu/outbox.ts:209-223,303-316`) and the new `EmailOutbox` row's own tuple. Two transactions can contend on that key only if both start the same plan, and both already hold or wait for that plan's `Mentorship` row lock (taken by the status write, held to commit) before they reach it. So the key's waiter is always already behind the row's holder; no cycle.
- No door gains a Redis lock, an advisory lock or a row lock on a table it did not lock before. The cycle-settle PR's new pairing (plan verdicts under the appointment lock against earnings rows) is untouched: neither door here locks `ExpertEarnings`, `OrganizationEarnings` or the plan-tranche advisory.
- No vendor call is held under any lock (next section).

## Once-only

- D2/D3: all allocations of one plan serialise on `initial-allocation:subscription:<id>` (`guards.ts:48`) inside Postgres, plus the appointment lock in Redis. The gate reads history after this run's own history row and after every earlier allocation committed, so exactly one allocation can see "one row into `APPROVED`, none out of it".
- D1 against D2: D1 does not take the advisory lock, but both write the same `Mentorship` row. If D2 commits first, D1's Serializable CAS from `PENDING` either fails serialization (40001, `withSerializableRetry` reruns it and the rerun finds `APPROVED` and returns "Already approved") or matches nothing (`IllegalTransitionError`, 409). If D1 commits first, D2's update waits on the row lock, then re-evaluates under Read Committed and lands the self-edge; its gate then sees D1's committed row plus its own, so it stages nothing. Either order gives one email.
- D1 retried: the duplicate branch returns before any write.
- The bell also has a database key now (`sub:<id>:started`; today it is derived from the payload, so a renamed plan or a changed name would give a second key). The email has none (`EmailOutbox` has only `@@index([entityRef])`); it rests on the gate, as every #3610 email rests on its compare-and-set.
- Crash windows: before the commit, nothing is written and the request or the expert's retry starts again; after the commit, the rows are `PENDING` with `nextRetryAt` 60 s ahead and the relay (`drain-email-outbox`, the Novu relay) delivers what the inline attempt did not.

## Money and vendors

- D1 moves no money: the plan was paid at checkout; the route only refuses an unpaid plan (`:439-450`). No vendor call inside its transaction. Stream (`createDirectMessageChannel`, `:566-609`) runs after the commit, and open PR #3604 replaces it with `scheduleChatPass` after the commit; leave it.
- D2/D3: for an organisation-funded plan, `createAppointments` debits the programme cap and, on overage, carves payment legs and credits the wallet in the same transaction (`recordSubscriptionAllocationCap`, `lib/booking/allocation/commit/create-appointments.ts:277-304`; `lib/booking/allocation/commit/subscription-cap.ts:240-330`; `recordOverageAtCheckout`, `lib/payments/billing/overage-settlement.ts:105`). It is Postgres-only, no Razorpay call, and it exists only because of this allocation: rolling the allocation back for a required email rolls back its own debit with it, and no external money act is undone. The overage notice is sent after the commit (`allocate.ts:72-86`). The use-requested mode (the inbox's Approve) creates no session rows and makes no cap debit. So "email failure must never undo money" holds in its intended sense; open question 4 asks the owner to confirm.
- Inside the new statements: Postgres only. `notifySubscriptionStarted` with `{ tx }` stages and returns before `attemptTrigger` (`lib/novu/service.ts:123-152`); the email stager reads and inserts. Novu and Resend are called after the commit by `flushNotificationsAfter` and `allocate()`.

## Statement count and the transaction limit

Each statement is about 63 ms from the functions to the database. Counts are from reading the code; the builder measures each door on `origin/dev` first with `largestTransactionOf` (`__tests__/db/booking/harness-statements.ts:51`) and writes the measured numbers in the PR.

| Door | Today (estimate) | Added | After |
| --- | --- | --- | --- |
| D1 approve | about 25 to 30 (unjoined includes read twice, guards, CAS with pre-read and history, occurrence flip) | gate 1, bell policy read and upsert 2, suppression read and insert 2 (prepared copy; plus about 2 recipient reads only when it renders inside) = about 5 | about 30 to 35, about 2 s, inside the 30 s timeout |
| D2 first approval (requested times) | measure; the mode's write plus booked bells | gate 1, bell 2, recipient read with preferences about 2, suppression 1, insert 1 = about 7 | measured + about 7, about 0.45 s more, inside 30 s |
| D2 every later allocation of a plan | measure | gate 1 | + 1 (about 63 ms) |
| D3 reschedule accept | as D2 | gate 1 | + 1 |

Plus one React Email render of one message inside D2's transaction on a plan's first approval only. No door nears its limit. The one-statement cost on every later allocation can be removed by having `transitionSubscriptionRequest` return its pre-read status and skipping the gate when it was `APPROVED` (open question 5).

## Repository rules that bind this PR

- Inside `$transaction`, every helper receives and queries `tx`: the gate, the bell (`{ tx }`), the email stager (`stageBuiltSpecOrAbort` loads recipients on `tx`). No global `prisma` read inside either transaction (pool size 1 on Netlify). D1's prepare runs before the transaction, on the global client, by design.
- Status transitions stay conditional `updateMany` with the prior status in `WHERE`; this PR adds no status write and changes no from-set.
- Every send through the staged path: stage in the transaction, attempt through `flushNotificationsAfter` / `allocate()`'s existing post-commit attempt. No inline Resend or Novu call.
- Sentry once: a required render failure is one report per request (the route's outer catch, `allocate()`'s catch); a failed prepare in D1 is one warning; no per-recipient capture (required specs trace their render failure as a row).
- No feature flag, env knob, back-compat export or fallback. Delete `stageSubscriptionLifecycleEmail` and D1's post-commit block outright.
- Row ids by `newId()`: none minted directly; the outbox stagers already do.
- Comments state the current rule in one or two lines: no ticket numbers, no "owner decision", no history. Do not add to the `#1319`/`#1775` comments in the route; leave them.
- Read `lib/booking/AGENTS.md` item 2 before touching any allocator file; this PR adds no host-time write.

## Numbered work

1. Tests first (next section), shown failing on the base.
2. `lib/email/senders/booking.ts`: add `prepareSubscriptionLifecycleEmail`; delete `stageSubscriptionLifecycleEmail`.
3. `lib/booking/subscription-started.ts` (new): `prepareSubscriptionStarted`, `stageSubscriptionStartedTx` with the gate. Export the gate only if a unit test needs it as a pure function of the rows.
4. `app/api/bookings/subscriptions/[subscriptionId]/route.ts`: Door 1 steps 1-3.
5. `lib/booking/allocation/notify.ts`: Door 2 step 1; header line. `lib/booking/allocation/allocate.ts`: the one comment at `:64`.
6. Update tests that assert the old shape: `__tests__/booking-algorithm/allocation-notice-next-session.test.ts` (its mock `tx` needs `bookingStatusHistory.findMany`; add a case), `__tests__/notifications/trigger-options-forwarding.test.ts`, `__tests__/email/service-mail.test.ts`, `__tests__/notifications/exhaustive-parity.test.ts` where they name `stageSubscriptionLifecycleEmail` or the route's call shape; `__tests__/booking-algorithm/allocate-takes-slot-atoms.test.ts` mocks `stageAllocationNotices` and needs no change.
7. Docs and skills (below).

If, on the base you branch from, `stageSubscriptionLifecycleEmailOrAbort` or the exported required-render guard is missing (W1-6a-2 not merged), STOP and report under "Needs decision"; do not add them here.

## Tests to write first

Database tier, one new file `__tests__/db/booking/plan-started-notice-commit.db.test.ts`, reusing `harness.ts` (`seedPaidSubscription`), `harness-email-commit.ts` (`expectEmailCommitsWithChange`, `EMAIL_FAULTS`, `emailRows`, `bellRows`, `requiredFor`, `seedFundingOrg`), `harness-edges.ts` (`stageFaultMock`, `markupEmailMock`, `sessionUser`, `authHelpersMock`, `rateLimitMock`) and `harness-statements.ts`. Seed: a paid plan, `PENDING`, with tentative requested sessions in the future. Drive D1 through the route's `PATCH` and D2 through `PATCH .../allocate` with `useRequestedSlots: true` (or `allocate()` directly, as `allocator-races.db.test.ts` does).

1. **A crash after the commit loses nothing** (D1 and D2). Make the first post-commit step throw (D1: mock `flushBackupInterestNotices`, the first call after the commit at `route.ts:489`; D2: mock `attemptTrigger` and `flushNotificationsAfter` to throw). Then read: the plan is `APPROVED`; one `SUBSCRIPTION_STARTED` `EmailOutbox` row for the learner, `PENDING`, required (`requiredFor` the learner, no unsubscribe link); one `subscription-started` bell row. Fails today because D1 stages both after the commit, so the thrown step leaves none, and D2 stages none at all. Passes after.
2. **A failed email write rolls the approval back** (`EMAIL_FAULTS` `write`, D1 and D2). First attempt: the plan stays `PENDING`, its sessions stay tentative, no new history row, no bell row, no email row; D1 answers 500, D2 `success: false`. Retry: all of them, once. Fails today because the approval commits whatever happens to the email. Passes after.
3. **A required recipient's failed render rolls back** (`EMAIL_FAULTS` `render`, D1 and D2): as test 2, and the retry after the fault clears writes all once. Fails today because the non-required stager never throws (D1) and nothing renders (D2). Passes after.
4. **A retried or repeated approval stages no second email.** (a) D1 twice: the second answers "Already approved"; one email row, one bell row. (b) D2 replayed with the same `Idempotency-Key`: one row. (c) D2 again with a new key (a manual top-up on the approved plan): still one. (d) A whole-plan reschedule release, then the proposal accepted through `acceptProposal` (`lib/booking/reschedule-respond.ts:93`, D3): still one. (e) D1 and D2 started together, several rounds: exactly one email row and one bell row each round, and one of them answers 409 or replays. Fails today because (b)-(d) have zero rows, not one, and (a) has its row only after the commit. Passes after.
5. **A plan approved before history existed gets nothing.** Seed an `APPROVED` plan with no `BookingStatusHistory` rows and allocate a session: no `SUBSCRIPTION_STARTED` row. Passes today and after; it pins the gate's second clause.
6. **Organisation case.** The same plan funded by an organisation (`seedFundingOrg`, `Appointment.organizationId` set): the attending member is the only email and bell recipient, required for them; the organisation's owner and maintainer get nothing; the email's link is the organisation's appointments page. Fails today for the reasons in test 1.
7. **Collaborator case: none on this path**, stated in one line in the file: mentorship plans carry no collaborators.
8. **Statement pins.** `largestTransactionOf` around: D1's approve (exact measured count, expected baseline + about 5); D2's first approval through requested times (baseline + about 7); D2's later allocation of the same plan (baseline + 1). Measure the baselines on the base first and write them in the test as the before. Fails today because each transaction holds no gate or staging. Passes after.

Unit, in `__tests__/booking-algorithm/allocation-notice-next-session.test.ts`: the subscription branch stages the started bell and email only when the history rows say first approval, and stages nothing for `[]`, `[{fromStatus:"APPROVED"}]`, or two rows.

Run the booking database suites that drive the detail route or the allocator (`decision-notices.db.test.ts`, `allocator-races.db.test.ts`, `subscription-period-races.db.test.ts`, `approved-unallocated-never-started.db.test.ts`, `place-new-time.db.test.ts`) through `scripts/dev/db-tier-local.sh`.

## Docs and skills to update, to the state after this PR

- `docs/email/README.md`: line 147's row (`SUBSCRIPTION_STARTED` is staged in the transaction of the plan's first approval, by the allocator or the detail approve); the required-email paragraph at 278-279 (add the started email, the history gate, and `prepareSubscriptionLifecycleEmail` / `stageSubscriptionLifecycleEmailOrAbort`; remove it from any "still staged after their commits" wording W1-6a-2 leaves).
- `docs/notifications/02-workflows-and-api.md`: line 204's row (trigger: the plan's first approval; staged with its commit; keyed `sub:<id>:started`) and line 457's row if its recipient wording changes (it should not).
- `docs/booking/06-booking-lifecycle.md:1209`: the trigger is the plan's first approval, by the allocator (`lib/booking/allocation/notify.ts`) or the detail approve route, staged in its transaction.
- `.claude/skills/notifications/SKILL.md:39`: add the started email to the required-with-its-commit list.
- `lib/novu/templates/b2c.ts:429` description ("once the subscription is approved and paid") stays true; leave it.
- No lock change, so `.claude/skills/booking/references/concurrency.md` is unchanged.

## Out of scope (list in the PR body, do not touch)

- Whether the detail `PATCH` should keep accepting `APPROVED` at all (open question 2).
- Who receives the started notice, its wording, an expert-side "plan started" notice.
- A started notice for D4 (a restore is not a start).
- Joining the unjoined reads in the detail route (they carry `join-loading: allow` comments; a separate, named decision).
- The Stream DM creation after D1's commit (open PR #3604).
- The allocator's booked email and bell; whether the booked email should be skipped when the started email goes in the same commit (open question 6).

## Would-be conflicts with open pull requests (checked read-only on 2026-12-18)

- **#3595** (other author's lifecycle budgets and idempotency lease): edits `lib/booking/allocation/allocate.ts` (+77 −45), the three mode files, `lib/db/booking-transaction.ts`, `lib/scheduling/allocate-route.ts`. This PR touches only one comment in `allocate.ts` and none of the others. Rebase on whichever lands first; if #3595 changes `bookingTransaction` to replay more than deadlocks, check that a `RequiredEmailRenderError` is still not replayed.
- **#3604** (chat channel): rewrites the Stream block right after D1's send block (`route.ts:563-609`); textual conflict in adjacent hunks only.
- **#3600** (other author's booking email links): edits `lib/email/senders/booking.ts`, `lib/novu/service.ts`, `docs/notifications/02-workflows-and-api.md`, `.claude/skills/notifications/SKILL.md`, and changes booking-email links for organisation-paid learners. If it changes `buyerBookingsHref` or the started email's link, take its version.
- **#3613** (relay quota): edits `docs/email/README.md` and the notifications skill; prose conflicts only.
- **#3592**: edits `docs/booking/06-booking-lifecycle.md`; prose conflict only.
- W1-6a-2 (not yet open as a PR when this was written): must merge first; it edits `senders/booking.ts`, `senders/shared.ts` and the same docs lines.

## Open questions for the owner

1. **Send the started email from the allocator, the door every approval actually uses.** Recommended: yes, as specified. Reasoning: the detail `PATCH` approve has no client caller, so moving only its send protects nothing in practice; the inbox's Approve (requested times) today sends the learner no email at all, though `SUBSCRIPTION_STARTED` is listed as required service mail for them. The gate makes it once per plan, including across whole-plan reschedules. Cost: one new email per approved plan, and one statement on every later allocation. Size M. Priority P0 (it decides the PR's scope).
2. **Keep or remove the detail route's `APPROVED` path.** Recommended: keep it in this PR (moved into its transaction), and remove it in a separate small PR once the owner confirms no API client uses it. Reasoning: it is a second approval door with a different lock (approval lock, Serializable, no host-time locks) and the allocator is the documented approval; deleting a reachable API behaviour is its own decision. Size S. Priority P3.
3. **Render the allocator's started email inside the transaction, or prepare it before.** Recommended: inside, on the first approval only. Reasoning: only the landed write says it is the first approval; it happens once per plan; the allocator already renders its first-placement booked email inside (`notify.ts:378-391`). A prepared copy needs a pre-read of status and history before every plan allocation and still falls back to rendering inside. Size S (inside) against M (prepared). Priority P2.
4. **A broken started-email template blocks a plan's first allocation, including an organisation-funded one whose allocation records an overage.** Recommended: accept. Reasoning: the overage carve and cap debit are Postgres writes that exist only because of that allocation, so rolling them back with it undoes no external money act; the rule "email failure must never undo money" was about money a vendor already moved (refunds). The failure is one Sentry report per attempt and the expert sees a retryable error. The alternative (a non-required stager on the allocator) would let the plan start with no email, which is the defect this PR removes. Size S. Priority P2.
5. **Skip the gate's read on re-allocations.** Recommended: not in this PR. Reasoning: having `transitionSubscriptionRequest` return its pre-read status saves one statement (about 63 ms) on every later allocation of a plan, but changes a shared transition helper's signature used by about 20 callers; measure first. Size S. Priority P3.
6. **Two emails on a manual or auto first approval.** When the expert places the plan's first sessions (no requested times), the learner now gets the booked email (first placement) and the started email in the same commit. Recommended: keep both. Reasoning: they say different things (the plan is active; this is your first session, with its time and calendar file), both are service mail, and suppressing one by the other's presence adds a branch to a notice that has none. Size S. Priority P3.
7. **The started bell gets a fixed key `sub:<id>:started`.** Recommended: yes, as specified. Reasoning: matches the cycle bell's `sub:<id>:cycle:<n>`; today's payload-derived key would give a second bell if the plan title or a name changed between two stages. Size S. Priority P3.

## Size and risk

Size: M (S if open question 1 is answered no). About 12 files: 4 production (`subscription-started.ts` new, the detail route, `allocation/notify.ts`, `senders/booking.ts`) plus one comment in `allocation/allocate.ts`; 1 new and about 4 edited test files; 4 docs and skills. Roughly 250 to 400 changed lines, most in tests.

Risk: low to medium. The status writes, their from-sets and every lock are unchanged; the new statements are appended at the end of each transaction and lock only new outbox rows. The real risks: (a) the product change of a new email on every approved plan (open question 1); (b) a broken template now blocks plan approvals until fixed (by design, visible in Sentry); (c) the history gate misjudges a plan whose history is incomplete in some way not covered by test 5 (for example a migration that bulk-set `APPROVED` without history): the effect is one extra or one missing started email, never a wrong status. Watch the allocator's error rate and the `SUBSCRIPTION_STARTED` outbox count against approved plans in the first days.

## Delivery

- Title: `fix(booking): a plan's started email and bell commit with its first approval`. Body: the "Read this first" finding, the door table, before and after flow, the lock-order table, the measured statement counts, the scope table (learner and organisation-funded learner: the only recipient, required; organisation owner or maintainer, expert: not recipients; collaborator: none on this path), checks with numbers, would-be conflicts with #3595, #3600, #3604, "Needs decision", "Not verified", `Part of #2767`, `Part of #3586`.
- Report once to `/tmp/claude-0/s/560398072242/scratchpad/reports/W1-6a3.md`: PR number, head SHA, changed-file count, measured statement counts per door, check numbers, conflicts, "Needs decision", "Not verified"; mark what you ran and what you inferred.
