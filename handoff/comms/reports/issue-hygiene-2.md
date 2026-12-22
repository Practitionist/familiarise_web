# Issue hygiene 2 report

Read on `origin/dev` at `e4dc5c351`. No code changed, no pull request, no tests run. Every verdict is from code; vendors (Stream, Novu) and both databases were not read.

## A. Re-check

| Issue | Verdict | Action |
|---|---|---|
| #2768 | Still open. A go-live data step (re-run SQL, check Stream member list, re-open seat removals). Reconciler limits still in `lib/stream/membership-reconciler.ts`. | Comment posted, not closed |
| #3024 | Partly fixed. Historical roster done (`lib/booking/session-hosts.ts`, `__tests__/booking/session-hosts.test.ts`). Remaining: per-occurrence host substitution, unverifiable-role presence and operator review for thin history, mid-room role change, no outcome-level retry-stability test. | Comment posted, not closed |
| #3113 | Fixed with covering tests (`booking-refund.ts` `completes`, `__tests__/db/booking/staged-credit-return.db.test.ts`, `__tests__/payments/refund-balance.test.ts`). The expired-credit owner question does not arise: operator returns restore a lapsed credit (`restorable = sellerCaused \|\| !lapsed`), pinned by the db test at "staff returning a credit that expired". DB tier not run by me. | Comment posted, closed as completed |
| #2878 | Behaviour looks fixed (`useNowTick` every 30 s; adapters pass `now`) but no fake-timer component test, which the issue's "done when" requires. Up to 30 s late, no focus re-check. | Comment posted, not closed |

## B. Trim (one comment each, body untouched, not closed)

- #3114: A moved to #3294 (residual callers: approval payment, digital product purchase, wallet top-up, overage order); B done in #3288; C done (renamed models, one `OutboxStatus`, `drain-*` jobs); D done (`docs/decisions/2026-12-08-no-message-broker.md`). Still open: `EmailOutbox` doc comment in `prisma/schema.prisma` (needs owner go-ahead), naming rule line in `AGENTS.md` (#2191), #2976 section 4 pointer, stale "(planned)" in `.claude/skills/schema/references/live-data-playbook.md`.
- #2781: item 1 (plan arms of APPROVED_PENDING_PAYMENT readers) still open and in no workstream; items 2 and 3 done in code (vendor sync is an owner step, not verified); item 4 renamed to `ClassBatch`, render not re-checked.
- #2971: entry 1 done (`gst-turnover.ts`, test); entry 2 done (`lib/payments/checkout/booked-notice.ts`, `__tests__/payments/checkout-booked-notice.test.ts`; the earlier "still open" comment is out of date). Still open: design points 1 to 3 (`isMockPayment` double meaning, one confirmation step, ledger-based turnover).
- #2943: the email does not exist on `dev` (no `stageSessionsScheduledEmail`, no `stagedEmails`); moved to #3126 (WS-08) and #2938; the post-commit attempt remains for after that.
- #2410: done or moved: P0 #2271, DDL, trackers, #2288 (to #3555), closed items. Still open here: Stream operator role downgrade (hand step, live Stream not queried), #2284 bucket check, promotion proofs (the over-25k second-admin case is obsolete after #3560).

## C. New issues

| Item | Result |
|---|---|
| 1 Seed group reviews | Filed #3584 (P3, S). Verified: `7b` creates a review per held group seat, `8b` pays one random user per appointment; #3559's rule tags a seat without its own payment `FREE`. |
| 2 Recording-ready to a seat in checkout | Filed #3585 (P2, S). Verified: `getEventAttendeeIds` uses `liveParticipant()` (includes HELD); playback requires CONFIRMED or ATTENDED. |
| 3 Post-commit sends beyond W1-6 list | Filed #3586 (P2, M). Sites found: document notices, recording removed, platform feedback, payout account changed, newsletter welcome, security event mail; borderline: moderation cancel, consultant no-show refund, program bells. Existing: #3006, #3043. |
| 4 WhatsApp reminders | Not filed: #2640 already covers it. Comment posted there with what exists (only a `wa.me` share link; E.164 `User.phone`; no verified flag, consent purpose, preference, outbox channel or vendor) and what is missing. Note the priority mismatch (P2 on #2640, P3 here). |
| 5 Org-funded refund "on its way" | Filed #3587 (P3, S). Verified: `refundInternalFundedPayment` stages `RefundProcessedEmail` and the bell to the learner with no rail branch; the screen copy already handles `rail === "INTERNAL"`. |

## Not done or not verified

- No `gh api` call was refused.
- Not verified: live Stream membership (#2768, #2410), Novu vendor state (#2781), Mermaid render (#2781), database-tier tests (#3113), whether the production job fleet is paused (#2768).
- Items in the tracker's file list that were not in this brief (Novu run count, preview Lighthouse gap, `app_list_permissions` truncation) were not touched.
