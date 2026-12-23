/**
 * The database tier on Vitest: `__tests__/db/**\/*.db.vt.test.ts` against real Postgres, run by
 * CI's db-tests job and `scripts/dev/db-tier-local.sh`. The guard refuses any database but a
 * disposable localhost /ci one.
 */
import { configDefaults, defineConfig } from "vitest/config";

import base from "./vitest.config.mts";

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    environment: "node",
    include: ["__tests__/db/**/*.db.vt.test.ts"],
    exclude: configDefaults.exclude,
    // Suites share one database and race inside a test, never across files.
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    globalSetup: ["./__tests__/db/guard.ts"],
    setupFiles: [
      ...(base.test?.setupFiles ?? []),
      "./__tests__/db/setup.vt.ts",
    ],
  },
});
