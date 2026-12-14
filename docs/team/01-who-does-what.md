---
title: Who does what - running Familiarise day to day
type: how-to
band: operations
audience: the founder (ADMIN) and the interns (STAFF)
status: live
last-reviewed: 2026-12-14
---

# Who does what: running Familiarise day to day

This page says how the business is run once it is live: one founder who is the only `ADMIN`, and a few interns who are `STAFF`. It tells each person what to look at every morning, every week and when an alert fires, and it names the code that makes each rule true. It follows the code on `dev` and links the detailed runbooks instead of copying them.

Three limits on what it contains. It holds no money figures: staff refund limits, the starting payout controls, fee rates and the second-approval limit live in code constants named below, and the business values behind them are kept in Notion (Familiarise / Finance and Pricing / Finance Lever Register). It holds no secrets, vendor project ids or monitor ids. And it labels anything not built as **(planned)**.

**State today.** Until go-live step 1 resumes the job fleet ([go-live alerting runbook](../observability/03-go-live-alerting-runbook.md)), the scheduled jobs are paused on purpose. The digest email, the weekly payout batch and the alerts in sections 2, 3 and 5 only start once that step is done. Read this page as the operating routine for the live platform.

## 1. Roles: who holds what

| Person                                                    | Platform role | How many                     | Where they work                                                      |
| --------------------------------------------------------- | ------------- | ---------------------------- | -------------------------------------------------------------------- |
| The founder (Olivia Brown in the seeded cast)             | `ADMIN`       | Exactly one, by policy       | The admin tree, `/dashboard/admin/...`, landing on Home              |
| An intern (Maria Brown, Michael Brown in the seeded cast) | `STAFF`       | As many as there are interns | The staff tree, `/dashboard/staff/...`, landing on the Support inbox |

The matrix that decides every screen and every route is `BACKOFFICE_PERMISSIONS` in `lib/auth/backoffice-permissions.ts`. A route is refused with 403 `FORBIDDEN` when the role is not in its set, and a page redirects. The sidebar hides what a role cannot open, but the page and the API check again (`requireBackofficePage`, `requireBackofficeSurface`). The tree in the URL picks the audience: `STAFF` can never open the admin tree (`resolveBackofficeCapability` in `lib/backoffice/capability.ts`), and the founder opening the staff tree sees exactly what an intern sees.

**What `STAFF` (interns) can do:**

- Own support from end to end: the Support inbox and cases, feedback, moderation reports, appointment triage, and the case-linked chat read and visible join.
- Verify expert profiles (`users.verify`) and read the user directory and the Team roster.
- Read every money screen: Payments with its Mentorships tab, Refunds, Disputes, Payouts, Invoices & tax, and the fee schedule and referral tabs of Pricing & referrals. Reading is how they answer billing tickets.
- Move money only through the bounded support doors: a support-case refund, a platform cancel that refunds, and a payout hold on a support case. `assertBoundedRefund` in `lib/support/money-policy.ts` refuses a refund above the per-payment limit (403 `ADMIN_REQUIRED`) or the rolling 24-hour limit (403 `STAFF_DAILY_LIMIT`). The limits are `STAFF_REFUND_PER_PAYMENT_PAISE` and `STAFF_REFUND_ROLLING_PAISE` in `lib/support/staff-refund-limits.ts`.
- Read recording metadata, run class-series support moves that move no money, read Metrics, and read their own rows of the Audit log.
- Read declared platform incidents and their remedy counts on the Incidents tab of System health (`incidents.read`), the only tab of that page they are shown. Declaring or settling an incident is the founder's.

**What only `ADMIN` (the founder) can do:**

- Execute money: refunds above the staff limits, approving payouts and organisation payouts, answering disputes, invoices, mentorships, referral credits and wallet corrections (`refunds.manage`, `payouts.manage`, `disputes.manage`, `invoices.manage`, `payments.manage`, `referrals.manage`), and the class-series moves that refund (`classSeries.money`).
- Suspend or reactivate any account, add or suspend staff, reset a staff member's two-factor, and decide a ban or a review removal inside moderation (`users.moderate`).
- Verify organisations (`organizations.manage`), play a recording (`recordings.play`), and handle erasure requests and breaches (`compliance.manage`).
- Run the platform: System health's Problems, Backlog and All jobs tabs (`systemJobs.manage`), Maintenance (`maintenance.manage`), the trial-price floor, video quality, announcements, the newsletter send, the Leads tab of Organizations, the TDS tab of Invoices & tax and declaring an incident.
- Read the whole Audit log for every operator (an intern sees only their own rows).

**Who must hold which role.** The founder holds `ADMIN`. Every intern holds `STAFF`. Nothing in the code forces a single `ADMIN`: the Add staff form (`POST /api/admin/team/members`) offers both roles. Do not give an intern `ADMIN`. A second active `ADMIN` also switches on the two-person rules in section 4, which are dormant while there is one, except the organisation payout co-approval, which has no solo exemption.

**Two-factor sign-in is mandatory for every staff account.** An operator signs in with a password plus an authenticator code, or with a registered passkey (which is an extra, not a replacement for the authenticator). There is no skip and no grace period: an operator who has not enrolled is sent to `/auth/two-factor/setup` and every operator API answers 428 `TWO_FACTOR_REQUIRED` until they have. The gate is `needsOperatorTwoFactor` in `lib/auth/qa-accounts.ts`, applied by `requireOperator` and `requireApiAuth`. An operator cannot turn their own second factor off. Only the reserved QA accounts on `qa.familiarise.invalid` are exempt, and only on previews and local runs, never on production. A session ends 12 hours after sign-in or after 2 idle hours (`lib/auth/session-lifetime.ts`), and sensitive actions ask for the password and a code again if the last check is more than 15 minutes old (`lib/auth/step-up.ts`). Full detail: [staff onboarding, sign-in and recovery](../authentication/staff-onboarding.md).

## 2. Every day

### The morning digest

At 09:20 IST (03:50 UTC) the `ops-digest` job emails one digest to the address in `OBSERVABILITY_ALERT_EMAIL`, a founder-owned mailbox on the company domain. It is always sent: a quiet day reads "All clear", so **a missing digest is itself the alarm**. Interns do not receive it.

The founder reads the headline first ("All clear", or "N new, M standing"), then the **New since yesterday** list, then the **Standing** items with their age. The sections cover overdue jobs, config skips, held email, dead letters, queue ages, inbound webhooks, rejected telemetry, the Sentry ingest canary, paused or muted monitors, Upstash usage, the GST registration alarm, release lag and launch-critical settings (`runOpsDigest` in `lib/observability/ops-digest.ts`). The digest never repairs anything and never reports to Sentry. A **new** item gets a look the same morning. A **standing** item gets a decision: fix it, or write down why it stays. Detail: [Better Stack setup, daily ops digest](../maintenance/00-betterstack-setup.md#daily-ops-digest-and-its-heartbeat).

### The queues on Home

The founder lands on **Home** (`/dashboard/admin/home`), which shows one tile for each queue that holds work, with its count and how long its oldest item has waited. Interns do not see that page: the staff tree redirects Home to the Support inbox, and the same counts show as badges beside the sidebar items. Both read one set of queue predicates (`lib/backoffice/queue-predicates.ts`) through `GET /api/backoffice/nav-counts`, so a badge and the page it opens always agree.

| Tile on Home                               | Where it opens | Who handles it                                                                              | Hand it to the founder when                                                                                 |
| ------------------------------------------ | -------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Support, Support deadlines                 | Support inbox  | Interns. The Support deadlines tile counts the cases near or past a service-level deadline. | The remedy needs more than the staff limits, a chargeback is open, or the case is a safety or legal matter. |
| Reports, Product reports                   | Moderation     | Interns decide the report.                                                                  | The outcome is a ban, a suspension or removing a public review: those need `users.moderate`.                |
| Experts to verify, Organizations to verify | Verification   | Interns verify expert profiles. Organisation verification is the founder's.                 | Always for an organisation, and for an expert whose documents look wrong.                                   |
| Refunds to finish by hand                  | Refunds        | The founder only (`refunds.manage`): seats the sweeps could not refund on their own.        | Not applicable: it starts with the founder.                                                                 |
| Open disputes                              | Disputes       | Interns can read and track.                                                                 | Always: the response and the evidence need `disputes.manage`, and a missed deadline loses the dispute.      |
| Payouts to approve                         | Payouts        | The founder approves (section 3). Interns can read, to answer "where is my payout".         | Always.                                                                                                     |
| Erasure requests, Breach notices due       | Compliance     | The founder only: erasure requests and breaches.                                            | Not applicable.                                                                                             |

Home shows four more tiles while they hold work: Sessions to decide (the Needs decision tab of Appointments), Held referrals (Pricing & referrals), Approvals (the Approvals tab of Payouts) and System backlog (the Backlog tab of System health, section 3).

**Escalate to the founder the same day** when any of these happens: a refund above the staff limits; any dispute or chargeback; a request to delete data or a data breach; a ban or suspension; a screen answering `ADMIN_REQUIRED`; a customer who says they were charged and see no booking; a safety concern; or anything an intern cannot explain in two sentences. Add the case link and one line of context so the founder does not start from zero.

_Example._ On Tuesday 15 December 2026 at 10:00 IST, Daniel Brown writes that Hannah Anderson did not join his session. Maria Brown opens the case from the Support inbox, reads the booking and payment on the money screens, and asks Hannah for her side. Daniel's payment is within the staff limits, so Maria writes a refund recommendation. She does not approve it herself (section 7): Michael Brown reviews it, or Olivia Brown does. Had a chargeback been open on that payment, the refund would be blocked (`REFUND_BLOCKED_BY_DISPUTE`) and Maria would pass the case to Olivia.

## 3. Every week

**Payouts.** The `create-payout-batch` job runs on Mondays from 20:00 to 23:00 UTC, which is Tuesday 01:30 to 04:30 IST, in 15-minute slices (`TARGET_WINDOWS` in `lib/cron/schedule.ts`). It mints consultant payouts and organisation payouts. A consultant payout is approved at once only when no risk gate holds it, under the stored automatic-approval limit (which starts at ₹0, `PAYOUT_CONTROLS_START` in `lib/payments/payouts/constants.ts`, and an administrator changes at `PATCH /api/admin/payout-controls`); a held one waits as `PENDING`. On Tuesday morning IST the founder:

1. Opens **Payouts** and works through everything `PENDING` on its Payouts tab, which opens on the payouts awaiting approval, and on its Organisations tab. Each approval needs a fresh sign-in check and a reason, and a large approval asks for a typed confirmation word.
2. For an organisation payout, also decides the platform co-approval (needed above a size limit or soon after the organisation changed its payout account), and may put a payout on hold.
3. Reads the Payouts page again by Tuesday evening and finds nothing `PENDING` that should not be.

The hourly `process-payouts` job then sends approved payouts. It sends nothing while `ENABLE_LIVE_PAYOUTS` is off, which is the state until the payout step of go-live. Interns do not approve payouts; they answer expert questions from the read-only Payouts page. Reference: [consultant payouts](../finance/40-payouts/03-consultant-payouts.md) and [organisation payouts](../finance/40-payouts/05-org-payouts-and-clawbacks.md).

**Stuck work.** Once a week, and any day a money alert fires, the founder opens **System health** and its **Backlog** tab (`/dashboard/admin/system-jobs?tab=backlog`, `systemJobs.manage`). It shows each watched queue that holds stuck work, oldest item first: refunds the bookings owe, captures parked for manual recovery, top-ups captured but never credited, captures no booking can take, automatic refunds that gave up, fully refunded bookings still live, payouts approved or in flight or failed, overdue invoice notices not sent, disputes near their deadline, and the backlogs of unprocessed gateway webhooks, overdue emails and overdue bell notifications. An empty queue is not shown. Each row links to the page where it is fixed. This page is admin-only, so interns cannot do this review; they can only raise what they see on their own screens.

**What each intern spent.** Once a week the founder opens the **Audit log** (`opsLog.read`; an admin sees every operator), picks its "Refunds by staff" preset for the refunds and the operator and action filters for the rest, and checks each intern's refunds, holds and cancels against the staff limits and against the cases they belong to. Every console action writes an `OpsActionLog` row with the actor, the target and the reason. A daily digest section listing large money actions is described in the 3 November 2026 decision but does not exist in `runOpsDigest` **(planned)**, so this weekly read is the only review today.

**The roster.** Open **Team** and confirm every intern shows two-factor enrolled and recent activity, and that nobody who has left is still active.

## 4. Money approvals that need two people

The code keeps seven two-person rules. Six of them relax while only one `ADMIN` is active, which is the situation here; the organisation payout co-approval does not, and the table says so. Six of the seven need an `ADMIN` as the second person, so an intern can never be the checker there. The exception is the support refund remedy: its approval door is open to `STAFF` inside the staff limits, so a second intern can be the checker for another intern's recommendation. The table shows what happens to each with the founder as the only `ADMIN`.

| Rule                                            | Enforcer                                                                                                                                                           | With one active `ADMIN` (today)                                                                                                                                                                          | With two or more                                                                  |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Fee schedule: propose, then approve             | `feeScheduleApprovalRefusal` and the approve route (`app/api/admin/fee-schedules/[scheduleId]/approve/route.ts`); the database check `platform_fee_schedule_valid` | The founder proposes, then approves their own schedule only after 24 hours (`SELF_APPROVAL_WAIT_MS`), with a reason. Earlier: 409 `SELF_APPROVAL_TOO_SOON`.                                              | A different `ADMIN` must approve (409 `SAME_PERSON`).                             |
| Approving a consultant payout                   | `approvePayout` in `lib/payments/payouts/payout-service.ts`                                                                                                        | The weekly batch is created by `SYSTEM_CRON`, so the founder is never its maker. A payout the founder minted by hand may be self-approved, logged as the system event `PAYOUT_SOLO_ADMIN_SELF_APPROVAL`. | The creator cannot approve (`PAYOUT_MAKER_CHECKER_VIOLATION`).                    |
| Sending an approved payout by hand              | `isMakerCheckerDisbursementBlocked` in `lib/payments/payouts/maker-checker.ts`                                                                                     | Allowed.                                                                                                                                                                                                 | The `ADMIN` who approved it cannot trigger its disbursement.                      |
| Resolving a parked payout                       | `assertParkedPayoutResolver` in `lib/payments/payouts/shared-lifecycle.ts`                                                                                         | Allowed.                                                                                                                                                                                                 | Not by the `ADMIN` who created it.                                                |
| Organisation payout platform co-approval        | `approveOrgPayout` in `lib/payments/payouts/org-payout-service.ts`                                                                                                 | **No solo exemption.** The founder may co-approve only a payout they neither created nor approved on the organisation's side.                                                                            | Same.                                                                             |
| A large money door held for a second admin      | `requiresSecondApprover` in `lib/backoffice/ops-proposals.ts`, held as an `OpsActionProposal` (24-hour life)                                                       | Never held. The founder's action runs at once, with step-up, a reason and the audit row.                                                                                                                 | Above `SECOND_APPROVAL_THRESHOLD_PAISE`, held until a different `ADMIN` approves. |
| A support refund remedy: author versus approver | `assertNotOwnRemedy` in `lib/support/money-policy.ts`                                                                                                              | **Not enforced.** Anyone with the surface may approve a recommendation they wrote, inside the staff limits.                                                                                              | The author cannot approve (403 `SAME_AUTHOR`).                                    |

**How the founder and the interns satisfy them in practice.**

- Interns recommend and propose. They never approve their own work (section 7). A second person decides: another intern inside the staff limits, or the founder for anything above them or for any dispute.
- The founder's own two-person rules (fee schedule, hand-made payouts) are met by the wait and the audit trail, because the code accepts them while one `ADMIN` is active. The founder writes a real reason each time, since the reason is what the weekly audit read in section 3 checks.
- A true second pair of eyes on founder-level money needs a second `ADMIN`. That is an owner decision with consequences: every rule in the right-hand column then switches on at once, and a founder acting alone could be refused by their own account.
- The decision record of 3 November 2026 ([booking v2 direction](../decisions/2026-11-03-booking-v2-direction.md)) says a lean team should drop the second-admin rules. The code on `dev` still has them, so this page describes the code **(planned: removal; not built)**.

## 5. When something pages

Alerts go to the founder by email and Slack; phone and SMS are added when the Better Stack responder seat is bought, on a trigger kept in Notion (Familiarise / Finance and Pricing / Vendors & Spend) **(planned)**. Interns are not on the pager and see only the Incidents tab of System health, without its actions. An intern who notices a failure tells the founder at once and does not try to fix it. Each monitor is paused until its step in the [go-live alerting runbook](../observability/03-go-live-alerting-runbook.md#4-the-unpause-order).

| Alert                                                                         | What it means                                                                                                                                                                                                                                                                                         | First three checks                                                                                                                                                                                                                                                       | Runbook                                                                                                                                                                      |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ticker heartbeat (`familiarise cron-tick (prod)`)                             | No scheduled tick completed for about 15 minutes, so no job is running.                                                                                                                                                                                                                               | 1. The newest production `cron-tick` row and the Sentry `cron-tick` monitor. 2. The Upstash key `ops:active_cron_platform`: any value other than `netlify` stands the tick down on purpose. 3. The Netlify log of the `cron-tick` function.                              | [The ticker heartbeat](../maintenance/00-betterstack-setup.md#the-ticker-heartbeat)                                                                                          |
| Job probe (`/api/health/jobs` answers 503)                                    | A paging job is overdue (`JOB_OVERDUE`), a required setting is missing since live keys went in (`STANDING_CONFIG_SKIP`), or merged work is not released (`RELEASE_LAG_OVERDUE`).                                                                                                                      | 1. Read the probe body: `reasons` names the job or setting. 2. For an overdue job, run it once from the All jobs tab of System health and read its run row. 3. For a missing setting, set it, redeploy, then run the job once so a completed run is newer than the skip. | [Alerting runbook, section 6](../observability/03-go-live-alerting-runbook.md#6-if-something-pages-in-the-first-day)                                                         |
| Sentry job failure                                                            | A job target has gone three of its own cadences without a `COMPLETED` run, so the ticker opened one Sentry issue named `cron-tick: target <name> failed`, tagged `subsystem: cron` and `target`.                                                                                                      | 1. Open the issue and read its `target` tag. 2. Read that job's newest `SystemJobExecution` row for the error. 3. Check whether the tag `class: platform` is present (Netlify's own error, not our code). A one-off failure is only a log line.                          | [Failure escalation](../maintenance/00-betterstack-setup.md#failure-escalation)                                                                                              |
| Money alerts: the `Backlog: <gauge>` alerts and the four Sentry payment rules | A buyer, expert or organisation is owed money or an answer: `refundsOwed`, `payoutsStuck`, `dunningNotices`, `disputesDue` or `parkedCaptures` has waited past its limit; or a payment, checkout or money job raised an error (the money-job rule reads the `job` tag that a failed job run carries). | 1. Open the Backlog tab of System health and find the oldest item for that gauge. 2. Read the job that drains it and its latest run row. 3. Fix through the audited page the row links to; never send a raw gateway refund for an owed marker.                           | [Go-live checklist 1.7](../finance/70-operations/07-go-live-checklist.md#17-sentry-alerts-for-payments), [alerting runbook](../observability/03-go-live-alerting-runbook.md) |
| Digest heartbeat (`familiarise ops digest (prod)`)                            | The digest ran and its email was refused or held (`/fail`), or it did not run (silence).                                                                                                                                                                                                              | 1. The newest `ops-digest` run row: `result.summary.success` and `heartbeat`. 2. `EMAIL_DELIVERY_MODE` and that the recipient is on the company domain. 3. If silent, the ticker heartbeat and the probe.                                                                | [The digest heartbeat](../maintenance/00-betterstack-setup.md#the-digest-heartbeat)                                                                                          |

The four Sentry payment rules and the `sentry-canary` and `actions-daily` heartbeats do not exist yet; they are created at go-live step 7 and in the Better Stack setup guide **(planned)**. Until then nothing pages on those signals.

## 6. Maintenance, and adding or removing staff

**Starting and ending maintenance** is the founder's job (`maintenance.manage`, the Maintenance page). The founder:

1. Decides whether it is needed. Cosmetic changes are not. Use DEGRADED when reads can stay up and OFFLINE when work can invalidate reads or sessions.
2. Runs the preflight on the page and reads the active calls, pending payments and payouts, upcoming appointments and dispute deadlines.
3. Starts the phase with a reason of at least five characters, tells affected users, and waits 15 seconds for every instance to enforce it (`MAINTENANCE_CACHE_MS` in `lib/maintenance-keys.ts`).
4. Confirms the Better Stack incident: an OFFLINE window has exactly one open, a DEGRADED window has none of its own.
5. Ends it with a recovery reason, checks sign-in, money doors and group chat, and confirms the incident resolved.

Starting maintenance never cancels bookings; that is a separate previewed and confirmed step. Interns do nothing during maintenance except answer tickets from the agreed wording. Detail: [before maintenance](../maintenance/05-pre-maintenance-checklist.md) and [after maintenance](../maintenance/06-post-maintenance-recovery.md).

**Adding a staff member** is the audited **Team** page (`team.read`; every action `users.moderate`, so `ADMIN` only). The founder:

1. Chooses **Add staff** with the person's email, name, the role `STAFF`, and a reason. The action needs a fresh sign-in check, is limited to 20 an hour, and writes an `OpsActionLog` row.
2. The person gets a set-password email, valid for 30 minutes. If it lapses, **Resend setup link**.
3. They set a password, enrol an authenticator (and save the ten backup codes), and give their own data-protection consent. Until they enrol, their session lasts one hour and every operator API refuses them.

**Removing a staff member** today means **Suspend** with a reason and a length of 1 to 365 days. It bans the account and deletes every session in one step, and refuses to suspend yourself or the last active `ADMIN` (409 `LAST_ADMIN`). The ban lifts itself at the first sign-in after it ends, so the founder suspends for the maximum and puts the end date in a calendar. A permanent removal action does not exist **(planned)**. **Reset 2FA** is for a lost authenticator and backup codes: the founder confirms the person's identity out of band first. Runbooks: [staff off-boarding and lost authenticator](../enterprise/50-operations/02-runbooks.md#staff-off-boarding).

If the only `ADMIN` loses both authenticator and backup codes and has no registered passkey, there is no way back in the app: an engineer with database access has to clear the two-factor rows. The founder keeps the backup codes offline and registers a passkey as a second route.

## 7. What interns must never do

1. **Never touch production data by hand.** No direct database edits, no SQL against the live database, no raw gateway refunds. Every fix goes through an audited console page, so the ops log and the case timeline stay true.
2. **Never share a session or a login.** One person, one account, one authenticator. Never lend a laptop that is signed in, never read out a code, never keep backup codes where anyone else can see them. Sign out when you leave your desk; a session also ends after 2 idle hours.
3. **Never approve your own proposal.** Whoever writes a refund recommendation, a hold or a verification decision does not decide it. A second person does.
4. **Never work around a refusal.** If a screen says `ADMIN_REQUIRED`, `FORBIDDEN` or `STAFF_DAILY_LIMIT`, hand it to the founder. Do not split one refund into several to stay under a limit.
5. **Never promise a customer a refund, a payout date or a booking outcome** before the person who can approve it has done so.
6. **Never copy customer details out of the console**, into chat, email or a personal note, beyond what the case needs. The console shows contact details, support transcripts and money because the job needs them.
7. **Never try to change roles, create staff or reset someone's two-factor.** Those are the founder's. Tell the founder instead.
8. **Never act on an alert.** Tell the founder, with the case or error link.

## Where in code

- Roles and permissions: `lib/auth/backoffice-permissions.ts`, `lib/backoffice/capability.ts`, `lib/auth-helpers.ts` (`requireBackofficeSurface`, `isPrivileged`), `lib/auth-guard.ts` (`requireBackofficePage`, `requireOperator`).
- Home and badges: `app/dashboard/(backoffice)/[tree]/home/AdminHomePageClient.tsx`, `app/api/backoffice/nav-counts/route.ts`, `lib/backoffice/queues.ts`, `lib/backoffice/queue-predicates.ts`.
- The Backlog tab of System health: `lib/backoffice/needs-attention.ts`, `components/dashboard/backoffice/system-health/SystemBacklog.tsx`.
- Money tabs and their permissions: `lib/backoffice/money-tabs.ts`.
- Two-person rules: `lib/backoffice/ops-proposals.ts`, `lib/payments/pricing/platform-fee.ts`, `lib/payments/payouts/maker-checker.ts`, `lib/payments/payouts/payout-service.ts`, `lib/payments/payouts/shared-lifecycle.ts`, `lib/payments/payouts/org-payout-service.ts`, `lib/support/money-policy.ts`.
- The digest and the probe: `lib/observability/ops-digest.ts`, `app/api/health/jobs/route.ts`, `netlify/functions/cron-tick.mts`.
- Team actions: `app/api/admin/team/members/route.ts` and the routes beside it, `lib/auth/operators.ts`.

## Deprecated & Superseded Approaches

These are the older ways of running the back office. Delete any page, script or habit that still assumes one of them.

- **Two dashboards, one for admins and one for staff.** They were merged into one `(backoffice)/[tree]` route tree; the difference now lives only in `BACKOFFICE_PERMISSIONS`. Delete any page or link that assumes a separate staff app.
- **`POST /api/user/staff`**, which created a staff account with an admin-chosen password and no audit row. It is deleted; Add staff on the Team page is the only door.
- **A two-factor reset that left the old password valid.** Whoever held that password enrolled next. A reset now replaces the password with random bytes, ends every session and emails a setup link to the person's own mailbox ([staff onboarding](../authentication/staff-onboarding.md)).
- **Trusted devices and self-service two-factor removal for staff.** Both are refused, because a stolen password would otherwise skip the authenticator. Recovery is a backup code, a passkey sign-in, or the founder's Reset 2FA.
- **Staff cancelling bookings through the customer's own cancel and reschedule routes.** Those routes now refuse an operator who is not a party to the booking, and the platform cancel doors apply the staff refund limits and the audit row ([support system design](../start-here/05-support-system-design.md)).
- **Housekeeping jobs scheduled only on GitHub Actions.** They stopped silently when the Actions budget ran out. Every job now runs on the one ticker, and the digest and the probe watch for absence ([how we know a job did not run](../start-here/08-how-we-know-a-job-did-not-run.md)).
- **Unpausing every monitor in one step at launch.** A monitor unpaused before the fleet has run pages on the silence it was paused to ignore. Use the order in the [go-live alerting runbook](../observability/03-go-live-alerting-runbook.md#4-the-unpause-order).
- **Reading a missing backlog gauge as zero.** A failed gauge sample is now its own state (`pendingAgesUnknown`) and opens an incident instead of looking like an empty queue.
- **Role-named route guards (an ADMIN-only helper and an ADMIN-or-STAFF helper).** They were deleted from `lib/auth-helpers.ts`; every back-office route now asks the permission matrix through `requireBackofficeSurface`, and `__tests__/backoffice/raw-role-guards-removed.test.ts` fails if a role-named guard returns. Grant a new capability by adding a key to the matrix, never by checking the role in a handler.
- **An `AdminLevel` tier (SUPER_ADMIN, ADMIN, MODERATOR) on the admin profile.** The enum was never read for a permission decision and is gone from the schema. There is one ADMIN role, and what a person may do is the matrix row, not a level.
- **A Tickets queue as the staff landing page.** The Support inbox and its case pages replaced it, and staff land there. Delete any link or checklist that sends someone to a Tickets page.
- **Old admin and staff URLs that redirected to their new homes.** The redirect stubs were deleted, so a retired URL answers 404 rather than forwarding. Update a bookmark or a note to the current path.
- **Stuck work, System jobs, Org payouts and Support spend as their own pages, and a landing page called Needs attention.** Stuck work is the Backlog tab of System health, which replaced System jobs; organisation payouts are the Organisations tab of Payouts; Support spend was removed, and the Audit log's "Refunds by staff" preset lists the same actions; the admin landing is Home. The current pages, tabs and routes are in [the information architecture](../dashboard/information-architecture.md).
