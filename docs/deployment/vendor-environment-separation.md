---
type: reference
audience: engineer
status: live
last-reviewed: 2026-12-13
---

# Dev and production use separate vendor accounts: the pattern, the context table and the state

This page is the reference for how production and everything else (deploy previews, the `dev` branch deploy and laptops) are kept apart at every third-party vendor. It holds the one rule, the table of which Netlify context carries which value, and the three separations that are done or being applied now, each with the command that proves it. The steps that wait for go-live, with their owners and order, are in [Part 9 of the money go-live checklist](../finance/70-operations/07-go-live-checklist.md#part-9-dev-and-production-use-separate-vendor-accounts). The decision and the alternatives that were rejected are in [the decision record](../decisions/2026-12-12-dev-and-production-use-separate-vendor-accounts.md). Supabase is not repeated here; its two projects and their plan limits are in [the database environment facts](./database-environment-facts.md).

Nothing on this page holds a secret, a value or a project reference. The repository is public, so key names and context names are the only thing it can say.

## 1. The rule

**Every environment reads the same variable names, and each Netlify context gives each name its own value.** There is one value per context (`production`, `deploy-preview`, `branch-deploy`, and `dev` for the Netlify CLI). A name never carries an environment suffix, so there is no `R2_BUCKET_PROD`.

The reasons, each with what makes it true:

- **A context value cannot be mis-selected.** A suffixed name needs a selector in every reader (`lib/storage/r2-client.ts`, `lib/redis.ts`, `lib/stream-client.ts`, the Razorpay client and the webhook route), and a reader that forgets the selector silently uses the wrong credential. With one name per context, the code never has to know which environment it is in. Netlify enforces this by giving each deploy only its own context's value.
- **The code already works this way.** `lib/novu/secret-key.ts` picks the Novu key from `NEXT_PUBLIC_SENTRY_ENVIRONMENT`, the Turnstile keys and `CRON_SECRET` already differ per context, and the database names already follow the rule ([database environment facts](./database-environment-facts.md), section 2).
- **The name count stays flat.** Netlify held 58 names on 12 December 2026. Separation moves only about 13 names from one row on `all` to a row per context, so the count stays near 60 and the number of value rows grows from 102 to roughly 145. Suffixed names would have added 13 names and a code change in every reader.

The one operating rule that follows is that **a value on the `all` context is a value on production.** Set a name for the non-production contexts together, then set production on its own, and never leave a vendor secret on `all`. The first command sets the three non-production contexts, then production is set separately (`netlify env:set NAME "$VALUE" --context deploy-preview branch-deploy dev`, then `--context production`). Netlify refuses to give a secret value to the `dev` context (observed with the CLI on 12 December 2026), so a laptop takes its secrets from its own `.env`, which must hold only the non-production value.

### 1.1 An example with real numbers

A seeded QA operator (`qa-admin-1`) uploads a 40 MB product file from a deploy preview at 10:00 IST on a Monday. The preview's database is `familiarise-dev`, so the file's row is a dev row, and the object's key is `products/<productId>/<lineageId>/<assetId>.pdf` (`DIGITAL_PRODUCT_KEY_PREFIX` in `lib/digital-products/constants.ts`).

- **Before the split,** the preview wrote into the one shared bucket. Production's `reconcile-digital-product-storage` job lists that bucket and deletes any key older than 24 hours (`DAY_MS` in `lib/digital-products/storage-sweep.ts`) that no row in the production database names. At 10:00 IST on Tuesday the file is deleted. Nothing refuses it: the recordings sweep refuses a page when no row names any of its keys or more than half of them would be deleted (`deleteRecordingOrphanPage` in `lib/stream/recording-retention.ts`), but the product sweep (`deleteOrphanPage`) has no such guard. The reverse also held: a laptop with the shared credentials could delete production's files.
- **After the split,** the preview writes into the non-production product bucket, and production's sweep lists only the production bucket. The preview file is invisible to it, and a laptop that holds only the non-production token cannot reach production's bucket at all.

## 2. The context table

Key names only. **P** is the production value, **N** is the non-production value (the same value on `deploy-preview`, `branch-deploy` and `dev`), **-** means the name is not set on that context, **=** means the same everywhere, and **D** means derived per deployment. A secret never goes on `dev`; for a secret, the `dev` column describes what a laptop's `.env` holds. The last column says when the row reaches this state.

| Key                                                                                                                 | production                | deploy-preview | branch-deploy | dev (CLI)     | State                                                   |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------- | -------------- | ------------- | ------------- | ------------------------------------------------------- |
| `DATABASE_URL`, `DIRECT_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`                               | P                         | N              | N             | N             | Done                                                    |
| `R2_BUCKET`, `R2_DIGITAL_PRODUCTS_BUCKET`                                                                           | P (new buckets)           | N (old)        | N             | N             | Applying now (section 3.1)                              |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`                                                                          | P (scoped to new)         | N (scoped old) | N             | N             | Applying now (section 3.1)                              |
| `R2_S3_ENDPOINT`                                                                                                    | =                         | =              | =             | =             | None (the account-level endpoint)                       |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`                                                                | P                         | N (e2e DB)     | N             | N             | Applying now (section 3.2)                              |
| `NOVU_PRODUCTION_KEY`                                                                                               | P                         | -              | -             | -             | Applying now (section 3.3)                              |
| `NOVU_DEVELOPMENT_KEY`                                                                                              | -                         | N              | N             | N             | Applying now (section 3.3)                              |
| `NEXT_PUBLIC_NOVU_APP_ID`                                                                                           | P                         | N              | N             | N             | Done                                                    |
| `BETTERSTACK_API_KEY`                                                                                               | P                         | -              | -             | -             | Applying now (section 3.3)                              |
| `ERASURE_SALT`                                                                                                      | P                         | N              | N             | -             | Applying now (section 3.3)                              |
| `STREAM_API_KEY`, `STREAM_API_SECRET`, `NEXT_PUBLIC_STREAM_API_KEY`                                                 | P (new app)               | N (current)    | N             | N             | At go-live (Part 9, item 5)                             |
| `RESEND_API_KEY`                                                                                                    | P (new key)               | N (current)    | N             | N             | At go-live (Part 9, item 2)                             |
| `EMAIL_DELIVERY_MODE`                                                                                               | P (`live`)                | -              | -             | -             | At go-live (Part 9, item 2)                             |
| `EMAIL_ALLOWLIST`                                                                                                   | =                         | =              | =             | =             | None                                                    |
| `BETTER_AUTH_SECRET`                                                                                                | P (new)                   | N (current)    | N             | N             | At go-live (Part 9, item 1)                             |
| `AUTH_CONFIG_ENCRYPTION_KEY`                                                                                        | P (new)                   | N (current)    | N             | -             | At go-live (Part 9, item 1)                             |
| `BETTER_AUTH_SECRETS`                                                                                               | P (new first, old second) | -              | -             | -             | Temporary, production only (Part 9, item 1)             |
| `RAZORPAY_KEY_ID`, `RAZORPAY_SECRET`, `NEXT_PUBLIC_RAZORPAY_KEY_ID`                                                 | P (live)                  | N (test)       | N             | N             | At go-live (Part 9, item 4)                             |
| `RAZORPAY_WEBHOOK_SECRET`                                                                                           | P (live webhook)          | N (test)       | N             | -             | At go-live (Part 9, item 4)                             |
| `RAZORPAYX_*`, `ENABLE_LIVE_PAYOUTS`, `RAZORPAYX_EGRESS_PROXY_URL`                                                  | P                         | -              | -             | -             | Production-only names                                   |
| `RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION`                                                                            | -                         | -              | -             | -             | Deleted at go-live (Part 9, item 4); today set on `all` |
| `RESEND_WEBHOOK_SECRET`, `PAN_ENCRYPTION_KEY`, `ENABLE_TDS_ADMIN_VIEW`                                              | P                         | -              | -             | -             | None                                                    |
| `CRON_SECRET`, `TURNSTILE_SECRET_KEY`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY`                                             | P                         | N              | N             | -             | Done (already distinct)                                 |
| `SENTRY_ENVIRONMENT`, `NEXT_PUBLIC_SENTRY_ENVIRONMENT`                                                              | `production`              | `preview`      | `preview`     | `development` | Done                                                    |
| `SENTRY_ORG`, `SENTRY_PROJECT`, `SENTRY_AUTH_TOKEN`, `SENTRY_STATS_TOKEN`                                           | P                         | -              | -             | -             | None                                                    |
| `ENABLE_BETTERSTACK_TELEMETRY`, `BETTERSTACK_*_HEARTBEAT_URL`, `BETTERSTACK_SOURCE_TOKEN`, `BETTERSTACK_INGEST_URL` | P                         | -              | -             | -             | None                                                    |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`                              | =                         | =              | =             | =             | Shared on purpose (Part 9, optional item 2)             |
| `BETTER_AUTH_URL`, `NEXT_PUBLIC_APP_URL`, `BETTER_AUTH_TRUSTED_ORIGINS`                                             | P                         | D              | D             | D             | None (`next.config.mjs` derives the URLs at build)      |
| `NEXT_PUBLIC_POSTHOG_KEY` **(planned, PostHog is not built)**                                                       | P                         | -              | -             | -             | With the feature (Part 9, optional item 4)              |
| `PG_POOL_MAX`, `NODE_ENV`, `CI`, `NPM_FLAGS`, `NEXT_PUBLIC_LOGO_DEV_TOKEN`                                          | =                         | =              | =             | =             | None                                                    |

The one production-wide guard that depends on this table is the test-key refusal: `lib/payments/core/razorpay.ts` throws `RAZORPAY_TEST_KEY_IN_PRODUCTION` at boot when a test key reaches production, and `lib/auth/captcha.ts` makes the protected endpoints refuse a Turnstile test key on production. A wrong value on the production context therefore fails loudly for those two vendors. For the others (R2, Redis, Stream, Resend) nothing in the code can tell the two environments apart, which is why the separation is made in the vendor account and the context, not in the reader.

## 3. Done or being applied now

An infra session applies these three. Each states what is true when it is finished and the command that shows it. The status on 13 December 2026, read with the commands below, was that the four R2 buckets exist and the two bucket names already carry per-context rows; the R2 tokens, the Redis names and the three hygiene items were still being applied. Run the verify command before relying on any line here.

To read which contexts a name is set on, without printing a value, run this from a checkout linked to the site (`netlify status` shows the site; `netlify api listAccountsForUser` shows the account slug):

```bash
netlify api getEnvVars --data '{"account_id":"<account slug>","site_id":"<site id>"}' \
  | python3 -c "
import sys, json
want = sys.argv[1].split(',')
for v in json.load(sys.stdin):
    if v['key'] in want:
        print(v['key'], sorted(x['context'] for x in v['values']))
" NAME_ONE,NAME_TWO
```

A name is separated when its list holds `production` and the non-production contexts and never `all`. The command cannot show whether two rows hold different values; each section names the vendor-side check for that.

### 3.1 Cloudflare R2: one pair of buckets per environment

Production reads `familiarise-recordings-prod` and `familiarise-digital-products-prod`. Everything else keeps the original pair, `familiarise-recordings` and `familiarise-digital-products`, so nothing was deleted and production starts empty. Each pair has its own Object Read and Write token scoped to those two buckets, and the two account-wide `stream-recordings-write` tokens are revoked once nothing reads them. A destructive sweep in one environment can then never see storage written by another (the example in section 1.1).

Verify:

1. List the buckets: the Cloudflare dashboard (R2) or `GET /accounts/{account_id}/r2/buckets` shows the four names.
2. Read the contexts of `R2_BUCKET`, `R2_DIGITAL_PRODUCTS_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` with the command above. None lists `all`, and `R2_DIGITAL_PRODUCTS_BUCKET` is set on `branch-deploy` and `dev` as well.
3. List the account's tokens (`GET /accounts/{account_id}/tokens`): each of the two R2 tokens names only its own pair of buckets, and no token holds "Workers R2 Storage Bucket Item Write" on the whole account.
4. Run `expire-recordings` on production from System Jobs: it lists zero orphans. Upload a file from a deploy preview: it is absent from the production bucket.
5. Stream's external-storage entry `r2-recordings` is dormant and names the old recordings bucket; confirm nothing in use points at it before revoking the old tokens.

### 3.2 Upstash Redis: one database per environment

Production keeps the `Familiarise` database. Deploy previews, the branch deploy, `dev` and every laptop use the `familiarise-e2e` database, which has a monthly budget set so a runaway preview cannot spend without limit. The reason is that one database was shared by every context. Every Redis call is a billed command and a database at its cap rejects them, so the rate limiters and the maintenance-mode read are exposed to a preview's traffic ([the Upstash billing guardrail](../../.claude/skills/billing-guardrails/references/upstash.md)); a production maintenance window showed on previews because every context reads the maintenance mirror; and every environment shared one rate-limit bucket per IP. Writes to the maintenance mirror were already guarded by `mayWriteProductionState` (`lib/production-state.ts`).

Verify:

1. Read the contexts of `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` with the command above: none lists `all`.
2. In the Upstash console, `familiarise-e2e` shows a budget; it showed none on 13 December 2026.
3. Use a deploy preview for a few minutes (sign in, open a booking page). The production database's command count in the console does not move, and `familiarise-e2e`'s does.
4. Local `.env` files, the worktrees' copies and the GitHub repository secrets that name Redis (the `race-condition-tests` workflow reads them) point at `familiarise-e2e`.

### 3.3 Netlify environment hygiene

Four small corrections bring the contexts to the table in section 2.

- `NOVU_DEVELOPMENT_KEY` is removed from production, where it is unused, and `NOVU_PRODUCTION_KEY` is removed from every laptop's `.env`. `lib/novu/secret-key.ts` reads the Production key only when `NEXT_PUBLIC_SENTRY_ENVIRONMENT` is `production`, so a laptop that holds it can only mislead.
- `BETTERSTACK_API_KEY`, a management key that can edit monitors and pause heartbeats, is set on production only. Its two readers, `lib/betterstack.ts` and `lib/observability/ops-digest.ts`, run only in production jobs.
- `ERASURE_SALT` is added to `branch-deploy`, where it is missing.
- Unused repository-level GitHub secrets that duplicate Netlify values are deleted after `gh secret list` is compared with `docs/enterprise/50-operations/07-required-secrets.md` and the rotation runbook's usage notes, and the CI `ENV_FILE` is rebuilt from the non-production set **(planned, after the vendor steps)**.

Verify: read the contexts of `NOVU_DEVELOPMENT_KEY`, `NOVU_PRODUCTION_KEY`, `BETTERSTACK_API_KEY` and `ERASURE_SALT` with the command above. `NOVU_DEVELOPMENT_KEY` does not list `production`, `BETTERSTACK_API_KEY` lists only `production`, and `ERASURE_SALT` lists `branch-deploy`.

## 4. Where in code

- `lib/storage/r2-client.ts` and `lib/digital-products/storage.ts`: the readers of the four R2 names and `R2_DIGITAL_PRODUCTS_BUCKET`.
- `lib/digital-products/storage-sweep.ts` and the `expire-recordings` and `reconcile-digital-product-storage` entries in `lib/cron/cleanup-registry.ts`: the sweeps that delete objects no row names.
- `lib/redis.ts` and `lib/production-state.ts`: the Redis reader and the guard on the production maintenance mirror.
- `lib/novu/secret-key.ts`: the vendor environment picked from `NEXT_PUBLIC_SENTRY_ENVIRONMENT`.
- `lib/payments/core/razorpay.ts` and `lib/auth/captcha.ts`: the two test-key refusals.
- `.env.sample`: every name the runtime reads; `__tests__/maintenance/env-sample-coverage.test.ts` fails when code reads a name the sample does not list. There is no per-context policy file and no check that reads Netlify, so the table in section 2 is kept by hand.

## Deprecated & Superseded Approaches

- **Suffixed variable names (`R2_BUCKET_PROD` and the like).** Rejected on 12 December 2026 in favour of one name with a value per context, because a reader that misses the suffix reads the wrong credential without any error.
- **One R2 bucket pair and one account-wide token for every environment.** It let a sweep in one environment delete another's objects. The pair per environment above replaces it.
- **One Upstash database for every context.** Replaced by the pair in section 3.2.
- **One Stream app for every environment until launch.** The decision of 6 November 2026 planned to create a separate development app and move previews to it. The decision record linked at the top reverses the direction: production gets a new app at go-live and the current app becomes the development app ([Part 9, item 5](../finance/70-operations/07-go-live-checklist.md#part-9-dev-and-production-use-separate-vendor-accounts)).
