# Outside review round 5 (pasted by the owner 19 December, ~11:00Z, inside an ask-tool answer)

Owner's words around it: "let's wait a little bit, and then you can give me the multi-select once again. you can web search competitors first in the Indian market, then in the foreign market, and then Better Software Systems for doubts and/or design choices." + chose "Wait for the merge train" (do NOT start W2-2 / W2-3 / W2-9 builds yet; ask the build-next multi-select again later).

Four PRs are merge after fixes. Do not merge #3613 until the credential flow and the account-wide sending gate agree.

Reviewed the pinned heads against dev at c2d8ca36f using GPT-6. The session did not expose the reasoning-effort label. I read the root and nested AGENTS.md files and screened each change against the 28-subsystem inventory, tracing the affected callers and downstream contracts. CodeRabbit was skipped. The source checkout was unchanged, and I removed the review worktrees.

All five migration histories and database sidecar checks passed on disposable Postgres 17.11. I also applied the two new migrations in order over the pinned base. The changed-file suites passed 1,301 tests, and six additional probes reproduced the failures identified below. Full TypeScript verification did not complete because of local memory pressure.

## #3604 — Chat channels · 88621cd41

Verdict — merge after fixes. Scope was the five specified commits and their callers.

1. P1 · Verified in code by Postgres reproduction. If a learner leaves their sponsor before erasure, their sponsored seat stops qualifying the pair's DM. Erasing the learner then skips that sponsor's departure lookup and makes the survivor eligible for read-only access again. An existing Stream membership can therefore be retained when it should be removed. Preserve the departure check and distinguish a membership transitioned to ERASED by this scrub from a prior REMOVED or SUSPENDED membership. lib/stream/chat-channel/desired-state.ts:383, :449, :806 · lib/compliance/erasure/scrub-user.ts:1423
2. P2 · Verified in code by reading. Erasure removes both pending and accepted invitations with a null endedByUserId. The new presenter predicate accepts either once the account is erased, so a never-accepted invitation can qualify an existing DM. Require acceptedAt on the erased-presenter branch. A normal ban followed by erasure keeps its non-null moderation actor and stays excluded. lib/stream/chat-channel/desired-state.ts:193 · lib/collaborators/ending.ts:123 · lib/moderation/side-effects.ts:512
3. P2 · Verified in code by reading. An already-open DM stays writable for the survivor after the erasedAt commit until Stream confirms the freeze. The inline vendor step runs after commit and after other cleanup. The scheduled reconcile targets 90 minutes on a healthy, uncongested run, and delivery has no fixed upper bound under backlog or vendor failure. Move the inline freeze ahead of other post-commit vendor work and make pending freeze visible to operators. lib/compliance/erasure/scrub-user.ts:1392, :1731 · lib/stream/erased-user-chats.ts:32 · lib/cron/schedule.ts:321

Verified behaviour. The 36 tests covered erased-user removal from group chat, cancelled booking links, and reconcile racing an erasure both before and after its dirty mark is folded. Direct create and unfreeze take both User rows in ID order, then the ChatChannel row, and fence the write on its revision. The callback uses the transaction client for database work. Reconcile aggregates vendor failures. The additive migration's trigger installation hit the three-second lock timeout under a simulated writer and rolled back cleanly.

Verification limits. Stream calls used fakes. Vendor ordering after a request timeout and production lock acquisition under traffic were outside the rehearsal.

## #3627 — Mentorship cycle settlement · d60f5851d

Verdict — merge after fixes.

1. P1 · Verified in code by reading. When ops rules a parked mentorship session delivered, the door stamps tranche holds but skips the cycle bell and email. If that ruling leaves sessions owed and none scheduled, the parent completion pass skips the plan too. Route the ops verdict through the same cycle settlement in its transaction and flush notices after commit. Acquire the tranche lock before the occurrence write. lib/backoffice/session-outcomes.ts:326, :357, :759 · scripts/appointments/auto-complete-appointments.ts:873
2. P2 · Verified in code by Postgres reproduction. Two sequential closures in one plan week staged two renewal emails and one bell. The bell has a plan/week key and the email has no matching claim. Stage both under one durable cycle key and define when a newly placed batch starts a different cycle. lib/booking/subscription-cycle.ts:429, :456, :469
3. P2 · Verified in code by reading. A plan with remaining entitlement can have nextBatch = 0 because its scheduling window ended or has no capacity. Settlement still sends a renewal email promising the consultant will schedule the next zero sessions. Keep the tranche settlement and require a positive, bookable batch before staging the renewal notice. lib/booking/subscription-cycle.ts:423 · lib/booking/entitlement.ts:561 · emails/booking/TrialAndSubscriptionEmail.tsx:49
4. P2 · Inferred from lock order. The sweep takes the tranche advisory lock before the occurrence row. The incident void takes the occurrence row before the same advisory lock for a delivered session. A sweep holding a stale SCHEDULED snapshot can still request the row during its room fence after ops has ruled the session delivered and the incident has started voiding it. Take the advisory lock first in the incident transaction and update the concurrency skill. The sweep's second advisory call is reentrant on the same transaction and costs an extra statement. lib/booking/session-outcome-sweep.ts:328, :370 · lib/booking/platform-incidents.ts:511, :531, :568 · lib/booking/subscription-cycle.ts:365 · .claude/skills/booking/references/concurrency.md:156
5. P3 · Verified in code by reading. With Novu unconfigured in production, each cycle can emit its own Sentry warning from inside the sweep. Stage the bell through the transaction-only path and report configuration failures through the run reporter. lib/booking/subscription-cycle.ts:456 · lib/novu/service.ts:113, :142

Verified behaviour. The 65 tests covered the automatic verdict CAS, transactional tranche dates and notices, and rollback when the required template throws. Cancel, ban cancellation, and the ops outcome door share the appointment lock with the automatic verdict. Tranche writes address the sold payment rows and preserve released earnings. Recipient and link scope come from the booking. No new migration.

Verification limits. The stale-snapshot incident deadlock was traced from the code. The tests did not force that interleaving or exercise live Redis, Stream, Novu, or Resend.

## #3613 — Email quota hold · d79f911af

Verdict — do not merge.

1. P1 · Verified in code by reading. Sign-up or password reset can answer successfully while the stop is clear, then lose its email if a long stop starts before the scheduled send. The send dead-letters the credential and the relay cannot replay its redacted body. Resolve the send outcome before promising delivery and preserve the same outward response for existing and unknown reset addresses. lib/auth/sending-stop-policy.ts:24, :44 · lib/auth.ts:252, :630 · lib/email/deliver.ts:836
2. P1 · Verified in code by Postgres reproduction and reading. If a credential send waits out a short stop and the deadline is extended by another short interval, the gate can open while the new deadline is still in the future. It also deliberately opens when another sender owns the trial. Legacy batches claim before recipient rechecks, and an all-suppressed batch can consume the two-minute lease without making a call. Re-read after the bounded wait, require the shared trial claim, and release claims on every no-call exit. lib/email/sending-stop.ts:172, :224, :254 · jobs/email/retry-failed-emails.ts:1102
3. P2 · Verified in code by reading. A named rate_limit_exceeded writes the account-wide row without paging. If a daily quota or a long unknown 429 then extends that row, started is false and the more serious stop can also pass silently. Alert when a stop first becomes actionable, using the existing once-per-run reporting path. lib/email/classify.ts:27 · lib/email/sending-stop.ts:286, :375
4. P2 · Verified in code by reading. Unknown-fate messages and legacy batches cannot replay past 23 hours once examined, but the relay skips examination during an active stop. Repeated stops can keep pushing single-row retry dates forward, and campaigns can remain staged past the cutoff. Run bounded receipt reconciliation and expiry independently of send eligibility. lib/email/sending-stop.ts:315 · jobs/email/retry-failed-emails.ts:193, :612, :812, :961 · lib/newsletter/campaign-send.ts:314

Verified behaviour. The 308 tests covered structured 429 and terminal 4xx classification, the ordinary sender's conditional trial claim, refusal persistence in a transaction, suppression, relay CAS, and campaign UNCONFIRMED mapping. I traced the Resend send sites through delivery or the persisted single and legacy batch relay. The relay and newsletter share a run report. The migration adds an RLS-enabled table and an enum value without rewriting an existing table. The email docs and notification skill need to reflect the credential and expiry behaviour once fixed.

Verification limits. Resend responses were simulated. The rehearsal did not measure the bulk queue update against a production-sized outbox or verify live auth requests on a deploy.

## #3626 — Typed back-office confirmations · baf12a78f

Verdict — merge after fixes.

1. P1 · Verified in code by reading. The legacy refund POST remains callable without a typed word and can issue the same high-value single-payment refund or refund a whole event. The separate API-only payout processing door can also disburse approved payouts with reason and step-up alone. Apply the shared confirmation policy to the legacy refund price check and the manual disbursement door, or retire unused mutation paths after checking their operator callers. app/api/admin/refunds/route.ts:404, :445, :489 · app/api/admin/payouts/process/route.ts:14 · docs/finance/70-operations/02-admin-money-doors.md:50
2. P2 · Verified in code by component reproduction. Typing REFUND for payment A, then changing the payment ID and amount to another high-value refund in the same dialog, submits the new request with the earlier confirmation. Reset the typed value when the refund target or priced amount changes, and submit the validated input value. components/dashboard/ConfirmDialog.tsx:68, :91 · components/dashboard/backoffice/money/RefundDoorDialog.tsx:133, :206, :236

Verified behaviour. The 304 tests covered the changed doors, the ₹10,000 boundary, missing words, pending double-clicks, refund replay and pricing guards, and organisation maker-checker rules. I traced the budget, rolling staff limit, tenant permissions, sponsored-credit rail, and existing CAS writers. The changed runtime checks add confirmation while retaining those money rules. The offline setup retry exception is implemented and documented. No new migration.

Verification limits. UI checks used rendered components and mocked network calls. The review did not submit live refunds, disbursements, or maintenance transitions.

## #3629 — Support operating fixes · 48372b91f

Verdict — merge after fixes.

1. P2 · Verified in code by Postgres reproduction. A case with an unanswered customer follow-up leaves Needs reply when a staff PATCH repeats status: RESOLVED. The write advances resolvedAt without posting an answer, erasing the timestamp comparison the inbox and auto-close use. Only change lifecycle timestamps on an actual status transition. lib/support/case-service.ts:1495, :1708, :1743 · lib/support/inbox-query.ts:166 · lib/support/sla-sweep.ts:573
2. P2 · Verified in code by concurrent Postgres reproduction. Two identical complaint submissions can pass the precheck together. One creates the case and audit row, and the other returns 500 and reports the uniqueness error. After a conflict on the intake key, re-read the committed case and return the existing replay response for a match or 409 for a different complaint. lib/support/staff-complaint.ts:98, :140 · lib/support/create-ticket.ts:126 · lib/backoffice/ops-action-log.ts:332
3. P2 · Inferred from transaction ordering. If an outside complainant confirms their address while staff resolve the case, the resolve can stage a reference-only email before it sees the confirmation, while the confirmation digest can read before the resolution note commits. The note then has no email copy. Lock the case row before confirming the address and reading the withheld replies, using the same row as the resolve write. lib/support/case-service.ts:1975, :2057 · lib/support/external-requester.ts:186, :227, :251

Verified behaviour. The 588 tests covered staff resolution notes and decision-backed resolves, normal follow-up handling, the audited complaint door, and both retention stages after reopen. The purge uses the latest close, rechecks case eligibility under the row lock, and aggregates purge failures in the SLA run. A verified outside address gets the note through the staged email path. Account correspondents get a status email and a link, with tenant and presenter access checked through the case policy. A deployed preview without keys returns 503 before intake writes. With keys it verifies the token, while the application's exact-host check is production-only. No new migration.

Verification limits. Live preview keys, Cloudflare site verification, object deletion, and the external confirmation interleaving were outside the runtime checks. The retention docs correctly describe repeat purging after reopen. The "once per case" comment at lib/support/evidence-retention.ts:7 is stale.

## Recommended merge order

After fixes, merge #3604 → #3627 → #3626 → #3629 → #3613. #3604's 20261218230000_chat_channel must land before #3613's 20261219120000_email_sending_stop.

Pairwise merge checks found one textual conflict, between #3604 and #3627 in __tests__/db/booking/harness-edges.ts. Keep #3627's occurrence-write pause helper and #3604's removal of the obsolete chat mock. Re-run the booking and Stream database suites together after resolving it, then run the mail relay suites against the combined heads before merging #3613.
