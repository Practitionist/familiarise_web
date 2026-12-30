---
title: Where the app runs
type: explanation
audience: engineers who deploy, debug or move the app
status: live
last-reviewed: 2026-12-26
---

# Where the app runs

This page answers one question: where does the app run, and what must stay true on any host? Familiarise is one Next.js application. Its **host** today is Netlify, with the functions in Singapore, and its Postgres databases are Supabase projects in Mumbai. No other host takes traffic. Where this page says **standby**, it means the role Netlify takes once another host does **(planned)**: a site kept deployed and ready, so that traffic can come back to it.

## 1. The picture

Look for the split between production and everything else: only production runs jobs and writes the production database.

```mermaid
flowchart LR
  accTitle: Where the app runs
  accDescr: Netlify DNS sends the two custom domains to Netlify. The production deploy and the ticker with its background functions use the production database. The dev branch deploy and previews use the dev database. Redis, file storage and the vendors sit beside them.
  DNS["Netlify DNS"]
  subgraph NET["Netlify, functions in Singapore"]
    PROD["Production deploy:<br/>middleware and Next.js"]
    OTHER["dev branch deploy<br/>and previews"]
    TICK["Ticker: cron-tick"]
    BG["Background functions"]
  end
  DBP[("familiarise-prod,<br/>Mumbai")]
  DBD[("familiarise-dev,<br/>Mumbai")]
  REDIS[("Upstash Redis")]
  FILES[("Supabase Storage,<br/>Cloudflare R2")]
  VENDORS["Razorpay, Stream,<br/>Resend, Novu, Sentry"]
  DNS -->|"familiarisenow.com"| PROD
  DNS -->|"dev."| OTHER
  TICK -->|"reads the fleet switch"| REDIS
  TICK -->|"cleanup routes"| PROD
  TICK -->|"long jobs"| BG
  PROD --> DBP
  BG --> DBP
  OTHER --> DBD
  PROD --> REDIS
  PROD --> FILES
  PROD <--> VENDORS
```

Previews are served from `netlify.app` addresses, not from our own domain. The diagram leaves out what the `dev` branch deploy and previews call besides their database; which vendor account each one holds is on [Vendor environment separation](./vendor-environment-separation.md).

## 2. The three contexts

Netlify calls each kind of deploy a **context**, and each context holds its own environment variable values. These three names are used across the deployment pages.

|                                | Production           | `dev` branch deploy      | Preview                                                                                |
| ------------------------------ | -------------------- | ------------------------ | -------------------------------------------------------------------------------------- |
| Built from                     | the `prod` branch    | the `dev` branch         | a pull request                                                                         |
| Netlify context                | `production`         | `branch-deploy`          | `deploy-preview`                                                                       |
| Address                        | `familiarisenow.com` | `dev.familiarisenow.com` | `deploy-preview-<number>--familiarise.netlify.app`                                     |
| Database                       | `familiarise-prod`   | `familiarise-dev`        | `familiarise-dev`                                                                      |
| Runs background jobs           | yes                  | no                       | no                                                                                     |
| Build with a pending migration | refused              | refused                  | warned, and built                                                                      |
| Google sign-in                 | directly             | directly                 | [through `dev`](../authentication/sign-in-flows.md#google-sign-in-on-a-deploy-preview) |

Netlify also has a context called `dev`. It is the Netlify CLI on a laptop, not the `dev` branch deploy. A laptop's `.env` names `familiarise-dev`.

- **Only production runs jobs.** `jobsMayRunHere()` in `lib/cron/dispatch-refusal.ts` refuses elsewhere, and `mayWriteProductionState()` in `lib/production-state.ts` skips the writes only production may make, such as the maintenance state. Both read `NEXT_PUBLIC_SENTRY_ENVIRONMENT`, so it is `production` in the production context only. A local `next dev` does run jobs, against whatever database `.env` names.
- **A value on Netlify's `all` context is a value on production.** The rule and the table of which name sits where are on [Vendor environment separation](./vendor-environment-separation.md).
- **Off production, a build takes its own address.** `next.config.mjs` sets `NEXT_PUBLIC_APP_URL`, `BETTER_AUTH_URL` and the trusted origins from the deploy's URL, so those contexts need no URL values of their own.
- **Dependabot gets no preview.** `netlify.toml` skips it.

## 3. The ticker and the fleet switch

One scheduled function, the **ticker** (`netlify/functions/cron-tick.mts`), starts every scheduled job. It wakes every five minutes, posts to the cleanup routes that are due (at most 12 a tick, `MAX_TARGETS_PER_TICK`), and sends five long jobs to the two background functions. It posts to `CRON_TICK_BASE_URL`, or to the site's primary URL when that is unset. The jobs themselves are on [ticker dispatch](../jobs/02-cron-and-reconciliation-reference.md).

Before it dispatches, the ticker reads the **fleet switch**, the Redis key `ops:active_cron_platform`. An operator sets it through `POST /api/admin/system-jobs/fleet-switch`, with a reason, and each set leaves an audit row.

| The key holds                               | The ticker                                               |
| ------------------------------------------- | -------------------------------------------------------- |
| `netlify`, or nothing                       | Dispatches                                               |
| any other value, such as `paused-prelaunch` | Skips the whole tick                                     |
| unreadable, or no answer within 1 s         | Dispatches, and logs `cron-tick-fleet-switch-unreadable` |

The switch changes the next tick only. It does not stop a job that is already running. How to move the job clock and traffic is the [failback runbook](./emergency-failback-runbook.md).

## 4. What must stay true on any host

Netlify-specific behaviour is allowed, as long as another host can run the same commit correctly. These are the rules that make that possible.

| Rule                                                     | Held by                                                                                                           |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Every commit on `dev` and `prod` still builds on Netlify | `netlify.toml` and the ticker stay, beside any other host's files (`AGENTS.md` 2.5)                               |
| The client IP is resolved once, in middleware            | `lib/request-ip.ts`, `middleware.ts`, `__tests__/security/client-ip-runtime.test.ts`                              |
| No file over 4 MB passes through a route handler         | Signed upload and download links (`lib/storage/upload-staging.ts`, `lib/documents/file-download.ts`)              |
| The connection pool size follows the host                | `lib/db/pool-size.ts`, which throws instead of clamping                                                           |
| `sharp` is left out only where the host optimises images | `outputFileTracingExcludes` in `next.config.mjs`, `__tests__/lib/next-config-sharp-exclusion.test.ts`             |
| A host marker is read as a literal `process.env.NAME`    | `onNetlify()` in `lib/runtime-host.ts`; Netlify sets `NETLIFY` on the build machine only, so the build inlines it |
| One scheduler at a time                                  | The fleet switch for the Netlify ticker; a new host's scheduler must read it before it takes a job **(planned)**  |

### The client IP

Middleware overwrites the header `x-familiarise-client-ip` on every request it forwards, and route handlers, Better Auth and the sign-in throttle read only that header. A Node function behind the middleware sees the edge function's address in its own `x-forwarded-for`, which is the same for every visitor, so it must never key a limit on it.

| Host marker                     | Middleware reads                    |
| ------------------------------- | ----------------------------------- |
| `VERCEL === "1"`                | `x-vercel-forwarded-for`            |
| `FLY_APP_NAME` set              | `fly-client-ip`                     |
| anything else, Netlify included | the rightmost `x-forwarded-for` hop |

On Netlify the middleware runs as an edge function, which gets no client-IP header from the platform. The rightmost hop was measured to be the real visitor even when the client forged `x-forwarded-for`.

The middleware stamps all of `/api` and every page path without a dot, so a new IP reader lives on one of those paths. Unknown `/api` paths reach `app/api/[...notFound]/route.ts`, which answers a JSON 404.

Before sending traffic to a new host, make a few anonymous requests to a rate-limited route and read the Redis `rl:*` keys. They must show your address, not `unknown_ip` or one constant address.

### Cached answers that depend on the cookie

`GET /api/user/experts/[id]` answers the owner or an admin with `Cache-Control: private, no-store` and `Vary: Cookie`. Its public answer may be cached and is keyed on the session cookie with `Netlify-Vary`. Other CDNs ignore that header, so a move to one needs `Vary: Cookie` on the public answer as well.

### Files

A large file goes straight between the browser and storage through a signed link: uploads to Supabase Storage (into a private staging bucket) or, for digital products, to R2, and a stored document's download is a redirect to a short-lived link. The reason is the hosts' request and response caps: 4.5 MB on Vercel and 6 MB on a Netlify synchronous function. The upload protocol is on the [storage map](../storage/01-storage-map-and-buckets.md).

### What another host still needs

The repository holds `Dockerfile.prod` and `docker-compose.prod.yml`. No deployment runs them today. Taking traffic elsewhere also needs:

- a scheduler adapter that reads the fleet switch, with its own value in `FLEET_SWITCH_VALUES` **(planned)**;
- per-deploy addresses for previews: `next.config.mjs` reads only Netlify's `DEPLOY_PRIME_URL` for the app URL, the Better Auth URL and the trusted origins, and Google sign-in on a preview must accept the new host's preview names **(planned)**;
- a replacement for the two background functions **(planned)**;
- a standalone build, `output: "standalone"` turned on by `NEXT_STANDALONE` **(planned)**;
- `Vary: Cookie` beside `Netlify-Vary` on [cached answers that depend on the cookie](#cached-answers-that-depend-on-the-cookie) **(planned)**;
- authoritative DNS outside Netlify, [below](#moving-dns-before-a-host-move-planned) **(planned)**;
- a drill. The target is to bring traffic back to the standby in under 90 seconds, and only a drill can measure it.

### Why every commit must still build on Netlify

**Enforced by** `AGENTS.md` section 2.5. Once another host takes traffic, an incident there is answered by setting the fleet switch and pointing DNS back at a site that is already built.

| Considered                                                      | Why not                                                                                          |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Delete `netlify.toml` and the ticker when adopting another host | An incident would need several pull requests reverted and a fresh build, estimated at 12 minutes |

Why Netlify is the host at all, and what would change that, is on the [hosting page](./multi-platform-evaluation.md).

## Domains and DNS records

This is the one inventory of domains, registrars, nameservers and mail records. Other docs link here instead of copying it. The records below were read on 28 October 2026, through the Netlify DNS API and with `dig`.

| Domain               | Registrar (expires)  | Nameservers                                                   | Mail                                                  |
| :------------------- | :------------------- | :------------------------------------------------------------ | :---------------------------------------------------- |
| `familiarisenow.com` | GoDaddy (2027-01-13) | Netlify DNS (NS1: `dns1.p06.nsone.net`, `dns2.p06.nsone.net`) | Send-only through Resend. Receives no mail (null MX). |
| `practitionist.com`  | GoDaddy (2027-02-02) | GoDaddy DNS (`domaincontrol.com`)                             | Two GoDaddy-hosted mailboxes, including `connect@`.   |

The registrar only holds the registration and the nameserver delegation. For `familiarisenow.com`, every record is edited in the Netlify zone, never in GoDaddy.

### `familiarisenow.com` zone (Netlify DNS)

| Host                              | Type    | Value                                                          | Purpose                                                             |
| :-------------------------------- | :------ | :------------------------------------------------------------- | :------------------------------------------------------------------ |
| `@`, `www`, `dev`, `*` (wildcard) | NETLIFY | `familiarise.netlify.app`                                      | Production, `www`, the `dev` branch deploy and any other subdomain. |
| `@`                               | TXT     | `v=spf1 -all`                                                  | No server may send mail as the bare domain.                         |
| `@`                               | MX      | `0 .` (null MX, RFC 7505)                                      | The domain accepts no mail, so senders stop retrying.               |
| `_dmarc`                          | TXT     | `v=DMARC1; p=none; rua=mailto:connect@practitionist.com; fo=1` | DMARC record. Aggregate reports go to the one live mailbox.         |
| `resend._domainkey.<sub>`         | TXT     | Resend DKIM public key                                         | Signs mail from `<sub>`.                                            |
| `send.<sub>`                      | MX      | `10 feedback-smtp.ap-northeast-1.amazonses.com`                | Return-Path bounce handling.                                        |
| `send.<sub>`                      | TXT     | `v=spf1 include:amazonses.com ~all`                            | SPF for the envelope sender.                                        |
| `rsend.<sub>`                     | CNAME   | `send.forge.rmta.net`                                          | Resend tracking host.                                               |

`<sub>` is `mail` (transactional) or `news` (newsletter). Both are verified in Resend region `ap-northeast-1` with sending on and receiving off, and all four records per subdomain are live.

Because `familiarisenow.com` has no mailbox, every human-facing address resolves to `connect@practitionist.com` through `SUPPORT_EMAIL` in `lib/company.ts`. The `practitionist.com` apex `A` record points at Netlify's load balancer `75.2.60.5`. Its mail records are `secureserver.net` MX, SPF `include:secureserver.net -all`, and a DMARC record. Which recipients get mail before launch is on the [email page](../email/README.md#5-pre-launch-delivery-guard-email_delivery_mode--dns-authentication).

### Moving DNS before a host move (planned)

The `NETLIFY` record type works only while Netlify hosts the site. Before traffic moves to another host, the nameservers move to Cloudflare at least 72 hours ahead. The site's custom domains stay attached to the Netlify site, so that it can take them back.

## Database connections and pooling

The app reaches Postgres through Supabase's transaction pooler on port 6543, with one `DATABASE_URL` on every host, and each running instance keeps a pool whose size the host decides (exactly 1 on Netlify). One SQL statement costs about 95 ms of round trip through the app (62 to 64 ms with raw `pg`), measured 31 October 2026.
The full page is [Database connections](./database-connections.md).

## Vendor changes a merge starts

Two GitHub workflows change something outside the site when `dev` or `prod` moves. Neither a laptop nor a site build does it.

- **DB Migrate** (`db-migrate.yml`) applies new migrations to that branch's database after the owner approves, then asks Netlify to build again.
- **Novu Sync** (`novu-sync.yml`) writes the notification templates. A `dev` run needs no approval; a `prod` run needs one.

At a release, approve Novu Sync first, then DB Migrate. Approvals and red runs are on [From a push to production](../start-here/13-from-a-push-to-production.md#5-the-two-workflows-that-change-something-outside-the-site).

## Which page answers what

| Question                                               | Page                                                                |
| ------------------------------------------------------ | ------------------------------------------------------------------- |
| How do I operate the live host?                        | [Netlify](./netlify.md)                                             |
| What does the host limit, and why is the build so set? | [Netlify limits and build](./netlify-limits-and-build.md)           |
| How do I move jobs and traffic back to Netlify?        | [Failback runbook](./emergency-failback-runbook.md)                 |
| Which database does what?                              | [Database environment facts](./database-environment-facts.md)       |
| How does the app reach Postgres?                       | [Database connections](./database-connections.md)                   |
| How do I take, prove and restore a backup?             | [Database backup and restore](./database-backup-and-restore.md)     |
| Why this host, and what would move us?                 | [Hosting](./multi-platform-evaluation.md)                           |
| Which context holds which vendor value?                | [Vendor environment separation](./vendor-environment-separation.md) |
| How is Google sign-in configured?                      | [Google Cloud](./google-cloud.md)                                   |
| What lives in Redis, and what if it fails?             | [What Redis holds](../upstash/01-what-redis-holds.md)               |

## Where in code

- `netlify.toml`: the build command, the Node version, the cache headers and the `familiarise.netlify.app` redirects.
- `next.config.mjs`: derived URLs, inlined host markers, traced files and security headers.
- `netlify/functions/`: the ticker and the two background functions.
- `middleware.ts` and `lib/request-ip.ts`: the client IP.
- `lib/runtime-host.ts` and `lib/db/pool-size.ts`: how code tells which host it is on.
- `lib/cron/fleet-switch.ts` and `app/api/admin/system-jobs/fleet-switch/route.ts`: the fleet switch.
- `.github/workflows/db-migrate.yml`, `.github/workflows/novu-sync.yml` and `scripts/ci/migrate-gate.ts`.

## Deprecated & Superseded Approaches

- **One database for previews, `dev` and production.** There are two now.
- **Removing the Netlify files when adopting another platform.** See the decision in section 4.
- **Sending binary uploads through route handlers.** A large file fails with `413`; signed links replaced it.
- **DMARC reports to a personal inbox, and no SPF or MX on the apex.** Do not use a personal address as a report target.
