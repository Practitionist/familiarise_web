# Stored spellings spec (branch claude/rename-6-stored)

## Route for DDL
scripts/ci/check-migrations.ts classes any RENAME statement (ALTER TABLE ... RENAME CONSTRAINT, ALTER INDEX ... RENAME TO,
also inside a DO block) as destructive: allowed only in a folder ending `_contract`, or with one exact-statement entry per
statement (reason >= 20 chars) in scripts/ci/migration-ddl-exceptions.json. CREATE OR REPLACE FUNCTION and bounded UPDATE
are allowed anywhere. CHOSEN: `_contract` folder (the documented rule; precedent 20261212020000). Alternative: 24
exception entries, which avoids blocking builds; safe here because no code path depends on an old name.

## Database (all need SQL; in 20261223160000_rename_retired_words_contract)
19 constraints: consultant_* -> expert_*, subscription_* -> mentorship_*, occurrence_confirmed_requires_consultant_chk
-> ..._expert_chk (on AppointmentOccurrence, ExpertEarnings, ExpertFeeWaiver, ExpertPayout, ExpertProfile, ExpertReview,
Mentorship, MentorshipPlan). 5 indexes: consultant_{earnings_occurrence,fee_waiver_one_founding,review_pair_track_event}_key,
consultant_payout_one_tds_catch_up_per_fy, earnings_hold_active_consultant_key. 1 function: assert_review_revision_immutable
(4 'ConsultantReviewRevision %' messages). No triggers, views, enum labels or columns carry an old word.
billing_subscription_* and BillingSubscription* are billing: kept. (Measured on a local build of the history: 19 + 5, not 30 + 10.)
By-name match: payout-service.ts isTdsCatchUpRace; it also matches the column `tdsCatchUpFy`, so old code against the new
name and new code against the old name both still detect the race. No other code matches a renamed object by name.
scripts/ci/check-db-sidecars.ts already follows both rename forms; check-migrations.ts nullsNotDistinctIndexes did not follow
ALTER INDEX RENAME (fixed, with a test).

## Data rewritten by the migration (a reader compares the value)
| table.column | old -> new | reader |
| SystemJobExecution.jobName | detect-consultant-no-shows -> detect-expert-no-shows | cron run history/health (about 40 prod rows) |
| Refund.dedupeKey | consultant-no-show: -> expert-no-show:, pending-subscription: -> pending-mentorship: | refund-purpose.ts, double-refund guard |
| SystemEvent.context.strike | CONSULTANT_NO_SHOW -> EXPERT_NO_SHOW | expert-reliability.ts readOwnStrikes |
Window between migration and deploy (contract route: migration first, old code still serving): old code may write a few rows
with old values; they stay as history. Dev only, except job runs.

## Not rewritten (dev test rows only)
OpsActionLog targetKind/surface and BookingStatusHistory.reason are append-only/immutable by trigger. Old dev rows drop out
of the entity trace, and an old withdrawal reads as cancelled. Also not rewritten: EmailOutbox type/entityRef (a nudge could
resend once), NotificationOutbox pending event ids, IdempotencyRecord scope, Stream data, Storage objects under old prefixes
(erasure lists only new prefixes). Redis locks (mentorship-approval, learner-booking): old and new deploys take different locks
during rollout.

## Code strings (writer / main reader)
| old -> new | where |
| subscription-{started,cancelled,renewed,unallocated-refunded}, new-consultant-application -> mentorship-*, new-expert-application | lib/novu/workflows.ts (writer), templates/families.ts, b2c.ts (reader); Novu workflows are per family, so no vendor workflow id changes |
| SUBSCRIPTION_{STARTED,RENEWED,UNSCHEDULED_NUDGE,WEEK_NUDGE} -> MENTORSHIP_* | lib/email/senders/booking.ts, subscription-started/-cycle.ts; emails/booking/TrialAndSubscriptionEmail.tsx, required-notices.ts |
| subscription:<id> -> mentorship:<id>; consultant:<id>:weeks: -> expert: | booking.ts (writer and dedupe reader) |
| subscription-bought:/-unscheduled:/-weeks: -> mentorship-* | staged-emails.ts, expire-stale-requests.ts, week-nudge.ts |
| subscription-cycle-notice -> mentorship-cycle-notice | subscription-cycle.ts IdempotencyRecord scope |
| subscription-approval:, consultee-booking: -> mentorship-approval:, learner-booking: | utils/appointmentlock.ts |
| consultant-no-show:, pending-subscription: -> expert-no-show:, pending-mentorship: | consultant-no-show.ts, expire-stale-requests.ts / refund-purpose.ts |
| subscriptions.{read,manage,ops.mutate} -> mentorships.* | backoffice-permissions.ts, admin/subscriptions route, prune-audit-logs.ts (unknown old surfaces keep the money window) |
| targetKind Consultant*, Subscription -> Expert*, Mentorship | admin routes, review-route.ts (writers); entity-trace.ts (reader) |
| JSON consultantProfileId, consultantEarningsId, scope "consultant", step consultantPayouts -> expert* | audit/SystemEvent writers, reconcile-ledgers.ts |
| CONSULTANT_NO_SHOW, WITHDRAWN_BY_CONSULTANT, CONSULTANT_SELF -> EXPERT_* | no-show writers/reliability; lapse-approved-request.ts / booking-status.ts; payout-service.ts |
| job detect-consultant-no-shows + script file | cleanup-registry.ts, schedule.ts, financial-jobs.ts, scripts/appointments/ |
| appointments/<id>/consultant-,consultee- -> expert-,learner- | upload-pipeline.ts (writer), erasure profile-files.ts (reader) |
| dm_consultant_user_id, dm_consultee_user_id, subscription_id -> dm_expert_user_id, dm_learner_user_id, mentorship_id | types/stream-chat.d.ts, channel.action.ts |

## Left to sibling branches (already renamed there; not touched here)
payload keys consultantName (rename-3) and consulteeName (rename-1), Stream call data consultantUserId (rename-3),
entityRef consultantPayout: (rename-3), image folder subscription-plans and planType folder plans/subscription-plans
(rename-2). These are stored spellings too: if a sibling drops them, they are open. Pending NotificationOutbox payloads with old
keys render blank after the Novu sync (dev only).

## Kept
Stream channel prefix "subscription-", Razorpay notes (consultant_payout_account_rpd), recompute-consultant-ratings.ts,
existing migrations, prisma/sql (frozen), everything BillingSubscription/newsletter/webhook.
