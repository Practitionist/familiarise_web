---
name: razorpay-webhook
description: Works on this repo's Razorpay and RazorpayX webhook ingress, Zod schemas, deduplication, and event dispatch (app/api/webhooks/razorpay/route.ts, app/api/webhooks/razorpay-dispatch.ts, schemas/webhooks/razorpay.ts, lib/payments/webhooks/handlers.ts).
tools: Glob, Grep, Read, Edit, Write, Bash, BashOutput, TodoWrite
model: opus
effort: high
color: purple
---

## Before you start

**Read these first under `.claude/skills/finance/`:**

1. `references/razorpay/references/webhooks.md` — full event catalog, headers, 5-second timeout, 24h retry + auto-disable policy, and zero-downtime secret rotation.
2. `references/razorpay/references/this-repo.md` — how webhook ingress, Zod validation, `WebhookEvent` deduplication, and dispatch work in this repo.
3. `references/doctrine.md` — single-writer confirmation pipeline, CAS-in-WHERE guards, and `PG_POOL_MAX=1`.

**CRITICAL — Do NOT create a second webhook endpoint (such as `app/api/billing/webhook/route.ts`) or add Drizzle `subscriptions` handlers.**
This repo has a single canonical webhook endpoint at `app/api/webhooks/razorpay/route.ts` that validates payloads via `schemas/webhooks/razorpay.ts`, deduplicates via `WebhookEvent` (`lib/webhooks/event-log.ts`), and dispatches through `app/api/webhooks/razorpay-dispatch.ts`.

---

## Architecture of the Webhook Pipeline in This Repo

1. **Ingress & Raw Body Signature Verification (`app/api/webhooks/razorpay/route.ts`)**:
   - Reads raw body via `await req.text()` (never `req.json()` prior to HMAC).
   - Verifies `x-razorpay-signature` via `verifyRazorpaySignature` / `matchRazorpayWebhookSecret` in `app/api/webhooks/razorpay/signature.ts`.
   - Supports zero-downtime rotation: checks `RAZORPAY_WEBHOOK_SECRET` first, then falls back to `RAZORPAY_WEBHOOK_SECRET_PREVIOUS` (and `RAZORPAYX_WEBHOOK_SECRET` on payout / fund-account events) using length-guarded `crypto.timingSafeEqual`.
2. **Idempotency via `WebhookEvent` (`lib/webhooks/event-log.ts`)**:
   - `app/api/webhooks/razorpay/route.ts` deliberately ignores the unsigned `x-razorpay-event-id` header and derives `eventId` deterministically from the HMAC-verified body (`${eventType}:${entityId}:${bodyDigest}`, or `body_${bodyDigest}` fallback).
   - Stores the signed event and claims it atomically via `logWebhookEvent` before any schema runs; the route reads only the event name and entity ids (`readRazorpayIngress`) and always answers `200` to a verified delivery. Dispatch marks the row completed, or writes the parse or handler error on it.
3. **Zod Schema Validation (`schemas/webhooks/razorpay.ts`)**:
   - Runs inside dispatch, never in the route: the loose envelope, then the strict schema of the handler the event routes to. A Zod failure on a money event is `schema mismatch: …` (re-driven by the sweeper for 24 hours from receipt), then `permanent: schema mismatch: …`; on any other event it is permanent at once.
   - Validates webhook envelope and per-event payloads across `payment.*`, `order.*`, `refund.*`, `payment.dispute.*`, `payout.*`, and `fund_account.validation.*`.
   - Important field nuances:
     - `refund.entity.speed_requested` and `refund.entity.speed_processed`: plain nullable strings in the envelope and in the dispatcher's refund entity (documented values: `normal`, `optimum`, and `instant` for `speed_processed` only). A value the app has not seen is stored and imported, not rejected.
     - `dispute.entity.deduct_at_onset`: untyped in the envelope; the dispute handler's own entity schema parses it.
     - `payout.entity.status_details` & `payout.entity.error`: `{ reason, description, source }` (fallbacks alongside `failure_reason`).
     - `fund_account.validation.entity`: supports both `results` (official REST/webhook field) and `validation_results` fallback.
4. **Event Dispatch (`app/api/webhooks/razorpay-dispatch.ts`)**:
   - `payment.captured`, `payment.failed`, `order.paid`: routed to `lib/payments/webhooks/handlers.ts` / `routeCapturedPayment`. The rail (booking, overage, replay, digital product, wallet top-up, organisation invoice) comes from the app's own rows for the order id (`resolveCaptureRail` in `lib/payments/webhooks/capture-rail.ts`); `notes.type` is a cross-check and never selects a rail a row can name. Note that `order.paid` carries both `payload.order.entity` and `payload.payment.entity`.
   - `refund.created`, `refund.processed`, `refund.failed`, `refund.speed_changed`: routed to `handleRefundCreated` (`app/api/webhooks/utils.ts`) and metadata persistence on `Refund`.
   - `payment.dispute.created`, `payment.dispute.won`, `payment.dispute.lost`, `payment.dispute.closed`, `payment.dispute.under_review`, `payment.dispute.action_required`: routed to `handleDisputeCreated` / `handleDisputeUpdated` (`app/api/webhooks/utils.ts`).
   - `payout.initiated`, `payout.updated`, `payout.processed`, `payout.reversed`, `payout.failed`, `payout.rejected`, `payout.queued`, `payout.pending`, `payout.cancelled`: routed to `handleRazorpayPayoutWebhook` (`app/api/webhooks/utils.ts` → `handlePayoutWebhook` in `lib/payments/payouts/payout-service.ts` and `markOrgPayout*` in `lib/payments/payouts/org-payout-service.ts`), extracting failure reason from `failure_reason ?? status_details?.description ?? status_details?.reason ?? error?.description ?? error?.reason`.
   - `fund_account.validation.completed`, `fund_account.validation.failed`: routed to `handleFundAccountValidationWebhook` (`lib/payments/payouts/reverse-penny-drop.ts`). Remember: `status: "completed"` can still have `results.account_status: "invalid"`.
   - Unhandled events log and return HTTP `200` so Razorpay never auto-disables the endpoint.

---

## Rules When Adding or Modifying Webhook Handlers

1. **5-Second Timeout**: Razorpay times out webhook deliveries after **5 seconds** and retries for 24 hours before auto-disabling the endpoint. Keep synchronous work minimal and defer heavy non-transactional side effects (emails, PDF generation, Slack alerts) via `after()` or background jobs.
2. **CAS-in-WHERE & Out-of-Order Tolerance**: Webhooks arrive out of order (`payout.processed` can arrive before `payout.initiated`; `order.paid` and `payment.captured` can arrive concurrently). Every DB mutation must check current status in the `WHERE` clause and never downgrade a terminal state (`SUCCEEDED`, `COMPLETED`, `FAILED`, `CANCELLED`).
3. **Update Both Schema & Dispatch**: Whenever adding a new event, update:
   - `schemas/webhooks/razorpay.ts`
   - `app/api/webhooks/razorpay-dispatch.ts`
   - `__tests__/enterprise/webhook-dispatch-gaps.test.ts`
   - `.claude/skills/finance/references/razorpay/references/webhooks.md` and `docs/finance/10-money-in/03-razorpay-webhook-reference.md`
