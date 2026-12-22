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
    // A VM context per file, as Jest has; fresh forks re-import everything and ran twice as slow.
    pool: "vmForks",
    include: ["__tests__/**/*.vt.test.{ts,tsx}"],
    setupFiles: ["./vitest.env.ts", "./jest.setup.ts", "./vitest.setup.ts"],
    sequence: { hooks: "list" },
    // Jest does not shorten a value interpolated into a title.
    taskTitleValueFormatTruncate: 1000,
  },
});
