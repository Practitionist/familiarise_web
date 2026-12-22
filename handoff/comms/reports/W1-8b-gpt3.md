# W1-8b, outside review round 3 (#3602 at fd54abab4; dev c26912aae merged as b93d75aa2)

## Verdicts (written before any code change)

| # | Finding | Verdict | Evidence |
| --- | --- | --- | --- |
| P0 | A staged admin digest can reach an account demoted to STAFF before the relay sends it | real | `lib/backoffice/large-action-digest.ts:316` selects ADMIN, non-banned users only when it stages. At send time both the inline `attempt()` (`lib/email/deliver.ts:437`, `recheckRecipient` -> `emailPolicyRefusal`) and the relay (`jobs/email/retry-failed-emails.ts:215`, `recipientRefusal`) check only erasure, address and preferences (`lib/email/delivery-policy.ts:85-99`). Role and ban are never re-read. A STAFF reader of the audit log sees only their own rows (`lib/backoffice/ops-log-read.ts:62`). |
| P1 | The fee approval API accepts an approval without the typed confirmation | real | `app/api/admin/fee-schedules/[scheduleId]/approve/route.ts:8` passes an empty shape to `withOpsAction`, so the body is only `{ reason }`. `FeeScheduleTab.tsx` gates the button on `requireTyped` but sends only `{ reason }`. `__tests__/backoffice/fee-schedule-approve-door.test.ts` approves with a reason alone. |
| P1 | The digest omits `refund.parked-capture` and `refund.event` | real | `MONEY_DOORS` in `lib/backoffice/large-action-digest.ts:63` has neither action. `app/api/admin/refunds/route.ts:476-481` logs `refund.event` with `refundsIssued` but no amount, although `summary.refundedPaise` exists (`lib/payments/operations/event-refunds.ts:91`). `app/api/admin/refunds/parked-capture/route.ts:30` logs `after: { ...result }`, which carries `amountMinor` and `currency` when this click asked for a refund (`lib/payments/operations/parked-capture-refund.ts:479-487`). |
| (extra) | Refund-room tests read the cap constant, so a reverted cap would still pass | real | `__tests__/backoffice/staff-refund-room.test.ts:256,270,282` and `__tests__/support/refund-preview-room-left.test.ts:86` assert against `STAFF_REFUND_ROLLING_PAISE`. |

## Addendum thread (posted 08:22 UTC): P0 "Reserve staff refund capacity before money can move"

Verdict: **real**. Argument, from code at fd54abab4:

- The rolling STAFF limit is the sum of `after.movedPaise` on the actor's own `support.refund.review` and `appointment.cancel.platform` rows in the last 24 hours (`rollingRefundPaise`, `lib/support/money-policy.ts:36-52`).
- Both doors are gateway doors that call no `recordIntent`, so their only ops-log row is written after the money moved (`runGatewayDoor`, `lib/backoffice/ops-action-log.ts`: `settle` -> `recordOpsAction`). A failed write is caught, reported to Sentry, and the door still answers success (`.catch(reportSentryError)`), and `afterCommit: release` frees the staff lock (`lib/support/refund-door.ts:101`, `app/api/staff/appointments/[appointmentId]/cancel/route.ts:144`). Nothing then records the money, so the next refund is measured against a total that lacks it.
- On an unknown outcome (a 5xx after the gateway call), the FAILED row carries no `movedPaise`; the lock is kept only for its 120-second TTL (`STAFF_REFUND_LOCK_TTL_MS`), after which the next refund also passes uncounted.
- Fix chosen without a schema change: the ops-log row itself carries the reservation. Under the staff lock, after pricing and before any money moves, each door writes its row REQUESTED with `reservedPaise` (`recordIntent`, already in the wrapper). The rolling total counts, per row, the larger of `movedPaise` and `reservedPaise`. Success settles the same row in place with the moved amount and `reservedPaise: 0`; a lost settle leaves the reservation counted. A refusal known to be decided before money moved (a typed 4xx) settles it FAILED with `reservedPaise: 0`; any other failure keeps the reservation. ADMIN actions are not capped and reserve nothing.

## Fixes (takeover, 18 December; pushed head `32f89098a`)

Checked against code and tests, not commit messages.

1. P0 digest after demotion: closed by `a0e3bbafe`. `LARGE_ACTION_DIGEST` is admin-only in `lib/email/delivery-policy.ts`; `deliver.ts` recheck (inline), `retry-failed-emails.ts` `recipientRefusal` (relay) and the failed-emails replay all pass the email type; refusal `policy:recipient_not_admin`, DEAD_LETTER, never retried. Takeover added: a row of that type with no account is refused too (`delivery-policy.test.ts` "refuses one staged without an account", failed first).
2. P1 fee approval: closed by `a0e3bbafe` (`FEE_SCHEDULE_APPROVE_SHAPE`, `confirm: z.literal("APPROVE")`; dialog sends it; contract test parses the dialog body with the door schema).
3. P1 digest doors: closed by `a0e3bbafe`. Takeover rewrote the digest cases to use each door's settled row shape (`ParkedRefundAnswer` + intent + status; the event door's `after`) and added the non-INR case.
4. P0 reservation: `86b875609` reserved before money; takeover found that the case action's own `assertBoundedRefund` (inside `performCaseAction`) counted the door's REQUESTED reservation a second time, refusing a STAFF approval that fits the room (DB case answered 403 at `fe985de32`). Fix `cdcb000f7`: `reservingOpsActionId` on the actor, `rollingRefundPaise` leaves that row out; a success whose moved paise cannot be read keeps its reservation. Every exit now has a named test (see final report).
5. Cap literals: closed by `a0e3bbafe`; `booking-ops-cancel.test.tsx` still reads the constants, by design (it pins that the copy follows them).

Checks on `32f89098a` (dev `7bcb8057f`): jest 2179/2179 suites, 23573/23573 tests; cold tsc rc=0; eslint, prettier, archaeology, session-links rc=0; DB tier 21/21 suites, 111/111 tests, check-migrations ok (37). Threads at `money-policy.ts:169` and `large-action-digest.ts:64` resolved.
- Docs follow-up a715541f3: playbook, enterprise roles, referral fee-schedule docs, support SD-3, finance remedies limits.
- Merged #3603 head e2660e40b (dev 0f8526336) as 53ee7a680: jest 2181/2181 suites, 23595/23595 tests; tsc rc=0; DB 24/24 suites, 135/135 tests; check-migrations ok (42).

## Final dev merge (18 December, pushed head `6884de202`)

- Merged dev `4bc5f7934` (#3603 squash) as `e7e02be35`: the only conflict was `docs/jobs/01-cron-jobs-reference.md`, regenerated with `generate-cron-reference.ts`; `--check` matches and the file is identical to `53ee7a680`'s. `git diff 53ee7a680 e7e02be35` is empty.
- #3610 landed meanwhile; merged dev `218f645b2` as `6884de202` (clean). `git diff --name-only 53ee7a680 HEAD` is exactly #3610's 42 files (the two auto-merged files carry the same change lines as #3610).
- #3610 against this branch (read): it adds no caller of `emailPolicyRefusal`/`emailPolicyRefusalForUser` and touches none of this branch's email files (`deliver.ts`, `delivery-policy.ts`, `retry-failed-emails.ts`, failed-emails route). Its bulk staging (`stagePreparedEmails` -> `stageScreened` -> `createManyAndReturn`) writes `deliveryColumns(message.deliveryPolicy)`; `attempt()` recheck and the relay pass the row's email type. The digest stages through `prepareRecipientEmails`, which sets `deliveryPolicy: { userId, category }` per admin.
- Checks on `6884de202` (ran): prisma generate, cold tsc rc=0 (192 s), eslint/prettier/archaeology/session-links rc=0; jest `__tests__/backoffice __tests__/email __tests__/support __tests__/payments` 593/593 suites, 7384/7384 tests; DB tier `__tests__/db/support/` + fee-schedule CHECK 9/9 suites, 41/41 tests, check-migrations ok (42). Whole jest and whole DB tier left to CI.
- PR body Checks section updated; restored the "🤖 Generated with" line above the platform footer (it was missing).
- Shared Prisma client regenerated from the main checkout afterwards (rc=0). CI run on 6884de202 started (in_progress at report time).
