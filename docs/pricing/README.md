---
title: Pricing
type: reference
status: live
last-reviewed: 2026-12-24
---

# Pricing

Pricing decides what a buyer sees, what a buyer is charged, and what the platform and the expert keep from an order: the list price, discount codes, the referral welcome discount and credits, GST, and the platform fee and its waivers. These pages say how the levers fit together and where each is capped. How checkout commits an order is in [checkout and pricing](../finance/10-money-in/01-checkout-and-pricing.md), and the ledger is in [finance](../finance/README.md).

| #   | Page                                                   | Read it to learn                                                                 |
| --- | ------------------------------------------------------ | -------------------------------------------------------------------------------- |
| 00  | [Overview](00-overview.md)                             | Which levers exist, where each is set, what enforces it, and what does not exist |
| 01  | [One order, one pipeline](01-one-order-pipeline.md)    | The order of the steps, who funds each, the cap, and a worked ₹1,000.00 order    |
| 02  | [Coupons and early-bird](02-coupons-and-early-bird.md) | Seller-funded codes and early-bird prices, designed and not built **(planned)**  |

The repository holds mechanisms, rules, field names and what a user reads on screen. The approved price levels, the reasons for them, unit economics and competitor practice are kept in Notion (Familiarise / Finance and Pricing / Pricing Strategy, Unit Economics & Financial Model and Finance Lever Register; Familiarise / Strategy and Competition / Competitor Register).

## Deprecated & Superseded Approaches

- **A flat 20 % platform fee.** The constant `PAYOUT_CONSTANTS.PLATFORM_FEE_PERCENTAGE` is only the fallback while no `PlatformFeeSchedule` is approved. Read the schedule, never the constant.
- **Suggested discount codes written into checkout pages** (`WEBINAR10`, `CLASS15`, `SUB20`). They were never database rows. The only entry point is the code input.
- **A pricing roadmap page.** Open items are in [the overview](00-overview.md#what-does-not-exist-yet) and in GitHub issues.
