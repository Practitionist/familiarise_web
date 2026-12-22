# Notifications: production backlog, in priority order

Audit of 15 December 2026 against `dev` at `16319870b`, the live Resend account and public DNS (read-only), both databases (SELECT only), and every open issue in this area with its comments. It replaces the 13 November list. Issue text was treated as a claim and checked in code; the priorities below are the audit's, not the issue labels.

## Verdict

- **Delivery plumbing: keep the core, fix the edges.** The in-house outbox is the right design and stays: a row written in the business transaction, a per-row idempotency key to Resend, a 23-hour replay window, compare-and-set settles, a policy and suppression recheck at send time, the pre-launch guard, Svix-verified ingestion, and organisation webhooks with pinned-IP protection. Resend does not queue on quota or rate limits and cannot commit with Postgres, so nothing off the shelf removes the outbox. What is wrong: about 45 sends that happen after the commit or after the response and can be lost, credential mail that is never retried, and retries that are not byte-identical.
- **Product layer: partial rewrite.** Keep the single owner of preferences, required notices, the consent ledger, and newsletter double opt-in with signed links. Rewrite the newsletter broadcast, which is one request looping over the whole list with no record of who received what. The bell stays on Novu for now.

## Owner decisions (15 December 2026)

1. The bell stays on Novu, on the Pro plan, with three fixes: a quota refusal becomes "retry later and alert"; a monthly run count in the ops digest; bell links that open the exact item and the right organisation. A Postgres inbox is filed for after launch with triggers. Email stays out of Novu.
2. Booking confirmation, payment link, receipt, refund, cancellation and the 24-hour reminder are service mail that always sends, with no unsubscribe header. One-click unsubscribe turns off only the category of the email it sits on.
3. Newsletter broadcasts move to an in-house campaign table with one row per recipient.
4. One Resend team: production gets its own sending key, every email carries an environment tag, and the production webhook ignores other tags.
5. Sign-up codes and reset links are sent before the response, with one retry.
6. Sends move inside the transaction in split pull requests, with a check that blocks a new send outside one.
7. Before launch: tell declined learners; reminders survive a reschedule; a confirm link that link scanners cannot trigger; exact replay and quota-aware retry; the DMARC schedule; one Sentry report per fan-out. A five-minute relay is filed for later.

Every pull request states who receives each notice when the booking is a learner's own, an organisation-funded one, or one with co-hosts, and tests one collaborator case and one organisation case.

## Work, in order

| Order | Pull request | What it does | Issues |
|---|---|---|---|
| P0 at go-live | Resend Pro and a production-only key (owner) | The free plan stops at 100 emails a day and 3,000 a month | Part of #2589, #3234 |
| P1 | Service mail and unsubscribe | The classification and the scoped unsubscribe | Part of this issue |
| P1 | Booking notices | Start time in both reminder keys; a notice on a declined unpaid request and on a free approval | Part of this issue |
| P1 | Credential mail | Sent before the response, one retry | Part of #2589 |
| P1 | Relay fidelity | The exact request stored and replayed; a daily-quota refusal waits for the reset; one Sentry report per fan-out; the environment tag and webhook filter | Part of #3234, #2589, #2460 |
| P1 | Sends inside the transaction (two or three parts) | Cancellation, seat changes, support status, pay link, refund processed, reschedule answers; then account, SSO, organisation billing and job notices; then the check | Closes #2796, #2910; part of #2495, #3006, #3043 |
| P1 | Novu Pro fixes | The three fixes above; plan limits corrected in the docs | Part of #3234, #3466 |
| P1 owner | DMARC | The report-authorisation record now, quarantine after two clean weeks, then reject | Part of #2476 |
| P2 | Campaigns | `Campaign` and `CampaignRecipient`, drained by the email job with consent rechecked per recipient; the confirm page with a button; a per-address signup cooldown | Closes #2508; part of #3144 |
| P2 | Erasure completeness | Delivery-event payloads scrubbed; "request received" and "completed" emails | Part of #1530 |

## Findings no issue covered

| P | Finding | Where |
|---|---|---|
| P1 | One-click unsubscribe on a reminder turns off all optional email, including payment links | `app/api/notifications/unsubscribe/route.ts` |
| P1 | A session moved to a new time loses its reminders: the key has no start time | `lib/email/senders/booking.ts`, `scripts/appointments/send-appointment-reminders.ts` |
| P1 | A declined unpaid request, or an approved free one, tells the learner nothing | `lib/booking/rejection-refund.ts` |
| P1 | Sign-up codes and reset links are stored redacted and never retried | `lib/auth.ts` |
| P1 | A Novu quota refusal (402) dead-letters every remaining bell | `lib/novu/outbox.ts` |
| P1 | Dev, previews and production share one Resend team, key and webhook; a preview bounce suppresses in production | Resend account |
| P2 | A retry rebuilds its headers; any difference makes Resend reject it and the row is marked dead though the mail went out (not yet reproduced) | `lib/email/unsubscribe.ts`, `lib/email/classify.ts` |
| P2 | A daily-quota refusal kills required mail after about 10 hours; the quota resets up to 24 hours later | `lib/email/backoff.ts` |
| P2 | A failed send in a loop reports to Sentry per recipient | `lib/email/deliver.ts`, `lib/email/send-to-recipients.ts` |
| P2 | Delivery-event rows keep the full Resend payload for a year and erasure never touches them | `app/api/webhooks/resend/route.ts` |
| P2 | A warm-up send followed by the full send mails the warm-up group twice | `app/api/admin/newsletter/broadcast/route.ts` |
| P2 | A broadcast near its cap outlives the request; it is refused outright above 2,000 | same |
| P2 | The newsletter confirm link subscribes on a plain GET | `app/api/newsletter/confirm` |
| P2 | Announcement inbox posts are refused above about 2,000 users; no targeting, no recall | `lib/novu/policy.ts` |
| P2 | Every bell links to a list page; hosts on organisation bookings land on the buyer's dashboard | `lib/novu/resolve-href.ts` |
| P2 | Sessions ask for a review only by bell | notification catalogue |
| P3 | "You're booked" can arrive after "Cancelled" when its first attempt failed | relay |
| P3 | Outbound webhook secrets are stored in plain text | `WebhookEndpoint` |
| P3 | Newsletter replies bounce: no Reply-To and no MX on the sending subdomains | broadcast route, DNS |
| P3 | Rotating the auth secret breaks every unsubscribe link already sent | `lib/email/unsubscribe.ts`, `lib/newsletter/tokens.ts` |

Missing emails: an acknowledgement that an erasure or deletion request was received and completed; a notice to organisation admins when a webhook endpoint is auto-disabled; a renewal offer (#1743).

## Triage of open issues

Problem: legit, partly, fixed (already in code), stale, or rejected. Solution: correct, partial, redesign (needs a different design), or n/a.

| Issue | Claim | Problem | Solution | P | Goes to |
|---|---|---|---|---|---|
| #2589 | Vendor launch checks; prove one booking delivers email and bell | legit: one Resend key serves every environment | correct | P1 | production key; go-live proof |
| #3234 | Vendor billing guardrails | legit: the Novu quota cliff is worse than stated; Resend quota refusals are not handled | partial | P1 | Novu Pro fixes; relay fidelity |
| #2476 | DMARC report record; owner console items | legit, confirmed in DNS | correct | P1 | owner |
| #2460 | Stamp outbox rows with their environment | partly stale since the database split | redesign: a tag on the send, checked by the webhook | P1 | relay fidelity |
| #2796 | Required notices staged after the commit | legit | correct | P2 | sends inside the transaction |
| #2910 | A removed learner can miss the notice | legit | correct | P2 | same |
| #3006 | Stranded booking notifications | the request notice is fixed; the release notice on a terminal failure is legit | correct | P2 | same |
| #2495 | Delivery-semantics fixes | the notification parts are legit | correct | P2 to P3 | same; the money parts stay with finance |
| #3043 | A failed class-exit email stage is lost | legit | correct | P3 | same |
| #2508 | Campaign outbox above 2,000 or scheduled | legit, and under-rated: it is needed for correctness, not size | partial | P2 | campaigns |
| #2898 | One booked bell per seat to the host and every co-host | legit, and it applies to email too | correct (a count digest) | P2 | open |
| #3466 | Host links on organisation bookings; a joined read | legit | correct | P2 to P3 | Novu Pro fixes |
| #2938 | Dashboards and notices branch has no pull request | legit and ageing | correct | P2 | open |
| #1743 | Renewal-offer nudge | legit, nothing built | correct | P2 | open |
| #2123 | Bulk insert and batch send for fan-outs | legit; batch send conflicts with the per-recipient check | partial | P2 | after launch |
| #1530 | Webhook payloads stored unscrubbed | legit, and it applies to delivery events too | correct | P2 | erasure completeness |
| #2640 | WhatsApp utility reminders | legit for India | correct | P2 | after launch |
| #2122 | Immediate webhook attempt; notify on auto-disable | auto-disable exists; nobody is told | partial | P3 | open |
| #2163 | Time-box the relay loops | the lease is capped; the email relay has no start deadline | partial | P3 | five-minute relay issue |
| #2797 | An erasure between render and queue leaves a row | mostly fixed | partial | P3 | open |
| #2124 | Approve and decline inside the bell | partly | redesign: link to the item | P3 | Novu Pro fixes |
| #2630 | Notification polish | the skeleton is fixed; the rest is legit | correct | P3 | open |
| #2726 | Pay-link email has no once-only claim | legit | correct | P3 | open |
| #3310 | Better Stack incident open and resolve outbox | legit | correct | P3 | open |
| #3338 | Sentry saved searches after the renames | legit owner task | correct | P3 | owner |
| #2562 | Consent-gated marketing, win-back | legit | partial: reuse the ledger and the campaign table | P3 | after campaigns |
| #2660 | Referral voided and expiring notices | legit | correct | P3 | open |
| #2659 | Resend Marketing evaluation; open tracking | legit | correct | P3 | revisit at 5,000 contacts |
| #2628 | Database-tier suites fail on a dynamic import | unverified | — | P3 | open |
| #2944, #2943 | Operator bells; a scheduled email | legit only on the unmerged branch | n/a | P3 | with #2938 |
| #3114 | No broker; stale queue docs; outbox renames | the docs, renames and decision are done | n/a | — | trim to the finance part |
| #2781 | Stale Novu text and an unsent workflow | two of its items are fixed | n/a | — | trim |
| #2971 | Nobody told about an organisation-funded booking | that part is fixed | n/a | — | trim to the finance parts |
| #705 | Redis in front of webhook dedupe | rejected: the database unique key is enough | n/a | — | close |
| #1533, #2894, #2365 | SMS, a calendar feed, messenger push | legit, low value now | defer | P4 | deferred |

## Not verified

The header-mismatch failure is reasoned from code; a failing test is written first. Novu's current plan limits were not read from the dashboard. Rendering in mail clients was not checked.
