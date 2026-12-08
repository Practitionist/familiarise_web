# Serverless Postgres pooling: how big the app-side pool should be on each runtime

This reference is portable. Sections 1 to 6 hold for any Node app that talks to Postgres through `pg` (directly or through Prisma's `@prisma/adapter-pg`), on any host. Section 7 is the only part about this repository. Sources were read on 2026-12-08; re-open them if that date is more than a quarter old.

## 1. The two pools, and the one number that matters

Every serverless Postgres setup has two pools stacked on each other:

1. **The app-side pool**, inside each running instance of the app (`pg.Pool`, `max`). It decides how many connections one instance opens.
2. **The server-side pooler**, between the fleet and Postgres (PgBouncer, Supabase Supavisor, Neon's PgBouncer, AWS RDS Proxy). In transaction mode it lends a real Postgres connection to a client only for the length of one transaction.

The number that breaks first is the fleet total: **instances × app-side `max`** pooler clients (Prisma: the database must support "the total number of concurrent connections (pool size x number of instances)"). The right app-side size is therefore a function of how many requests one instance serves at once, not of how busy the site is.

Worked example: 100 warm Lambda instances with pg's default `max: 10` can hold 1,000 pooler clients; with `max: 1` they hold 100. Against a pooler that admits 200 clients, the first configuration runs out at about 20 busy instances and the second at about 200.

## 2. Pick the runtime's execution model first

| Runtime model                                                           | Requests per instance at once | App-side `max`                                              | Idle timeout                                           | Server-side pooler                                                        |
| ----------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------- |
| Lambda-style (AWS Lambda, Netlify Functions, most "functions" products) | 1                             | **1** (2 only with evidence of queuing inside one instance) | Library default or longer                              | Required, transaction mode                                                |
| Multi-request serverless (Vercel Fluid compute)                         | Many                          | **Small, about 5**, never 1; cap near 10                    | **Short, about 5 s**, plus the platform's suspend hook | Required, transaction mode, because the instance count is elastic         |
| Long-lived container or VM (Cloud Run, Fly, ECS, a VM)                  | Many                          | A few up to about 10                                        | Long (pg default 10 s or more)                         | Transaction mode if the fleet autoscales; direct or session mode if fixed |

Sources for each row:

- **Lambda-style.** AWS: "For each concurrent request, Lambda provisions a separate instance of your execution environment", and an environment that is invoking "cannot process other requests" ([Lambda concurrency](https://docs.aws.amazon.com/lambda/latest/dg/lambda-concurrency.html)). A bigger pool cannot serve more requests; it only multiplies connections. Supabase: "Library defaults are too high for serverless... Raise the pool above 1 only when you have evidence that concurrent invocations on one instance are queuing" ([Connecting to Postgres](https://supabase.com/docs/guides/database/connecting-to-postgres)). Neon: "Set your local pool's maximum to 1 or 2 per container" ([Serverless connection pooling](https://neon.com/docs/guides/serverless-connection-pooling)). AWS recommends a proxy for production Lambda ([Lambda database configuration](https://docs.aws.amazon.com/lambda/latest/dg/configuration-database.html)).
- **Vercel Fluid.** "Fluid compute allows multiple invocations to share a single function instance" ([Fluid compute](https://vercel.com/docs/fluid-compute)). Vercel's pooling guide: create the pool in global scope, call `attachDatabasePool(pool)` from `@vercel/functions`, use a short idle timeout ("e.g., 5 seconds"), and do not set `max` to 1: "This does not reduce total connections and harms concurrency in Fluid Compute" ([Connection pooling with functions](https://vercel.com/kb/guide/connection-pooling-with-functions); [Efficiently manage pools with Fluid compute](https://vercel.com/kb/guide/efficiently-manage-database-connection-pools-with-fluid-compute)). `attachDatabasePool` exists because "idle connection timeouts don't run while suspended"; it keeps the instance alive until idle clients are released ([`@vercel/functions` reference](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)). No official number is given for `max`; 5 with a ceiling of 10 is judgment, consistent with Neon's example (`max: 2`, 5 s idle) and HikariCP's "a small pool of a few dozen connections at most" ([About pool sizing](https://github.com/brettwooldridge/HikariCP/wiki/About-Pool-Sizing)).
- **Long-lived containers.** Supabase: direct connections suit "persistent backends, such as virtual machines (VMs) and long-running containers", and "an application-side pooler is enough on its own" there, with the transaction pooler for fleets that scale horizontally ([Pooling and limits](https://supabase.com/docs/guides/database/connecting-to-postgres/pooling-and-limits)). Cloud Run's request concurrency (80 by default) is not a connection count ([Cloud Run concurrency](https://docs.cloud.google.com/run/docs/about-concurrency)); set `max_instances` so that instances × `max` fits the budget ([Cloud SQL connections](https://docs.cloud.google.com/sql/docs/postgres/manage-connections)).

## 3. Settings the pattern needs on every host

1. **Set `max` explicitly.** With a driver adapter, Prisma 7 takes pool behaviour "from the driver itself", and `pg`'s default is 10 ([Prisma connection pool](https://www.prisma.io/docs/orm/prisma-client/setup-and-configuration/databases-connections/connection-pool)). An unset value is a silent 10.
2. **Create the client once, at module scope**, and never `$disconnect()` per request ([Prisma databases and connections](https://docs.prisma.io/docs/orm/prisma-client/setup-and-configuration/databases-connections)).
3. **Build the `pg.Pool` yourself when a host needs to hook it** (Vercel's `attachDatabasePool`), and pass the pool to the adapter: `new PrismaPg(pool)` ([Prisma on Vercel](https://www.prisma.io/docs/orm/v7/prisma-client/deployment/serverless/deploy-to-vercel)). Two traps: the adapter recognises the pool with `instanceof pg.Pool`, so app and adapter must load the same `pg` copy (mark `pg` and the adapter as server-external in a bundler); and an external pool is not ended by `$disconnect()` unless the adapter is given `disposeExternalPool: true`, which matters to scripts and test runners that expect the process to exit.
4. **Prepared statements on a transaction pooler.** Transaction mode "doesn't support prepared statements" on Supabase's shared pooler ([Connecting to Postgres](https://supabase.com/docs/guides/database/connecting-to-postgres)). The old `pgbouncer=true` URL flag belongs to Prisma's Rust engine; Prisma's v7 page recommends not setting it on PgBouncer 1.21 or later ([Prisma and PgBouncer](https://www.prisma.io/docs/orm/prisma-client/setup-and-configuration/databases-connections/pgbouncer)). `@prisma/adapter-pg` sends unnamed statements unless you pass `statementNameGenerator`, so never pass one on a transaction-pooled URL (read from `@prisma/adapter-pg` 7.10.1 source, `performIO`).
5. **Session state does not survive a transaction pooler.** `SET`, `PREPARE`, `LISTEN` and session advisory locks either break or pin the connection ([RDS Proxy pinning](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-pinning.html); [PgBouncer](https://www.pgbouncer.org/config.html)). Put a session setting in start-up options only when the pooler forwards and keeps that parameter (Supavisor, for example, ignores a `statement_timeout` start-up option); otherwise set it as a database or role default, or with `SET LOCAL` inside the transaction. Use transaction-scoped advisory locks.
6. **Migrations use a direct or session-mode URL**, never the transaction pooler.

## 4. Enforce the size from the runtime, fail closed

The platform tells the process where it runs (`VERCEL=1`, `NETLIFY`, `K_SERVICE` on Cloud Run, `FLY_APP_NAME` on Fly), and the right size is a property of that host. A dual-boot codebase, where one commit runs on two hosts, should therefore derive the size from the host and validate any override at start-up:

1. **Derive a default per host**, so no environment variable has to be copied between hosts.
2. **Allow an override only inside a per-host range**, as an incident lever (shrink pools during a pooler incident without a code deploy).
3. **Throw on a value outside the range; never clamp.** A clamp hides the misconfiguration; a throw at module load fails the first request on a preview, before production.
4. **An unrecognised production host must set the value or fail to start.** Development and tests keep the library default.
5. **Read every platform variable as a literal** (`process.env.VERCEL`), because bundlers inline only literal reads.

No primary source prescribes this over a plain required variable; it is engineering judgment that follows from section 2.

## 5. The transaction-client rule is correctness first

Prisma: inside an interactive transaction, "use `tx` for every query inside the callback"; queries on the global client "run on their own connection, outside the open transaction" ([Prisma transactions](https://docs.prisma.io/docs/orm/prisma-client/queries/transactions)). So a global-client query inside `$transaction`:

1. **Is wrong on any pool size.** It cannot see the transaction's uncommitted writes and is not rolled back with it.
2. **Stalls on a small pool.** It waits for a second connection that the transaction itself holds. At `max: 1` it never comes; with `pg`, the wait ends at `connectionTimeoutMillis` (pg-pool starts that timer on queued checkouts) with "timeout exceeded when trying to connect", or never if the timeout is 0. At `max: N` the same happens once N transactions do it at once, which is HikariCP's starvation rule (pool size ≥ threads × (connections per thread − 1) + 1). A bigger pool only moves the failure to peak load.

## 6. Moving between runtime models: what changes

- **Lambda-style to Fluid or a container.** `Promise.all` over queries now really runs in parallel; code that relied on serial execution at pool 1 (ordered ledger postings, lock-free counters) must be re-checked. Transaction callbacks that touch the global client now fail only under burst, so a smoke test proves little; audit them.
- **Any move.** Write the fleet budget (sum of every host's instances × `max`, plus cron fan-out and standby hosts) against the pooler's client limit and the database's `max_connections`; Supabase advises committing at most about 80% of `max_connections` to the pooler. Use rolling releases to avoid a connection surge at deploy (Vercel's guide).

## 7. In this repository

- **Policy:** `lib/db/pool-size.ts` (`detectPoolHost`, `resolvePoolSize`); **pool:** `lib/prisma.ts` builds one `pg.Pool`, attaches it on Vercel, and passes it to `PrismaPg` with `disposeExternalPool: true`. **Test:** `__tests__/db/pg-pool-runtime-contract.test.ts`.
- **Values:** Netlify exactly 1; Vercel 5 (2–10, 5 s idle, attached); Cloud Run and Fly 5 (2–10); another production host must set 1–10; development and tests 10. The 60 s idle timeout off Vercel saves a reconnect of 5 to 6 round trips to the Mumbai pooler.
- **URL:** one `DATABASE_URL` on the Supavisor transaction pooler (port 6543) for every host; `DIRECT_URL` only for the Prisma CLI (`prisma.config.ts`). `utcPoolConfig` (`lib/db/utc-session.ts`) copies only allowlisted URL fields, so a `pgbouncer=true` parameter would be dropped anyway.
- **Rule:** AGENTS.md section 2.1; decision: `docs/decisions/2026-12-08-pg-pool-runtime-contract.md`; the Netlify view: `docs/deployment/netlify.md` section 14.5.
