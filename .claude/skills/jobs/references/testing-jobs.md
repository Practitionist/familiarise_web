# Testing jobs

General rules: [Vitest](../../../../docs/testing/vitest.md).

- Run through `vitest.config.mts`, which maps `@/` and stubs `server-only` and the Redis edge module.
- Start a pure server-job suite with `@vitest-environment node`. Do not hide an import failure behind browser polyfills.
- Mock `withCronLock` with `runWithLease` from `__tests__/fixtures/lock-mocks.ts`. A recording-retention suite that mocks `with-cron-lock` also provides `readJobCheckpoint` (usually resolving `null`).
- Give a lock test a faithful `SystemJobExecution` delegate; never rely on the fail-open path.
- A mock of `maintenance-cron` exports both error classes, because `cleanupRoute` uses `instanceof`.
- To assert Sentry captures, alias `@sentry/core` to the same mock as `@sentry/nextjs` (`vi.importMock("@sentry/nextjs")`). A partial mock spreads the actual Core module.
- Races, constraints and stored rows belong in `__tests__/db/`, on a disposable Postgres. Never the shared database.
- Raw SQL and fixtures use the Prisma model and field names (only some enum values are mapped), so take identifiers from the schema, not memory. Check a query plan read-only before claiming capacity.
- Source-only checks (the inventory, catalog and ticker suites) need no database or vendor. A change to the generator keeps the same output for unchanged inputs, including escaped pipes and unresolved lease labels.
- A worktree has its own `node_modules`; run `npx prisma generate` there after a schema change. A missing generated model and a missing table are different failures.
