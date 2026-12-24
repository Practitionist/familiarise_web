import { fileURLToPath } from "node:url";

import { configDefaults, defineConfig } from "vitest/config";

const path = (relative: string) =>
  fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  resolve: {
    tsconfigPaths: true,
    alias: [
      {
        find: /^(?:@\/lib\/|(?:\.\.?\/)+lib\/|\.\/)redis-edge$/,
        replacement: path("./__mocks__/redis-edge.ts"),
      },
      {
        find: /^server-only$/,
        replacement: path(
          "./node_modules/next/dist/build/jest/__mocks__/empty.js",
        ),
      },
      { find: /^@\//, replacement: path("./") },
    ],
  },
  test: {
    globals: true,
    // As in jest.config.ts; written out so that a change of default cannot drop it.
    clearMocks: true,
    environment: "jsdom",
    // A VM context per file, as Jest has. Processes are shared, so `vitest.env.ts` resets what
    // they hold between files.
    pool: "vmForks",
    include: ["__tests__/**/*.vt.test.{ts,tsx}"],
    // The database tier needs Postgres (`vitest.db.config.mts`).
    exclude: [...configDefaults.exclude, "**/*.db.vt.test.ts"],
    // A change to one of these reruns everything under `--changed`.
    forceRerunTriggers: [
      "**/package.json",
      "**/vitest*.{ts,mts}",
      "**/jest.setup.ts",
      "**/tsconfig*.json",
      "**/prisma/schema.prisma",
    ],
    setupFiles: [
      "./vitest.env.ts",
      "./jest.setup.ts",
      "./vitest.setup.ts",
      "./vitest.missing-export.ts",
    ],
    sequence: { hooks: "list" },
    // Jest does not shorten a value interpolated into a title.
    taskTitleValueFormatTruncate: 1000,
    // No threshold while Jest still holds part of the suite; docs/testing/jest-to-vitest.md says how
    // it is set afterwards.
    coverage: {
      provider: "v8",
      include: [
        "{actions,app,components,hooks,jobs,lib,schemas,utils}/**/*.{ts,tsx}",
      ],
    },
  },
});
