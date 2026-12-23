# Resend

## 1. Plan and limits

The repo assumes the Free plan until launch (`docs/notifications/05-pre-production-checklist.md`, `docs/email/README.md`). VERIFIED 2026-10-17 from [resend.com/pricing](https://resend.com/pricing): Free is 3,000 emails a month, 100 a day and 3 domains; Pro is $20 a month for 50,000 (or $35 for 100,000), no daily limit, 10 domains, overage $0.90 per 1,000; API rate limit is the same on every plan. In INR that is roughly INR 1,800 a month for Pro at INR 90 to the dollar (INFERRED rate).

## 2. What causes surprise bills or outages

- The Free plan blocks rather than bills: after 100 emails in a day, further sends fail; a newsletter broadcast or a booking surge hits this first.
- Sends that bounce or complain hurt domain reputation; suppression lists prevent repeat sends.
- Retries after a transient failure count as separate sends if the first actually went out.

## 3. Exposure in this repo

- Every send goes through `deliver()` (`lib/email/deliver.ts`), or for a newsletter campaign through `heldRecipientDomain()` (`lib/email/delivery-guard.ts`) and then `deliver()`'s two phases, so QA and seed data cannot spend quota until `EMAIL_DELIVERY_MODE` is `live`. `deliver()` dead-letters a non-allowlisted recipient with `held:pre-launch`; the campaign step skips it with that reason before staging, with no `EmailOutbox` row.
- Failed sends are retried by the `drain-email-outbox` ticker target every 15 minutes with 20 rows per run, paced for the provider; `EmailOutbox`, `EmailBatchOutbox` and `EmailSuppression` carry idempotency and suppression.
- The ingest-canary and Sentry-quota alerts also send through Resend, so a capped Resend silences the alarm that reports a Sentry outage. The alert fails open.
- The `large-action-digest` job sends at most one email per active ADMIN a day, and none on a day with no large money action; its `EmailOutbox` row per admin and day keeps a re-run from sending again.
- An organisation's member import sends one invitation email per person from the same account quota. Each organisation sends at most 30 invitation emails in any rolling 24 hours (`ORG_INVITATION_DAILY_EMAILS`, `lib/enterprise/invitation-email.ts`, a code constant); the rest are issued and wait as Not sent in its Invitations panel. On Free two organisations' imports can still spend most of the day's 100, so Resend moves to Pro before any organisation imports members at scale.

## 4. Guardrails to set

Resend dashboard, Settings, Usage: note the 100 per day cap before any broadcast. Move to Pro when the trigger on the vendor page fires, not by the calendar; the trigger is kept in Notion (Familiarise / Finance and Pricing / Vendors & Spend). A campaign sends one message per recipient, paced by the email job over its runs, so a large list spreads over hours rather than one burst. When Free's quota runs out, nothing fails and nothing bills: the refusal writes the account-wide sending stop, every sender makes no call until 00:00 UTC (daily) or the hourly trial (monthly), held mail waits with no attempt spent and goes first after the stop ends, the campaign sends nothing more until then, and a sign-up code or reset link request is told to try again later (`docs/email/README.md` section 3).

## 5. When to move to Pro

Before launch at the latest: on Free only the last five emails of a day are kept for sign-in codes. Which plan we are on and the earlier trigger that moves the owner up: value kept in Notion (Familiarise / Finance and Pricing / Vendors & Spend; the matching row is in Familiarise / Finance and Pricing / Finance Lever Register). Free stops sending at 100 emails a day (3,000 a month), so a marketing batch or a booking surge on Free fails rather than bills. The reminder is also a line in the launch checklist (`docs/notifications/05-pre-production-checklist.md`, Step 5) and in the [booking v2 direction record](../../../../docs/decisions/2026-11-03-booking-v2-direction.md).

## 6. Monitor

Resend MCP `get-usage` and `get-email-metrics`; `list-emails` for recent sends.
