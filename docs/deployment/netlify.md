---
title: Operating the Netlify site
type: how-to
audience: engineers who deploy, configure or debug the live host
status: live
last-reviewed: 2026-12-26
---

# Operating the Netlify site

This page answers one question: how do I operate the live host? The contexts (production, the `dev` branch deploy, preview) and the ticker are introduced in the [deployment overview](./README.md). What the host limits, and why the build is configured as it is, is on [Netlify limits and build](./netlify-limits-and-build.md).

The site is `familiarise`, in the `Practitionist-Deploys` team, with its dashboard at `https://app.netlify.com/projects/familiarise`. The commands below read the site ID from `$NETLIFY_SITE_ID` (`netlify sites:list` prints it) and the DNS zone ID from `$NETLIFY_DNS_ZONE_ID`.

## Hosting machinery, end to end

Follow a request from the browser to the services behind it. The ticker is the only other way in.

```mermaid
flowchart LR
  accTitle: How a request reaches the app on Netlify
  accDescr: A browser reaches the Netlify edge, which serves cached assets itself. Other requests pass through the middleware edge function to the Next.js server handler, which talks to Postgres, Redis, file storage and vendors. The ticker posts to the handler and to background functions.
  B["Browser"] --> CDN["Netlify edge:<br/>static and ISR cache"]
  CDN --> MW["Edge function:<br/>middleware.ts"]
  MW --> H["___netlify-server-handler:<br/>pages and API routes"]
  TICK["cron-tick,<br/>every five minutes"] -->|"cleanup routes"| H
  TICK -->|"long jobs"| BG["Background functions"]
  H --> DB[("Postgres,<br/>Mumbai")]
  BG --> DB
  H --> REDIS[("Upstash Redis")]
  H --> FILES[("Supabase Storage,<br/>Cloudflare R2")]
  H --> V["Razorpay, Stream,<br/>Resend, Novu, Sentry"]
```

- **Region.** Functions run in Singapore (`sin`, `ap-southeast-1`). It is the closest region Netlify offers to the databases in Mumbai; Netlify has no Mumbai region.
- **Server handler.** `@netlify/plugin-nextjs` v5 puts every page and API route into one function, under Node 22 at 1,024 MB, with streaming.
- **Ticker.** `netlify/functions/cron-tick.mts` posts with `CRON_SECRET`, and only the production deploy dispatches. Which jobs, when, and what each answer means are on [ticker dispatch](../jobs/02-cron-and-reconciliation-reference.md).

Which variable each service reads:

| Service          | Variables                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Postgres         | `DATABASE_URL` (the app), `DIRECT_URL` (migrations and the build gate)                                                         |
| Supabase Storage | `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`                                                                        |
| Cloudflare R2    | `R2_BUCKET`, `R2_DIGITAL_PRODUCTS_BUCKET`, `R2_S3_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`                        |
| Upstash Redis    | `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`                                                                           |
| Razorpay         | `RAZORPAY_KEY_ID`, `RAZORPAY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`; `RAZORPAYX_*` for payouts                                     |
| Stream           | `NEXT_PUBLIC_STREAM_API_KEY`, `STREAM_API_KEY`, `STREAM_API_SECRET`                                                            |
| Resend           | `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, `EMAIL_DELIVERY_MODE`, `EMAIL_ALLOWLIST`                                            |
| Novu             | `NOVU_PRODUCTION_KEY` in production and `NOVU_DEVELOPMENT_KEY` elsewhere (`lib/novu/secret-key.ts`); `NEXT_PUBLIC_NOVU_APP_ID` |
| Google sign-in   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`                                                                                     |
| Sentry           | `NEXT_PUBLIC_SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_ENVIRONMENT`; `SENTRY_AUTH_TOKEN` for the source-map upload                      |

`.env.sample` is the canonical list of names, grouped by subsystem. `__tests__/maintenance/env-sample-coverage.test.ts` fails when code reads a name that is missing from it.

## Branches and contexts

```mermaid
flowchart LR
  accTitle: From a branch to a deploy and a database
  accDescr: The prod branch builds production on familiarisenow.com with the production database. The dev branch builds the branch deploy on dev.familiarisenow.com. A pull request builds a preview on netlify.app. Both of those use the dev database.
  PROD["prod branch"] --> P["production context:<br/>familiarisenow.com"]
  DEV["dev branch"] --> D["branch-deploy context:<br/>dev.familiarisenow.com"]
  PR["pull request"] --> PV["deploy-preview context:<br/>deploy-preview-N--familiarise.netlify.app"]
  P --> DBP[("familiarise-prod")]
  D --> DBD[("familiarise-dev")]
  PV --> DBD
```

- Only `prod` and `dev` auto-deploy. The list is in Site configuration, Build & deploy, Continuous deployment, Branch deploys (`build_settings.allowed_branches` in the API). Other facts about these settings are in [database environment facts](./database-environment-facts.md#2-netlify).
- The production branch is `prod`; the repository has no `main`. `prod` receives merges from `dev` after QA sign-off.
- Both branches take changes by pull request. The path from a push to production is [start-here 13](../start-here/13-from-a-push-to-production.md).

## Environment variables

Each context holds its own values. The rules:

1. **A value on the `all` context is a value on production.** `netlify env:set NAME value` without `--context` writes every context, so name the contexts. `netlify env:unset NAME` removes the name from all of them.
2. **Split a value by setting the non-production contexts, then production on its own.** Which names differ, and which vendor account each context holds, is in [the context table](./vendor-environment-separation.md#2-the-context-table).
3. **Changing a value held in context `all` needs a full PUT** with `netlify api updateEnvVar`, because `setEnvVarValue` answers 422.
4. **Check a new secret in every context.** A missing production `CRON_SECRET`, set on previews only, once made every production tick answer 401 for nine days.
5. **Previews and the `dev` branch deploy never get production's Upstash or Novu credentials.** A preview QA run would spend production's quota and could reach real inboxes.
6. **A changed value reaches a deploy only after a new build.** `NEXT_PUBLIC_*` values are written into the client bundle at build time. A value set only in a build's shell or in `netlify.toml` does not reach the functions.
7. **Netlify refuses a secret on the `dev` context** (the CLI on a laptop), so a laptop takes its secrets from `.env`.

```bash
netlify env:set SOME_VAR "$NON_PRODUCTION_VALUE" --context deploy-preview branch-deploy
netlify env:set SOME_VAR "$PRODUCTION_VALUE" --context production
netlify env:list --context production --json
netlify env:unset SOME_VAR
```

`env:list --json` prints values, so print only key names when the output leaves your terminal.

### The variables that decide what a deploy may do

| Variable                         | What it decides                                                                                                                                                            |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_SENTRY_ENVIRONMENT` | `production` in the production context only, `preview` on previews and the `dev` branch deploy. The job and production-state checks read this, not Netlify's own `CONTEXT` |
| `CRON_SECRET`                    | A separate value per context, so a preview's secret cannot call production's cleanup routes                                                                                |
| `BETTER_AUTH_URL`                | The origin check, the cookie domain and the OAuth callback address                                                                                                         |
| `BETTER_AUTH_TRUSTED_ORIGINS`    | Further allowed origins, comma-separated                                                                                                                                   |
| `NEXT_PUBLIC_APP_URL`            | The auth client and absolute links, such as referral links                                                                                                                 |
| `BETTER_AUTH_SECRET`             | Signs sessions. Previews and the `dev` branch deploy must share one                                                                                                        |

The three URL values are set on production only. Off production, `next.config.mjs` replaces them with the deploy's own `DEPLOY_PRIME_URL` and adds it to the trusted origins, so what the dashboard shows for a preview is not what the preview uses. To see what a deploy uses, start a Google sign-in on it and read the `redirect_uri`. Netlify does not expand `$DEPLOY_PRIME_URL` inside a value, which is why this happens in the build.

Only a production deploy runs jobs and writes production-only state; elsewhere a job answers 409 `JOB_RUN_PRODUCTION_ONLY` (`lib/cron/dispatch-refusal.ts`, `lib/production-state.ts`). A local `next dev` is not a deploy: it runs jobs against whatever database `.env` names, but never toggles maintenance or touches the cron heartbeat.

## Signing in off production

- A preview signs in with Google [through the `dev` site](../authentication/sign-in-flows.md#google-sign-in-on-a-deploy-preview), so the `dev` branch deploy must run a build that has the proxy.
- Off production a build sends its sign-in calls to the one address it was built for. Use `https://dev.familiarisenow.com`, not another address of the same deploy.
- The OAuth client and its registered addresses are on [Google Cloud](./google-cloud.md).

## `netlify.toml`

The file is committed, so it holds only values that may be public. A secret goes in the site's environment variables.

| Key                        | Value and effect                                                                                                                                                        |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`                  | `scripts/ci/migrate-gate.ts --build`, then `npm run build`                                                                                                              |
| `publish`                  | `.next`                                                                                                                                                                 |
| `NODE_VERSION`             | 22                                                                                                                                                                      |
| `NODE_OPTIONS`             | The build's heap. It does not apply to the running functions ([limits](./netlify-limits-and-build.md))                                                                  |
| `[context.deploy-preview]` | Skips the build for a Dependabot branch or author                                                                                                                       |
| `[[headers]]`              | One-year immutable caching for `/_next/static/*`, `/avif/*` and `/fonts/*`                                                                                              |
| `[[redirects]]`            | `familiarise.netlify.app/api/webhooks/*` is rewritten with a 200, because a 301 would drop the POST body. Everything else there goes to `familiarisenow.com` with a 301 |

The redirects match that host only, not preview or branch-deploy addresses. The `familiarise.netlify.app` host is not a trusted sign-in origin, which is why it redirects.

The migration gate refuses, per context:

| Context          | A pending or failed migration | `DATABASE_URL` and `DIRECT_URL` name different databases |
| ---------------- | ----------------------------- | -------------------------------------------------------- |
| `production`     | refuses the build             | refuses                                                  |
| `branch-deploy`  | refuses the build             | refuses                                                  |
| `deploy-preview` | warns and builds              | refuses                                                  |
| anything else    | refuses                       | refuses                                                  |

It also refuses a checkout without `prisma/migrations/migration_lock.toml`. After the owner approves a `db-migrate.yml` run, its build hook rebuilds the deploy.

Two settings that live outside the file:

- **`NPM_FLAGS=--include=dev`** must be set. With `NODE_ENV=production` in the environment, npm skips development dependencies and the build loses its own tools.
- **A source-map upload failure does not fail the build.** `withSentryConfig` has an `errorHandler`, so an expired `SENTRY_AUTH_TOKEN` logs a warning only.

## Deploys

Git drives every deploy. A deploy is `building`, `ready`, `error` or `skipped`, and a failed one never replaces the live one.

```bash
# recent deploys (per_page at most 100; about the last 200 are kept)
netlify api listSiteDeploys --data "{\"site_id\":\"$NETLIFY_SITE_ID\",\"per_page\":20}"
# rebuild from the branch without a commit, for example after changing a NEXT_PUBLIC_ value
netlify api createSiteBuild --data "{\"site_id\":\"$NETLIFY_SITE_ID\"}"
# poll until state is ready or error
netlify api getDeploy --data '{"deploy_id":"<deploy id>"}'
```

Build logs are not available through the API; read a failed build in the dashboard.

**A preview that reads a new column can fail to build.** Static and ISR pages prerender against the live database, and a pull request's migration is applied only after it merges, so the build stops with `P2022`. Do not apply the migration by hand. [Check the pull request locally](../prisma/10-check-a-schema-pr-locally.md) instead.

### Rolling back

To serve an earlier build, open it under Deploys and choose **Publish deploy**. This changes code only. The database keeps every applied migration, so first check that no `_contract` migration has removed something the old build reads. The next successful `prod` build publishes over it unless auto publishing is stopped. A rollback may also need the check described in the [failback runbook](./emergency-failback-runbook.md).

## Domains and DNS

The inventory of domains and records is in [the overview](./README.md#domains-and-dns-records). The `NETLIFY` record type maps a hostname to Netlify's load balancers and provisions TLS; its value always reads `familiarise.netlify.app`, which is correct even for `dev`.

```bash
netlify api getDNSForSite --data "{\"site_id\":\"$NETLIFY_SITE_ID\"}"
netlify api createDnsRecord --data "{\"zone_id\":\"$NETLIFY_DNS_ZONE_ID\",\"body\":{\"type\":\"TXT\",\"hostname\":\"example.familiarisenow.com\",\"value\":\"...\",\"ttl\":3600}}"
netlify api deleteDnsRecord --data "{\"zone_id\":\"$NETLIFY_DNS_ZONE_ID\",\"dns_record_id\":\"<record id>\"}"
```

**`dev.familiarisenow.com` is one site setting**, `branch_deploy_custom_domain`, at the top level of the site object. Netlify then creates the records for `dev` and `*.dev` and issues the certificate.

```bash
netlify api updateSite --data "{\"site_id\":\"$NETLIFY_SITE_ID\",\"body\":{\"branch_deploy_custom_domain\":\"dev.familiarisenow.com\"}}"
```

Three other ways do not work: the same key under `build_settings` is silently ignored, a `domain_aliases` entry serves production on that name, and a CNAME to `dev--familiarise.netlify.app` gets no certificate. Before any `updateSite`, read the whole object with `netlify api getSite` to see at which level a field sits.

## Logs and the CLI

```bash
netlify login                              # interactive; a person runs it
netlify link --id "$NETLIFY_SITE_ID"       # writes .netlify/state.json, which is gitignored
netlify status
netlify logs --source functions --since 24h --url https://<deploy-id>--familiarise.netlify.app --json
```

- Function logs need the deploy's permalink, not the production or preview address. One call returns at most 200 lines, so narrow the window.
- `netlify api <method>` takes camelCase operation names, listed by `netlify api --list`, and case matters (`deleteDnsRecord`). Output is JSON, sometimes an empty string or a bare array.
- `netlify env:list` without `--json` asks "Show values?" and hangs a non-interactive shell.
- "You don't appear to be in a folder that is linked to a project" means `netlify link` has not run.
- Uptime is watched from outside by Better Stack ([setup](../maintenance/00-betterstack-setup.md)).
- Server logs keep `console.error` and `console.warn` only (`compiler.removeConsole` in `next.config.mjs`; `true` would strip those too). These lines go straight to function logs, so never pass a raw request body, a Prisma `err.meta`, an email address or a phone number to them.
- A standalone function that imports `@sentry/node` passes `registerEsmLoaderHooks: false`, as `cron-tick.mts` does.

Agents can read projects, deploys, teams and variables, and write variables, through the Netlify MCP server in `.mcp.json.example`. It cannot read logs or change limits. The recipes and the first-connect trap are in [the agent reference](../../.claude/skills/deployment/netlify/mcp-and-cli.md).

## When something is wrong

```mermaid
flowchart TD
  accTitle: From a symptom to the first fix
  accDescr: Four common symptoms and the first thing to do for each. A refused build points at the migration gate, an invalid origin error at the sign-in URL, a change with no effect at the context and a rebuild, and a timeout at the limits page.
  S{"What do you see?"}
  S -->|"build refused by the migration gate"| A["Approve the DB Migrate run.<br/>Its build hook rebuilds"]
  S -->|"sign-in says invalid origin"| B["Check BETTER_AUTH_URL and<br/>the address you opened"]
  S -->|"changed value has no effect"| C["Check the context,<br/>then rebuild"]
  S -->|"504, or edge function timed out"| D["Read the two ceilings on<br/>the limits page"]
```

| Symptom                                                                 | Cause                                                               | Fix                                                        |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------- |
| "the database lacks ...; run db-migrate.yml first"                      | A migration is pending on `production` or `branch-deploy`           | Approve the run; it rebuilds                               |
| `POST /api/auth/sign-in/email` answers 400 or 403 with "invalid origin" | `BETTER_AUTH_URL` is wrong, such as a localhost value on production | Set it on `production`, then rebuild                       |
| The same, on a preview or `dev`                                         | You opened an address the build was not made for                    | Use the deploy's own address                               |
| Google answers `redirect_uri_mismatch`                                  | The address is not registered                                       | [Google Cloud](./google-cloud.md)                          |
| Production ticks answer 401                                             | `CRON_SECRET` is missing or differs in `production`                 | Set it, then rebuild                                       |
| Build exit 2 or 137, or a function over 250 MB                          | A build or package limit                                            | [Limits and build](./netlify-limits-and-build.md)          |
| Preview build stops with `P2022`                                        | A prerendered page reads an unapplied column                        | [Check locally](../prisma/10-check-a-schema-pr-locally.md) |

## Setting up another long-lived branch

1. Create the branch and add it to the allowed branches.
2. Set no URL variable; the build derives them.
3. Give it non-production credentials only, and check every context with `netlify env:list`.
4. Confirm `NPM_FLAGS=--include=dev` applies.
5. Register its address for Google sign-in, if it signs in directly.
6. Push, confirm the deploy is `ready`, open it and sign in.

## Where in code

- `netlify.toml`: build command, Node settings, headers, redirects and the preview skip rule.
- `next.config.mjs`: derived URLs, inlined host markers, the Sentry build options and `removeConsole`.
- `scripts/ci/migrate-gate.ts`: the build gate.
- `netlify/functions/`: the ticker and the two background functions.
- `lib/cron/dispatch-refusal.ts` and `lib/production-state.ts`: what only production may do.
- `.env.sample` and `__tests__/maintenance/env-sample-coverage.test.ts`: the variable names.

## Deprecated & Superseded Approaches

- **`NEXTAUTH_SECRET` and `NEXTAUTH_URL`.** Better Auth replaced NextAuth; remove them if found.
- **URL variables per non-production context in `netlify.toml` or the dashboard.** The build derives them.
- **Deploying a laptop checkout with `netlify deploy --build`.** Rebuild from the branch with `createSiteBuild`.
- **Merging and pushing straight to `dev` or `prod`.** Both take pull requests.
- **Schedules in GitHub Actions for registry jobs.** A 15-minute schedule fired about every 100 minutes; the ticker replaced it.
