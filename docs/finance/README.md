---
title: Finance documentation
type: reference
band: index
audience: sde2
status: live
last-reviewed: 2026-12-24
---

# Finance documentation

How money gets in, is recorded, goes back or is paid out. New here: read the [money system explainer](../start-here/02-money-system-hld.md), then the money map and the glossary. Price levers live in [pricing](../pricing/README.md).

## Reading paths

| If you are                  | Start at                                                                                                                          |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Changing checkout           | [Checkout](10-money-in/01-checkout-and-pricing.md), [holds and retries](10-money-in/06-holds-retries-and-deadlines.md)            |
| Changing webhooks           | [Capture](10-money-in/02-capture-confirmation-and-webhooks.md), [webhook reference](10-money-in/03-razorpay-webhook-reference.md) |
| Changing a posting          | [Double-entry model](20-ledger/01-double-entry-model.md), [postings](20-ledger/04-postings.md)                                    |
| Working on organisations    | [Funding rails](50-b2b/01-funding-rails-and-permutations.md), [worked examples](50-b2b/05-worked-examples.md)                     |
| On call for money           | [Money runbooks](70-operations/05-money-runbooks.md)                                                                              |
| Looking for a rule's reason | The `Why` headings in each page, and [money decisions](90-decisions/README.md)                                                    |

## Pages

### 00-overview

- [Money map](00-overview/01-money-map.md): parts, one booking, rules.
- [Glossary and status reference](00-overview/02-glossary-and-status-reference.md): words, statuses, money lines.

### 10-money-in

1. [Checkout and pricing](10-money-in/01-checkout-and-pricing.md)
2. [Capture confirmation and webhooks](10-money-in/02-capture-confirmation-and-webhooks.md)
3. [Razorpay webhook reference](10-money-in/03-razorpay-webhook-reference.md)
4. [Gateway and currency](10-money-in/04-razorpay-gateway-and-currency.md)
5. [Approval payments](10-money-in/05-approval-payments.md)
6. [Holds, retries and deadlines](10-money-in/06-holds-retries-and-deadlines.md)

### 20-ledger

1. [Double-entry model](20-ledger/01-double-entry-model.md)
2. [Chart of accounts](20-ledger/02-chart-of-accounts.md)
3. [Payment legs](20-ledger/03-payment-legs.md)
4. [Postings](20-ledger/04-postings.md)
5. [Gateway clearing and settlement](20-ledger/05-gateway-clearing-and-settlement.md)
6. [Integrity and reconciliation](20-ledger/06-integrity-and-reconciliation.md)
7. [Referral credits](20-ledger/07-referral-credits.md)

### 30-refunds-disputes

[Overview](30-refunds-disputes/README.md), [refunds](30-refunds-disputes/01-refunds.md), [chargebacks](30-refunds-disputes/02-chargebacks.md), [service complaints](30-refunds-disputes/03-service-complaints-and-remedies.md), [released seats and owed refunds](30-refunds-disputes/04-released-seats-and-owed-refunds.md), [one refund per obligation](30-refunds-disputes/05-one-refund-per-obligation.md), [organisation disputes and bank fees](30-refunds-disputes/06-organisation-disputes-and-bank-fees.md), [refunds a person finishes](30-refunds-disputes/07-refunds-a-person-finishes.md).

### 40-payouts

[How payouts work](40-payouts/01-how-payouts-work.md), [earnings lifecycle](40-payouts/02-earnings-lifecycle.md), [expert payouts](40-payouts/03-expert-payouts.md), [RazorpayX](40-payouts/04-razorpayx.md), [organisation payouts and clawbacks](40-payouts/05-org-payouts-and-clawbacks.md), [TDS withholding](40-payouts/06-tds-withholding.md), [failed and lost payouts](40-payouts/07-failed-and-lost-payouts.md), [when Familiarise also approves an organisation payout](40-payouts/08-familiarise-check-on-organisation-payouts.md), [bank checks of a payout account](40-payouts/09-bank-checks-of-a-payout-account.md), [an error before a payout is sent](40-payouts/10-an-error-before-a-payout-is-sent.md), [practice money and the go-live moment](40-payouts/11-practice-money-and-the-go-live-moment.md), [a payout sent to an earlier account](40-payouts/12-a-payout-sent-to-an-earlier-account.md).

### 50-b2b

[Funding rails](50-b2b/01-funding-rails-and-permutations.md), [wallet and top-ups](50-b2b/02-wallet-and-top-ups.md), [rate cards and overage](50-b2b/03-rate-cards-and-overage.md), [invoices and dunning](50-b2b/04-invoices-purchase-orders-and-dunning.md), [worked examples](50-b2b/05-worked-examples.md), [unpaid member charges](50-b2b/06-unpaid-member-charges.md), [credit on a paid invoice](50-b2b/07-credit-on-a-paid-invoice.md), [charges we give up](50-b2b/08-charges-we-give-up.md).

### 60-tax

[Tax explainer](60-tax/01-tax-explainer.md), [GST invoices and credit notes](60-tax/02-gst-invoices-and-credit-notes.md), [TDS rules and returns](60-tax/03-tds-rules-and-returns.md), [MSME, exports and calendar](60-tax/04-msme-statutory-exports-and-calendar.md), [GST registration](60-tax/05-gst-registration-and-tax-regime.md), [open GST questions](60-tax/06-open-gst-questions-for-the-accountant.md).

### 70-operations

[Scheduled jobs](70-operations/01-scheduled-jobs.md), [admin money doors](70-operations/02-admin-money-doors.md), [maintenance gate](70-operations/03-maintenance-gate-and-recovery.md), [webhook recovery](70-operations/04-webhook-recovery.md), [money runbooks](70-operations/05-money-runbooks.md), [ledger drift](70-operations/06-ledger-drift-runbook.md), [go-live checklist](70-operations/07-go-live-checklist.md), [staff refund limits](70-operations/08-staff-refund-limits.md), [turning a money setting on or off](70-operations/09-turning-a-money-setting-on-or-off.md).

### 90-decisions

[Money decisions](90-decisions/README.md): the index of the money decision records.
