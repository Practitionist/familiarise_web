# consultant -> expert: exceptions to the default rename (read-only audit)

## 1. COLLISION
- Method: scope.js (TypeScript AST over tracked ts/tsx/js outside design/docs; same-scope capture, duplicate object/type/JSX/destructure keys, union/array literals) plus file and directory path check. Output: scope.out.
- No NOT-harmless collision found in non-test code: no scope capture, no duplicate keys, no literal unions, no file-path or folder collision. No merge or distinct new name is needed.
- 78 hits where old and new names share one boolean/?? expression are all `consultantProfileId` versus `x.expertProfileId` (value vs property) or JSX copy; harmless after rename.
- Harmless: `expertProfileId: consultantProfileId` becomes shorthand (e.g. app/api/bookings/classes/route.ts:38).
- Harmless (different files, no import clash): ConsultantLayout app/dashboard/consultant/[consultantId]/layout.tsx:9 vs ExpertLayout app/explore/experts/[consultantId]/layout.tsx:7.
- Harmless: ConsultantCard app/explore/experts/components/ConsultantCard.tsx:159 becomes ExpertCard; a local, unexported ExpertCard exists at components/home/FeaturedExpertsSection.tsx:15.
- Tests only (literal lists that would hold duplicates or lose meaning): __tests__/appointments/booking-end-lines.test.ts:164; __tests__/schema/baseline-leftover-mentorship-names.vt.test.ts:80; __tests__/schema/expert-compound-values.vt.test.ts:8-15 (old-name lists: KEEP or delete, do not rewrite).
- Test that asserts `not.toHaveProperty("expertProfileId")` beside `consultantProfileId`: __tests__/schema/expert-stored-json-keys.vt.test.ts (becomes self-contradicting if stored keys are renamed in code but not in the assert).
- GUESS: merges via object spread or intersection types were not checked; run tsc after the rename.

## 2. STORED (decide per item: keep the string, or rename with data/vendor handling)
- app/api/admin/payouts/[id]/route.ts:96,113,145; .../payout-controls/payouts/[payoutId]/bypass-daily-caps/route.ts:28; lib/backoffice/entity-trace.ts:1246 — "ConsultantPayout" — audit target kind (OpsActionLog), trace matches on it.
- app/api/admin/earnings/[id]/hold/route.ts:22, release/route.ts:26 — "ConsultantEarnings" — audit target kind.
- app/api/admin/referrals/founding-waivers/route.ts:131; waivers/route.ts:202,270,411 — "ConsultantFeeWaiver" — audit target kind.
- app/api/admin/users/[userId]/tax-info/verify-pan/route.ts:106; app/api/admin/payout-accounts/unfreeze/route.ts:44 — "ConsultantProfile" — audit target kind.
- app/api/staff/moderation/reviews/[reviewId]/route.ts:32 — "ConsultantReview" — audit target kind.
- lib/verification/review-route.ts:52 — "ConsultantProfileVerification" — audit target kind.
- app/api/admin/referrals/founding-waivers/route.ts:135; waivers/route.ts:416,424 — key `consultantProfileId` — audit before/after JSON (ADR: stored spelling kept on purpose; a blanket rename breaks this).
- lib/api/plans/offering-owner.ts:179 — key `consultantProfileId` — org audit `details` (comment: stored rows spell it this way).
- scripts/reconcile/reconcile-ledgers.ts:928 — key `consultantEarningsId` — reconcile finding details JSON.
- scripts/reconcile/reconcile-ledgers.ts:1684 — "consultantPayouts" — reconcile step name, stored in checkpoints (comment :1665).
- lib/booking/expert-reliability.ts:52 — `consultantProfileId` — SystemEvent.context (reader parses only appointmentId/occurrenceIds, :64-70).
- lib/booking/class-sessions.ts:~271; lib/payments/payouts/consultant-tds.ts:174; app/api/consultant/payout-accounts/freeze/route.ts:43 — `consultantProfileId` — SystemEvent.context.
- lib/booking/consultant-no-show.ts:584; plan-no-show.ts:233; event-host-miss.ts:133; lib/backoffice/session-outcomes.ts:651; lib/booking/expert-reliability-rules.ts:25; components/appointments/SessionTimeline.tsx:121 — "CONSULTANT_NO_SHOW" — SystemEvent.context strike cause / session outcome (ADR: not renamed).
- lib/booking/lapse-approved-request.ts:343; lib/appointments/booking-status.ts:167; lib/data/consultee-payments.ts:342; lib/data/requests-inbox.ts:144 — "WITHDRAWN_BY_CONSULTANT" — passed as transition `reason`, read back as edge.reason (status history).
- lib/payments/payouts/payout-service.ts:586 — "CONSULTANT_SELF" — ConsultantPayout createdBy value (no reader found besides the writer).
- lib/payments/payouts/payout-service.ts:1234,1252,3223 — `consultantPayout:<id>[:status|:DELAYED]` — email outbox entityRef (dedupe).
- lib/email/senders/booking.ts:752 — `consultant:<profileId>:weeks:<day>` — email entityRef (dedupe).
- lib/booking/consultant-no-show.ts:492; lib/payments/operations/refund-purpose.ts:66 — `consultant-no-show:<paymentId>` — refund dedupeKey and its prefix list (change together).
- scripts/appointments/detect-consultant-no-shows.ts:370 — `consultant-no-show:proposed:<outcome>` — stored reason; :323 `detect-consultant-no-shows:<message>` — alert dedupe key.
- lib/cron/cleanup-registry.ts:732,750; lib/cron/schedule.ts:31,166,261,359,655; lib/cron/financial-jobs.ts:33 — "detect-consultant-no-shows" — cron job name (SystemJobExecution rows; also the `// @cleanup-twin` marker :731 and the script filename).
- lib/payments/payouts/payout-service.ts:495 `payout_<id>_<batch>` and `instant_…` — no word in the value; safe.
- lib/meetings/call-provisioning.ts:616 write, app/meetings/[id]/session-info.ts:61 and lib/meetings/mirror-room-chat.ts:81 read — `consultantUserId` — Stream call custom data (existing calls keep the old key).
- actions/stream/chat/channel.action.ts:181; types/stream-chat.d.ts:43 — `dm_consultant_user_id` — Stream channel data key; no writer in code (only docs/stream).
- lib/documents/upload-pipeline.ts:83 and lib/compliance/erasure/profile-files.ts:302 — `appointments/<id>/consultant-<profileId>` — storage object prefix; erasure finds old files by it.
- lib/payments/payouts/reverse-penny-drop.ts:96 — notes.purpose "consultant_payout_account_rpd" — RazorpayX (no reader found).
- lib/novu/workflows.ts:80; lib/novu/templates/families.ts:194 — "new-consultant-application" — Novu workflow id (vendor).
- lib/novu/templates/b2c.ts (e.g. :151,:200,:262) and lib/novu/workflows.ts (:187…:736) — payload key `consultantName` — synced Novu templates and queued NotificationOutbox payloads; rename both and re-sync.
- Persisted links: any `/dashboard/consultant/…` already in Novu inboxes, sent emails, outbox rows will 404 after the folder rename (ADR accepts no redirects pre-launch).
- prisma/migrations/0_baseline_{04,05,07,10}/migration.sql and prisma/sql/check-constraints.sql — constraint/index names `consultant_*`, `occurrence_confirmed_requires_consultant_chk`, `earnings_hold_active_consultant_key`; never edit applied migrations.
- lib/payments/payouts/payout-service.ts:3622 — "consultant_payout_one_tds_catch_up_per_fy" — matches the DB index name (also tests: occurrence-overlap-tombstone, idempotency-minting, founding-expert-waiver).
- prisma/migrations/20261216074949_*/migration.sql:22,26 and check-constraints.sql:913,917 — 'ConsultantReviewRevision %' — trigger error text in the DB.
- Sentry/log: tags subsystem "consultant"/"consultants" (app/api/consultant/**, app/api/user/consultants/**, lib/data/consultant-detail.ts:188); event "consultant_dashboard_error" app/dashboard/consultant/[consultantId]/error.tsx:20 — vendor history/saved searches only.
- No localStorage, cookie, Redis key or bucket name literal containing the word was found.

## 3. KEEP
- prisma/seedFiles/utils.ts:338,348,356,374 — "Management/Wellness/Educational/Leadership Consultant" — job titles.
- lib/payments/payouts/holder-name-match.ts:60 — "CONSULTANTS" — company-name suffix word in bank holder names.
- app/support/_data/support-content.ts:121 — expert: ["consultant", …] — search synonym a user types.
- prisma/migrations/** — applied migrations; prisma/sql constraint names must keep matching them.
- design/screens/** — archived UI; docs/decisions/** and docs/api/wire-change-ledger.md — history (add new ledger rows, do not rewrite old).
- __tests__/schema/{expert-compound-values,baseline-leftover-mentorship-names,expert-stored-json-keys,expert-ledger-finding-keys}* — assert the old spellings.
- .github/workflows/load-gate.yml:84,96,97,107 — CONSULTANT_* env names fed by GitHub secrets/vars LOAD_GATE_CONSULTANT_*; rename only with the repo secrets (load-test.yml:19,45 consultant_id input likewise pairs with k6 CONSULTANT_ID).
- .claude/settings.json:31 — deny rule names scripts/db/recompute-consultant-ratings; if the script is renamed the guard stops matching. Owner must change it; agents must not.
- "consultation", "consulting", "CONSULTANCY" do not contain "consultant"; unaffected.

## 4. URL
Middleware (middleware.ts): :69 PUBLIC_API_PREFIXES "/api/user/consultants"; :251-252 rate limiter "public: consultant search / explore" p.startsWith("/api/user/consultants"). Matcher (:460) and protected prefixes ("/dashboard/") have no word; :384 already /explore/(experts|…).
Page folders:
- app/dashboard/consultant/(index), app/dashboard/consultant/[consultantId]/** (URL /dashboard/consultant/<id>/…)
- app/explore/experts/[consultantId] (param name only)
API folders:
- app/api/consultant/{blog-submissions,cover-image,earnings,experience,intro-video,offering-stats,payout-accounts,payout-setup,payouts,reviews,tax-info}
- app/api/consultants/{search,[consultantProfileId]/plan-client}
- app/api/user/consultants/{,meta,utils,[id]/{can-switch-schedule,demand,plan-clients,strikes}}
- app/api/dashboard/consultant/[consultantId]/{,documents,open-hours,planner,recordings}
- app/api/profiles/consultant
- app/api/scheduling/availability-with-allocation/[consultantId] (param only)
- Target names are free: no app/api/expert, app/api/experts, app/dashboard/expert exists.
Query params: `?consultantId=` on /api/plans/* (app/api/plans/shared/plan-filters.ts:72) — wire key, rename caller and reader together.
Other folders/paths with the word: emails/promotional/consultant/**; lib/data/consultant-*.ts; types/consultant*.ts (no expert twin); eslint.config.mjs:202 comment path; scripts/ci/check-uuid-v4-mints.ts:49 path allowlist; other CI allowlists must move with files.
Path shapes not as literal folder text: see section 5.

## 5. DYNAMIC
- lib/documents/urls.ts:79-85 — `/dashboard/${personal.kind}/…`; kind "consultant"|"consultee" (callers app/api/appointments/[appointmentId]/route.ts:124,225; scheduling/request-for-approval/route.ts:558; lib/documents/document-notify.ts:29).
- lib/novu/resolve-href.ts:116,121,131 — `/dashboard/${kind}/${profileId}/${path}`.
- app/api/admin/users/[userId]/view-dashboard/route.ts:15,27,41 — z.enum facet "consultant" builds `/dashboard/${facet}/…`; facet also stored in audit `after`; sender components/dashboard/backoffice/users/User360Header.tsx:39-41.
- app/support/_components/PersonalSupportRequests.tsx:8,11 and SupportRequestCasePage.tsx:68,74 — `/dashboard/${tree}/${profileId}`; tree="consultant" from dashboard support pages.
- components/dashboard/library/PersonalLibrary.tsx:82-91 — `/dashboard/${tree}/…` and `/api/dashboard/${tree}/${profileId}/…`; tree="consultant" at (features)/documents/page.tsx:49, recordings/page.tsx:49; also lib/documents/query-keys.ts:22, lib/library/personal-library-route.ts:16.
- lib/dashboard/nav/find-index.ts:100,103 — tree = basePath.split("/")[2]; regex PERSONAL_BASE /^\/dashboard\/(consultant|consultee)\// (a string rename script must catch the regex).
- lib/dashboard/profile-access.ts:29-37; lib/time/viewer-zone-server.ts:26 — kind "consultant" selects the profile id.
- AppointmentsShell.tsx:48,261 — Viewer "consultant"|"consultee" indexes TABS/EMPTY_COPY maps; lib/appointments/bucket.ts:92-127.
- lib/payments/payouts/earnings-hold-ops.ts:76,153 and earnings-holds.ts:89 — side "consultant"; also the request value at admin/earnings hold/release routes.
- "CONSULTANT" app unions that are not Prisma enums: payout rail (lib/payments/payouts/clawback-recovery.ts:92), unfreeze payee (unfreeze/route.ts:14, wire), TDS deducteeType (lib/compliance/tds-return.ts:31, also in export), booking-status `by` (lib/appointments/booking-status.ts:55), list-status `side`.
- app/api/admin/tds/route.ts:49,132 — `consultant:<id>` deductee key, sent to and parsed by the TDS page/export.
- lib/storage/profile-folders.ts:10-11 — owner: "consultantProfile", returned as `kind` by profileFolderOwner (:30-40); rename the label and every comparison of `.kind` together (not persisted; ADR left it for the sweep).
- PlatformRole has no CONSULTANT any more (prisma/schema.prisma enum), so no toLowerCase-of-role path building with the word was found.
