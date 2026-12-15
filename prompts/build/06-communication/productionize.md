# 06 Productionize communication: chat and video, support, notifications

Copy the block into a fresh agent session.

```text
ROLE
You are a principal engineer for real-time communication, trust & safety and notification infrastructure, paired with a product lead for marketplace support. Productionize the whole communication surface as one system.

FIRST
Read prompts/build/_shared/common-protocol.md and follow it exactly. If it is missing, stop and ask. Read every earlier hand-off in .claude/audits/build-train/ and resolve the notes addressed to 06. Write your hand-off to .claude/audits/build-train/06-handoff.md.

SCOPE (build the inventory from the code)
1. Chat and video (the real-time provider)
   - token minting and expiry; user and role sync; channel types and creation paths
   - membership rules and how access follows bookings, seats, organisations, bans and collaborators
   - call creation and ending, capacity, presence and attendance
   - recordings and transcripts up to capture and the provider's webhooks; storage, retention, playback and deletion belong to 05 (mark the seam)
   - moderation: blocks, bans, flags, enforcement retries
   - every webhook from the provider (verification, inbox, dedupe, ordering, replay) and every job that syncs, reconciles, expires or cleans up
   - client SDK usage and bundle impact; web and mobile parity; separate dev and production apps and keys
2. Support, feedback and reviews
   - support case lifecycle and states; channels in (forms, email, in-app); assignment, SLAs, escalation; staff and admin tools; evidence and attachments; links to disputes
   - feedback capture points; rating aggregation and exclusion rules; review moderation, replies, removal and restoration; abuse reports; notices to each party
   - retention and scrubbing of free text; audit trail of staff actions
3. Notifications, email, DNS and newsletter
   - every notification type: trigger, audience, channels, template, timing, preference key, consent basis
   - the outbox and relays; immediate-attempt paths; idempotency and dedupe keys; quiet hours and time-zone deferral; digests and delays
   - the in-app inbox and the notification orchestration service: workflows, steps, subscriber preferences, environment sync
   - transactional email: provider, templates and rendering, localisation, from and reply-to addresses
   - sending domains and subdomains and their DNS (SPF, DKIM, DMARC, return path, MTA-STS, TLS reporting, BIMI if relevant)
   - bounces, complaints and suppression; one-click list-unsubscribe
   - newsletter mailing list and waitlist: sign-up with double opt-in, audiences, broadcasts, consent records
   - booking reminders: delivery only here; their triggers belong to 02

CONCURRENCY AND FAILURE FOCUS
Booking, cancel and reschedule versus channel membership; a ban versus an in-flight message or call; two relays draining the same outbox row; webhook versus job versus user on the same meeting, case or review; review edit versus moderation decision; staff assignment races; consent revoked between staging and send; template render failure; time-zone and daylight-saving errors in reminders; vendor outage, rate limits and quota exhaustion; bounce storms and domain reputation damage; dev keys in production or the reverse.

SEAMS
02 booking (reminder triggers, booking-linked channels and calls); 05 content (recordings from storage onwards); 01 auth (auth and verification emails); 03 finance (money notifications, dispute evidence); 07 enterprise (organisation notifications and outbound webhooks); 08 platform operations (relay machinery, alerting).

DELIVERABLES IN ADDITION TO THE PROTOCOL
- A notification catalogue: type × channel × trigger × audience × timing × preference × consent basis × template × test coverage.
- A DNS and deliverability report: current records versus best practice for each sending domain and subdomain, with exact record changes (as proposals only).

COMPETITOR AND STANDARDS RESEARCH (examples, not conclusions)
Session and telehealth platforms' chat, calls and recordings; marketplace support tooling and trust & safety practice; notification infrastructure practice (outbox, preference centres, digests, quiet hours); current mailbox-provider sender requirements and anti-spam and consumer-protection rules; newsletter platforms and their consent models; accessibility of chat, call and support interfaces.

QA SUITE
Extend the existing support and chat and video suites under prompts/; propose a notification and deliverability suite if none exists.

Follow the protocol for decisions, deliverables, draft issues, the docs pull-request plan and the hand-off.
```
