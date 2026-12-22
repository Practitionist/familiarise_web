import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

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
    environment: "jsdom",
    // A process per file, so nothing a suite leaves behind reaches another. A VM pool ran about
    // twice as fast and shared `process` and the built-in modules between files.
    pool: "forks",
    isolate: true,
    include: ["__tests__/**/*.vt.test.{ts,tsx}"],
    // A change to one of these reruns everything under `--changed`.
    forceRerunTriggers: [
      "**/package.json",
      "**/vitest*.{ts,mts}",
      "**/jest.setup.ts",
      "**/tsconfig*.json",
      "**/prisma/schema.prisma",
    ],
    setupFiles: [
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
