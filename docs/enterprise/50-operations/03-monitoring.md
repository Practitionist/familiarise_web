---
title: Organisation monitoring
type: reference
band: 50-operations
audience: whoever is told that an organisation feature is broken
status: live
last-reviewed: 2026-12-24
---

# Organisation monitoring

What tells us that an organisation feature broke, and where do we look? This page lists only the signals about organisations. The layers, quotas and paging are in the [observability design](../../observability/00-system-design.md), a failed or missed job is handled by [monitoring job runs](../../jobs/08-monitoring-and-tracing-failures.md), and money alerts are mapped to runbooks in [money runbooks](../../finance/70-operations/05-money-runbooks.md#alerts-that-lead-to-a-runbook).

## 1. Signals

"Event" means a row in [system events](04-system-events.md), filtered by `category` and `organizationId`.

| Signal                                         | Raised by                                                   | Where it shows                                                          | What fixes it                                                                                                                   |
| ---------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Webhook deliveries dead-lettered               | `outbound-webhooks/worker.ts`                               | One Sentry warning a run, and an audit row for each                     | [Webhooks](../40-compliance-and-data/04-outbound-webhooks.md#5-a-delivery)                                                      |
| Webhook endpoint auto-disabled                 | The same                                                    | `WEBHOOK` warning event and audit row                                   | Fix the receiver, then resume it                                                                                                |
| More than 200 deliveries due                   | `dispatch-outbound-webhooks.ts`                             | `WEBHOOK` warning event                                                 | Check that the job is running                                                                                                   |
| An export failed                               | `process-data-exports.ts`                                   | `DATA_EXPORT` error event, Sentry and an audit row                      | [Export recovery](../../jobs/04-worker-recovery.md#export-claim-and-publication)                                                |
| An organisation job is overdue                 | `/api/health/jobs`                                          | 503 and the job's name                                                  | [Monitoring job runs](../../jobs/08-monitoring-and-tracing-failures.md)                                                         |
| An invoice is held, or a rollup failed         | `settle-invoice-accruals`, `generate-subscription-invoices` | `INVOICE` event, such as `ROLLUP_PO_NOT_COVERED` or `…_ADDRESS_MISSING` | [Money runbook 7](../../finance/70-operations/05-money-runbooks.md#7-an-invoice-is-overdue-escalating-wrongly-or-not-generated) |
| A captured payment could not settle an invoice | `org-invoice-settlement.ts`                                 | `INVOICE` error event and the Backlog tab                               | [Parked captures](../../finance/50-b2b/04-invoices-purchase-orders-and-dunning.md)                                              |
| An e-invoice was rejected                      | `irp-uploader`                                              | `irpStatus` `FAILED` and `irpLastError` on the invoice. No event        | [GST invoices](../../finance/60-tax/02-gst-invoices-and-credit-notes.md)                                                        |
| An overage could not be restored or refunded   | Overage handlers and jobs                                   | `OVERAGE` event                                                         | [Money runbook 6](../../finance/70-operations/05-money-runbooks.md#6-a-member-overage-is-stuck-pending)                         |
| SSO did not add a signing-in user              | `lib/sso/jit-membership.ts`                                 | `SSO` warning event                                                     | [Single sign-on](../../authentication/sso.md)                                                                                   |
| SSO refused a sign-in                          | `lib/sso/refusal-audit.ts`                                  | `SSO_SIGN_IN_REFUSED` in the organisation's audit log                   | [Single sign-on](../../authentication/sso.md)                                                                                   |
| A member withdrew consent to booking           | `lib/compliance/dpdp.ts`                                    | `CONSENT` warning event. Their next checkout is refused                 | Expected. The member can grant it again                                                                                         |
| An erasure step could not finish               | `lib/compliance/erasure/scrub-user.ts`                      | `COMPLIANCE` error event                                                | [DPDP and privacy](../../compliance/02-dpdp-and-privacy.md)                                                                     |
| An invitation email did not go out             | The invitation send                                         | `emailDelivery` in the Invitations panel                                | [Email](../../email/README.md)                                                                                                  |

## 2. What nothing raises

These need a look, not an alert.

- **A receiver that never adopted a rotated secret.** Look for `WEBHOOK_DELIVERY_FAILED` rows for an endpoint more than a day after its `WEBHOOK_SECRET_ROTATED` row.
- **Stalled billing, seat rolls or renewals** that run without error. Run queries A to D in [money runbooks](../../finance/70-operations/05-money-runbooks.md#alerts-that-lead-to-a-runbook).

## Where in code

- Signals: `lib/enterprise/outbound-webhooks/worker.ts`, `scripts/cleanup/dispatch-outbound-webhooks.ts`, `scripts/cleanup/process-data-exports.ts`, `jobs/billing/settle-invoice-accruals.ts`, `jobs/billing/generate-subscription-invoices.ts`, `lib/payments/billing/org-invoice-settlement.ts`, `jobs/compliance/irp-uploader.ts`.
- Job freshness: `app/api/health/jobs/route.ts`, `lib/cron/operational-health.ts`.

## Deprecated & Superseded Approaches

- A table of log `event` names (`webhook.razorpay.*`, `invoice.*`, `subs.invoice.*`, `reconcile.*`, `dpdp.*`, `msme.alert.*`) and Stripe webhooks was never emitted by the code. Do not build an alert on such a name.
