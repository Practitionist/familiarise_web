# ADR: The Postgres pool size follows the runtime

- **Status**: Accepted by the owner on 8 December 2026 (option C), for issue #3296 finding 7, tracker issue #3265.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: AGENTS.md section 2.1; [Netlify pooling](../deployment/netlify.md) section 14.5; [database connections and pooling](../deployment/README.md); the portable reference `.claude/skills/deployment/references/serverless-postgres-pooling.md`.
- **Supersedes**: the `PG_POOL_MAX` guard that required a positive integer on Netlify only.

## Context

Four facts held on `dev` before this change.

1. **Netlify accepted any size.** `lib/prisma.ts` required `PG_POOL_MAX` on Netlify but accepted any integer of 1 or more, while AGENTS.md section 2.1 stated the invariant as 1 and the code comment said "1 (or 2)". A deploy with `PG_POOL_MAX=10` booted, and 100 warm instances could then hold 1,000 pooler clients against Supabase Free's 200.
2. **Every other host silently used 10.** Off Netlify an unset value fell through to pg's own default of 10, with no check. The live value existed only in the Netlify UI (1 in every context on 8 December), so it could not be reviewed in a pull request, and a dual-boot commit depended on each host's variable being set right.
3. **Vercel could not attach the pool.** `PrismaPg` built the pool from a config object, so there was no `pg.Pool` to hand to `attachDatabasePool` from `@vercel/functions`, which Vercel's Fluid compute needs to release idle clients before an instance is suspended.
4. **The deadlock story was wrong.** `docs/deployment/netlify.md` said a global-client read inside a transaction waits "until the 30s pool timeout". It ends at the 3 s connect timeout (`PG_CONNECT_TIMEOUT_MS`), because pg-pool applies `connectionTimeoutMillis` to a queued checkout.

The industry practice per runtime, with sources, is in the portable reference: a Lambda-style instance serves one request, so its pool is 1 behind a transaction pooler; Vercel Fluid shares an instance between requests, so its pool is small but never 1, with a 5 s idle timeout and `attachDatabasePool`; a long-lived container keeps a few connections sized against a fleet budget.

## Options

### A. Tighten the existing guard

Require exactly `PG_POOL_MAX=1` on Netlify and change nothing elsewhere. The smallest diff, and it closes the Netlify half of the finding. Rejected: other hosts still fall back to 10 silently, Vercel still cannot attach the pool, and the value is still a variable someone must copy correctly to each host.

### B. Derive the size from the runtime, with no variable

Netlify 1, Vercel 5, everything else 5, and `PG_POOL_MAX` deleted. Nothing can drift, and it follows the AGENTS.md rule against tuning knobs. Rejected: changing a size then takes a code deploy, so there is no lever to shrink pools during a pooler incident, and an unrecognised host would silently get a size chosen for another model.

### C. Derive a default from the runtime, allow a bounded override (chosen)

The host decides the default; `PG_POOL_MAX` may override it only inside the host's range; a value outside the range throws at module load; an unrecognised production host must set the variable. Chosen because it fixes all four facts together, keeps an incident lever where a larger fleet is plausible, and makes a forgotten or copied variable a start-up failure on a preview instead of a capacity incident in production.

## Decisions

| Host                  | Detected by                                                     | Default        | `PG_POOL_MAX` allowed | Idle timeout | Attached             |
| --------------------- | --------------------------------------------------------------- | -------------- | --------------------- | ------------ | -------------------- |
| Netlify               | `onNetlify()`: the build-inlined `NETLIFY` or runtime `SITE_ID` | 1              | exactly 1             | 60 s         | no                   |
| Vercel                | `process.env.VERCEL === "1"`                                    | 5              | 2 to 10               | 5 s          | `attachDatabasePool` |
| Cloud Run or Fly      | `K_SERVICE` or `FLY_APP_NAME`                                   | 5              | 2 to 10               | 60 s         | no                   |
| Other, production     | none of the above, `NODE_ENV=production`                        | none: required | 1 to 10               | 60 s         | no                   |
| Other, `next build`   | as above, `NEXT_PHASE=phase-production-build`                   | 10             | 1 to 10               | 60 s         | no                   |
| Development and tests | none of the above, `NODE_ENV` not `production`                  | 10             | any positive integer  | 60 s         | no                   |

Enforced by `resolvePoolSize` and `detectPoolHost` in `lib/db/pool-size.ts`, called at module load in `lib/prisma.ts`, and pinned by `__tests__/db/pg-pool-runtime-contract.test.ts` (a matrix of host and value, both the accepting and the throwing paths, and the Vercel-only attach).

1. **Throw, never clamp.** A clamp would hide the misconfiguration. A throw fails the first request on a deploy preview, and on Netlify the build fails too when the build sees the value, so a bad value never reaches production. An empty `PG_POOL_MAX` counts as unset.
2. **One pool, built explicitly.** `lib/prisma.ts` builds one `pg.Pool` at module scope from `utcPoolConfig`, attaches it on Vercel, and passes it to `PrismaPg` with `disposeExternalPool: true`, so `$disconnect()` still ends the pool for scripts and the database test tier, as it did when the adapter built the pool.
3. **One URL.** Every host uses the one `DATABASE_URL` on the Supavisor transaction pooler (port 6543); `DIRECT_URL` serves only the Prisma CLI. `@prisma/adapter-pg` 7.10.1 sends unnamed statements unless given a `statementNameGenerator`, so `pgbouncer=true` is not needed, and `utcPoolConfig` would drop it anyway because it copies only allowlisted URL fields.
4. **`@vercel/functions` is pinned exactly (3.12.1)** and imported from its `db-connections` subpath, which loads two small files and no other dependency. On Netlify and in tests it is imported but never called; its release hook is a no-op outside Vercel anyway (it checks `VERCEL_URL` and `VERCEL_REGION`).
5. **The `tx` rule is restated as correctness first.** A global-client query inside `$transaction` runs outside the transaction on any pool size; on a small pool it also waits for a connection the transaction holds and fails at the 3 s connect timeout.
6. **Values follow the research, with judgment marked.** Netlify's 1 follows AWS's one-request-per-instance model and Supabase's and Neon's guidance. Vercel's 5 with a ceiling of 10, and the containers' same range, are judgment; no vendor publishes a number. The 60 s idle timeout off Vercel saves a reconnect of 5 to 6 round trips to the Mumbai pooler; Vercel's 5 s is its own guidance, and `attachDatabasePool` keeps the instance alive until idle clients close.

Worked example: the same commit boots on Netlify with no `PG_POOL_MAX` and logs `[Prisma:INIT] ... poolHost=netlify poolMax=1`. On Vercel Production it logs `poolHost=vercel poolMax=5`; someone copies Netlify's `PG_POOL_MAX=1` to Vercel, and the next preview fails its build (the prerender loads `lib/prisma.ts`) or its first database request with "PG_POOL_MAX must be an integer from 2 to 10 on this host (vercel); got "1"", before the value reaches production.

## Consequences

- The Netlify variable is redundant. It is 1 in every context today, which the contract accepts; the owner may delete it or leave it.
- A local `next start` with `NODE_ENV=production` is an unrecognised production host, so it needs `PG_POOL_MAX` in `.env` (1 to 10).
- A new host gets one row in `lib/db/pool-size.ts` and in the table above before it serves traffic.
- `package-lock.json` gains `@vercel/functions` and its dependency `@vercel/oidc` (with its own small tree). The `db-connections` subpath does not load `@vercel/oidc`.

## Deprecated & Superseded Approaches

- **`PG_POOL_MAX` required on Netlify, any positive integer.** The old guard in `lib/prisma.ts`; superseded by the per-host range above.
- **The adapter building its own pool from a config object.** Left no `pg.Pool` to attach; superseded by the explicit pool.
