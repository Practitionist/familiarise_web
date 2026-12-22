# W1-8c, outside review round 6 (#3626 at f09913351)

- **Head:** HEAD_PLACEHOLDER (dev 16d74386d merged cleanly; ran).
- **Fix commit:** `b5bde2c1a`; dev merges `307ea2635` (44dcf9453) and the 21 December merge.
- **Restart:** a model limit stopped the 19 December final run (it was killed at its time limit, so its numbers do not count). The checks below were run once, on the final head.

## Finding 1 (P1): the wallet refund door accepted a reason alone

**Class:** legit (read). `refund-remaining/route.ts` passed an empty shape to `withOpsAction`; it freezes wallet spend and can refund several top-ups.

**Fix:** `requiredConfirmShape(REFUND)`, always. The body is parsed before `run`, so the freeze is never reached without the word. No screen calls the door (read: no component, hook or script), so there is no dialog to add.

**Test** (failed first, then passed; ran): `__tests__/enterprise/wallet-doors.test.ts` › "refuses a refund without the typed REFUND before freezing or refunding: it can refund several top-ups". The two existing refund-remaining cases now send the word.

**On dev 16d74386d** (read): dev did not touch this route; the check is in place.

## Finding 2 (P1): a support approval priced as a no-op while PENDING reached the retry claim with no word

**Class:** legit, reproduced on Postgres. The new database test answered 200 with no word on 307ea2635 (ran: `logs/W1-8c-g6-red.log`, 1 failed).

**Fix:** `assertRefundExecutable` in `lib/support/case-actions.ts` now requires REFUND when the recommendation's cash amount is ₹10,000 or more (400 `CONFIRM_WORD_REQUIRED`).
- It runs in the transaction that claims a new send (`reviewRefundTx`, before the `decidedAt IS NULL` CAS) and a retry (`claimRefundRetry`, before its `isApproved`/`voidedAt` CAS).
- The amount judged is the one that claim authorises; the credits rail carries ₹0 cash and asks nothing, matching the dialog and the precheck.
- The precheck (`assertReviewConfirmed`) is kept, so a request without the word is still refused before any audit row.
- No new lock, and the lock order is unchanged: it is a check inside the existing transaction.

**Tests** (ran):
- `__tests__/db/support/refund-claim.db.test.ts` › "a retry whose refund failed after the precheck priced it". The refund is PENDING at the precheck and is flipped to FAILED in the run's first call (`assertMoneyOpsBudget`); the retry is now refused with 400 and nothing is sent.
- `__tests__/support/case-money-hardening.test.ts`: the ₹10,000 split-remedy approval now sends the word its dialog sends.

**On dev 16d74386d** (read): dev did not touch `lib/support/case-actions.ts` or `refund-door.ts`.

## Finding 3 (P2): the refund dialog kept a word typed for one override percentage

**Class:** legit, reproduced in the dialog. The new test failed on 307ea2635 (ran).

**Fix:** `RefundDoorDialog` keys `confirmFor` on every submitted input and the displayed amount: door, payment id, full or the typed value (amount, percentage or sessions), the preset occurrence, the preset top-up reference, and `atStakePaise`.

**Test:** `__tests__/backoffice/refund-door-dialog-pending.test.tsx` › "forgets the typed REFUND when a ladder override's percentage changes, though the refundable ceiling stays the same".

**Class check** (ran: `grep -rn "confirmFor=" components app`): `RefundDoorDialog` is the only `confirmFor` caller. Every other word dialog has a fixed target while open and clears its word on close (round 5's `typed-confirm-dialogs.test.tsx`).

## Door table: every back-office door that can start a gateway refund, a payout or a cancellation

**How it was found** (ran): a grep over every `withOpsAction` door in `app/api/admin`, `app/api/staff`, `app/api/payments` and `lib/support` for imports of refund, payout, cancel, remedy and moderation modules. I re-ran it on dev 16d74386d: dev changed no back-office route. Its reworked participant routes (cancel, reschedule, retime-series, rebook, the organisation allocate, the plan feasibility read) are not ops doors. The two ops doors that delegate to the participant cancel route (platform cancel, class-wide cancel) check their word before they delegate.

"Threshold" means ₹10,000 on that door's own amount.

| Door | Starts | Rule |
| --- | --- | --- |
| `POST /api/admin/refunds/issue` | One refund | Threshold (REFUND), on the priced amount |
| `POST /api/admin/refunds` (legacy) | One refund, or a whole class or webinar | Threshold for one payment; always for an event |
| `POST /api/admin/refunds/parked-capture` | One capture refund | Threshold; always outside INR |
| `POST /api/admin/billing-accounts/[id]/refund-remaining` | Refunds of several top-ups | Always (round 6) |
| Support `REVIEW_REFUND` (`support/cases/[caseId]/actions`) | One refund, or its retry | Threshold on the cash amount, at the precheck and at the execution claim (round 6) |
| `POST /api/staff/appointments/[id]/cancel` | A booking's cancel and refunds | Always (CANCEL), STAFF too |
| `POST /api/admin/class-series/[classId]/cancel-series` | Every seat's cancel and refund | Always (CANCEL); step-up on #3632 |
| `POST /api/admin/class-series/[classId]/cancel-session` | One session cancelled for every attendee | Always (CANCEL), STAFF too |
| `POST /api/admin/class-series/sweeps/settle-session` | Every seat's refund for a missed session | Always (REFUND) |
| `POST /api/admin/incidents/[incidentId]/settle` | Every affected booking's void and remedy | Always (REFUND) |
| `POST /api/admin/maintenance/booking-remediation` | Confirmed cancellations of the listed bookings | Always: the signed preview's confirmation string is typed |
| `POST /api/admin/payouts/[id]` approve | One payout | Threshold (APPROVE) |
| `POST /api/admin/org-payouts/[id]/approve` | One organisation payout | Threshold (APPROVE) |
| `POST /api/admin/payouts/process` | Every approved payout | Always (PAY) |
| `POST /api/admin/class-series/[classId]/skip-make-up` | One learner's session refund | None: one person; reason and audit row |
| `POST /api/admin/class-series/sweeps/unallocated` | One plan's refund | None: one learner |
| `POST /api/admin/subscriptions` (mentorship cancel) | One plan's cancel; with a booking it uses the platform cancel | None directly (the platform cancel asks CANCEL) |
| `POST /api/admin/refunds/credits`, `.../credits/close` | Credit sessions back | None: no gateway money |
| `POST /api/admin/payouts/[id]` resolve, `org-payouts/[id]/resolve` | Settles a parked payout's record | None: no new send |
| `POST /api/admin/payouts` (mint), `payout-controls/*`, `earnings/*/hold`/`release`, `org-payouts/*/hold`/`release` | Creates, pauses or holds payouts | None: nothing is sent |
| Wallet adjustment, credit-limit raise, invoice void and payments, settle-to-org, expert debt repayments and write-offs, payment recover | Journal entries or a booking | None: no gateway refund, payout or cancel |
| `POST /api/admin/incidents` (declare) | Refunds later: the settle job voids and refunds the window | **None today: Needs decision 1** |
| `POST /api/admin/sessions/[occurrenceId]/outcome` (VOIDED on a class session) | Every seat's refund later, through the sweep | **None today: Needs decision 1** |
| Staff moderation action (ban), `admin/team/members/[userId]` (suspend) | Bulk cancel and refunds of the person's future bookings (`lib/moderation/side-effects.ts`) | **None today: Needs decision 1** |

The same table, in shorter form, is now in `docs/finance/70-operations/02-admin-money-doors.md` under "Which rule covers each refund, payout or cancel door".

## Checks on the final head (ran once, under the heavy lock)

CHECKS_PLACEHOLDER

## Docs, skills and comments

- **docs/finance/70-operations/02-admin-money-doors.md:**
  - the wallet refund row in "Typed words"
  - the no-screen paragraph (four doors move no gateway money; the wallet refund, legacy refund and payout run require their words)
  - the new coverage table
  - closing item 16
- **docs/finance/50-b2b/02-wallet-and-top-ups.md:** the admin door requires REFUND before the freeze.
- **docs/support/05-money-remedies.md:** the word is checked again at the execution claim.
- **Skills:** `.claude/skills/finance/SKILL.md` (wallet refund, coverage table) and `.claude/skills/support/references/doors-and-money.md` (keep both checks).
- **Agents and nested AGENTS.md:** none needed (ran: `grep -rln -E "refund-remaining|wallet refund|REVIEW_REFUND" .claude/agents` and the AGENTS.md grep: no match).
- **Code comments:** the refund-remaining route docblock, the `assertRefundExecutable` docblock, and the `confirmFor` comment in `RefundDoorDialog`.

## Needs decision

1. **Three doors start refunds or cancels at scale only indirectly, and ask for no word:**
   - declaring an incident (the settle job then voids and refunds within about an hour)
   - setting a class session's outcome to VOIDED (the sweep refunds every seat)
   - a moderation ban or operator suspension (bulk-cancels and refunds the person's future bookings)

   **Options:**
   - (a) Ask for REFUND on declare and on VOIDED, and CANCEL on ban. Recommended: it follows the owner's "more than one person" rule at the act an operator actually takes. Size M (three dialogs and three routes plus tests), priority P1, because a reviewer would find these next.
   - (b) Leave them, since the later run is a job, not an operator click.
   - (c) Require a word only on "Settle now" (today's state).

## Not verified

- No refund, wallet refund, disbursement or cancel has been run on the preview.
- The wallet refund route has not been called by hand with or without the word.
- The PENDING-to-FAILED race is shown on the local database tier only.
