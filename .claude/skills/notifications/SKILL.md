---
name: notifications
description: Work on this repo's notification subsystem — in-app bells through Novu and email through Resend, both written first to a Postgres outbox (EmailOutbox, EmailBatchOutbox, NotificationOutbox) and finished by relays on the ticker; Postgres as the single owner of notification preferences (NotificationPreference); adding a notification event or Novu workflow family; staging a bell or email inside a transaction; announcement inbox posts; dead-letter reasons; Novu quota. Use when the user says "notification", "bell", "inbox", "Novu", "novu:sync", "outbox", "dead letter", "preferences", "quiet hours", "announcement", "drain-email-outbox", "drain-notification-outbox", or is touching lib/novu/, lib/email/, emails/, jobs/email/, components/notifications/, app/api/novu/, app/api/announcements/, or scripts/novu/.
---

# Notifications

Terse rules for agents. The human explanation is in `docs/notifications/` (start at `docs/notifications/README.md`); email specifics are in `docs/email/README.md`; the decision record is `docs/decisions/2026-11-06-notification-single-preference-owner.md`. Every rule names its enforcer. Grep before you assert any name.

Newsletter broadcasts, announcements versus newsletter, the appointment waitlist notices and referral notices are product rules owned by the `growth` skill (`.claude/skills/growth/SKILL.md`); this skill keeps the delivery mechanics.

## The model

- Postgres is the transactional outbox (`EmailOutbox`, `EmailBatchOutbox`, `NotificationOutbox`) and the **only** owner of notification preferences (`NotificationPreference`). Workspace routing is removed: `OrgWorkspaceProfile.notificationRoutingMode` is unread until the next schema batch drops it, so never read or write it.
- Resend sends email. Novu is a plain in-app transport: 16 workflow families (`lib/novu/templates/families.ts`), in-app only, `readOnly: true` preferences (`FAMILY_PREFERENCES` in `lib/novu/templates/index.ts`), no step `skip` conditions, no subscriber profile or preference data. 109 events: `Object.keys(NOVU_WORKFLOWS).length === Object.keys(EVENT_FAMILY).length`.
- The inbox mounts only with a signed HMAC (`POST /api/novu/subscriber`, `lib/novu/inbox-auth.ts`) and `hideNav`, so Novu has no preference page.
- The server gates every bell twice: when staged (`resolveRecipientBellPolicy`, `bellAudience` in `lib/novu/policy.ts`) and at the first attempt of each generation (`currentBellRecipients`). The personal switches are the only channel control for every user, operators included: `allNotifications` and `inAppEnabled` for bells, `allNotifications` and `emailEnabled` for optional email, then the category column. A template marked `required: true` (security, account, verification, moderation and compliance notices; always `category: null`) skips the switches for bells, as a null-category email does; only erasure stops it. `general-announcement` has no category but is not required.
- A notice about a change someone else made to the booking is required per send, only for the recipients who did not act,, not per template (decision record `docs/decisions/2026-11-15-required-notices-and-deadline-alerts.md`): pass `required: { kind, recipients }` (`TriggerOptions`, `lib/novu/service.ts`; `stageBell` takes `required: kind`) and `requiredFor` on the email args. The kinds are `REQUIRED_NOTICE_KINDS` (`lib/notifications/required-notices.ts`): an expert's, host's or staff cancel (moderation and the maintenance freeze included) and its refund, a decline, a proposal to the non-proposer, a lapsed or withdrawn proposal's restored time, a trial the expert or staff cancelled, an auto-confirmed move, a class series move or webinar re-time, a removed seat, a host-caused class session refund, and a confirmed expert no-show on a plan session (`NO_SHOW_CONFIRMED`, to both sides: the expert is told the miss is on their record, the learner what happens to the plan). A staff member's own booking stays switchable. Never add a kind without the owner, never mark a whole booking template `required`, and never use Novu's workflow-level critical flag. The bell row carries the kind as `payload.requiredNotice`, so `currentBellRecipients` honours it at the first attempt; the SQL twin `bellAllowedWhere` reads the same `gateOf`, so keep `bellAudience(..., { required })` and the JS rule in agreement. A refund's cause is read back from `Refund.reason` (`refundNoticeKind`, `lib/payments/operations/refund-cause.ts`): write a required refund reason only with its builders there, and never add a column for a cause. Erasure stops both channels (`loadEmailRecipients` drops an erased user). A refund still PENDING at cancel time is announced as started, never refunded (`refundNoticeText`); the `refund-processed` notice from the webhook or reconcile says it arrived. A required booking email traces its render failure (`traceRenderFailure` when `requiredFor` is set), and a recipient who acted themself is never in `requiredFor`.

## How a producer stages

- **Bell inside a transaction:** `stageBell(tx, { workflowId, recipients, payload, dedupeKey, entityRef })` (`lib/novu/stage-bell.ts`). It returns `null` when policy drops everyone. Fan-out to a list uses `stagePages(tx, ...)` (`lib/novu/outbox.ts`), pages of at most 100 recipients, recipients already policy-filtered.
- **Bell outside a transaction:** the `notify*` functions in `lib/novu/service.ts` (and `lib/novu/org-workflows.ts`) stage, then attempt. Pass `{ tx }` or `deferAttempt: true` to stage only.
- **Email:** `deliver()` (`lib/email/deliver.ts`) stages then attempts. Inside a money, payout, dunning or moderation transaction, render before it opens with the sender's `prepare*Email(args)` (or `prepareBuiltSpec`, `lib/email/senders/shared.ts`) and pass the result to `stage*Email(tx, args, pre)`, which only inserts rows; if the in-transaction `args` differ from the pre-render's, it renders inside instead (decision 15). Only an input that exists after the write justifies rendering inside `tx`, and a render failure there stages nothing and never throws.
- **Required email:** set `traceRenderFailure: true` on the spec (receipts, refund notices, dunning, payout status, payout-failed and clawback-raised notices; a send after commit traces through `sendToRecipients`). A render failure then stages a body-less `DEAD_LETTER` row with `lastError` `review:render_failed` in the same transaction instead of a Sentry event; replay refuses it. Never let a notice's render failure roll back a money or moderation write; a booking change that must not commit without its required email stages through a `defineRequiredLifecycleStager` stager instead, which rolls it back (below).
- **Domain producers (decision 17):** `stageClawbackNotice` (`lib/payments/payouts/clawback-notifications.ts`) runs only for a newly created clawback journal (`postLedgerTxn(...).created`); only `RAISED` emails, and a void rings one `VOIDED` bell per payout. `stageCollaboratorNotifications` (`lib/collaborators/notifications.ts`) stages each transition for the party that did not make it (`AUDIENCE`): the invitee for `INVITED`, `TERMS_CHANGED`, `EXPIRING_SOON` and `REMOVED`; the host side for `ACCEPTED` (the collaborator also gets an email copy of the terms), `DECLINED` and `WITHDRAWN`; both for `EXPIRED`. The host side is the plan's owning expert, else the organisation's active `catalog.manage` members, minus the collaborator and whoever ended the row (`hostSideUserIds`). Every one is required as `COLLABORATION_CHANGED` except `EXPIRING_SOON`, which is claimed once per row and `updatedAt` through an `IdempotencyRecord` (`claimReminder`). A presenter joining or leaving the team also stages `plan-cohost-joined` / `plan-cohost-left` to paid seat holders, required as `COHOST_CHANGED` (`stageCohostChange`). An org member removal stages only the host's `WITHDRAWN`; lost standing stages it unnamed. `stageReferralReward` and `stageCreditsApplied` (`lib/referrals/referral-notify.ts`) stage inside the referral, vest, checkout and capture transactions; the capture pre-renders with `prepareCreditsAppliedEmail`.
- **Attendee notices (attendee comms ADR, `docs/decisions/2026-11-07-attendee-comms.md`):** the reminder job (`scripts/appointments/send-appointment-reminders.ts`) rings `appointment-reminder` in three windows (`REMINDER_WINDOWS`: 24h, 1h, 15m), each at least one job cadence plus a minute wide, keyed per session, start time and window (`reminderKey`, `lib/notifications/reminder-key.ts`) so a moved session is reminded again, and reaches only paid seats of a group event (`paidParticipant()`). `session-host-live` is staged only by `stageHostLiveBell` (`lib/meetings/host-live.ts`), from `POST /api/meetings/[meetingId]/host-live`, which the lobby calls after the host's `call.join()` resolves (never from the join route, which the lobby calls on page load), behind an `IdempotencyRecord` claim on the occurrence (scope `meeting.host-live`), as `stageScopedPages` rows of at most 100 recipients per scope (one attempt's chunk; a group seat's scope is its own `AppointmentParticipant.organizationId`, a 1:1 booking keeps the appointment's), each attempted after commit; never dedupe it on the outbox key alone, because the transaction id includes the recipient list.
- **A short booking transaction:** read before it, insert inside it. The free trial request (`lib/trials/schedule-notices.ts`) resolves bell policy and zones in one joined read (`prepareTrialScheduledBells`, `bellRecipientZones`) and email suppressions in one read (`screenPreparedEmails`), then stages one `createManyAndReturn` per table (`stagePreparedBells` / `stageTriggerBatch`, `stageScreenedEmails`). A bell already staged under its `transactionId` is skipped and left to the relay; `attempt()` rechecks suppression before it sends.
- **After commit:** pass the staged rows to `flushNotificationsAfter({ bells, emails }, op)` (`lib/novu/stage-then-attempt.ts`). It attempts them in `scheduleAfter` (`lib/api/after-safe.ts`); a row it cannot settle waits for the relay.
- **`tx` only:** inside `prisma.$transaction`, every helper receives and queries `tx`, never the global client. `PG_POOL_MAX=1` on Netlify deadlocks otherwise (`loadEmailRecipients(userIds, category, tx)`, `bellAudience(tx, ...)`).
- Await every call. An un-awaited call is lost when the Netlify instance freezes after the response.

## Deadline alerts, series moves and trials

- Expert deadline alerts are variants of `new-booking-request`, run inside `expire-stale-requests`, follow the expert's switches and are claimed once by their outbox rows: `alertExpiringRequests` (6 h before a request lapses, `REQUEST_EXPIRY_ALERT_HOURS`, email `REQUEST_EXPIRING_SOON`) and the unscheduled-plan nudge at hours 12, 24 and 36 (with `refundAt`). Their emails are claimed per recipient with the row (`stageSpecOncePerRecipientQuietly`), never sent inline, and a render failure is reported once per run. Never add a job, route or scheduler for a deadline alert; add an arm to the sweep that reads the rows.
- A class series move is one notice per seat holder: `moves` on the rescheduled input and email, at most `MOVES_SHOWN` (10) rows then "and N more" (`lib/booking/session-moves.ts`). A proposal's bell and email carry `respondBy`.
- A proposed negative session verdict rings `session-outcome-proposed` and emails `SESSION_OUTCOME_PROPOSED` to both sides, rendered before the sweep's write and staged in it (`prepareProposedOutcomeNotices` / `stageOutcomeNotices`, `lib/booking/outcome-notices.ts`); an ops change of one sends `session-outcome-reviewed`. The bell's subject and body are `payload.subject` and `payload.message`, written by `lib/booking/outcome-notice-copy.ts` so the email says the same words. A class or webinar seat's bell carries that seat's own `AppointmentParticipant.organizationId` as its scope (null = personal); a host's bell and a 1:1 booking's keep the appointment's. No reminder before the window closes.
- A completed trial goes through `stageTrialCompletedNotices(tx, args, pre)` (`lib/booking/trial-completed-notice.ts`) inside the completing transaction, rendered before it by `prepareTrialCompletedNotice`: the learner gets "Continue with {expert}" by bell and email, opening the plan; the expert gets a bell only.
- A required booking email commits with the change it reports: a class session's cancel stages the seats' cancellation email and a void their `CLASS_SESSION_CANCELLED` with the bell's make-up deadline (`prepareClassVoidEmail` before a void's transaction) and, on the miss that first trips the exit right, the exit email, rendered inside because only the landed miss says it is owed; a held session of a recording plan stages one absence email (`CLASS_SESSION_MISSED_RECORDING`) for each absent paid seat that held it, in the verdict's write, recording ready or not; its bell waits for a ready recording; the verdict that closes a plan's cycle stages the subscriber's `SUBSCRIPTION_RENEWED` and its bell with the cycle settle (`settleSubscriptionCycle`, rendered inside because only the landed verdict says the cycle closed); auto-complete stages its completion email in the completing transaction. A failed write, or a template that throws for a recipient the email is required for, rolls the change back for a retry (`defineRequiredLifecycleStager` in `lib/email/senders/shared.ts`); an optional recipient's render failure stays a `review:render_failed` row.

## Request decisions

- Every decline of a consultation or subscription request tells the buyer once, by bell and email, staged in the reject commit by `stageDeclineTx` (`lib/booking/decline-notice.ts`), which every decline door calls and which also stamps the refund owed; it is rendered before the commit opens with `prepareDeclineNotice`. It is the `appointment-cancelled` event and the `APPOINTMENT_CANCELLED` email with `declined`, required as `REQUEST_DECLINED`. Its money line comes from `declinedRequestMoneyText` (`lib/notifications/refund-wording.ts`) and never quotes an amount; a refund's own receipt carries the confirmed one, so the rejection refund sends no notice of its own.
- A free consultation the expert approves gets the booked notice (`stageApprovedRequestNoticeTx`, `lib/payments/checkout/booked-notice.ts`) in the approval commit. A booking that checkout confirms itself (₹0, organisation-funded or mock) gets it at checkout, minus the receipt; do not special-case free bookings out of a new booking notice.

## Add an event

1. Add the id to `NOVU_WORKFLOWS` and a typed payload in `lib/novu/workflows.ts`.
2. Add the `notify*` function in `lib/novu/service.ts` with the matching `define*Notifier`.
3. Add the template to `lib/novu/templates/b2c.ts` or `org.ts` and map the event in `EVENT_FAMILY`. `__tests__/notifications/novu-templates.test.ts` requires exactly one family per event and refuses a bare Liquid variable.
4. `npm run novu:sync -- --dry-run`, then `npm run novu:sync`, then `npm run novu:check`. Novu's read API serves stale workflows for about three minutes after a sync, so a `novu:check` in that window reports false drift on random families; wait five minutes, then expect two clean runs in a row. Never build a workflow by hand in the Novu dashboard; the event is not a workflow, its family is, and the plan caps the workflows per environment (`.claude/skills/billing-guardrails/references/novu.md`).
5. Update the family table in `docs/notifications/02-workflows-and-api.md`.

Every family redirects to `{{payload.href}}`, and `toWire` always sets it: the booking for a lifecycle bell that carries `appointmentId` (`APPOINTMENT_ITEM_PAGES`), the request for a personal `new-booking-request` that carries `requestId`, an organisation's request as its inbox focused on the row (`orgRequestHref`), the voided class session's booking; a removed seat (`seatRemoved`) keeps its producer's link, the case page for a conduct removal; else the event's own destination, else `FALLBACK_HREF`. The item link goes through `/dashboard/go/auto/…`, so one payload is right for every recipient: an active member of the booking's organisation opens it in the organisation tree, except that a group seat's holder follows their own seat's organisation (`readGoParticipation`, `lib/dashboard/go-participation.ts`), and anyone else on their own side (`resolveGoHref`, `lib/dashboard/go.ts`); the destination page re-checks access. Never let it render empty: Novu then fails the in-app step for every recipient while the trigger reports `processed`, so the outbox row settles `SENT` and the bell is lost silently. `__tests__/notifications/novu-templates.test.ts` checks every event.

## Relays and cadences (`lib/cron/schedule.ts`)

| Job                         | Cadence                                             | Limit | Budget |
| --------------------------- | --------------------------------------------------- | ----- | ------ |
| `drain-notification-outbox` | every 10 min at offset `:05`                        | 100   | 24 s   |
| `drain-email-outbox`        | every 15 min at offset `:05` (`:05, :20, :35, :50`) | 20    | 20 s   |
| `novu-step-failure-probe`   | every 2 h at offset `:10`, over a 4 h window        | none  | 20 s   |

All three are registered once in `lib/cron/cleanup-registry.ts` and run under `withCronLock`; the two relays fail closed, and the probe fails open. A new row waits 60 s (`INLINE_ATTEMPT_LEASE_MS`) so the relay does not race the inline attempt. The relay is blocked while maintenance is `OFFLINE` (`blockingPhaseFor`, `lib/maintenance-cron.ts`). Production's job fleet is paused pre-launch; resume from the go-live skill.

## Settles are compare-and-set

- Every status write on all three outbox tables is a conditional `updateMany` filtered on `PENDING`/`RETRY`: `UNSETTLED` (`lib/retry/provider-window.ts`) for email in `settleRow` (`lib/email/deliver.ts`) and the relay (`jobs/email/retry-failed-emails.ts`), and `ACTIVE_STATUSES` for bells (`lib/novu/outbox.ts`). A lost race matches no row, is skipped and is not counted. Never write a settle as read-then-update, and never overwrite `SENT`.
- Novu honours the Idempotency-Key (measured 2026-11-07 in Development: two triggers, one notification). The terminal-split row id is `<transactionId>:terminal:<digest>`, a 16-hex-character sha256 prefix over the sorted refused recipients (`terminalSplitRow`, `lib/novu/outbox.ts`).
- A Novu step failing after Novu accepted the trigger leaves the row `SENT`, so `SENT` is not proof a bell rendered. `novu-step-failure-probe` (`jobs/notifications/novu-step-failure-probe.ts`) reads `GET /v1/notifications?channels=in_app` and adds one `SINGLE` `DEAD_LETTER` sibling, `<row>:stepfailed:<recipient hash>`, with `review:novu_step_failed: ...` for each failed in-app job whose transactionId `recipientTransactionId` reproduces. Never write to the parent, and never re-send it: Novu treats a repeated transactionId as a duplicate. A failure older than Novu's 24 h retention is lost (decision 16).
- There is no Novu webhook. Outbound webhooks are Team and Enterprise only, and `message.failed` does not cover in-app steps; do not add a receiver back.
- `firstAttemptAt` anchors the provider idempotency key (`stampFirstAttempt`). An automatic replay 23 h (`PROVIDER_REPLAY_WINDOW_MS`) or more after it dead-letters as `review:provider_acceptance_unknown`, because both Resend and Novu cache keys for 24 h.

## Dead-letter reasons (`lastError`)

- **Expected, never page, excluded from the ops digest and the Backlog tab of System health:** `policy:` (a recipient opted out after staging, e.g. `policy:audience_revoked`), `expired:` (a time-bound bell past its moment, discarded unsent: a reminder once its session started, `expired:session_started`; host-live once the session ended, `expired:session_ended`; `expiredBellReason`, `lib/novu/outbox.ts`, counted as `expired` in the relay summary), `suppressed:` (email address on `EmailSuppression`), `held:pre-launch` (the `EMAIL_DELIVERY_MODE` guard, `lib/email/held.ts`).
- **Actionable:** every `review:` reason — `review:erased_recipient` (a queued newsletter batch the provider may have seen held an erased address), `review:provider_acceptance_unknown`, `review:render_failed` (a required email whose template threw; fix the template, never replay), `review:batch_recipient_suppressed`. A terminal Novu refusal (`trigger_not_active`, workflow not found, `invalid_recipients`) splits into its own `DEAD_LETTER` row.
- A quota refusal (402) is not terminal either: it ends the generation (Novu caches a refusal under its key for 24 h), the row waits on the ladder with `lastError` `review:novu_quota_refused: ...` and dead-letters with that reason at the attempt cap. The relay starts no further wave that run and reports once, with retrying and exhausted counts (`reportQuotaRefusal`, fingerprint `novu-quota-refused`, through `captureThrottled`); a quota row is never also in the generic drain report, and an exhausted one is posted to ops chat; an inline 402 reports at most once a minute per instance.
- An auth failure (401/403, a missing or revoked key) is not terminal: the row retries until the attempt cap, then dead-letters once as exhausted. The relay passes `suppressSentry`, so the per-row `novu-trigger-exhausted` fingerprint never fires from `drain-notification-outbox`; search Sentry for the one per-run aggregate tagged `subsystem:novu op:drain-outbox` (level `warning` while rows retry, level `error` plus `outbox_dead_letter:true` on the tick a row dead-letters; the same tick posts to ops chat). The per-row fingerprint fires only from a direct `attemptTrigger` with `relay: true` and no `suppressSentry`, which no registered job does.
- Expected prefixes: `EXPECTED_REFUSAL_PREFIXES` (`lib/email/replay-policy.ts`), `EXPECTED_BELL_DEAD_LETTER_PREFIXES` (`lib/backoffice/queue-predicates.ts`).

## Quota math

The plan, its monthly run allowance and its activity retention are stated once, in `.claude/skills/billing-guardrails/references/novu.md`; confirm them in the Novu dashboard. Development **and** Production share the allowance; every bell recipient is one run. `MAX_BELL_AUDIENCE` (2,000) caps one announcement fan-out. The ops digest's "Novu runs" line counts the month's runs from `SENT` rows against `NOVU_MONTHLY_RUN_ALLOWANCE` (`lib/observability/ops-digest.ts`) and stands as an item from 80 percent. Keep Development testing small. The activity feed keeps days, not months, so `NotificationOutbox` is the audit trail.

## Announcements and quiet hours

- An announcement reaches inboxes only with `postToInbox` on create; the dialog shows the eligible count (`GET /api/announcements/audience`) and asks for confirmation. Staging takes no advisory lock; each post is keyed `announcement:<id>`. `linkUrl` is `http(s)` only (`schemas/announcements.ts`); `PATCH /api/announcements/[id]` parses a strict `UpdateAnnouncementSchema`; admins list every row through `GET /api/announcements/manage`.
- `event-seat-opened` (notify-me): stage with `stageSeatOpenedNotices` inside the releasing transaction (one `stageScopedPages` set per scope: an ORG_ONLY plan's bell carries the plan's organisation, any other is personal) and call `finishSeatOpenedNotices` after the commit. It ignores quiet hours on purpose.
- There are no maintenance bells. Live state is `components/banners/MaintenanceBanner.tsx` (`DEGRADED`) and the middleware page (`OFFLINE`).
- In-app quiet hours are removed. Only the consultant planning reminder (`lib/booking/week-nudge.ts`) reads `quietHours*` (22:00 to 08:00 when unset), for both its email and its bell.

## Settings and unsubscribe

- `PUT /api/novu/preferences` parses the strict `NotificationPreferenceUpdateSchema` (`schemas/user.ts`): an unknown key, a non-`HH:MM` time, an unknown zone or an empty quiet window is a 400. GET and PUT answer through `NotificationPreferenceSchema`.
- There is no marketing switch: marketing email and the newsletter follow the `MARKETING_COMMS` consent, and the panel links to Settings › Account › Data consent. The strict PUT rejects `marketingEmails` (the column is gone).
- The panel shows only the switches `receivableSwitches` (`lib/notifications/receivable.ts`) returns for the viewer's role. A new category, or an event sent to a new audience, updates that map, its test and the role table in `docs/notifications/02-workflows-and-api.md`.
- Panel saves are optimistic and share one mutation scope (serialized); never write a preference from a time input's `onChange`.
- The bell-header gear is overlaid at offsets measured on `@novu/react` 3.19.2: the ⋯ row starts 10 px below the popover top and the gear sits 8 px left of ⋯ (`components/notifications/NotificationInbox.tsx`). Recheck both on any Novu SDK upgrade.
- The bell's unread count reaches assistive technology only through the trigger's `aria-label`, fed by `UnreadReporter` from `renderBell`; the badge itself is `aria-hidden` and `bg-red-600` for AA contrast. Keep the visible count and the label in step if the bell markup changes.
- Both unsubscribe pages render bare, logo only: `/email/unsubscribe` is in `NO_CHROME_PREFIXES` (`lib/navigation/public-chrome.ts`) and the newsletter page is standalone HTML from `app/api/newsletter/unsubscribe/route.ts`.
- Erasure: queued email for an erased user is dead-lettered `policy:recipient_erased` and redacted, and every stored `recipient` becomes an `erased:<digest>` marker that no send or replay accepts, inside the erasure transaction (`scrubMailFootprintTx`); bells are dropped at send time by `unerasedRecipients` / `currentBellRecipients`. `EmailSuppression` survives erasure.
- The unsubscribe undo is `POST /api/notifications/resubscribe`, same-origin only (`isSameOriginRequest`), with no `GET`. Neither route's `GET` may ever write.
- An unsubscribe link signs the user and the email's category (`?u=&c=&t=`, `lib/email/unsubscribe.ts`); its `POST` writes only that category column, never `emailEnabled` or `allNotifications`, and a link without `c` changes nothing. Service mail (`SERVICE_EMAIL_LABEL`, `lib/notifications/required-notices.ts`: booking confirmation, payment link, receipt, refund processed or failed, cancellation, trial, subscription and class-session notices, the 24 h reminder) is required for the booking's or payment's own person through `serviceMailRequiredFor`; a host's or co-host's copy keeps its category. A new caller of the cancelled, trial lifecycle or session-completed email names its `attendeeUserIds`. Email and the bell share one switch per category; say so with `ONE_SWITCH` (`lib/notifications/switch-labels.ts`).

## Never

- Never call `novu.trigger` or the Resend SDK outside the outbox and `deliver()` (`lib/email/deliver.ts`); every send must pass the `EMAIL_DELIVERY_MODE` guard and the suppression check.
- Never store or read preferences in Novu: no `subscriber.data` flags, no `updateSubscriberPreferences`, no step `skip`, no native-mute UI. `npm run novu:check` fails on a leftover.
- Never `Sentry.capture*` per row in a relay loop. Collect failures and report once per run (the 5,000-a-month quota).
- Never use the global `prisma` inside `$transaction`.
- Never run `npm run novu:sync -- --env production` before the release promotion that carries the change: old production code still writes subscriber preferences.

## One-time operations (Novu)

None are pending. The native-mute reset, the subscriber PII scrub, the Production sync, In-App HMAC and the outbox recount were all done on 2026-11-08 (go-live skill, step 14). A new Novu environment needs `npm run novu:sync -- --env <env>`, two clean `npm run novu:check -- --env <env>` runs five minutes apart, and In-App HMAC enabled on its in-app integration. The drift check does not read that setting, so verify HMAC by behaviour: an inbox session (`POST /v1/inbox/session`) with no `subscriberHash` or a wrong one must answer 400, and the correct `computeSubscriberHash` value 201.

### Before the learner role sync

Before the Novu sync that follows the learner role rename, rewrite the staged document-share notices. A `NotificationOutbox` row staged before the deploy keeps `uploadedByRole: "CONSULTEE"` in its `payload`, the relay forwards the payload as stored, and the synced template (`lib/novu/templates/b2c.ts`, workflow `document-uploaded`) compares `payload.uploadedByRole == 'LEARNER'`, so the notice would name the expert as the uploader. There is no code alias for the old value, so the owner runs this once, in order:

1. Count, read-only (rows that are not `SENT` are the ones that can still send or be replayed):

   ```sql
   SELECT status, count(*) FROM "NotificationOutbox"
   WHERE "workflowId" = 'document-uploaded'
     AND status IN ('PENDING', 'RETRY', 'DEAD_LETTER')
     AND payload ->> 'uploadedByRole' = 'CONSULTEE'
   GROUP BY status;
   ```

2. If any count is above zero, update exactly those rows in one statement and check that the returned row count matches the sum of the counts. `transactionId` is a stored column and is not re-derived from the payload, so the dedupe key is unchanged:

   ```sql
   BEGIN;
   UPDATE "NotificationOutbox"
   SET payload = jsonb_set(payload, '{uploadedByRole}', '"LEARNER"')
   WHERE "workflowId" = 'document-uploaded'
     AND status IN ('PENDING', 'RETRY', 'DEAD_LETTER')
     AND payload ->> 'uploadedByRole' = 'CONSULTEE';
   COMMIT;
   ```

3. Run `npm run novu:sync -- --env <env>` and the two clean `npm run novu:check` runs.

No other stored payload carries a platform role value that a synced template compares: `uploadedByRole` is the only role-valued key a Novu template reads (the `role` keys on the collaborator and organisation notices are collaborator and organisation roles, not `PlatformRole`, and `cancelledByRole` is the lower-case `consultant`/`consultee` label). Rows already `SENT` are never re-sent. Stored role columns (`User.role`, `AppointmentParticipant.role` and the others) keep the value `CONSULTEE` in the database, which the Prisma client maps, so they need no update.

## Vendor configuration is not in the code

Code audits and tests cannot see what is set in the Resend, Novu or Netlify dashboards, and that is how these drifted unnoticed until 2026-11-07: missing Resend webhook events, unknown Production HMAC and leftover subscriber PII. Check them with the vendor MCPs or CLIs (`mcp__resend__list-webhooks`, `mcp__novu__get_workflows` plus `npm run novu:check`, the Netlify env reader, and the Resend CLI at `~/.resend/bin/resend`). The list to check is go-live checklist §4.1. Resend's one webhook subscribes to `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.complained`, `email.failed`, `email.suppressed`, `domain.updated` and `domain.deleted`. `contact.*` is not subscribed, because the app does not use Resend Contacts.

## Verify

`npx jest __tests__/notifications __tests__/email/unsubscribe.test.ts` (outbox, preferences single owner and strict PUT, the settings panel, the role map, templates, sync, unsubscribe and resubscribe) and `npx tsc --noEmit`. For a new event, `npm run novu:check` against Development (wait five minutes after a sync and require two clean runs).

`__tests__/db/notification-outbox.db.test.ts` runs against real Postgres (see the booking verification reference, §11) and pins policy SQL/JS parity, page dedupe, the terminal split and compare-and-set settles.

Relay fault drills run locally, never on a preview: previews refuse every relay and job run (`JOB_RUN_PRODUCTION_ONLY`), because only production runs jobs. Run `runNotificationDrainTick` (`jobs/notifications/drain-notification-outbox.ts`) against the disposable `localhost:5432/ci` Postgres with `NOVU_DEVELOPMENT_KEY` only, never the shared database URL, and set dummy `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`, because `lib/redis.ts` throws at import without them.

## Deprecated & Superseded Approaches

- The `clear-native-mutes` script and the `scrub-subscriber-pii` script were one-time cleanups that ran on Production on 2026-11-08 and are deleted. The relay's legacy guards (`review:legacy_delivery_format`, `review:legacy_broadcast`) are deleted too; a row with a `lastError` but no `firstAttemptAt` is now simply sent. The `NotificationOutboxKind` enum has no `BROADCAST` value.
