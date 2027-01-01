---
title: Feature flags and rollout
type: reference
band: 30-programs-and-lifecycle
audience: engineers or operators turning an organisation behaviour on
status: live
last-reviewed: 2026-12-24
---

# Feature flags and rollout

Which switches change organisation behaviour. The deployment variables are set on the host, so a change needs a redeploy. That is deliberate for a switch that changes billing: a flip at run time would settle some payments one way and others the other. No switch exists per funding source, because wallet, invoice and licence share one schema.

## Deployment variables

| Variable                      | Default, and what turns it on      | Off, or unset                                                                                                                                                                                            |
| ----------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ENABLE_HOST_ORGS`            | off; `true`                        | Creating a host or switching hosting on is 400 `HOST_ORGS_GATED` and the wizard hides the option. No host split is made, the earnings list is 404, and organisation products are neither listed nor sold |
| `ENABLE_LIVE_PAYOUTS`         | off; `true`                        | Payouts are batched and approved, but nothing is sent to the bank. They are shown as waiting, never as failed ([go-live](../../finance/70-operations/07-go-live-checklist.md))                           |
| `PAYMENTS_LIVE_FROM`          | unset; a date and time with a zone | No payment counts as practice, and live payouts refuse to run ([the go-live moment](../../finance/40-payouts/11-practice-money-and-the-go-live-moment.md))                                               |
| `ENABLE_DUNNING_SUSPEND`      | off; `true`                        | An organisation with an overdue invoice keeps booking, and dunning never stamps a suspension                                                                                                             |
| `ENABLE_CONSOLIDATED_INVOICE` | **on**; only `false` turns it off  | With `false` the monthly invoice rollup is skipped and reports an error, and unbilled accruals pile up                                                                                                   |
| `RATE_CARD_SCOPED_RESOLUTION` | off; `on`                          | Settlement uses the member override, the organisation default and the platform default. Contract and plan cards are never chosen ([rate cards](../../finance/50-b2b/03-rate-cards-and-overage.md))       |
| `PLATFORM_GSTIN`              | unset; a valid GSTIN               | Organisation-funded checkout, wallet top-ups and organisation invoices are refused ([why](../00-foundations/01-overview.md#why-organisations-buy-only-after-gst-registration))                           |

`ENABLE_HOST_ORGS` is the widest of these. The earnings split and checkout require the exact string `true`, but organisation creation (`isHostOrgsEnabled()`) also accepts `TRUE` or spaces, which would allow a host with no split, so set it to `true` exactly. Turning it off does not clear `canHost` on an organisation that has it, and does not hide its payouts and rate-card routes. Turning `RATE_CARD_SCOPED_RESOLUTION` on changes which card pays live money, so audit the organisation's scoped cards first.

`ENABLE_TDS_ADMIN_VIEW` (off by default) shows the TDS filing screens; while it is off `/api/admin/tds` answers 404 and TDS is still withheld and recorded.

Other flags that do not change organisation behaviour live with their subject: TDS ([withholding](../../finance/40-payouts/06-tds-withholding.md), [rules and returns](../../finance/60-tax/03-tds-rules-and-returns.md)), saved cards and EMI ([gateway](../../finance/10-money-in/04-razorpay-gateway-and-currency.md)), log shipping ([system events](../50-operations/04-system-events.md)) and e-invoicing credentials ([required secrets](../50-operations/07-required-secrets.md)).

## Per-organisation switches

These are data on the organisation, not deployment settings.

| Switch                        | What it does                                                                                                                                                                                                                      |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `canSponsor`, `canHost`       | Which pages and routes exist; a route for a missing capability is 404 ([organisation types](../00-foundations/02-organization-types.md), [dashboard pages](04-dashboard-pages.md))                                                |
| `isPublic`, plan `visibility` | What the public sees ([public pages](05-public-pages-and-discovery.md))                                                                                                                                                           |
| `enforceSSO`                  | Whether members on verified domains must use SSO ([SSO](../20-iam-and-security/01-sso-and-authentication.md))                                                                                                                     |
| `dataResidencyRegion`         | Set at creation (`IN` by default, or `US` or `EU`). It picks the GST buyer country: `IN` is domestic, so a sponsor needs a GST state to be created, to start sponsoring and to be invoiced. Any other value invoices as an export |

## Bringing a customer up

Start a sponsor on `PERSONAL` or `WALLET` funding, invite learners, and make one test booking, which exercises the whole funding path. Move it to `INVOICE` or `LICENSE` once a contract is signed. Before taking self-serve customers, decide whether an overdue organisation should stop booking (`ENABLE_DUNNING_SUSPEND`). Turn on hosting only after the organisation's host-side checks and with `ENABLE_HOST_ORGS` on. The wizard and SSO steps are in [onboarding a new enterprise org](../50-operations/02-runbooks.md).

## Where in code

| What                 | Where                                                                           |
| -------------------- | ------------------------------------------------------------------------------- |
| Boolean flags        | `lib/feature-flags.ts`, `lib/enterprise/feature-flag.ts`                        |
| Scoped cards, rollup | `lib/api/organizations/rate-card.ts`, `jobs/billing/settle-invoice-accruals.ts` |
| Host gate, GST state | `app/api/organizations/route.ts`, `app/api/organizations/[orgId]/route.ts`      |
| GST buyer country    | `orgBuyerCountry` in `lib/compliance/gst.ts`                                    |
| Dunning suspension   | `jobs/billing/dunning.ts`, `lib/payments/checkout/org-funding.ts`               |

## Deprecated & Superseded Approaches

- **`DPDP_SWEEPER_DELETE`, `ENABLE_MOCK_PAYMENTS` and `MAX_INVOICE_BOOKING_PAISE` as variables, `ENABLE_PROVIDER_ORGS` and `ENABLE_STRIPE_PAYOUTS`.** None exists. The consent sweeper deletes only with `?delete=1`, mock payments follow `NODE_ENV=development`, the starter credit limit is a constant, and `ENABLE_HOST_ORGS` replaced the provider name. Delete leftover copies from every environment.
- **WIP banners on half-built permutations.** The component is gone.
