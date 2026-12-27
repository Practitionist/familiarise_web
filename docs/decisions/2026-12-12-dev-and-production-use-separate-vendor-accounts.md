# ADR: Dev and production use separate vendor accounts, with the same variable names

- **Status:** accepted by the owner on 2026-12-12.
- **Supersedes:** the "When this changes" plan in [one Stream app for every environment until launch](./2026-11-06-shared-stream-app-until-launch.md), which created a development Stream app and moved previews to it. The direction is reversed below.
- **Related:** [the pattern, the context table and the state](../deployment/vendor-environment-separation.md); [Part 9 of the money go-live checklist](../finance/70-operations/07-go-live-checklist.md#part-9-dev-and-production-use-separate-vendor-accounts); [the database split](../deployment/database-environment-facts.md#why-two-projects-and-not-one-or-a-branch).

## Context

Production and everything else were separated at the database on 12 December 2026, and nowhere else. Netlify held 58 variable names, and 27 of them had a single value on the `all` context, including the Razorpay, Stream, Upstash, R2 and `BETTER_AUTH_SECRET` values. A value on `all` is a value on production, so a preview, a laptop and production shared those vendors. One Resend key served every context except the webhook, which goes to production only.

The Cloudflare R2 bucket was the live example. Both buckets and one account-wide token were shared by every environment, so a destructive sweep in one environment could see storage written by another. The digital-products sweep (`deleteOrphanPage` in `lib/digital-products/storage-sweep.ts`) deletes any key older than 24 hours that no row of its own database names, and at the time of this decision it had no guard against deleting most of a page. Previews already wrote into that bucket, so production's sweep could delete a preview's product files, and a laptop holding the shared credentials could delete production's.

## Decision

1. **One name, one value per Netlify context.** Every environment reads the same variable names; production, `deploy-preview`, `branch-deploy` and `dev` each carry their own value. No name has an environment suffix.
2. **Production gets the new thing; everything else keeps what it has.** Production is the context with one Netlify entry and no laptops, so changing it touches the fewest consumers. This is why the Stream and Resend splits below do not edit every `.env`.
3. **Applied on 12 and 13 December 2026, by the infra session:** one pair of R2 buckets per environment, one Upstash database per environment, and the Netlify hygiene corrections ([reference page, section 3](../deployment/vendor-environment-separation.md#3-done-on-12-and-13-december-2026-and-the-one-owner-step-left)). The bucket-scoped R2 tokens are the one owner step left, because a secret shown once must not pass through an agent.
4. **Mandatory at go-live:** a new production Stream app, with the current app becoming the development app; a production Resend key with sending access to both mail domains (restricting it to one domain waits until the newsletter launches, because the newsletter sends from the other domain), Resend Pro before `EMAIL_DELIVERY_MODE=live`, and live mode on production only; a new production `BETTER_AUTH_SECRET`, rotated through `BETTER_AUTH_SECRETS`, and a new production `AUTH_CONFIG_ENCRYPTION_KEY`, a separate variable whose sealed data is re-encrypted by `scripts/rotate-sso-secret-key.ts` (steps in [Part 9, item 1 of the go-live checklist](../finance/70-operations/07-go-live-checklist.md#91-mandatory-at-go-live)), before real staff enrol two-factor sign-in; Razorpay live keys and webhook secret on the production context only, with `RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION` deleted; and Supabase Pro.
5. **Optional, at the owner's choice:** moving Cloudflare from a personal account to a company account; a separate non-production Google OAuth client; a 30-day expiry rule on the non-production R2 buckets; PostHog, production only, when it is built.

## Why the Stream direction is reversed

The 6 November plan created a new development app and moved every non-production context to it, which meant new keys in every local `.env` and in two Netlify contexts, plus a purge of the old app's data. The old app now holds about 98% orphaned mock data, because both databases were rebuilt after it was filled. Making the old app the development app and creating the new app for production leaves every existing `.env` and preview untouched, needs no purge, and starts production with an empty app. The cost is that the production-key guard in the parked pull request "fix(stream): refuse the production Stream key outside production" must name the new key before it merges.

## Alternatives rejected

- **Suffixed names such as `R2_BUCKET_PROD`.** They add about 13 names and a selector in every reader, and a reader that misses the selector silently uses the wrong credential. A context value cannot be mis-selected.
- **A second Netlify site.** Contexts already give one value per environment on the Pro plan, with no extra deploy pipeline.
- **A second Resend team, a second Sentry project, a Better Stack dev set and a Novu staging environment.** Each costs setup and money for little added safety: a separate sending-only production key, the Sentry `environment` tag, production-only Better Stack values and Novu's built-in Development and Production environments already separate what matters.
- **Wiping the old R2 buckets and reusing them for production.** The new-bucket option deletes nothing and starts production empty, so its sweeps have nothing to refuse.

## Consequences

- Netlify's value rows grow from about 102 to about 145 while the names stay near 60. Separation adds almost no spend: the second Supabase project is the only paid item it forces, and the figure is kept in Notion (Familiarise / Finance and Pricing / Vendors & Spend).
- A secret cannot be given to the `dev` context, so a laptop's `.env` is where its non-production secrets live.
- The check that every separated name has no `all` row stays a release-time read of Netlify, because a Netlify token is not in CI.

## Deprecated & Superseded Approaches

- **Create a development Stream app and move previews to it (2026-11-06 plan).** Replaced by a new production app and the current app as development.
- **Keep one Stream app, one R2 pair and one Redis database for every environment until launch.** It was reasonable while every row was mock data; it stopped being safe once sweeps could delete another environment's objects.
