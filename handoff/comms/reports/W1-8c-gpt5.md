# W1-8c, outside review round 5 (#3626 at baf12a78f)

- **#3626 new head:** `76b6b81f854992d9ca7db8b54170e90bc49fe2bd`, pushed (ran). dev c2d8ca36f, unchanged. 76 files.
- **PR body:** "Review rounds" has two round-5 rows; the door table has the two new doors.
- **#3632:** see the end of this file.

## Finding 1 (P1): two money doors asked for no typed word

**Class:** legit (read). `app/api/admin/refunds/route.ts` (`refundDoor`, its shape and `price`) and `app/api/admin/payouts/process/route.ts` had no `confirm` field and no check.

**Fix:** `ec10d7f50`.
- **Legacy refund POST:** the shape gains `typedConfirmShape`.
  - A single payment needs REFUND when priced at ₹10,000 or more; a matching replay is priced at ₹0 and needs none.
  - A whole class or webinar always needs REFUND, checked before it is priced.
  - Refusal: 400 `CONFIRM_WORD_REQUIRED`.
- **Payout run:** `requiredConfirmShape(PAY)`, always; refusal 400 `INVALID_BODY`.
- The new word `pay: "PAY"` is in `TYPED_CONFIRM_WORDS` (`lib/ui/typed-confirm.ts`).

**Tests** (each failed on baf12a78f, then passed; ran):
- `__tests__/backoffice/refund-issue-door.test.ts` › "the legacy refund door asks for the typed REFUND": a single payment of ₹10,000 refused before any money moves; a whole event (`classId`, `webinarId`) refused whatever the amount.
- `__tests__/payments/admin-payout-process-actor.test.ts` › "refuses a run without the typed PAY before any money moves or audit row".
- Bodies updated to send the word their caller sends:
  - unit: `admin-refund-error-mapping` (three event refunds) and two legacy bodies in `refund-issue-door`
  - database tier: `admin-event-refund-priced-amount`, `ops-refund-door`, `class-seat-no-list-doors`, `harness-release-doors`

### Caller lists (ran: grep)

**Legacy `POST /api/admin/refunds`:**
- **Screens:** none. `RefundsList.tsx` uses the same path for GET (list and CSV) only.
- **Hooks, scripts, jobs, netlify, .github:** none.
- **Mentions without a call:** `lib/api/idempotency.ts` names it in a comment; `lib/maintenance-edge.ts` lists it on the edge maintenance gate.
- **Tests that call the POST:** `refund-issue-door`, `refund-key-reuse`, `admin-refund-error-mapping`, `route-surface-gates`, and the four database tests above. The GET is used by `csv-export-audit`, `money-lists-*`, `removed-list-params` and `admin-refunds-stats`.
- **Docs and runbooks:**
  - `docs/finance/70-operations/02-admin-money-doors.md` (door index)
  - `docs/finance/30-refunds-disputes/01-refunds.md`
  - `docs/finance/10-money-in/02-capture-confirmation-and-webhooks.md`
  - `docs/decisions/2026-12-12-held-event-refund-pays-at-most-approved.md`, which says "an operator can refund a whole class or webinar from the legacy refund door"
  - `docs/decisions/2026-11-15-conduct-removal.md`, `docs/decisions/2026-12-15-one-admin-decides.md`
  - `docs/support/12-runbooks.md`, which names "the admin whole-event refund"
  - `docs/api/wire-change-ledger.md`, `docs/enterprise/70-design-decisions/33-...`
  - `.claude/skills/finance/SKILL.md`
- **Why kept, not deleted:** no app caller, but a decision record and a support runbook tell an operator to use it for a whole-event refund, which no screen offers.

**`POST /api/admin/payouts/process`:**
- **Screens, hooks, scripts, jobs, netlify, .github:** none. The weekly `process-payouts` registry job calls `processApprovedPayouts` directly, not this route.
- **Tests:** `admin-payout-process-actor`. `enterprise/process-payouts-false-failed` matched only the job name.
- **Docs:**
  - `docs/finance/40-payouts/03-consultant-payouts.md` (operator door table: "Runs disbursement for APPROVED payouts")
  - `docs/finance/70-operations/02-admin-money-doors.md` ("Disburse approved payouts now")
  - `docs/finance/70-operations/07-go-live-checklist.md`
  - `docs/decisions/2026-04-08-drop-admin-level.md`, `docs/booking/16-recurring-events-journey.md` (job name)
  - `.claude/skills/finance/SKILL.md`
- **Why kept:** two money docs list it as the operator's way to disburse now, outside the weekly run.

### Why PAY and not APPROVE

The run does not approve anything: each payout it sends was already approved. Typing APPROVE would confirm the wrong act, and the operator could have just typed APPROVE on a payout dialog. PAY names what happens, money leaving for the experts' banks. The word is always required, because one run pays every approved payout, however many and however large.

An operator learns the word from:
- the "Typed words" table in `docs/finance/70-operations/02-admin-money-doors.md` (row "Run payout disbursement now")
- that doc's door index, "requires `confirm: \"PAY\"`"
- the consultant payouts doc's door table, "typed `confirm: \"PAY\"`"
- the refusal itself: 400 with "Type PAY to confirm."

This is for the owner to decide: keep PAY, or reuse APPROVE.

### Other money or cancel-at-scale doors with no word (sweep; ran)

The sweep listed every `withOpsAction` door under `app/api`, `lib/support` and `lib/backoffice` without `typed-confirm-door` or `FEE_SCHEDULE_APPROVE_SHAPE`. I did not change any of these.

**With a screen:**

| Door | What it does | Screen |
| --- | --- | --- |
| `class-series/[classId]/skip-make-up` (`classSeries.money`) | Refund instead of a make-up | `ClassSeriesDoors.tsx`, `ClassSessionControls.tsx` |
| `class-series/sweeps/settle-session` (`classSeries.money`) | Refunds every seat for a missed session | `settlement-doors.ts` |
| `class-series/sweeps/unallocated` (`classSeries.money`) | Settles unallocated sessions at scale | `settlement-doors.ts` |
| `class-series/[classId]/cancel-session` (`classSeries.support`) | Cancels one session for every attendee | `ClassSeriesDoors.tsx`, `ClassSessionControls.tsx` |
| `incidents/[incidentId]/settle` (`incidents.declare`) | Settles a declared platform incident across its bookings | `IncidentsTab.tsx` |
| `disputes/[disputeId]/deduction` (`disputes.manage`) | Records a deduction from expert earnings | `RefundsNeedsAction.tsx` |
| `admin/subscriptions` (`subscriptions.manage`) | Mentorship cancel; the no-booking path moves no money | `MentorshipsTab.tsx` |
| `earnings/top-up-hold`, `refunds/credits`, `refunds/credits/close` | Credit and hold doors, no cash | `RefundsNeedsAction.tsx`, `RefundDoorDialog.tsx` |
| `referrals/credits` (`referrals.manage`) | Grants referral credit | `CreditDialogs.tsx` |

**No screen:**
- `POST /api/admin/payouts` (mints a payout batch; sends nothing)
- `experts/[expertProfileId]/debt/repayments` and `debt/write-offs`
- `payments/[paymentId]/recover`
- `payout-controls/payouts/[payoutId]/bypass-daily-caps`
- `referrals/waivers` and `founding-waivers`
- the five already listed: wallet adjustment, refund-remaining, credit-limit raise, invoice void and payments, settle-to-org

## Finding 2 (P2): a REFUND typed for payment A submitted payment B

**Class:** legit, reproduced by test. `ConfirmDialog` kept `typed` while `RefundDoorDialog`'s payment id and amount changed. The dialogs also sent a constant word, not the typed value.

**Fix:** `56211ab3b`.
- `ConfirmDialog` gains `confirmFor` (the target and amount). Its typed word clears when `confirmFor` changes, using the set-state-during-render pattern (no ref writes), and whenever the dialog closes, controlled or not.
- `onConfirm` receives `typed`. `ReasonDialog`'s `onConfirm(reason, typed)` hands back the typed word.
- `RefundDoorDialog` passes `confirmFor={door|payment|atStake}` and sends the typed value.

**Tests** (ran):
- `__tests__/backoffice/refund-door-dialog-pending.test.tsx` › "forgets the typed REFUND when the payment or amount changes, and sends only a word typed for what is sent" (failed on baf12a78f).
- `__tests__/ui/typed-confirm-dialogs.test.tsx` (new): `ConfirmDialog` clears on a `confirmFor` change and on close and hands back the typed word; `ReasonDialog` clears on close and hands back the typed word. The `ConfirmDialog` close case failed before the any-close reset was added.

**Every dialog checked for the stale-word pattern** (read). Each now sends the typed value:

| Dialog | Component | Can its target change while open? | Pinned by |
| --- | --- | --- | --- |
| Refund issue / override | `RefundDoorDialog` (`ConfirmDialog`) | yes | its own test; fixed with `confirmFor` |
| Consultant payout approve | `PayoutDecisionDialog` (`ConfirmDialog`) | no, mounted per payout | the `ConfirmDialog` pin |
| Fee schedule approve | `FeeScheduleTab` (`ConfirmDialog`) | no, mounted per schedule | the `ConfirmDialog` pin |
| Maintenance offline, escalate, retry | `MaintenanceControls` (`ConfirmDialog`) | no | the `ConfirmDialog` pin; its own page test |
| Organisation co-approval | `OrgPayoutsTab` (`ReasonDialog`) | no, closes before another row | the `ReasonDialog` pin |
| Parked capture refund | `ParkedCaptureRefundButton` (`ReasonDialog`) | no, one per row | the `ReasonDialog` pin |
| Platform cancel and class-wide cancel | `DoorDialog` (`ReasonDialog`) | no | the `ReasonDialog` pin |
| Support refund review | `FinancialPanel` `ReviewDialog` (own field) | no, one preview while open | the existing case-refund-approval test; the typed state is cleared on close |

## Checks on 76b6b81f8 (ran, under the heavy lock)

- **Pre-push script:** `prisma generate` rc=0, cold `tsc` rc=0 (194 s), eslint rc=0 (68 source files), Prettier rc=0 (76 files), comment-archaeology guard rc=0, session-link check rc=0.
- **Whole jest suite:** 2,187 of 2,187 suites and 23,659 of 23,659 tests passed.
- **Database tier** for `__tests__/db/booking`: 190 of 190 suites and 1,327 of 1,327 tests passed; check-migrations ok (45 migrations).

## Docs, skills, comments (docs reminder)

- **Docs:**
  - `docs/finance/70-operations/02-admin-money-doors.md`:
    - "Typed words" rows for the legacy refund and the payout run
    - the no-screen paragraph now says those two require their words
    - the dialog rule for `confirmFor` and sending the typed word
    - door-index rows for both doors
    - closing item 14
  - `docs/finance/40-payouts/03-consultant-payouts.md`: the process row gains `confirm: "PAY"`.
- **Skills:** `.claude/skills/finance/SKILL.md`, the typed-word sentence.
- **Agents and nested AGENTS.md:** none needed. `grep -rn -E "payouts/process|admin/refunds\b" .claude/agents` found nothing; the AGENTS.md match was unrelated (root rule on `as` casts).
- **Code comments (current rule):**
  - process route docblock (typed PAY, always)
  - legacy `price` comment (REFUND rule)
  - `ConfirmDialog`: `confirmFor` prop doc, reset comments and the `typed` doc
  - `ReasonDialog` `onConfirm` doc

## Needs decision

1. PAY for the payout run (keep, or reuse APPROVE).
2. Whether the swept doors above get typed words: the class settle sweeps, skip-make-up, cancel-session, incident settle, deduction, plus the no-screen debt, recover and bypass doors. My recommendation, size M and priority P2: give typed words to the screen doors that refund every seat (settle-session, unallocated, incident settle), because they move money at scale.

## Not verified

- A live refund, a disbursement run or a maintenance change: none was run.
- The legacy door and the payout run called by hand on the preview, with and without the word.

## Addendum: at-scale doors (owner, 19 December)

Kept from the owner's answers: PAY stays the word for the payout run.

**Rule** (stated once, in `lib/backoffice/typed-confirm-door.ts` and in the "Typed words" section of `02-admin-money-doors.md`): a door that refunds or cancels for more than one person always asks for a word, with no amount line: REFUND where it refunds, CANCEL where it cancels. A single-target door keeps its reason, fresh sign-in and the ₹10,000 rule where it already has one.

**Doors** (read the code; built, fix `f09913351`). Each is refused with 400 `INVALID_BODY` through `requiredConfirmShape`, before any pricing or write.

| Door | Decision | Word | Screen |
| --- | --- | --- | --- |
| `class-series/sweeps/settle-session` | Refunds every seat that held the missed session | REFUND | "Refund missed session" (`settlement-doors.ts`, through `DoorDialog`) |
| `class-series/[classId]/cancel-session` | Cancels the session for every attendee. STAFF reach it (`classSeries.support`), so STAFF type CANCEL too. | CANCEL | "Cancel for host" (`ClassSeriesDoors.tsx`) |
| `incidents/[incidentId]/settle` | Voids every session overlapping the window and sends each affected booking's remedy, refunds included | REFUND | Incidents tab "Settle now" (`IncidentsTab.tsx`, through `ReasonDialog`) |
| `class-series/sweeps/unallocated` | Left unchanged: it expires one paid mentorship plan (`mentorshipId`) and refunds that one learner | none | — |

`ClassSessionControls.tsx` "Cancel this session" is the host's own route (`/api/appointments/.../occurrences`), not this door, so it is unchanged. No door here acts sometimes on one person and sometimes on many: each acts for one occurrence's seats, one incident's bookings, or one plan.

Each dialog shows the destructive banner and asks through the shared dialog, so the word clears on close and is sent as typed. A refusal is shown through `useOpsDoor`'s refusal toast.

**Tests (ran; each failed first):**
- `class-series-doors.test.ts`: cancel-session as STAFF and settle-session as ADMIN are each refused with 400 and nothing run, and succeed with the word.
- `incident-settle-maintenance.test.ts`: refused without REFUND. The maintenance cases now send the word.
- `class-series-page.test.tsx`: the missed-session refund and Cancel for host each show the banner, keep Confirm off until the word is typed, and send it. Both failed against the old components.
- `incidents-tab.test.tsx`: Settle now shows the banner, holds until REFUND is typed, and sends `confirm`. It failed against the old component.
- No other unit or database test posts to these routes; the database tests call the underlying functions directly.

**Checks on f09913351** (ran, under the heavy lock):
- Pre-push: generate 0, cold tsc 0 (198 s), eslint 0, Prettier 0, archaeology 0, session-links 0; whole jest 2187/2187 suites, 23664/23664 tests.
- Database tier `__tests__/db/booking`: 190/190 suites, 1327/1327 tests; check-migrations ok (45).

**Docs, skills, comments:**
- `02-admin-money-doors.md`: the rule, three "Typed words" rows, the unallocated note, closing item 15.
- `05-money-runbooks.md` §9: new step 3 "Settle now if needed", with the list renumbered.
- `docs/dashboard/information-architecture.md`: Incidents and class series.
- `docs/team/platform-testing-playbook.md`: an admin row and a staff row.
- `.claude/skills/finance/SKILL.md`, `.claude/skills/support/references/doors-and-money.md`.
- Route docblocks (settle-session, cancel-session, incident settle) and the `typed-confirm-door.ts` rule comment. The old ticket-citing docblocks on the two class routes were replaced.
- Agents and nested AGENTS.md: none needed (grep for `settle-session|cancel-session|incidents/`: no match).

**#3626** pushed at `f0991335122a7ec413341161a7c72a350236f7bb`. The PR body has the four new rows, the #2572 decision line and a round-5 addendum row.

**Not verified:** none of the three doors has been run on the preview.
