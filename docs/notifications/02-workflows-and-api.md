# Workflows and API Reference

## Novu Workflows Overview

All 113 event ids are defined in `lib/novu/workflows.ts` as the `NOVU_WORKFLOWS` constant, and every one is mapped to a family in `EVENT_FAMILY` (`lib/novu/templates/families.ts`). A unit test refuses an unmapped event. The event id is what application code triggers with; the Novu workflow that receives the trigger is the one that delivers the event's family, not a workflow with the event's name.

---

## Workflow families

The Novu plan in use caps the workflows per environment (the number is in the [Novu billing reference](../../.claude/skills/billing-guardrails/references/novu.md)), and the application has 113 events, so events are grouped into families — one per audience-and-opt-out combination — rather than given a workflow each. There are 16 families, delivered by 15 workflows (`WIRE_WORKFLOWS` in `lib/novu/templates/families.ts`): each family has a workflow under its own id, except `appointment` and `mentorship`, which share the workflow `subscription` ("Appointments and mentorships", tagged with both categories). `toWire` in `lib/novu/templates/index.ts` maps the triggered event id to its workflow and adds `payload.event`, and the workflow's body branches on that field with a Liquid `case`. Every family is in-app only, is synced with read-only preferences and no step conditions, and is gated by the server: the "Opt-out category" column is the `NotificationPreference` switch that `lib/novu/policy.ts` checks before a bell is staged (`none` means a system notice with no switch).

| Family ID        | Opt-out category | Events | Event ids                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------- | ---------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `appointment`    | appointments     | 21     | appointment-booked, appointment-partially-scheduled, appointment-cancelled, class-session-cancelled, class-makeup-scheduled, class-session-refunded, class-exit-available, session-outcome-proposed, session-outcome-reviewed, session-missed-recording, window-opened, appointment-rescheduled, appointment-reminder, session-host-live, appointment-completed, new-booking-request, chat-unread-digest, event-seat-opened, event-seats-sold, class-dates-low, class-dates-added |
| `session-media`  | appointments     | 7      | recording-available, recording-failed, recording-removed, recording-expiring, upload-closed, document-uploaded, document-reviewed                                                                                                                                                                                                                                                                                                                                                 |
| `payment`        | payments         | 4      | payment-link, payment-success, payment-failed, referral-credits-applied                                                                                                                                                                                                                                                                                                                                                                                                           |
| `refund`         | payments         | 6      | refund-requested, refund-processed, refund-failed, dispute-created, dispute-updated, dispute-resolved                                                                                                                                                                                                                                                                                                                                                                             |
| `payout`         | payments         | 4      | earnings-available, payout-processed, payout-failed, payout-clawback                                                                                                                                                                                                                                                                                                                                                                                                              |
| `referral`       | payments         | 2      | referral-bonus-earned, referee-welcome-bonus                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `mentorship`     | mentorships      | 4      | mentorship-started, mentorship-renewed, mentorship-ending, mentorship-unallocated-refunded                                                                                                                                                                                                                                                                                                                                                                                        |
| `trial`          | trials           | 4      | trial-session-scheduled, trial-session-completed, trial-session-cancelled, trial-refunded                                                                                                                                                                                                                                                                                                                                                                                         |
| `support-ticket` | support          | 5      | support-ticket-created, support-ticket-received, support-ticket-activity, support-ticket-update, support-ticket-response                                                                                                                                                                                                                                                                                                                                                          |
| `feedback`       | feedback         | 8      | feedback-received, moderation-report-outcome, platform-feedback-update, new-review-received, review-excluded-from-rating, product-review-received, product-review-replied, product-review-reminder                                                                                                                                                                                                                                                                                |
| `account`        | none             | 8      | account-security-notice, verification-status-changed, blog-submission-status, new-expert-application, moderation-warning, content-removed-notice, account-suspended, account-banned                                                                                                                                                                                                                                                                                               |
| `collaborator`   | appointments     | 10     | collaborator-invited, collaborator-terms-changed, collaborator-invite-expiring, collaborator-accepted, collaborator-declined, collaborator-withdrawn, collaborator-removed, collaborator-invite-expired, plan-cohost-joined, plan-cohost-left                                                                                                                                                                                                                                     |
| `platform`       | none             | 2      | general-announcement, compliance-deadline-alert                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `org-billing`    | orgBilling       | 12     | org-invoice-issued, org-invoice-paid, org-invoice-overdue, org-wallet-topup-confirmed, org-wallet-low, org-payout-completed, org-payout-failed, org-payout-reversed, org-payout-clawback, org-member-overage-timed-out, org-program-overage-due, org-contract-status-changed                                                                                                                                                                                                      |
| `org-membership` | orgMembership    | 10     | org-created, org-invite-sent, org-invite-accepted, org-role-changed, org-member-removed, org-deactivated, org-expert-removed, org-sso-provider-submitted, org-sso-provider-decided, org-sso-provider-deleted                                                                                                                                                                                                                                                                      |
| `org-program`    | orgProgram       | 6      | org-seat-assigned, org-seat-revoked, org-program-exhausted, org-program-cap-near, org-license-renewal-upcoming, org-data-export-ready                                                                                                                                                                                                                                                                                                                                             |

Three notices tell a person about something that happened while they were away. `upload-closed` (with the `UPLOAD_EXPIRED` or `UPLOAD_REJECTED` email) goes to the uploader when a sweep closes a recording upload or an abandoned product file, staged in the transaction of the closing CAS (`lib/storage/upload-closed-notice.ts`). `recording-expiring` goes to those of a recording's watchers the playback rule (`viewerPlaybackAccess`) still lets play it, a week before its retention deadline, with the `RECORDING_EXPIRING` email to its host only, from the last arm of `expire-recordings` (`lib/stream/recording-expiry-notice.ts`). `org-deactivated` (with the `ORG_DEACTIVATED` kind of the membership email, a required notice) goes to an organisation's other active `catalog.manage` members when an owner's delete keeps it as deactivated (`lib/enterprise/org-deactivated-notice.ts`). All three are left to the relays.

`org-program-exhausted` (with the `ORG_PROGRAM_EXHAUSTED` email) tells a sponsor's owners, maintainers and managers that its limit refused a member's booking, once per programme and period (`lib/payments/checkout/limit-refused-notice.ts`): the refusal rolled back, so it is staged after it, with one `IdempotencyRecord` claim per recipient shared by the bell and the email ([the rule](../finance/50-b2b/01-funding-rails-and-permutations.md#the-sponsor-hears-of-a-refusal)). A mentorship that no buyer can have, because its expert has no free time in the next 90 days, rings the named expert as `general-announcement` and emails them `MENTORSHIP_NO_FREE_TIME` (`lib/booking/no-free-time-notice.ts`), once and then at most once in any 7 days for all their plans. Both say the same words under one claim; the email follows the appointments switch, and one that does not render leaves the bell. Nobody else is told, an organisation's plan included, and the text never says that somebody tried. It is staged after the buyer's answer behind one `IdempotencyRecord` claim per expert, because the outbox's own dedupe key cannot count a rolling week. `org-invoice-paid` with `byCreditNote` says that an invoice is settled by credit note and how much money came for it, never that it was paid.

Three bells follow a digital product review, all in the `feedback` family and on the `feedbackAlerts` switch, with no email (`lib/digital-products/review-notices.ts`). Their payloads hold only ids, the product title and the link, never a rating, review or reply text, or a name, because an outbox row and a delivered bell outlive a staff removal, a delete and an erasure. `product-review-received` goes to the product's expert, or on an organisation's product to its active members whose role holds `catalog.manage`, staged in the transaction that creates the review; an edit, and the losing side of two concurrent creates, stage nothing. `product-review-replied` goes to the review's author, staged in the transaction that writes a reply where there was none; a replacement stages nothing, and the dedupe key keeps a cleared and rewritten reply to one bell. `product-review-reminder` goes once to a buyer who first opened a product 5 to 30 days ago and has not reviewed it, from the hourly `remind-product-reviews` job (`lib/digital-products/review-reminders.ts`), which stamps `DigitalProductPurchase.reviewReminderSentAt` with a conditional update and stages the bell only when the stamp changed a row; the relay delivers it. A purchase that crossed the 30-day bound unreminded in the last day is stamped as skipped, oldest first, and counted in the run's `expired`, with `expiredHasMore` when that pass filled its cap; either flags the run for attention. The new-review bell opens the product page at the review (`?review=<id>#review-<id>`), which the product's seller can open even when it is archived; the reply bell opens the product page; the reminder the buyer's library.

The `platform` family holds only `general-announcement` and `compliance-deadline-alert`. There are no maintenance bells: a live maintenance state is shown by the `DEGRADED` banner (`components/banners/MaintenanceBanner.tsx`) and the `OFFLINE` maintenance page in the middleware, and advance notice goes out as an announcement with the opt-in inbox post.

---

## Payload conventions

The Novu templates live in this repository (`lib/novu/templates/b2c.ts` and `org.ts`) and every one of them interpolates payload fields verbatim: `{{payload.dateTime}}`, `{{payload.amountFormatted}}`, `{{payload.planTitle}}`. Whatever this codebase puts in a field is therefore the exact text a customer reads in their inbox, so raw ISO timestamps, integer counts of paise and shouted enum members must never reach a field a template prints.

The rule the whole payload layer now follows is that **a template interpolates the unit-free field name and receives a value written for a person, while the machine-readable original travels beside it under the same stem with a unit suffix**. So `dateTime` carries `Sat, 6 Sep 2026 · 7:53 AM IST` and `dateTimeIso` carries `2026-09-06T02:23:35.600Z`; `amount` carries `₹55,679.48` and `amountPaise` carries `5567948`; `appointmentType` carries `consultation` and `appointmentTypeCode` carries `CONSULTATION`. A consumer that needs to compute or branch reads the suffixed field, and a template author never has to know which of two fields is safe to print.

Call sites do not perform any of this conversion themselves. Each `notifyX` function accepts an _input_ type — `AppointmentPayloadInput`, `PaymentSuccessInput`, `RefundInput` and so on — whose fields hold the values exactly as they are stored: an ISO string, an integer number of paise, the raw Prisma enum member. The trigger boundary in `lib/novu/service.ts` (and `lib/novu/org-workflows.ts` for the organisation workflows) converts them using the helpers in `lib/novu/humanize.ts` and sends the customer-facing shape. This keeps every notification consistent, and it means a new call site cannot forget to format anything.

### Dates render in the recipient's timezone

A date is only meaningful once you know whose clock it is on, so `formatNotificationDateTime` renders in the recipient's `User.timezone`, falling back to `Asia/Kolkata` when that column is unset or holds a zone Intl cannot resolve. The rendered string always names the zone it used, so nobody has to guess.

This has a consequence for the multi-recipient helpers. `triggerForMultiple` sends one payload to a list of subscribers, which means a single rendered date can be correct for at most one of them. Any workflow whose payload carries a date is therefore dispatched through `triggerForMultipleZoned` instead: it loads every recipient's zone in one query, groups the recipients by zone, and sends one payload per distinct zone. Both parties to a booking usually share a zone, so this is a single trigger in the common case and two in the cross-border one. The zone lookup is bounded by a short timeout and never throws — if it fails, every recipient is rendered in the platform default rather than the notification being lost.

Some payloads have no recipient whose zone could be used. An announcement is one payload for its whole audience, and an organisation invite is emailed to someone who does not have an account yet; both render in the platform default zone.

### Money is printed as money

Every amount reaching a notification is stored in integer minor units, and `formatNotificationMoney` renders it through `formatCurrencyAmount`, the platform's single paise-taking formatter. That formatter already knows the ISO 4217 decimal rules, so a zero-decimal or three-decimal currency is handled without the notification layer having an opinion. A payload never carries a bare integer in a field a template prints.

Money nevertheless arrives in two shapes. `PaymentSuccessPayload`, `PaymentFailedPayload` and `RefundPayload` send `amount` as the localised figure with the symbol stripped (`55,679.48`), leave `currency` as the ISO code, and carry the symbol-bearing string as `amountFormatted`. The current templates print `amountFormatted`; the bare `amount` is a leftover from templates that once printed the currency code beside it and can be retired when those payloads are next touched. Every other money payload — `PayoutPayload`, `DisputePayload`, the referral payloads and the organisation ones — keeps the symbol in `amount`, because nothing prints a currency code beside it.

The stripping is done by `formatCurrencyAmountBare`, which removes the currency part from the currency formatter's own output rather than configuring a second formatter, so the grouping, locale and subunit rules cannot drift between the two shapes.

### Enums become labels, and a plan is named by its title

`cancelledByLabel` does the same job for the cancellation payload. The live `appointment-cancelled` template reads "{{cancelledBy}} cancelled the {{appointmentType}} session for {{planTitle}}. Reason: {{reason}}", so this field opens the sentence and every branch of it is capitalised. One payload reaches both parties at once, which is why the field names the person rather than describing them — "Your expert" would be false for the expert reading their own copy. It therefore renders "Sarah Chen", or "The platform" for a system-driven cancellation, and the raw discriminator moves to `cancelledByRole` for any template that wants to branch on who acted.

That template also ends on "Reason: ", which an absent value left dangling on a colon, and the moderation paths were passing the raw enum member `MODERATION` to a person it had just been used against. `cancellationReasonLabel` makes `reason` a required field on the wire payload: an exact `CancellationReason` member becomes a clause ("a moderation decision on this account"), free text a user typed passes through verbatim, and nothing at all becomes "No reason given". The enum table is exhaustive, so a reason added to the schema without copy fails the build rather than reaching an inbox as its own identifier.

`appointmentTypeLabel` maps `AppointmentsType` to the noun phrase a sentence needs — `consultation`, `mentorship session`, `webinar`, `class`, `trial session` — and accepts both the Prisma enum member and the lower-case literals some booking paths already used, so the two sources cannot drift apart. `planTitle` is always the plan's own title. Where a plan row genuinely cannot be read, `planTitleOrSessionLabel` substitutes the capitalised session label rather than a developer placeholder; the three call sites that used to send `"N/A"` and the one that sent `"Unknown"` were naming, to the customer, the very thing that had just been cancelled or moved.

### A reschedule sentence always completes

The `appointment-rescheduled` template renders a "from X to Y" sentence, and four of the six reschedule outcomes have no destination time — a plain release hands the slots back to the expert's queue precisely so that no new time exists yet. `AppointmentRescheduledInput` keeps a discriminated union, so a caller still cannot construct a `MOVED` or `PROPOSED` outcome without both timestamps. The wire payload, however, declares `newDateTime` as required and the trigger boundary fills it with a phrase when there is no instant to render: "a new time your expert will confirm" for a release, and "the time it was already booked for" for a declined, withdrawn or expired proposal. The blank-blank sentence is therefore unrepresentable from either direction. The in-app template in `lib/novu/templates/b2c.ts` now branches on `outcome`, so each of the six outcomes (`MOVED`, `PROPOSED`, `RELEASED`, `DECLINED`, `WITHDRAWN` and `EXPIRED`) reads as its own sentence rather than reusing the "from … to …" shape. A released trial has no one to set a new time, so `endsText` says that it ends in 7 days and anything paid goes back.

### An expired proposal tells both parties the original time stands

The reschedule expiry sweep restores the booking when nobody answered a proposal, and it tells both parties through a sixth outcome, `EXPIRED`, on the existing `appointment-rescheduled` event rather than through a new Novu workflow. The in-app body reads "The proposed new time for your {{appointmentType}} for {{planTitle}} expired, so your original time stands", followed by the restored time when `oldDateTime` is present, and the trigger boundary fills `newDateTime` with "the time it was already booked for", as it does for a declined or withdrawn proposal. The email twin, `APPOINTMENT_RESCHEDULED`, uses the subject "Your {type} keeps its original time", where `{type}` is the human session label. Both the bell and the email are sent by `notifyRescheduleRestored` in `lib/booking/reschedule-outcome-notice.ts`, which the withdraw notice also uses; it awaits both triggers, never throws, and sends nothing when no slot actually came back.

## Workflows by Category

The family table above is the complete list of events. The sections below give the trigger function, recipients and payload for the most-used ones.

### Appointment Lifecycle

| Workflow ID                       | Trigger Function                                          | Recipients   | Payload Type                           |
| --------------------------------- | --------------------------------------------------------- | ------------ | -------------------------------------- |
| `appointment-booked`              | `notifyAppointmentBooked(userIds[], payload)`             | Both parties | `AppointmentBookedPayload`             |
| `appointment-cancelled`           | `notifyAppointmentCancelled(userIds[], payload)`          | Both parties | `AppointmentCancelledPayload`          |
| `appointment-rescheduled`         | `notifyAppointmentRescheduled(userIds[], payload)`        | Both parties | `AppointmentRescheduledPayload`        |
| `appointment-reminder`            | _(cron job)_                                              | Both parties | `AppointmentPayload`                   |
| `session-host-live`               | `stageHostLiveBell(occurrenceId)`                         | Paid seats   | `SessionHostLivePayload`               |
| `appointment-completed`           | `notifyAppointmentCompleted(userIds[], payload)`          | Both parties | `AppointmentPayload`                   |
| `appointment-partially-scheduled` | `notifyAppointmentPartiallyScheduled(userIds[], payload)` | Learner only | `AppointmentPartiallyScheduledPayload` |

The last of these is the only appointment workflow addressed to one party. It fires alongside `appointment-booked` when an expert accepts a partial allocation, because the sessions that were placed are a real booking and already read as one; what the learner would otherwise never learn is that the rest of the plan has no times yet. Its payload extends `AppointmentPayload` with `placedSessions`, `requiredSessions` and `unplacedSessions`, all whole sessions, all derived at the moment of allocation and none of them stored. Like every other event here, it is an application-side id: the Novu workflow that carries it is its family (`appointment`), and `npm run novu:sync` provisions the family from `lib/novu/templates/`. A family missing from the environment dead-letters the outbox row with Novu's terminal refusal instead of failing the allocation, and `npm run novu:check` exists to catch that drift before it happens.

`appointment-reminder` rings in three windows from the reminder job (sessions 23 to 25 hours, 45 to 75 minutes and 5 to 21 minutes ahead), each deduped per session, start time and window (`reminderKey`, `lib/notifications/reminder-key.ts`), so a moved session is reminded again for its new time. The sweep stages a session's bell and email in one transaction that first rereads the occurrence (`reminderStillDue`, `lib/notifications/reminder-due.ts`), so a move or cancel that commits after the cohort read stages nothing for the old time, and a retry of a reminder whose start has since changed is dead-lettered as `policy:reminder_superseded` by the bell attempt and the email relay instead of sent. This holds for every recipient, co-hosts included, and for a webinar or class it reaches only paid seats. `session-host-live` is staged by `stageHostLiveBell` (`lib/meetings/host-live.ts`) when the host's lobby reports a successful call join through `POST /api/meetings/[meetingId]/host-live` (plan host only; a co-presenter or an attendee gets 403); an `IdempotencyRecord` claim on the occurrence (scope `meeting.host-live`) makes it ring once per session, to the paid seats only. Each paid seat's bell carries that seat's own organisation scope (`AppointmentParticipant.organizationId`, null for a personal seat), so a sponsored attendee of a public webinar sees it under the sponsor and a self-paying attendee of an organisation's webinar sees it as personal; a 1:1 booking keeps the appointment's scope. It stages one outbox set per scope (`stageScopedPages`), one row per 100 recipients, because one attempt sends at most 100, and attempts every row after the response. Both are optional `appointments` notices. See [the attendee comms decision](../decisions/2026-11-07-attendee-comms.md).

`event-seat-opened` is the notify-me notice for a sold-out webinar or class. `stageSeatOpenedNotices` (`lib/booking/event-waitlist.ts`) stages its bells inside the transaction that freed the seat, one outbox set per notification scope (`stageScopedPages` in `lib/novu/scoped-pages.ts`), and `finishSeatOpenedNotices` attempts them after the commit. A waiter holds no seat yet, so an organisation-only plan's bell carries that organisation's scope and every other plan's bell is personal. The payload is `planTitle`, `eventLabel` and `checkoutUrl`, and the bell links straight to checkout. With `datesSet` the same bell and email say that a class published without times now has them all: `stageClassDatesSetNotices` stages it in the allocation that places the last missing session, only for rows still `WAITING`, so planning the class again tells nobody twice. With `passedOver` the bell tells a waiter why the seat that opened is not for them; that bell is personal, links to their alerts and has no email. It is an optional `appointments` notice, and it ignores quiet hours: bells are in-app only, and holding back some waiters' notices would hand the seat to the others in a first-to-pay race. Its email twin is `EVENT_SEAT_OPENED`. See [the event seat waitlist decision](../decisions/2026-11-07-event-seat-waitlist.md).

```mermaid
sequenceDiagram
    participant BL as Business Logic
    participant NS as Novu Service
    participant NC as Novu Cloud
    participant C as Expert
    participant U as Learner

    BL->>NS: notifyAppointmentBooked([expertId, learnerId], payload)
    NS->>NC: trigger workflow "subscription" with payload.event = "appointment-booked"
    NC-->>C: In-app bell
    NC-->>U: In-app bell
```

**Session-outcome notices.** When the outcome sweep writes a verdict that moves money or a record against someone (`HOST_ABSENT`, `CUT_SHORT` or `LEARNER_ABSENT`), the verdict is only proposed: its money effect waits for a 48-hour report window from `outcomeAt` (`OUTCOME_REPORT_WINDOW_HOURS`, `lib/booking/misses.ts`). Both sides hear about it at once through `session-outcome-proposed`, a bell and the `SESSION_OUTCOME_PROPOSED` email to every host (`sessionHostUserIds`) and every live learner seat. The words come from one pure function, `proposedNoticeCopy` (`lib/booking/outcome-notice-copy.ts`), so the bell and the email say the same thing. Each notice states:

- what the platform recorded;
- when the window closes, in the recipient's own zone;
- what happens if nobody replies;
- a link that opens the recipient's own support request page for the booking on a no-show report about that session (`?intent=NO_SHOW&occurrence=<id>`, built by `reportHref` in `lib/booking/outcome-notices.ts`).

A worked example: a learner in Kolkata whose expert never joined a ₹1,500 consultation recorded at 11:45 UTC on Monday 23 November reads "We'll refund ₹1,500.00 automatically after Wed, 25 Nov 2026 · 5:15 PM IST, or sooner if you confirm the expert didn't join." The expert, in New York, reads the same close as "Wed, 25 Nov 2026 · 6:45 AM EST", and is told the miss is added to a reliability record "which only you and our team see". A learner's notice never mentions a strike. There is no reminder before the window closes.

The notices are read and rendered before the verdict's transaction (`prepareProposedOutcomeNotices`), staged inside it only when its compare-and-set moved the row (`stageOutcomeNotices`: one insert for the bells, one row per email), and attempted after the commit. If they cannot be prepared (a recipient read times out, or an email the recipient would receive fails to render, which `prepareSessionOutcomeNoticeEmails` turns into an error rather than a per-row Sentry event), `decideSlotOutcome` defers the session (`notices-unprepared`) and writes nothing, so `outcomeAt` and the report window start only on the pass that stages the notices; the failure is reported once per run. A session still deferred six hours after its record settled (`NOTICES_UNPREPARED_ESCALATE_HOURS`) is named in one standing finding per run (`reportNoticesUnprepared`), so a failure that never clears reaches ops instead of leaving sessions undecided in silence. The learners told are the seats that held the session: a seat taken after it started is not a party to it (`seatHeldSession` in `lib/booking/seat-session.ts`, the rule that also decides whose report counts), and a refund is promised only for a payment the void settlement would refund for that seat (`seatSessionClaim`, the same rule `settle-cancelled-sessions` applies) and that no live refund under the session's key has already paid (`sessionRefundSpent`); a seat ops already refunded for the session reads "this session has already been refunded", or "a refund for this session is already being processed" while that refund is still `PENDING`. A webinar host's notice states the same conditions for the room as a whole: "each seat booked before the session started is refunded automatically 14 days later. A seat already refunded for it, or whose payment our team still has to check, is left out. If anyone disputes this in time, our team decides instead." A learner's refund line names where the refund goes, from that seat's own payment legs (`refundDestinationOf`): a card or referral-credit leg is refunded to the learner, and a wallet, invoice-accrual or licence leg is returned to the organisation that paid for the seat ("we'll return it to your organisation, which paid for your seat, automatically"). Each bell is keyed `session-outcome-proposed:<occurrence>:<outcomeAt>:<user>`, so a person gets one per verdict. A class or webinar seat's bell, proposed or reviewed, carries that seat's own organisation scope (`AppointmentParticipant.organizationId`, null for a personal seat), as `session-host-live` does; a host's bell and both bells of a 1:1 booking carry the appointment's. When ops change a negative verdict to anything else through `session.set-outcome`, both sides get one short `session-outcome-reviewed` notice and the `SESSION_OUTCOME_REVIEWED` email ("We've reviewed your session"), staged in the overturn's transaction by `setSessionOutcome` (`lib/backoffice/session-outcomes.ts`). Later effects reuse what exists: the learner's `refund-processed` bell when the refund lands, and the expert's strike only on their own dashboard card. Both events are optional `appointments` notices, and their payload is `SessionOutcomeProposedPayload` or `SessionOutcomeReviewedPayload` in `lib/novu/workflows.ts`. See [the report window decision](../decisions/2026-11-23-session-outcome-report-window.md).

**Free bookings and request decisions.** A free booking notifies like a paid one, minus the receipt. A booking that checkout confirms itself (₹0, organisation-funded or mock) gets the booked notice from the checkout commit (`stageOneToOneNoticeTx` / `stageSeatNoticeTx`, `lib/payments/checkout/booked-notice.ts`); a paid booking gets it from the capture (`lib/payments/webhooks/staged-emails.ts`, `lib/payments/webhooks/handlers.ts`). On an organisation-funded rail the learner's booked bell is a trigger of its own carrying `paidBy`, and their email a line, "Booked by <organisation> — nothing for you to pay."; the hosts' copy has neither, and a learner who owes an extra amount over the programme's limit gets neither. A mentorship bought before any session is placed rings `appointment-booked` with `subscribed` to its expert alone ("<learner> subscribed to <plan> — schedule their sessions."), and sends them the `APPOINTMENT_BOOKED` email in its subscriber form, keyed `mentorship-bought:<paymentId>` on both the capture and the checkout rails. A free consultation the expert approves gets the same booked notice in the approval commit (`stageApprovedRequestNoticeTx`), rendered before it opens. Every decline of a consultation or mentorship request tells the buyer once, by an `appointment-cancelled` bell and an `APPOINTMENT_CANCELLED` email with `declined`, required as `REQUEST_DECLINED`: each decline door calls `stageDeclineTx` (`lib/booking/decline-notice.ts`) in the reject commit, which stamps the refund owed and stages the notice from that plan. The notice is referenced by the request (`request:<id>`), so a request declined before it was ever scheduled is told too, with no session time. Its link opens the buyer's own side (`/dashboard/go/client/appointments`), or the organisation's bookings when the appointment is organisation-funded, never `auto`, which would open a buyer who is also an expert on their hosted calendar. Its money line (`declinedRequestMoneyText`, `lib/notifications/refund-wording.ts`) promises only what the reject commit makes true, because every refund, credit or organisation-balance restoration runs after it: "You were not charged for this request.", "The credits you used will be returned to your account.", "You were not charged; the amount will go back to your organisation's balance." or "A refund is due and will be processed. We will email you a receipt with the amount once it is confirmed." It never quotes an amount; the refund's own receipt carries the confirmed one. A mentorship approval keeps its existing `mentorship-started` notice, because a mentorship is settled before it can be approved. See [bookable times](../booking/03-interval-math-and-calculations.md), decision 8.

**AppointmentPayload fields**: `appointmentId?`, `appointmentType` (label), `appointmentTypeCode?` (raw enum), `expertName`, `learnerName`, `planTitle`, `dateTime?` (recipient-zone), `dateTimeIso?`, `dashboardUrl`. Callers pass `AppointmentPayloadInput`, which holds the raw enum and an ISO instant.

**AppointmentCancelledPayload** extends AppointmentPayload with: `reason` (required — a clause, or "No reason given"), `cancelledBy` (a capitalised name, or "The platform"), `cancelledByRole?` (the raw discriminator). Callers pass `AppointmentCancelledInput`, whose `cancelledBy` is still `"expert" | "learner" | "system"`.

**AppointmentRescheduledPayload** extends AppointmentPayload with: `outcome` (`MOVED`, `PROPOSED`, `RELEASED`, `DECLINED`, `WITHDRAWN` or `EXPIRED`), `oldDateTime?`, `oldDateTimeIso?`, `newDateTime` (required — a phrase when the outcome has no destination time), `newDateTimeIso?`, `respondBy?` and `respondByIso?` (a proposal's lapse time, in the recipient's zone), and `movesText?` with `movedCount?` (a class series move: every moved session as "old → new", at most ten and then "and N more", built per recipient zone by `sessionMovesText` in `lib/novu/service.ts`). A move of chosen class sessions also sets `onlySessions` (the notice says the other sessions stay) and, for a learner who paid for a moved session, `shareBack` (its share may be taken back until it starts). Callers pass `AppointmentRescheduledInput`, whose `RescheduleOutcomeFields` union still forbids a destination time on the outcomes that have none; they pass `respondBy` and `moves` as ISO strings.

An extra session of a class or mentorship (`lib/booking/extra-session-doors.ts`) reuses three notices. Adding one rings `appointment-booked` for the confirmed learners, and for the expert and co-hosts who did not add it; it is optional and has no email. Cancelling one rings `appointment-cancelled`, required for the learners (`CANCELLED_BY_HOST`), with the cancelled email. Moving one rings `appointment-rescheduled` with the old and the new time, required for the learners (`EVENT_MOVED`), with the rescheduled email. It has no dedupe key, so a second move between the same two times is told again. Every link opens the class or mentorship, because an extra has no page of its own.

`appointment-completed` also tells the learners and the team that a host ended a class early. `endedEarlyText` then says how many sessions ran and what comes back, and replaces the body; the learners' copy is required (`CANCELLED_BY_HOST`), with the completed email.

A series move (`retimeClassSeries`, `lib/booking/class-retime.ts`) sends one notice per seat holder, not one per session. The bell lists the moves in `movesText`, and the `APPOINTMENT_RESCHEDULED` email lists the same rows (`shownMoves`, `lib/booking/session-moves.ts`, keeps the two at ten) with a button that opens the booking itself. A reschedule proposal's bell ends "Please review it by {respondBy}, or the original time stands", and its email names the same time.

---

### Payment Events

| Workflow ID        | Trigger Function                                                    | Recipients          | Payload Type            |
| ------------------ | ------------------------------------------------------------------- | ------------------- | ----------------------- |
| `payment-success`  | `notifyPaymentSuccess(userId, payload)`                             | Payer (learner)     | `PaymentSuccessPayload` |
| `payment-failed`   | `notifyPaymentFailed(userId, payload)`                              | Payer (learner)     | `PaymentFailedPayload`  |
| `refund-processed` | `notifyRefundProcessed(userId, { refundRowId, ...payload }, opts?)` | Recipient (learner) | `RefundPayload`         |
| `refund-requested` | `notifyRefundRequested(adminUserIds[], payload)`                    | Admin team          | `RefundPayload`         |

**PaymentSuccessPayload**: `amount` (symbol-free figure), `amountFormatted` (with symbol), `amountPaise`, `currency`, `expertName`, `appointmentType` (label), `appointmentTypeCode?`, `planTitle`, `receiptUrl?`, `dashboardUrl`. Callers pass `PaymentSuccessInput`, whose `amount` is an integer number of paise.

**PaymentFailedPayload**: `amount` (symbol-free figure), `amountFormatted` (with symbol), `amountPaise`, `currency`, `expertName`, `appointmentType` (label), `appointmentTypeCode?`, `planTitle?`, `failureReason`, `retryUrl?`. Callers pass `PaymentFailedInput`.

**RefundPayload**: `amount` (symbol-free figure), `amountFormatted` (with symbol), `amountPaise`, `currency`, `reason?`, `appointmentType?` (label), `appointmentTypeCode?`, `expertName?`, `dashboardUrl`. Callers pass `RefundInput`.

---

### Support Tickets

| Workflow ID               | Trigger Function                                                   | Recipients                     | Payload Type           |
| ------------------------- | ------------------------------------------------------------------ | ------------------------------ | ---------------------- |
| `support-ticket-created`  | `notifySupportTicketCreated(staffUserIds[], payload)`              | Staff team                     | `SupportTicketPayload` |
| `support-ticket-activity` | `notifySupportTicketActivity(staffUserIds[], payload, dedupeKey?)` | Assignee, else all STAFF/ADMIN | `SupportTicketPayload` |
| `support-ticket-update`   | `notifySupportTicketUpdate(userId, payload)`                       | Ticket author                  | `SupportTicketPayload` |
| `support-ticket-response` | `notifySupportTicketResponse(userId, payload)`                     | Ticket author                  | `SupportTicketPayload` |

`support-ticket-activity` is the ops side of a ticket — the customer replied or reopened — and is its own event rather than reusing `support-ticket-update`, so staff can later digest or throttle it without touching the ticket owner's bell.

**SupportTicketPayload**: `ticketId`, `reference?` (e.g. `FAM-2026-000007`), `ticketTitle`, `status?` (a sentence fragment, e.g. "in progress"), `statusCode?` (the raw enum), `userName?` (the customer, on the ops-facing workflows), `activity?` (`"replied" | "reopened"`, on `support-ticket-activity`), `message?`, `respondedBy?`, `dashboardUrl`

---

### Feedback and Reviews

| Workflow ID           | Trigger Function                                  | Recipients | Payload Type      |
| --------------------- | ------------------------------------------------- | ---------- | ----------------- |
| `feedback-received`   | `notifyFeedbackReceived(adminUserIds[], payload)` | Admin team | `FeedbackPayload` |
| `new-review-received` | `notifyNewReview(expertUserId, payload)`          | Expert     | `ReviewPayload`   |

**FeedbackPayload**: `feedbackId`, `userName`, `category?`, `message`, `dashboardUrl`

**ReviewPayload**: `reviewerName`, `rating`, `comment?`, `planTitle?`, `dashboardUrl`

---

### Trial Sessions

| Workflow ID               | Trigger Function                                                                                                  | Recipients   | Payload Type   |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------ | -------------- |
| `trial-session-scheduled` | `prepareTrialScheduledBells([...])` before the transaction, `stagePreparedBells(tx, bells)` inside it             | Both parties | `TrialPayload` |
| `trial-session-completed` | `prepareTrialCompletedNotice(args)` before the transaction, `stageTrialCompletedNotices(tx, args, pre)` inside it | Both parties | `TrialPayload` |
| `trial-session-cancelled` | `stageTrialCancelNotice(tx, notice, pre)` on the cancel's transaction                                             | Both parties | `TrialPayload` |

**TrialPayload**: `expertName`, `learnerName`, `planTitle`, `dateTime?` (recipient-zone), `dateTimeIso?`, `status` (label), `statusCode?`, `dashboardUrl`, `continueWith?`. Callers pass `TrialInput`.

A completed trial is announced by `stageTrialCompletedNotices` (`lib/booking/trial-completed-notice.ts`), which both completion paths call inside their completing transaction (the trial route and the auto-complete sweep), so a failed write, or a learner email that cannot be rendered, rolls the completion back for a retry. The learner's bell carries `continueWith` (the expert's name), reads "Continue with {expert}", and opens the plan's checkout page; the learner also gets the `TRIAL_COMPLETED` email with the same heading and button. The expert gets a bell only, which names the learner, and no email.

---

### Mentorships

The event ids, function names and payload type keep the older word "subscription": staged outbox rows and dedupe keys store the ids.

| Workflow ID          | Trigger Function                                              | Recipients | Payload Type              |
| -------------------- | ------------------------------------------------------------- | ---------- | ------------------------- |
| `mentorship-started` | `notifyMentorshipStarted(userId, payload)`                    | Learner    | `MentorshipPayload`       |
| `mentorship-renewed` | `notifyMentorshipRenewed(userId, payload, dedupeKey?, opts?)` | Learner    | `MentorshipPayload`       |
| `mentorship-ending`  | `notifyMentorshipEnding(userId, payload, dedupeKey, opts?)`   | Learner    | `MentorshipEndingPayload` |

**After a booking, and near a mentorship's end.** The hourly job `learner-follow-ups` (`lib/booking/learner-follow-ups.ts`) sends two optional notices, each once per booking:

| Notice                                       | When                                                                  | Never sent                                            |
| -------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------- |
| `REVIEW_REQUEST`, by email                   | 1 to 7 days after the last session, once attendance is known          | After a no-show, a cancel, a bank dispute or a review |
| `mentorship-ending`, in the app and by email | From 7 to 3 days before the plan ends; a plan under 14 days gets none | Once renewed, or under a bank dispute                 |

They follow the learner's switches, quiet hours and waking hours (08:00 to 21:00). An `IdempotencyRecord` per booking and learner keeps each to once, and a late run sends nothing.

**MentorshipPayload**: `mentorshipId?`, `planTitle`, `expertName`, `learnerName?`, `dashboardUrl`, and `cycleOrdinal?`, `remainingSessions?`, `nextBatch?`. The `mentorship-started` event is staged by `stageMentorshipStartedTx` (`lib/booking/mentorship-started.ts`) in the transaction of the plan's first approval, by the allocator in every mode or by the detail PATCH approve, with the dedupe key `sub:<mentorshipId>:started`, together with the subscriber's required `MENTORSHIP_STARTED` email; its link is the learner's bookings page, the organisation's appointments for an organisation-funded plan. The first approval is read from the plan's status history after the transaction's own write (exactly one row into `APPROVED`, none out of it), so a re-allocation or a whole-plan reschedule approved again stages neither. The `mentorship-renewed` event reads "<plan> is ready for its next sessions: <expert> can now schedule your next M sessions (R left)", a sentence true whether or not the last session is verified yet (a parking verdict closes the cycle too); it is staged by `settleMentorshipCycle` (through `stageBell`, on the transaction only) in the transaction of the outcome sweep's verdict that closes the cycle while the allocate page would place a batch now (`placeableNow > 0`: never while a released session waits for its new time), with the dedupe key `sub:<mentorshipId>:cycle:<n>`, together with the subscriber's required `MENTORSHIP_RENEWED` email, and both are attempted after commit. With Novu unconfigured in production, the sweep reports the waiting bell once per run (`session-outcome-sweep.novu-unconfigured`), not once per plan. The bell and the email are once per plan week: before staging either, the verdict's transaction claims an `IdempotencyRecord` (scope `subscription-cycle-notice`, key `sub:<mentorshipId>:cycle:<plan week of the last delivered session>`, the bell's dedupe key), and a lost claim stages nothing. The ops outcome door's ruling that a session was delivered stages the same notice under the same claim. A second session placed and held in the same week sends nothing more; a closure in a later week sends the next notice. When the next batch is zero (the plan's scheduling window has ended) no cycle notice is staged; the plan-end settlement's refund notice follows. `npm run novu:sync` must run after the step body ships.

---

### Expert-Specific

| Workflow ID                   | Trigger Function                                                                                                                                                                                                                                                         | Recipients | Payload Type                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- | ----------------------------- |
| `new-booking-request`         | `prepareNewBookingRequestBell(expertUserId, payload)`, staged in the request's transaction by `lib/booking/request-notices.ts`, with a copy per operator of the paying organisation; `notifyRequestExpiringSoon` and `notifyUnscheduledMentorshipNudge` are its variants | Expert     | `BookingRequestPayload`       |
| `verification-status-changed` | `notifyVerificationStatusChanged(expertUserId, payload)`                                                                                                                                                                                                                 | Expert     | `VerificationPayload`         |
| `blog-submission-status`      | `stageBlogStatusNotice(tx, …)` (`lib/blog-submissions/status-notice.ts`) on the transaction of the status change                                                                                                                                                         | The author | `BlogSubmissionStatusPayload` |
| `earnings-available`          | `stageEarningsAvailableBells(tx, …)` inside the `release-earnings` claim; one per expert per IST day                                                                                                                                                                     | Expert     | `EarningsAvailablePayload`    |
| `payout-processed`            | `notifyPayoutProcessed(expertUserId, payload)`                                                                                                                                                                                                                           | Expert     | `PayoutPayload`               |
| `payout-failed`               | `notifyPayoutFailed(expertUserId, payload)`                                                                                                                                                                                                                              | Expert     | `PayoutPayload`               |
| `payout-clawback`             | `stageClawbackNotice(tx, …)` inside the clawback journal's transaction                                                                                                                                                                                                   | Expert     | `PayoutClawbackPayload`       |

**BookingRequestPayload**: `learnerName`, `planTitle`, `appointmentType` (label), `appointmentTypeCode?`, `requestedDateTime?` (recipient-zone), `requestedDateTimeIso?`, `dashboardUrl`. Callers pass `BookingRequestInput`.

**VerificationPayload**: `status`, `reason?`, `dashboardUrl`

**BlogSubmissionStatusPayload**: `status` (`CHANGES_REQUESTED`, `APPROVED`, `DECLINED` or `PUBLISHED`), `title` (the article's), `message?` (staff's feedback, cut at 200 characters; absent once published), `dashboardUrl` (the expert's writing page, or the article once published). The same four changes send the `BLOG_SUBMISSION_STATUS` email with the whole feedback; a submission sends the author nothing. Both are required notices.

**EarningsAvailablePayload**: `amount` (formatted), `amountPaise`, `currency`, `dashboardUrl`. The amount is the share less refunds of the earnings the first run of the IST day released; the outbox key `earnings-available:<expertProfileId>:<IST day>` stops a second bell that day. Not staged while `ENABLE_LIVE_PAYOUTS` is off.

**PayoutPayload**: `amount` (formatted), `amountPaise`, `currency`, `payoutId?`, `dashboardUrl`. Callers pass `PayoutInput`.

**PayoutClawbackPayload**: `eventKind` (`RAISED`, `OFFSET_RESERVED`, `OFFSET_RELEASED` or `VOIDED`), `amount` (formatted), `payoutId`, `dashboardUrl`. `org-payout-clawback` carries the same payload to the organisation's billing roster. Only `RAISED` also emails (`ClawbackNoticeEmail`).

---

### Admin / System

| Workflow ID              | Trigger Function                                                                                                                                                                                              | Recipients                                              | Payload Type               |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | -------------------------- |
| `general-announcement`   | `POST /api/announcements` with `postToInbox: true`; a plan session the expert dropped or missed (`stagePlanSessionNotices`); a mentorship that can't be bought for want of free time (`tellExpertNoFreeTime`) | Every eligible user; both sides of the plan; the expert | `AnnouncementPayload`      |
| `new-expert-application` | `notifyNewExpertApplication(adminUserIds[], payload)`                                                                                                                                                         | Admin team                                              | `ExpertApplicationPayload` |

**AnnouncementPayload**: `title`, `content`, `linkUrl?`, `linkText?`

An announcement reaches inboxes only when the admin ticks "Also post to every user's notification inbox" on create (`postToInbox`, default off, not stored). The create transaction reads the audience through `bellAudience` (`lib/novu/policy.ts`: verified, not banned, not erased, and allowed by the master switch and the In-App switch; the family has no category) and stages it with `stagePages` (`lib/novu/outbox.ts`) as `MULTI` rows of at most 100 recipients, keyed `announcement:<id>:page:<n>` with `entityRef` `announcement:<id>`. The first five pages are attempted after the response and the relay sends the rest; every attempt rechecks policy. A post is refused for an inactive or not-yet-live announcement, and for more than `MAX_BELL_AUDIENCE` (2,000) candidate users. Before posting, the dialog reads `GET /api/announcements/audience` (`announcements.manage`; returns `{ eligible, cap }`, with `eligible: null` over the cap). The staging takes no advisory lock: each post is keyed `announcement:<id>`, which is unique per create, so a repeated request cannot stage a second set of rows and the admin must confirm the count, since each recipient uses one Novu workflow run. Edits and deletes never re-post or recall a sent bell; they change only the banner. A link must be `http(s)`: create and edit both validate `linkUrl` (`schemas/announcements.ts`), and `PATCH /api/announcements/[id]` parses its body with a strict `UpdateAnnouncementSchema`. Admins list every announcement, including inactive ones, through the uncached `GET /api/announcements/manage` (admin-only), which `components/dashboard/shared/AnnouncementsPage.tsx` uses.

**ExpertApplicationPayload**: `applicantName`, `applicantEmail`, `dashboardUrl`

---

### Disputes, Recordings

| Workflow ID           | Trigger Function                               | Recipients                | Payload Type       |
| --------------------- | ---------------------------------------------- | ------------------------- | ------------------ |
| `dispute-created`     | `notifyDisputeCreated(userIds[], payload)`     | The buyer                 | `DisputePayload`   |
| `dispute-resolved`    | `notifyDisputeResolved(userIds[], payload)`    | The buyer                 | `DisputePayload`   |
| `recording-available` | `notifyRecordingAvailable(userIds[], payload)` | The seats playback admits | `RecordingPayload` |

**DisputePayload**: `disputeId?`, `amount` (formatted), `amountPaise`, `currency`, `reason?`, `outcome?` (`disputeOutcomeWords`), `expertName?`, `learnerName?`, `dashboardUrl`. Callers pass `DisputeInput`.

**RecordingPayload**: `appointmentType` (label), `appointmentTypeCode?`, `expertName`, `learnerName?`, `recordingUrl`, `dashboardUrl`.

---

## Resend Direct Emails

Email does not go through Novu. Every send is rendered to HTML and plain text by `renderEmail()` and goes through `deliver()` in `lib/email/deliver.ts` (or is staged inside a transaction with `stagePreparedEmails(tx)` and attempted after commit), as described in [01-architecture.md](./01-architecture.md). The sender functions live in `lib/email/index.ts` and `lib/email/senders/*.ts`. The `From` addresses are built on the `EMAIL_TRANSACTIONAL_DOMAIN` (`mail.familiarisenow.com`) and `EMAIL_NEWSLETTER_DOMAIN` (`news.familiarisenow.com`) constants in `lib/company.ts`. The full catalogue of email types, senders, recipients and templates is in [../email/README.md](../email/README.md), so it is not repeated here.

---

### POST /api/novu/subscriber

Returns the Inbox HMAC for the session user. Called by the `useNovuSubscriberSync` hook on dashboard mount. It makes no Novu call and reads no profile: Novu creates the subscriber on the first Inbox session or trigger, and the app sends it nothing but the subscriber id.

**Auth**: Required (BetterAuth session)

**Request**: No body required (uses session user ID)

**Response**:

```json
{ "success": true, "subscriberHash": "<64 hex chars>" }
```

Without a configured Novu secret key the route returns `503` instead; it never returns `200` without `subscriberHash`.

**Errors**:

| Status | Error                         | Cause                            |
| ------ | ----------------------------- | -------------------------------- |
| 401    | `"Unauthorized"`              | No valid session                 |
| 503    | `"Notifications unavailable"` | No Novu secret key is configured |
| 500    | `"Inbox auth failed"`         | Session lookup failed            |

---

### GET /api/novu/preferences

Returns the current user's notification preferences. The row is parsed through `NotificationPreferenceSchema` (`schemas/user.ts`) before it is sent, so the response never carries `id` or `userId`, and a user with no row receives the schema defaults.

**Auth**: Required (BetterAuth session)

**Response** (defaults shown):

```json
{
  "allNotifications": true,
  "inAppEnabled": true,
  "emailEnabled": true,
  "appointmentReminders": true,
  "paymentNotifications": true,
  "supportUpdates": true,
  "feedbackAlerts": true,
  "trialNotifications": true,
  "mentorshipAlerts": true,
  "orgBillingAlerts": true,
  "orgMembershipAlerts": true,
  "orgProgramAlerts": true,
  "quietHoursEnabled": false,
  "quietHoursStart": null,
  "quietHoursEnd": null,
  "quietHoursTimezone": null
}
```

---

### PUT /api/novu/preferences

Updates any subset of the preferences. The settings panel sends one key per change (two when quiet hours are first enabled, because the browser's zone is saved with them).

**Auth**: Required (BetterAuth session)

**Request body** (all fields optional):

```json
{
  "emailEnabled": false,
  "appointmentReminders": false,
  "quietHoursEnabled": true,
  "quietHoursStart": "22:00",
  "quietHoursEnd": "08:00",
  "quietHoursTimezone": "Asia/Kolkata"
}
```

**Validation**: `NotificationPreferenceUpdateSchema` in `schemas/user.ts`, which is strict:

- A key that is not a preference column, for example `{"digest": true}`, is a `400`; nothing is silently dropped.
- `quietHoursStart` and `quietHoursEnd` must be 24-hour `HH:MM` (`WallClockTimeSchema`), so `"25:00"` and `"8:0"` are refused. `null` resets a side to its default (22:00 start, 08:00 end).
- `quietHoursTimezone` must be a zone the runtime's `Intl` knows (`isValidTimeZone` in `lib/time/viewer-zone.ts`); `"Mars/Olympus_Mons"` is refused.
- The quiet window may not start and end at the same minute. When both sides are sent the schema checks them; when only one is sent the route compares it with the stored other side, or that side's default. So with nothing stored, `{"quietHoursStart": "08:00"}` is refused, because the default end is 08:00.

**Quiet hours**: the `quietHours*` fields hold only the expert's planning reminder (`lib/booking/week-nudge.ts`), the seats-sold bell, the class-dates reminder and a learner's plan and review notices; no other notification waits for them.

**Side effect**: None. The row is the only copy of the preferences; the bell and email gates read it at stage and send time, so the change applies to the next notification. Nothing is written to Novu.

**Response**: the full updated preferences, parsed through `NotificationPreferenceSchema`.

**Errors**:

| Status | Error                            | Cause                                                   |
| ------ | -------------------------------- | ------------------------------------------------------- |
| 400    | `"Validation failed"`            | Unknown key, bad time or zone, or an empty quiet window |
| 401    | `"Unauthorized"`                 | No valid session                                        |
| 500    | `"Failed to update preferences"` | Database error                                          |

---

## The settings panel

`components/notifications/NotificationPreferencesPanel.tsx` is the one preference editor. It is mounted on the learner and expert Settings › Notifications pages, the staff and admin settings page, and the workspace operator's Workspace settings › Notifications page, where it is the only control. A gear button in the bell popover's title row, left of Novu's ⋯ menu, links to it through `accountSettingsHref(user, "notifications")` (`lib/dashboard/account-href.ts`), because Novu's own preference nav is hidden. Novu's header has no slot, so the gear is overlaid at offsets measured on `@novu/react` 3.19.2 (the ⋯ row starts 10 px below the popover top; the gear sits 8 px left of ⋯); recheck both when the SDK is upgraded. Whether the "Inbox by Novu" branding shows at the bottom depends on the plan; check it in production after a plan change.

How a save behaves:

- Every switch has an `id` and a `<Label htmlFor>`, so a screen reader announces its name, and its description is linked with `aria-describedby`.
- A change is optimistic. `onMutate` cancels the preferences query, snapshots it and writes the new value; `onError` restores only the keys that save changed and shows a toast; `onSettled` refetches once the last queued save has finished. All saves share one TanStack Query mutation scope, so they run one at a time and a slow response cannot overwrite a newer choice.
- A control is disabled while its own save is in flight; the other controls stay usable.
- The quiet-hour time fields save on blur, never per keystroke, and refuse an incomplete time or a start equal to the end before sending anything.
- With **Optional notifications** (`allNotifications`) off, the channel, category, organisation and quiet-hour cards stay visible but disabled, and the saved choices apply again when it is turned back on.
- Required notices ignore every switch: a template marked `required: true` in `lib/novu/templates/b2c.ts` (security, account, verification, moderation and compliance notices, all `category: null`) always rings, as a null-category email always sends. `general-announcement` has no category but is optional, so it follows the master and In-App switches.
- A notice about a change someone else made is required for that send only: the producer passes `required: { kind, recipients }`, the kind is one of `REQUIRED_NOTICE_KINDS` (`lib/notifications/required-notices.ts`), and only the listed recipients skip the switches. The kinds and the producers that pass them are listed in [Required notices about changes someone else makes](#required-notices-about-changes-someone-else-makes).
- Under the master switch, the panel lists what still arrives for this viewer, built by `alwaysSentNotices` (`lib/notifications/receivable.ts`) from the same constants: the `required: true` templates as `REQUIRED_WORKFLOW_NOTICES` names them (a test pins that map to the template manifest), for anyone who books "For your own bookings, by email:" and the service mail as `SERVICE_EMAILS_PHRASE` names it, "Invitations you must answer, by email", and the booking kinds as `REQUIRED_NOTICE_LABEL` names them. Each entry has an audience, so a learner sees account, security and moderation notices and the booking changes; an expert also sees profile verification updates and co-hosting changes; staff also see new expert applications; an admin, and the account on the compliance mailbox (`COMPLIANCE_ALERT_EMAIL`), also see compliance deadline alerts, the recipients both deadline sweeps alert; and a workspace operator, who books nothing, has no booking line. The master switch's own description only points to the list.

What the switches actually gate:

- Each switch's description says what it turns off, and each category switch adds that its in-app alerts stop with its emails (`ONE_SWITCH.before`). The labels and descriptions of the nine category switches live in `CATEGORY_SWITCH` (`lib/notifications/switch-labels.ts`), which the unsubscribe page reads too, so an email's one-click link names its category the way Settings does.
- **Optional notifications** off stops every bell (the bell gate checks it before the category) and every optional email. Required emails, which have a `null` category, still arrive: service mail, account and security notices, and invitations or decisions the user must act on (see [Service mail](#service-mail) and `docs/email/README.md`, section 3).
- **In-app notifications** off stops optional bells only; a `required: true` notice still rings. **Email notifications** off stops optional email only, and its description says the service mail still arrives.
- **Bookings & sessions** and **Payments & earnings** turn off their bells and their optional email; their descriptions say which service mail for the viewer's own bookings is always emailed (confirmations, cancellations and the day-before reminder; payment links, receipts and refunds).
- A workspace operator's bells and emails follow these same personal switches and nothing else; there is no workspace-level channel setting.

### Who receives which category

The panel shows only the category switches whose notifications can reach the viewer, from `receivableSwitches` and `showsQuietHours` in `lib/notifications/receivable.ts`. The map is derived from the template audiences (the `description` of every entry in `lib/novu/templates/b2c.ts` and `lib/novu/templates/org.ts`) and from the email senders in `lib/email/senders/*.ts`; `__tests__/notifications/receivable.test.ts` pins it.

| Viewer                                   | Category switches shown                                                                   | Quiet hours                 |
| ---------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------- |
| Learner                                  | Bookings & sessions, Payments & earnings, Mentorships, Trial sessions , Support, Feedback | No                          |
| Expert                                   | The same six                                                                              | Yes                         |
| Workspace operator (`ORG_OPERATOR`)      | Bookings & sessions, Support, Feedback, and the three organisation switches               | No                          |
| Any user with an organisation membership | Their role's switches plus Billing & payouts, OrgMembership, Programs                     | As their role               |
| Staff and admins                         | All nine                                                                                  | Only with an expert profile |

The evidence for each row:

- **Learners and experts share the six personal categories.** Both parties receive the appointment, mentorship and trial families ("Both parties" in the template descriptions). Learners are payers (`payment-success`, `refund-processed`, `payment-link`, `dispute-created`, `dispute-resolved`) and experts are payees (`payout-processed`, `refund-requested`); both can earn referral credit. Both file support cases (`support-ticket-response`) and receive feedback-family bells (`moderation-report-outcome` and `platform-feedback-update` for a reporter or submitter, `new-review-received` and `product-review-received` for an expert, `product-review-replied` and `product-review-reminder` for a product buyer).
- **Workspace operators book and consult nothing**; the appointment bells they get are about bookings their organisation pays for (below), and no payment, mentorship or trial producer names them. They do file support cases and product feedback from their workspace (`lib/dashboard/nav/workspace.ts` links both), and an organisation's catalogue managers receive `product-review-received` for its products, so Support and Feedback stay.
- **Organisation categories** go to members by their membership role: billing admins and owners (`org-invoice-*`, `org-payout-*`), members (`org-seat-assigned`, `org-program-overage-due`) and invitees (`org-invite-sent`, rung on the invitee's own account when one exists; an invitee without an account gets the email only, and `notifyOrgInviteSent` refuses anything but an account id). Apart from a first invitation, each goes to someone who already holds a membership, so the three switches show for anyone with one, and always for an operator.
- **Quiet hours** are read only by `lib/booking/week-nudge.ts`, which walks expert profiles, so the card shows only for a viewer with an expert profile.
- **Staff and admins** receive the operations bells in every family (`support-ticket-created`, `feedback-received`, `refund-requested`, `dispute-updated`), so they see everything.

There is no marketing switch. Marketing email and the newsletter follow the account's DPDP `MARKETING_COMMS` consent, so the Categories card ends with a line linking to Settings › Account › Data consent & privacy rights (`accountSettingsHref(user, "account")` plus `#data-consent`). The strict PUT rejects `marketingEmails` with a 400. How the consent drives the `NewsletterMailingListMember` row is in `docs/email/README.md`, "The newsletter follows marketing consent".

### Required notices about changes someone else makes

The owner's decisions of 2026-11-15 ([the decision record](../decisions/2026-11-15-required-notices-and-deadline-alerts.md)) make a notice required when someone other than the recipient changed the recipient's paid booking. These are service messages about the contract, so they reach the recipient whatever the master, In-App, Email or category switch says; erasure still stops them. Apart from the [service mail](#service-mail) below, a reminder, a digest, marketing and every notice about the recipient's own action stay switchable, which is why the override is passed per send, only for the recipients who did not act, and the template keeps its category.

| Kind                        | What happened                                                                                    | Producer and recipients                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CANCELLED_BY_HOST`         | The expert or host cancelled the booking or event                                                | The trial routes (`app/api/trials/[trialId]/route.ts`) and the cancel route (`app/api/appointments/[appointmentId]/cancel/route.ts`), for the buyer and every attendee when the host side cancelled; a host cancelling one class session (`cancelClassSession`, `lib/booking/class-sessions.ts`), for the seat holders                                                                     |
| `CANCELLED_BY_STAFF`        | Staff or an admin cancelled it                                                                   | The cancel route when a privileged user who is not a party cancels, for every party but the actor; the moderation bulk-cancel (`lib/moderation/cancel-user-engagements.ts`) and the maintenance freeze (`actions/maintenance/freeze-appointments.ts`)                                                                                                                                      |
| `CANCELLED_BY_ORGANISATION` | The organisation that paid cancelled it                                                          | The cancel route when a member of the organisation that paid for a 1:1 (on its own plan too) cancels it, for the buyer; the bell and the email name the organisation                                                                                                                                                                                                                       |
| `REFUND_FROM_HOST_CANCEL`   | The refund the host side's cancel caused                                                         | Every door that announces a refund (the inline settle in `refund.ts`, the rail refunds in `booking-refund.ts`, the `refund.processed` webhook, `reconcile-pending-refunds`), for the payer, read from `Refund.reason`                                                                                                                                                                      |
| `REFUND_FROM_STAFF_CANCEL`  | The refund a staff cancel caused                                                                 | The same doors, when the reason says staff-initiated, "by staff", moderation or maintenance                                                                                                                                                                                                                                                                                                |
| `REQUEST_DECLINED`          | The expert declined the request                                                                  | The decline notice (`stageDeclineTx`, `lib/booking/decline-notice.ts`) and the declined request's refund receipt, for the buyer; a declined reschedule proposal (`declineProposal`, `lib/booking/reschedule-respond.ts`), for the proposer                                                                                                                                                 |
| `RESCHEDULE_PROPOSED`       | A new time was proposed                                                                          | The reschedule route, for the party who did not propose it                                                                                                                                                                                                                                                                                                                                 |
| `PROPOSAL_LAPSED`           | Nobody answered: the original time stands, or the sessions stay without a time when it was taken | `notifyRescheduleRestored` (`lib/booking/reschedule-outcome-notice.ts`) with the `EXPIRED` outcome, or `notifyLapsedProposalReleased` when the old time was taken, for both parties                                                                                                                                                                                                        |
| `PROPOSAL_WITHDRAWN`        | The proposer withdrew, so the original time stands                                               | `notifyRescheduleRestored` with the `WITHDRAWN` outcome, for the party who did not propose                                                                                                                                                                                                                                                                                                 |
| `MOVE_AUTO_CONFIRMED`       | A move confirmed itself                                                                          | The reschedule route's auto-confirmed move and the incident rebook (`lib/booking/incident-rebook.ts`), for the party who did not act                                                                                                                                                                                                                                                       |
| `SERIES_MOVED`              | The host moved a class's sessions, or dated sessions already sold                                | `commitClassMove` (`lib/booking/class-move.ts`) and `addClassSessions` (`lib/booking/class-session-add.ts`), for the seat holders; the co-hosts' copy stays optional                                                                                                                                                                                                                       |
| `EVENT_MOVED`               | The host moved a webinar                                                                         | The webinar re-time (`lib/booking/event-retime.ts`), for the attendees                                                                                                                                                                                                                                                                                                                     |
| `SEAT_RELEASED`             | A host removed the recipient's seat                                                              | `notifySeatRemoved` (`lib/booking/seat-removed-notice.ts`) for a free seat, and the refund notice of a paid seat the organiser removed; the bell (`seatRemoved`) and email (`removedFrom`) say the host removed the learner, never that the event was cancelled                                                                                                                            |
| `CLASS_SESSION_REFUNDED`    | A session the host cancelled, or voided, was never made up                                       | The class sweep (`scripts/appointments/settle-cancelled-sessions.ts`), for the seat; a void the outcome sweep does not attribute to the host stays optional                                                                                                                                                                                                                                |
| `NO_SHOW_CONFIRMED`         | An expert's no-show was confirmed                                                                | `applyPlanNoShowTx` (`lib/booking/plan-no-show.ts`), run by the window-close pass, ops Confirm and ops Set outcome, for the learner and the expert (owner decision, 2026-12-13): the strike it commits with makes a replay a no-op, so a muted recipient would never be told; and `applyEventHostMissTx` (`lib/booking/event-host-miss.ts`) for a webinar's buyers and host, and a trial's |

How each gate honours it:

- **Bells.** The override is written into the outbox row's payload as `requiredNotice` (the kind; `REQUIRED_NOTICE_FIELD`). The staging gate (`resolveRecipientBellPolicy`) and the first-attempt recheck (`currentBellRecipients`, which reads the field back with `requiredNoticeOf`) pass it to the same `gateOf` in `lib/novu/policy.ts`, and the SQL twin `bellAllowedWhere` reads the same gate, so `bellAudience(..., { required: true })` and the JavaScript rule agree. `__tests__/db/required-notices.db.test.ts` pins the agreement on real Postgres.
- **Email.** `loadEmailRecipients(userIds, category, db, requiredFor)` loads a listed recipient with no category, which is the existing marker of a required email: `isEmailAllowedForUser` lets it through, the staged `EmailOutbox` row carries a null `deliveryCategory` so the relay's recheck lets it through again, and it has no unsubscribe link. A sender takes the list as `requiredFor` on its arguments (`RecipientEmailSpec.requiredFor`).
- **The refund's cause.** A refund is announced well after the change (by the webhook or the reconcile job), so the cause is read back from `Refund.reason`. The doors write their reasons with the builders in `lib/payments/operations/refund-cause.ts` (`cancelRefundReason` with its side, `wholeEventCancelRefundReason`, `seatRemovalRefundReason`, `rejectionRefundReason`, `STAFF_CANCEL_REFUND_REASON`, `CLASS_SESSION_REFUND_REASON`), and `refundNoticeKind` recognises exactly those reasons. A cancel reason names the booking-time policy's percentage, except where part of the refund is for sessions a platform problem took: that part ignores the policy, so the reason then gives the refund as a share of the unused sessions' price. A support or console refund has its own reason and stays optional.

A staff member cancelling a booking they are a party to cancels for their side, so the notice to them stays switchable.

### Service mail

Booking confirmations, payment links, receipts, refunds (processed or failed), cancellations, trial updates, mentorship updates, session updates and the day-before reminder always reach the person whose booking or money it is, by email, with no unsubscribe link, whatever their switches say (owner decisions of 2026-12-15 and 2026-12-16). `SERVICE_EMAIL_LABEL` in `lib/notifications/required-notices.ts` is the set; `serviceMailRequiredFor` turns a send's owners into `requiredFor`, so the email path is the required-notice path above and erasure still stops it. Bells are unchanged: the bell of a service email follows the switches as before. Email and the bell keep sharing one switch per category (owner decision of 2026-12-16), so a one-click unsubscribe also stops that category's in-app alerts; the unsubscribe page and every category switch say so in the words of `ONE_SWITCH` (`lib/notifications/switch-labels.ts`).

| Email                                                                   | Always sent to                                                                                                                                                                                                                                                                                                                                                                        | Switchable copy                                                                                                            |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `APPOINTMENT_BOOKED` (`bookedSpec`)                                     | The buyer or free-seat holder (`learnerUserId`); for an organisation-funded booking, the member who checked out. A booking paid before its time was set gets it when allocation places its first real session (`stageAllocationNotices`, `lib/booking/allocation/notify.ts`), unless one was already staged                                                                           | The host and every co-host (`collaboratorUserIds`), under Bookings & sessions                                              |
| `PAYMENT_LINK`, `PAYMENT_LINK_REMINDER`, `PAYMENT_LINK_MANUAL_REMINDER` | The requester (addressed mail, never gated)                                                                                                                                                                                                                                                                                                                                           | None                                                                                                                       |
| `PAYMENT_SUCCESS`                                                       | The payer (addressed mail, never gated)                                                                                                                                                                                                                                                                                                                                               | None                                                                                                                       |
| `REFUND_PROCESSED`                                                      | Its recipient (`userId`: the payer, or a removed seat's attendee); the wording follows the rail (`RETURNED_TO`, `lib/email/senders/money.ts`): a gateway refund is "on its way" with the bank posting time, an organisation-funded one (`INTERNAL`) went back to the organisation's balance, restored credits (`CREDITS`) are back on the account; only the gateway copy names a bank | None                                                                                                                       |
| `APPOINTMENT_CANCELLED`                                                 | The caller's `attendeeUserIds`: the buyer or learner of a 1:1 or plan, every seat holder of a class or webinar                                                                                                                                                                                                                                                                        | The host side and co-hosts, always: a staff, maintenance or moderation cancel makes their bell required, never their email |
| `REFUND_FAILED`                                                         | Its recipient (`userId`, the payer)                                                                                                                                                                                                                                                                                                                                                   | None                                                                                                                       |
| `TRIAL_SESSION_SCHEDULED`                                               | The learner (`learnerUserId`)                                                                                                                                                                                                                                                                                                                                                         | The expert, under Trial sessions                                                                                           |
| `TRIAL_CANCELLED`, `TRIAL_COMPLETED`                                    | The learner (`attendeeUserIds`), including when they cancelled themselves (the bell skips the actor; `TrialCancelNotice.learnerUserId`)                                                                                                                                                                                                                                               | The expert, when told, unless a required-notice kind names them                                                            |
| `MENTORSHIP_STARTED`, `MENTORSHIP_RENEWED`                              | The learner, the only recipient                                                                                                                                                                                                                                                                                                                                                       | None                                                                                                                       |
| `CLASS_SESSION_EXIT_AVAILABLE`, `CLASS_SESSION_MISSED_RECORDING`        | Every recipient: only seat holders receive them                                                                                                                                                                                                                                                                                                                                       | None                                                                                                                       |
| `CLASS_SESSION_COMPLETED`                                               | The learner (`attendeeUserIds`)                                                                                                                                                                                                                                                                                                                                                       | The expert, under Bookings & sessions                                                                                      |
| `APPOINTMENT_REMINDER`, `24h` window                                    | Every recipient who is not the host or a co-host                                                                                                                                                                                                                                                                                                                                      | The host and co-hosts; the `1h` and `15m` reminders stay switchable for everyone                                           |

A webinar or class seat sends no booked bell or email to the host side: `event-seats-sold` (`lib/booking/seats-sold-summary.ts`) tells the host and each co-host once a day at 20:00 their time, one line per event. It stays switchable, as does `class-dates-low` (`lib/booking/class-dates-low.ts`).

A refund bell says where the money went, as its email does. `refund-processed` and `class-session-refunded` carry `returnedTo` (`ORGANISATION` or `CREDITS`, from `REFUND_RETURNED_TO` in `lib/payments/funding-rail.ts`), and their templates then name the organisation's balance or the restored credits and no bank or posting time. A payload without the field, a gateway refund or a bell staged before the field existed, reads with the bank wording. The cancel-time emails of a class session and an expert no-show pass the rail to `refundNoticeText` for the same reason.

A cancel refund that returns a session a platform problem took says so in the cancellation email, the `refund-processed` bell (`note`) and the receipt ("It includes 1 session lost to a problem on our side, returned in full."), all read from the refund's reason (`outageRefundNote`), and only when the payment is the whole refund that reason names. The bell and the receipt also say which class session a late payment gave back (`refundNote`, which reads both).

A refund still PENDING at the gateway when the cancel happens is announced as started, never as refunded: "Your ₹500.00 refund has started and usually reaches you in 5–7 working days" (`refundNoticeText`, `lib/notifications/refund-wording.ts`), in the cancel email, the trial-refunded bell (`refundStarted`, staged only while the refund is pending: a settled one already rang `refund-processed`), the class-session-refunded bell and email, and a host's seat removal (`notifySeatRemoved` with the started line). The `refund-processed` bell and email from the `refund.processed` webhook or `reconcile-pending-refunds` say it arrived. The expert no-show claim (`lib/booking/expert-no-show.ts`) sends no `refund-processed` notice of its own for a refund the refund door settled (that settle sent it) or left `PENDING` (its settlement sends it); it sends one only for a gateway refund answered with no settlement status, which no settle path announces. Its cancellation email words the refund line through `refundNoticeText`: started while the refund is `PENDING`, on its way once it settled. Example: a ₹1,500 no-show refund the gateway is still processing gives the learner the cancellation email with "Your ₹1,500.00 refund has started and usually reaches you in 5–7 working days." now, and the `refund-processed` bell and email once the webhook or the reconcile sweep settles it. A seat holder who cancelled a class session themself is refunded under `OWN_SESSION_CANCEL_NOT_MADE_UP`, which stays optional; the sweep reads who cancelled from the session's cancel history row.

### Deadline alerts for the expert

**The organisation that pays hears too.** Its operators, the active members who may open its "No time yet" list (`payingOrgOperatorIds`, `lib/booking/org-operators.ts`), get one bell for a new request it will pay for, staged with the request, and one bell per plan week still without all its times, on the expert's last reminder of that week (`tellPayingOrgs`, `lib/booking/week-nudge.ts`). A member who is the booking's expert or learner is left out, and so is an organisation that is not active. There is no email copy.

Two alerts tell the expert about their own pending action, so both follow the expert's switches (the `appointments` category). Both are variants of the `new-booking-request` event in the `appointment` family, and both run inside the `expire-stale-requests` job (`scripts/appointments/expire-stale-requests.ts`):

- **A request about to lapse.** `alertExpiringRequests` reads the requests the expiry arm will expire within `REQUEST_EXPIRY_ALERT_HOURS` (6) and rings `notifyRequestExpiringSoon` (with `expiresAt`) and sends the `REQUEST_EXPIRING_SOON` email. It runs after the arm that expires lapsed requests.
- **A paid plan still unplaced.** The unscheduled-plan nudge sends a bell and an email at hours 12, 24 and 36 after payment; each now names the refund time (`refundAt`, payment plus 48 hours) in the expert's zone. The hour-36 stage is the alert 12 hours before the automatic refund.

Each is sent once per item. The bell's `NotificationOutbox` row is the claim: its `transactionId` comes from a dedupe key (`request-expiring:<consultationId>`, or `mentorship-unscheduled:<mentorshipId>:h<stage>`), and the arm skips an item whose row exists. The email's claim is an `IdempotencyRecord` per recipient that commits with its `EmailOutbox` row (`stageRequestExpiringEmail` and `stageUnscheduledMentorshipNudgeEmail` through `stageSpecOncePerRecipientQuietly`), so two overlapping runs stage one email; the arm's `EmailOutbox` read only skips work early. Both arms only stage: the relays send the bell and the email, and a render failure is counted and reported once per run, never per item. An expert whose switches are off gets neither, and the arm looks again on the next run. `__tests__/db/booking/deadline-alerts.db.test.ts` pins both on real Postgres.

### Erased users

Erasure stops every channel without a preference write. The bell relay drops an erased recipient at send time (`unerasedRecipients` for required bells and `currentBellRecipients` for the rest, both in `lib/novu/policy.ts`), so a `NotificationOutbox` row staged before the erasure never rings them. Queued email is dead-lettered and redacted inside the erasure transaction (`scrubMailFootprintTx`, `lib/compliance/erasure/mail-footprint.ts`), and `loadEmailRecipients` drops an erased user, so a required notice staged after the erasure never reaches them either.

---

## Integration Points

### Where Notifications Are Triggered in the Codebase

```mermaid
graph TD
    subgraph "Booking flow"
        B1["Booking, cancel and reschedule routes"] -->|"stageBell(tx) + stage*Email(tx)"| OB[Outbox rows]
    end

    subgraph "Payment webhooks"
        P1["Razorpay webhook (handlePaymentSuccess)"] -->|"stagePreparedEmails(tx) + stageBell(tx)"| OB
    end

    subgraph "Support and requests"
        S1["Ticket created, staff responds, request approved"] -->|"notify* (stage, then attempt)"| OB
    end

    subgraph "Cron jobs"
        CJ1["Appointment reminders, auto-complete"] -->|"notify* (stage, then attempt)"| OB
    end

    subgraph "Admin"
        AD1["POST /api/announcements (postToInbox)"] -->|stagePages| OB
    end

    OB -->|"flushNotificationsAfter, then the relays"| NOVU[Novu in-app]
    OB -->|"attemptStaged, then drain-email-outbox"| RES[Resend]
```

### Adding a New Notification

1. **Add the event id** to `NOVU_WORKFLOWS` in `lib/novu/workflows.ts`.
2. **Add the payload type** in the same file.
3. **Add the trigger function** in `lib/novu/service.ts` with the matching `define*Notifier` helper. It stages the outbox row (policy-filtered) and attempts it. A caller that already holds a transaction stages with `stageBell(tx, ...)` (`lib/novu/stage-bell.ts`) and passes the returned row to `flushNotificationsAfter` after commit.
4. **Add the template** to `lib/novu/templates/b2c.ts` or `org.ts` (subject, Liquid body, the payload field the tap should open) and **map the event to a family** in `EVENT_FAMILY` (`lib/novu/templates/families.ts`); the unit test refuses an unmapped event or a bare Liquid variable.
5. **Sync**: `npm run novu:sync -- --dry-run`, then `npm run novu:sync` and `npm run novu:check` to try it in Development. CI syncs on merge to `dev` and, after approval, on the release push to `prod` ([07-template-sync.md](./07-template-sync.md)). Never create a per-event workflow in the dashboard: the event is not a Novu workflow, its family is, and the plan caps the workflows per environment.
6. **Call the trigger function** from the route, webhook handler or job, awaited, and inside the business transaction when the change commits one (`tx` only, never the global client under `PG_POOL_MAX=1`).

## Deprecated & Superseded Approaches

See [08-superseded.md](./08-superseded.md).
