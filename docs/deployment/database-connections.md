---
title: Database connections
type: explanation
audience: engineers changing database access, sizing a host or debugging timeouts
status: live
last-reviewed: 2026-12-26
---

# Database connections

This page answers one question: how does the app reach Postgres, and how big is its pool? Four words are used throughout.

- A **connection** is one open session between a program and Postgres. Each one costs memory on the database server, so only a fixed number can be open at once.
- A **pool** is the small set of connections one running copy of the app keeps open and reuses.
- The **pooler** (Supavisor) is Supabase's shared pool in front of Postgres. In transaction mode it lends a real connection to a client only while one transaction runs.
- A **session-mode** URL gives a client one connection for as long as it stays connected, which schema changes need.

## 1. The path

Look for the two doors: the running app uses the transaction pooler, and only schema tools use the other.

```mermaid
flowchart LR
  accTitle: From app instances to Postgres
  accDescr: Every running instance holds its own pool and connects to the transaction pooler on port 6543, which lends a smaller set of Postgres connections. The Prisma CLI in GitHub Actions and the build's migration check use a session-mode URL on port 5432 instead.
  I1["Function instance<br/>pool of 1"]
  I2["Function instance<br/>pool of 1"]
  CLI["Prisma CLI:<br/>DB Migrate, build check"]
  TP["Transaction pooler<br/>port 6543"]
  SP["Session-mode URL<br/>port 5432"]
  PG[("Postgres, Mumbai")]
  I1 -->|"DATABASE_URL"| TP
  I2 -->|"DATABASE_URL"| TP
  TP -->|"a connection per transaction"| PG
  CLI -->|"DIRECT_URL"| SP
  SP --> PG
```

| Variable       | Who reads it                                                                       | Points at                         |
| -------------- | ---------------------------------------------------------------------------------- | --------------------------------- |
| `DATABASE_URL` | The running app, on every host (`lib/prisma.ts`)                                   | The transaction pooler, `6543`    |
| `DIRECT_URL`   | The Prisma CLI, the build's migration gate and the database scripts; never the app | A session-mode connection, `5432` |

Every host uses the one `DATABASE_URL`. The Netlify build refuses to run unless both variables name the same database (`scripts/ci/migrate-gate.ts`). The app's Prisma adapter sends unnamed statements, which a transaction pooler accepts, so never give it a `statementNameGenerator`. Nothing may rely on session state either: a `SET`, `LISTEN` or session advisory lock does not survive a transaction pooler. How a schema change reaches a database is on [how the database is built and changed](../start-here/12-how-the-database-is-built-and-changed.md).

## 2. The pool size follows the host

`lib/db/pool-size.ts` works out the size when `lib/prisma.ts` loads. It reads which host it is on, then checks `PG_POOL_MAX` against that host's range.

```mermaid
flowchart TB
  accTitle: How the pool size is resolved
  accDescr: The host is detected from its own marker. If PG_POOL_MAX is set, it must lie in the host's range or the module throws. If it is unset, the host's default applies. An unrecognised production host has no default and throws, except during next build.
  H["detectPoolHost():<br/>netlify, vercel,<br/>container or other"]
  Q{"PG_POOL_MAX<br/>set?"}
  R{"Inside the<br/>host's range?"}
  D{"Host has<br/>a default?"}
  B{"next build?"}
  USE["Use it"]
  DEF["Use the default"]
  TEN["Use 10"]
  ERR["Throw at<br/>module load"]
  H --> Q
  Q -->|"yes"| R
  Q -->|"no, or empty"| D
  R -->|"yes"| USE
  R -->|"no"| ERR
  D -->|"yes"| DEF
  D -->|"no"| B
  B -->|"yes"| TEN
  B -->|"no"| ERR
```

| Host                  | Detected by                              | Default | `PG_POOL_MAX` allowed | Idle timeout |
| --------------------- | ---------------------------------------- | ------- | --------------------- | ------------ |
| Netlify               | `onNetlify()`: `NETLIFY` or `SITE_ID`    | 1       | exactly 1             | 60 s         |
| Vercel                | `VERCEL === "1"`                         | 5       | 2 to 10               | 5 s          |
| Cloud Run or Fly      | `K_SERVICE` or `FLY_APP_NAME`            | 5       | 2 to 10               | 60 s         |
| Other, production     | none of these, `NODE_ENV=production`     | none    | 1 to 10, required     | 60 s         |
| Other, `next build`   | as above, during the build               | 10      | 1 to 10               | 60 s         |
| Development and tests | none of these, `NODE_ENV` not production | 10      | any positive integer  | 60 s         |

`__tests__/db/pg-pool-runtime-contract.test.ts` pins both the accepting and the throwing paths. An empty value counts as unset, so on Netlify the variable is not needed at all. A local `next start` is an unrecognised production host, so it needs `PG_POOL_MAX` in `.env`.

On Vercel the pool is also registered with `attachDatabasePool`, which keeps the instance alive until idle clients close, so a suspended instance does not hold connections. It is imported from `@vercel/functions/db-connections`, not the package root, to keep a cold start small. That is why the idle timeout there is 5 s. Elsewhere it is 60 s, because reopening a connection to Mumbai costs 5 to 6 round trips.

**Example.** A commit boots on Netlify with no `PG_POOL_MAX` and logs `[Prisma:INIT] ... poolHost=netlify poolMax=1`. The same commit on Vercel logs `poolHost=vercel poolMax=5`. Someone copies Netlify's `PG_POOL_MAX=1` to Vercel: the next preview fails its build, or its first database request, with `PG_POOL_MAX must be an integer from 2 to 10 on this host (vercel); got "1". Fix or delete the variable.` The value never reaches production.

### Why the size comes from the host

**Decided** 8 December 2026 by the owner. **Enforced by** `resolvePoolSize()` and `detectPoolHost()` in `lib/db/pool-size.ts`.

A function instance on Netlify serves one request at a time, so a second connection serves nothing and only takes another of the pooler's clients. A host that serves many requests in one process needs a few. The value follows the host, so it cannot be forgotten or copied wrongly, and a lever remains for a pooler incident where a larger fleet is possible.

| Considered                                | Why not                                                                                                            |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Require `PG_POOL_MAX=1` on Netlify only   | Other hosts would silently take `pg`'s default of 10, and Vercel could not attach the pool                         |
| Derive the size and allow no variable     | Changing a size would take a deploy, and an unknown host would silently get a size chosen for another kind of host |
| Clamp a value that is out of range        | It hides the mistake, while a throw stops it on a preview                                                          |
| Let the Prisma adapter build its own pool | There is then no `pg.Pool` object to attach on Vercel                                                              |

Netlify's 1 follows the one-request-per-instance model and the guidance of Supabase and Neon. The 5 (at most 10) for Vercel and containers is our judgment, as no vendor publishes a number. A new host gets its own row in `lib/db/pool-size.ts` and in the table above before it takes traffic.

## 3. The budget across the fleet

One instance's pool is small. The number that breaks first is all instances together: **the most instances that can run, times the pool size**, must stay below the pooler's client limit, with headroom. Include the ticker's fan-out, since each of up to 12 targets in a tick is its own instance, and any background worker or standby that probes the database.

**Example.** 100 warm instances with `pg`'s default of 10 could hold 1,000 pooler clients. With a pool of 1 they hold 100. Against a limit of 200, the first runs out at about 20 busy instances and the second at about 200.

Pooler clients and Postgres's own connections are separate limits, and both grow with the database's compute size. At Micro the pooler takes 200 clients and Postgres 60 direct connections; at Small the pooler takes 400 ([Supabase's table](https://supabase.com/docs/guides/platform/compute-and-disk), read 31 October 2026). **The trigger to move up one size is about 150 sustained concurrent users**, where pooler clients are expected to start running short. That figure is an ESTIMATE; the rest of the ladder is on [capacity](../enterprise/50-operations/08-capacity-ladder.md). A new host is load tested for this budget before it takes traffic.

## 4. Time budgets

| Budget                 | Value                      | Variable                | What it does                                        |
| ---------------------- | -------------------------- | ----------------------- | --------------------------------------------------- |
| Connect, and pool wait | 3 s (30 s during a build)  | `PG_CONNECT_TIMEOUT_MS` | Fails fast when the pooler or the pool is saturated |
| Query                  | 6 s, counted by the client | `PG_QUERY_TIMEOUT_MS`   | The one that applies through the pooler             |
| Statement              | 1 s under the query budget | (derived)               | Lets the server cancel first on a session-mode URL  |

A positive number in the variable wins. Three things follow:

- The pooler ignores a `statement_timeout` sent at start-up, so the client's query budget is what ends a slow statement. **The server may still finish it, a `COMMIT` included**, so a retry after `Query read timeout` must be safe to repeat (`isQueryReadTimeout()` in `lib/db/pg-errors.ts`).
- Both budgets are timers inside the process. They do not bound how long a request takes, because a blocked event loop delays them too.
- A pool that runs dry is tagged in one place, `isPoolExhaustion()`, so an alert can watch it.

## 5. Every session is UTC

The adapter drops the offset of each timestamp it reads and writes, so a session in another zone would shift every instant. Two settings keep sessions in UTC:

- `utcPoolConfig()` (`lib/db/utc-session.ts`) adds `-c timezone=UTC` to the start-up options and refuses a URL that asks for another zone. It copies only a fixed list of fields from the URL, so a parameter such as `pgbouncer=true` is dropped.
- The pooler drops start-up options, so the database also carries the default. The database owner sets it once per database with `ALTER DATABASE … SET timezone TO 'UTC'`; no migration does, and it reaches new sessions only. `scripts/ci/check-db-sidecars.ts` checks it.

## 6. Inside a transaction, use `tx`

Every query inside `prisma.$transaction(async (tx) => ...)` uses `tx`, including those inside helpers (`AGENTS.md` section 2.1). A helper takes `tx` as a parameter.

```typescript
await prisma.$transaction(async (tx) => {
  await tx.appointment.update(args);
  await helper(tx); // never a helper that reads the global prisma client
});
```

The first reason is correctness. A query on the global client runs on another connection, outside the transaction: it cannot see the uncommitted writes and is not rolled back with them. The second is liveness. It waits for a second connection, which at a pool of 1 never frees, and fails after 3 s with `timeout exceeded when trying to connect`. With a bigger pool the same happens once that many transactions do it at once, so a bigger pool only hides the bug until load.

## 7. Distance to the database

One statement costs 62 to 64 ms of round trip from the functions in Singapore to Mumbai with raw `pg`, and about 95 ms measured through the app (31 October 2026). With a pool of 1, statements run one after another, so `Promise.all` over twelve reads is twelve round trips, not one, and the instance holds its pooler client for all of them.

So the number of statements decides a request's database time. New reads with nested relations join them into one statement, and a test fails on a new one that does not: [round trips and join loading](../performance/06-database-round-trips-and-join-loading.md). Slow statements and repeated-query bursts are grouped into at most one Sentry log per instance in five minutes, with a slow threshold of 500 ms (`PRISMA_SLOW_QUERY_MS`); previews and the `dev` branch deploy send none.

## Where in code

- `lib/prisma.ts`: the pool, the budgets and the Prisma client. `$disconnect()` still ends the pool, which scripts and database tests rely on.
- `lib/db/pool-size.ts` and `lib/runtime-host.ts`: the host and the size.
- `lib/db/utc-session.ts` and `scripts/db/session-time-zone.ts`: UTC, asked for and read back.
- `lib/db/pg-errors.ts`: how a timeout or a dry pool is recognised.
- `prisma.config.ts` and `scripts/ci/migrate-gate.ts`: `DIRECT_URL`.

## Deprecated & Superseded Approaches

- **`PG_POOL_MAX` as any positive integer on Netlify, with every other host left at `pg`'s 10.** The range per host replaced it.
- **The adapter building its own pool.** The app now builds one `pg.Pool` and passes it in.
- **`connection_limit` or `pgbouncer=true` in the URL.** Both are dropped; the size comes from the host.
