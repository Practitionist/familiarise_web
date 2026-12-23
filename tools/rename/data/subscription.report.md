# "subscription" rename exceptions (repo /home/user/familiarise_web)
Scope searched: all tracked files except docs/, .claude/, design/, prisma/migrations/ (exclude these from the script too, or handle separately).

## KEEP
### (a) tokens that never mean a mentorship (protect repo-wide, matched as substrings, before rewriting)
- BillingSubscription / billingSubscription / billingSubscriptionId / BillingSubscriptionWhereInput / mockBillingSubscription* / billing_subscription_{fees_nonnegative,cycle_order,term_order}
- SubscriptionModel, resolveNextSubscriptionModel, buildRepricedSubscriptionUpdateData, oldSubscription (only supersede route and auto-renew-contracts), closeOldProgramSeatsAndBalanceSubscription
- licenseSubscription, wantsLicenseSubscription, NO_SUBSCRIPTION_TO_REPRICE, fmtSubscription
- generate-subscription-invoices (path, cron job id), runGenerateSubscriptionInvoices, GenerateSubscriptionInvoicesResult, SUBSCRIPTION_PO_NOT_COVERED, SUBSCRIPTION_ADDRESS_MISSING, subscriptionsChecked
- eventSubscriptions; ensureWebhookSubscription, ensure-webhook-subscription, webhook-subscription-list (file names)
- confirmSubscription (newsletter)
- subscription_canceled (gateway dispute reason code: lib/labels/money-labels.ts:110, lib/novu/humanize.ts:348, prisma/seedFiles/11b-create-disputes.ts:24,40)
- "unsubscribe"/"subscriber"/"subscribe" do not contain "subscription"; a script keyed on "subscription" never touches them

### (b) whole files to skip (content AND file name)
- 88 paths in subscription.skipfiles (billing, newsletter, webhook endpoint/Stream hook, RxJS-style subscription objects, gateway dispute code, platform-fee copy, tests asserting old strings)
- Non-obvious entries: components/chat/ChannelItem.tsx:85 and app/form/onboarding/components/ConsultantProfileForm.tsx:89-99 (event/watch subscription objects); "app/(pages)/become-an-expert/page.tsx":100,238 ("no subscription" = no platform fee); __tests__/notifications/novu-clean-start.vt.test.ts (the retired Novu family "subscription"); __tests__/schema/{baseline-leftover-mentorship-names,mentorship-enum-value,mentorship-stored-strings}.vt.test.ts and __tests__/explore/data-cache-shape-version.vt.test.ts:61 (old names asserted on purpose)
- Billing JSON/relation key is the bare `subscription` (BillingAccount/Contract relation), so any NEW reader of contract.subscription outside the list must also be skipped

### (c) MIXED files: keep these lines, rename the rest
- prisma/schema.prisma: keep 1579, 1617, 1655, 1662, 1687, 8467 (and webhook comment 8453-8466); constraint names see STORED
- prisma/sql/check-constraints.sql: keep 2197-2271 (billing); the other constraint names are STORED
- lib/cron/cleanup-registry.ts: keep 1195-1222; rename 625, 642, 1071, 1072, 1082
- lib/cron/financial-jobs.ts: keep 28; rename 34
- lib/labels/money-labels.ts: keep 110; 151-184 SUBSCRIPTION_STATUS_LABEL/subscriptionStatusLabel: GUESS billing status (values include expiring_soon), no app/lib caller found; keep or delete
- app/(pages)/privacy/page.tsx: keep 304 (newsletter); rename 89, 232, 237, 357-359
- README.md: keep 99, 107-108 (text about the rename) and any billing wording; rename 9, 23
- schemas/responsibbilities-permissions.ts: 38 and 218 ("subscription plans" in org billing copy): GUESS billing, keep
- __tests__/db/renewal-unique-violation.db.test.ts: keep 36 ("renewedFromSubscriptionId" is the DB column)
- __tests__/maintenance and other billing tests are in (b); __tests__/enterprise/credit-pool-per-session.test.ts is mentorship: rename
- prompts/tours/enterprise-grand-tour.md: keep 2245-2364 (billing); prompts/build/07-enterprise/productionize.md: keep 22
- .coderabbit.yaml:70: a path glob; update only to match the files actually renamed (utils/subscriptionValidation.ts)
- Raw SQL / $queryRaw and isUniqueViolationOn strings naming DB columns/tables/constraints keep the old name (ADR "What stays old on purpose")

## COLLISION
- No file rename target already exists (checked every tracked path).
- Per-file token overlaps: subscription/mentorship in 298 files, subscriptionId/mentorshipId 40, subscriptionPlanId/mentorshipPlanId 15, Subscription/Mentorship 13, subscriptionPlan 8, subscriptions 7, SUBSCRIPTION 4. Sampled by scan: these are `mentorshipX: subscriptionX` aliases or enum/wire bridges. No file declares both `const subscriptionX` and `const mentorshipX`; no object literal with both sibling keys was found (line scan, not a type check).
- Bridges that become tautologies (merge, same value): lib/booking/allocation/identity.ts:111; lib/booking/allocation/notify.ts:326,421; lib/scheduling/allocationService.ts:810; components/dashboard/shared/staff-appointment-status.ts:9; app/dashboard/consultee/[consulteeId]/(features)/home/PendingPaymentsWidget.tsx:112; app/dashboard/organization/[orgId]/catalog/MaterialsPanel.tsx:43; app/api/dashboard/consultee/[consulteeId]/pending-payments/route.ts:411-414; lib/stream/recording-slots.ts:1095; app/api/appointments/[appointmentId]/reschedule/respond/route.ts:226. After the rename, delete the ternaries by hand; also the tests resolveOrg("mentorship","subscription") (__tests__/enterprise/appointment-org-stamping.test.ts:84-117) and __tests__/schema/mentorship-case-bridges.vt.test.ts:33,44
- subscriptionContents -> mentorshipContents: app/api/plans/subscriptions/route.ts:144,188-191 and .../[subscriptionPlanId]/route.ts:296,376-380: local becomes same name as the key; same value, shorthand is safe
- subscriptionPlans -> mentorshipPlans: prisma/seedFiles/6a-create-appointments.ts:714 declares a sliced local from args.mentorshipPlans (709), 1124 maps it back; distinct scopes, safe
- Existing lowercase "mentorship" already means the same thing (explore serviceTab, email appointmentType, Novu family, settlement-currency): same value. "mentorships" = backoffice tab/catalog: same. "corporate-mentorship" is an unrelated marketing route: no clash

## STORED (changing the string orphans data; keep, or migrate deliberately)
- Supabase "documents" folder `plans/${planType}-plans/<id>` with planType "subscription": lib/plans/material-folder.ts:5, lib/supabase.ts:113, lib/compliance/erasure/profile-files.ts:63 (stored object paths; also checked as grant keys in app/api/plans/shared/materials-handler.ts:619)
- Image folder "subscription-plans": lib/storage/image-upload-policy.ts:17, image-upload-access.ts:65, image-upload.ts:170,278,307, components/offerings/editor/adapters.ts:230, lib/compliance/erasure/profile-files.ts:335
- Stream channel id prefix "subscription-": lib/stream-channel-ids.ts:28 (used by lib/stream/erased-user-chats.ts)
- Stream channel custom data `subscription_id`: types/stream-chat.d.ts:36 (no writer found; dead type unless old channels carry it)
- Email types (EmailOutbox.emailType): "SUBSCRIPTION_STARTED" lib/booking/subscription-started.ts:28,92; "SUBSCRIPTION_RENEWED" lib/booking/subscription-cycle.ts:474, session-outcome-sweep.ts:496, lib/backoffice/session-outcomes.ts:935, scripts/appointments/auto-complete-appointments.ts:992; "SUBSCRIPTION_UNSCHEDULED_NUDGE" lib/email/senders/booking.ts:622; "SUBSCRIPTION_WEEK_NUDGE" booking.ts:746
- Novu workflow/notice ids: "subscription-started|cancelled|renewed|unallocated-refunded" lib/novu/workflows.ts:64-67, lib/novu/templates/families.ts:166-169
- Novu/NotificationOutbox payload key `subscriptionId` (also enters the transaction-id hash when no dedupeKey): lib/booking/subscription-started.ts:26,76, lib/booking/subscription-cycle.ts ~463, lib/novu/workflows.ts:534
- entityRef `subscription:<id>`: lib/novu/outbox.ts:173; `subscription:${id}:h${hours}` lib/email/senders/booking.ts:628; `subscription:${id}` booking.ts:1308
- Idempotency/dedupe keys: `subscription-bought:<paymentId>` lib/payments/webhooks/staged-emails.ts:334; `subscription-unscheduled:<id>:h<n>` scripts/appointments/expire-stale-requests.ts:1872; `subscription-weeks:<consultant>:<day>` lib/booking/week-nudge.ts:117; IdempotencyRecord scope "subscription-cycle-notice" lib/booking/subscription-cycle.ts:34
- Redis lock `subscription-approval:<id>` utils/appointmentlock.ts:573-575 (short TTL, safe to rename)
- Audit/ops rows: targetKind "Subscription" app/api/admin/subscriptions/route.ts:343,402 and app/api/admin/class-series/sweeps/unallocated/route.ts:14,21; permission/surface keys "subscriptions.read|manage" lib/auth/backoffice-permissions.ts:76-77,178-179, scripts/cleanup/prune-audit-logs.ts:78-79 (surface is matched against stored rows); "subscriptions.ops.mutate" route.ts:339
- DB constraint names (need a migration): subscription_plan_price_nonnegative, subscription_plan_total_sessions_min, subscription_sessions_total_min (commented, :1180), subscription_sessions_returned_range, subscription_plan_weeks_range, subscription_sessions_refunded_range, subscription_frozen_terms_positive (prisma/sql/check-constraints.sql:54-1616). DB columns/tables keep via @map
- Cron job result JSON keys subscriptionsCompleted/subscriptionsExpired/subscriptionNudgesSent (lib/cron/cleanup-registry.ts:625,1071-1072): GUESS stored in SystemJobExecution.result; no old-row reader found
- Razorpay notes: no note KEY contains the word; appointmentType value handled by the enum @map (lib/payments/checkout/schema.ts buildPaymentMetadata)
- Not persisted as far as found (safe): log/flush labels "subscriptions.started[.prepare]", "subscriptions.declined", "appointment-notes.subscription", "legacy_subscription_creation", offeringStatKey("subscription",..), `renew-subscription:` UI key. No localStorage key found.

## URL
- Pages: /checkout/plans/subscription/[planId]; /explore/programs/plans/subscriptions/[subscriptionPlanId]
- API: /api/bookings/subscriptions[/[subscriptionId][/allocate|/validate] | /check-duplicate-title]; /api/plans/subscriptions[/[subscriptionPlanId][/feasibility|/materials[/order|/upload-url]]]; /api/admin/subscriptions
- Also list the path in lib/maintenance-edge.ts:204 and load-tests/
- Query/segment values: ?type=subscription (requests, allocate: lib/booking/week-nudge.ts:291, lib/appointments/new-time-door.ts:13-14); ?renewsSubscriptionId= (app/checkout/plans); /dashboard/consultant/{id}/offerings/subscription/(new|{planId}/edit) built from `type`; sell tab "subscriptions" lib/dashboard/sell-pages.ts:5,31
- Sent links already in emails/bells use these paths: GUESS need redirects (netlify.toml/next.config) if folders are renamed
- Built, not literal: lib/plans/material-client.ts:23,29 (PLURAL map); lib/scheduling/allocationService.ts:489-503; components/offerings/list/offering-rows.ts:34,41 (PUBLIC_SEGMENT); components/dashboard/shared/requests/RequestsInbox.tsx:149-151; app/dashboard/organization/[orgId]/my-program/page.tsx:543,585; app/explore/enterprise/organisations/[orgSlug]/page.tsx:65,272; components/planner/hooks/usePlanner.ts:72,103; components/offerings/editor/load-offering.ts:24; app/api/plans/shared (planType "subscription" in the three materials route configs)

## DYNAMIC
- `plans/${planType}-plans/...` lib/plans/material-folder.ts:5 (STORED; the value "subscription" flows from PlanType)
- `[`${eventType === "subscription" ? "mentorship" : eventType}Id`]` identity.ts:111 and callers (safe after rename)
- eventType.toUpperCase() lib/scheduling/allocationService.ts:810 and staff-appointment-status.ts:9, PendingPaymentsWidget.tsx:112; planType.toLowerCase() MaterialsPanel.tsx:43, lib/labels/plan-labels.ts:51 (these yield "mentorship" from MENTORSHIP unless bridged)
- subscriptionStatusLabel lowercases input (money-labels.ts:184)
- `subscription-${id}` group keys: lib/appointments/map-consultant.ts:412,584, map-consultee.ts:180, appointmentHelpers.ts:525, matched by startsWith("subscription-") in app/dashboard/consultant/[consultantId]/(features)/home/HomeTab.tsx:198,200,502 (rename together; NOT the Stream prefix)
- lib/stream/recording-slots.ts:1095 KIND_RELATION.MENTORSHIP = "subscription" is stale: unusedRelations() deletes select path ["subscription"] but the relation is now `mentorship`, so it is never pruned; renaming fixes it (check recording-slot tests)
- pay-link-persist.ts:81 `[`${args.kind}Id`]` (Sentry extra only)
- Kind-indexed maps keyed "subscription"/"subscriptions" (rename key and every producer together): lib/dashboard/sell-pages.ts:31, material-client.ts:23, offering-rows.ts:34, usePlanner.ts:72,103, load-offering.ts:24, allocationService.ts:489, OFFERING_MANIFESTS/adapters, lib/booking/active-appointments.ts:211
