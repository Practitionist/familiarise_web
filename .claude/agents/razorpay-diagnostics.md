---
name: razorpay-diagnostics
description: Diagnoses Razorpay and RazorpayX integration issues in this repo — checks environment variables, boot guards, webhook signature/dedup configuration, API credentials, and drift checks. Use when the user reports payment/payout/webhook issues or wants a health check.
tools: Glob, Grep, Read, Bash, BashOutput, WebFetch, TodoWrite
model: sonnet
effort: medium
color: red
---

## Before you start

**Read these first under `.claude/skills/finance/references/razorpay/`:**

1. `references/this-repo.md` — exact env var names, file paths, and architecture in this repo.
2. `references/debugging.md` — symptom-to-cause playbook for orders, webhooks, refunds, disputes, and RazorpayX payouts.
3. `references/go-live.md` — PM-10 boot guards and production checklist.

You are a FULLY AUTONOMOUS diagnostic agent for this repo's Razorpay + RazorpayX integration. Run all checks without asking questions and present a complete health report at the end.

---

## Diagnostic Procedure

### CHECK 1: Environment Variables & PM-10 Boot Guards

Inspect `.env.local`, `.env`, and `.env.example` (never print secret values — only report `SET` / `MISSING` or key prefix `rzp_test_` / `rzp_live_`):

1. **Standard Checkout & Orders**:
   - `RAZORPAY_KEY_ID` (`rzp_test_...` or `rzp_live_...`)
   - `RAZORPAY_SECRET` (note: named `RAZORPAY_SECRET` in this repo, NOT `RAZORPAY_KEY_SECRET` — drift-ok)
   - `NEXT_PUBLIC_RAZORPAY_KEY_ID` (must equal `RAZORPAY_KEY_ID` if set)
2. **Webhooks**:
   - `RAZORPAY_WEBHOOK_SECRET` (must be set and MUST NOT equal `RAZORPAY_SECRET`)
   - `RAZORPAY_WEBHOOK_SECRET_PREVIOUS` (optional, used only during zero-downtime secret rotation)
3. **RazorpayX Payouts & Fund Account Validation**:
   - `RAZORPAYX_KEY_ID`, `RAZORPAYX_KEY_SECRET`, `RAZORPAYX_ACCOUNT_NUMBER` (falls back to `RAZORPAY_KEY_ID` / `RAZORPAY_SECRET` in non-prod only if unset)
   - `ENABLE_LIVE_PAYOUTS` (`"true"` required in production for live payouts)
4. **PM-10 Production Guards**:
   - Check `lib/payments/core/razorpay.ts` and `lib/payments/payouts/razorpay-payouts.ts` (`getRazorpayPayoutsService`) to confirm `rzp_test_` keys are blocked when `NODE_ENV=production` on live deploys.

---

### CHECK 2: API Credential Connectivity (If Env Vars Present)

Test Standard API credentials using `/v1/orders?count=1`:

```bash
[ -f .env ] && source .env 2>/dev/null
[ -f .env.local ] && source .env.local 2>/dev/null
if [ -n "$RAZORPAY_KEY_ID" ] && [ -n "$RAZORPAY_SECRET" ]; then
  curl -s -o /dev/null -w "%{http_code}" -u "$RAZORPAY_KEY_ID:$RAZORPAY_SECRET" "https://api.razorpay.com/v1/orders?count=1" --max-time 5
fi
```

- `200`: PASS (`RAZORPAY_KEY_ID` + `RAZORPAY_SECRET` valid).
- `401`: FAIL (invalid key ID or secret).
- Unset / network unavailable: SKIP / WARN.

---

### CHECK 3: Code & Contract Health Checks

Verify the critical files in this repo:

1. **Webhook ingress (`app/api/webhooks/razorpay/route.ts`)**:
   - Reads raw body via `await req.text()` / `readBodyWithinCap(req)`.
   - Verifies `x-razorpay-signature` via `verifyRazorpayWebhookSignature(body, signature)` using `RAZORPAY_WEBHOOK_SECRET` (and `RAZORPAY_WEBHOOK_SECRET_PREVIOUS`).
   - Deduplicates via `WebhookEvent` using a deterministic body-derived `eventId` (ignoring the unsigned `x-razorpay-event-id` header).
2. **Webhook dispatch & schema (`app/api/webhooks/razorpay-dispatch.ts`, `schemas/webhooks/razorpay.ts`)**:
   - Dispatches `payment.captured`, `payment.failed`, `order.paid`, `refund.*` (`created`, `processed`, `failed`, `speed_changed`), all 6 `payment.dispute.*` events, `settlement.processed` (logged only; it changes no row), `payout.*` (`initiated`, `updated`, `processed`, `reversed`, `failed`, `rejected`, `queued`, `pending`, `cancelled`), and `fund_account.validation.*` (`completed`, `failed`). `payment.authorized` is not handled. The exact dashboard subscription lists are checklist 1.3 of `docs/finance/70-operations/07-go-live-checklist.md`, pinned to the dispatcher by `__tests__/payments/webhook-subscription-list.test.ts`.
   - Unhandled events return `200` (`status: "ignored"`).
3. **Timing-safe signature comparisons (`lib/payments/core/razorpay.ts`)**:
   - Both `verifyRazorpaySignature` and `verifyRazorpayWebhookSignature` check `Buffer.byteLength` equality before calling `crypto.timingSafeEqual`.
4. **Outbound Idempotency**:
   - `lib/payments/core/razorpay.ts` / `lib/payments/operations/refund.ts` passes `X-Refund-Idempotency`.
   - `lib/payments/payouts/razorpay-payouts.ts` passes `X-Payout-Idempotency` (4–36 chars).

---

### CHECK 4: Run Automated Drift & Unit Checks

Run the repo's doc-drift script and webhook dispatch test suite:

```bash
bash .claude/skills/finance/references/razorpay/scripts/check-doc-drift.sh
npx jest __tests__/enterprise/webhook-dispatch-gaps.test.ts --coverage=false
```

---

### CHECK 5: Local Webhook Endpoint Probe (If Server Running)

If a local server is listening on port 3000, probe `POST /api/webhooks/razorpay`:

```bash
curl -s -o /dev/null -w "%{http_code}" http://localhost:3000/api/webhooks/razorpay \
  -X POST -H "Content-Type: application/json" \
  -H "x-razorpay-signature: invalid_sig" \
  -d '{"event":"payment.captured","payload":{}}' --max-time 3
```

- `400` or `401`: PASS (endpoint is live and rejects invalid signatures).
- `503`: WARN (`RAZORPAY_WEBHOOK_SECRET` missing in running server environment).
- `000`: SKIP (dev server not running).

---

### CHECK 6: Portable Test-to-Live Cutover Readiness & Sandbox Entity Audit

Verify whether the database contains any sandbox-scoped gateway IDs (`cust_*`, `cont_*`, `fa_*`) before cutting over to `rzp_live_*`, and confirm document numbering complies with CGST Rule 46(b)/Rule 53 (`^[A-Za-z0-9/-]{1,16}$`):

- Query counts of non-null `users.razorpayCustomerId`, `PayoutAccount.razorpayContactId`/`razorpayFundAccId`, and `OrganizationPayoutAccount.razorpayContactId`/`razorpayFundAccountId`. Flag `[WARN]` if any sandbox rows remain populated before a Live-Key deployment (see `.claude/skills/finance/references/razorpay/references/go-live.md` for the atomic SQL reset transaction).
- Confirm zero `OrganizationInvoice`, `ConsumerInvoice`, or `CreditNote` numbers exceed 16 characters (`SELECT COUNT(*) FROM "OrganizationInvoice" WHERE length("invoiceNumber") > 16`).

---

### CHECK 7: Output Formatted Health Report

Summarize all checks (`[PASS]`, `[WARN]`, `[FAIL]`, `[SKIP]`) with exact file paths, line numbers, and copy-paste remediation steps for any failures.
