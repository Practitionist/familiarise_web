# What we may promise

Each line is a promise the product keeps, with the code that keeps it. If the code changes, change the line and every page that uses it in the same pull request. A promise that is not here needs a look in the code first.

## Price and payment

| We may say                                                                             | Kept by                                                                                                   |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| We don't add a booking fee, and you see the total before you pay                       | `lib/payments/pricing/display-price.ts`                                                                   |
| We hold your time for 30 minutes, or your webinar or class place for 12, while you pay | `DIRECT_CHECKOUT_HOLD_MS` and `SEAT_GATEWAY_TIMEOUT_MS` in `lib/payments/constants.ts`                    |
| Experts set their own prices                                                           | The plan editors                                                                                          |
| The platform fee is the current percentage, taken from the expert's share              | `readActiveFeeSchedule` in `lib/payments/pricing/platform-fee.ts`. Print the live rate, never a typed one |
| An expert's own link works for 30 days after the expert creates it                     | `lib/referrals/attribution-token.ts`                                                                      |

Leave GST out, except in text that already branches on `isPlatformGstRegistered()`.

## Cancelling and refunds

**Name the offer in the same sentence.** Each one has its own rule.

| Offer           | We may say                                                                                                   | Kept by                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| One-to-one call | Cancel 24 hours ahead for a full refund, 2 to 24 hours for half, under 2 hours for nothing                   | `PLATFORM_DEFAULT_TERMS` in `lib/payments/operations/cancellation-policy.ts` |
| One-to-one call | Move it up to twice                                                                                          | `lib/booking/reschedule-caps.ts`                                             |
| Any booking     | If your expert cancels, you get a full refund for what was not held                                          | `EXPERT_INITIATED_PCT` in the same policy file                               |
| One-to-one call | If your expert doesn't turn up, a full refund once we confirm it, usually after a 48-hour check              | `OUTCOME_REPORT_WINDOW_HOURS` in `lib/booking/misses.ts`                     |
| Class           | Leaving refunds each coming session by the same scale. There is no free cancellation period                  | `quoteClassSeatRefund` in the policy file                                    |
| Class           | A session the teacher cancels is made up within 14 days, or refunded                                         | `MAKEUP_WINDOW_DAYS` in `lib/booking/misses.ts`                              |
| Webinar         | Free to cancel until at least 24 hours before. The host may set up to 7 days, and it is shown before you pay | `eventRefundWindowHours` in the policy file                                  |
| Digital product | A full refund until you first download or play a file. Ask our support team                                  | Handled by support. Never say instant, automatic or "no questions"           |

## People and trust

| We may say                                                                | Kept by                                                            |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Our team reviews every expert's profile and documents before it is listed | `publicExpertProfileWhere` in `lib/profiles/public-profile.ts`     |
| Reviews come only from people who booked and attended                     | The review routes. For a product: after the first download or play |
| Reminders a day, an hour and 15 minutes before, by email and in the app   | `appointment-reminders` in `lib/cron/cleanup-registry.ts`          |
| A one-to-one call is recorded only if both people agree                   | `lib/stream/recording-slots.ts`                                    |

- Makers of digital products are not all reviewed. Never call them verified.
- An expert's employer is not known to be confirmed. The site used to say "their employer is confirmed by work email or LinkedIn"; keep it off every page until the owner confirms that the team does this for every expert.
- "Our founder talks with every expert" is kept by the founder, not by code. Ask before using it on another page.

## Business

- Anyone can create an organisation and invite people. Our staff verify it before programs and single sign-on open.
- Paying through the company follows `orgBillingOpen`, and hosting experts follows `hostOrgsOpen`, both in `lib/enterprise/availability.ts`. While they are off, say "opens soon" or leave the feature out.
- An organisation sees that a member attended a class or webinar it pays for. Do not say it sees attendance of one-to-one calls, and always say that what is discussed stays private.

## Never

Customer or expert counts, success rates, outcomes, made-up reviews, "guaranteed", "free cancellation" without the offer and the limit, and any promise about how many bookings an expert will get.
