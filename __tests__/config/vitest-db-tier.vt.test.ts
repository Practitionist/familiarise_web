/** @vitest-environment node */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const ROOT = path.join(__dirname, "../..");
const vitest = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(path.join(ROOT, "node_modules/.bin/vitest"), args, {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", ...env },
  });
const isDbSuite = (file: string) => file.endsWith(".db.vt.test.ts");
const listed = (...args: string[]) =>
  vitest(["list", "--filesOnly", ...args])
    .stdout.split("\n")
    .filter(isDbSuite)
    .sort();

// CI runs the database config with --passWithNoTests, so a lost suite would not fail there.
describe("vitest.db.config.mts", () => {
  it("takes every database suite, and the main config takes none", () => {
    const onDisk = fs
      .readdirSync(path.join(ROOT, "__tests__"), {
        recursive: true,
        encoding: "utf8",
      })
      .filter(isDbSuite)
      .map((file) => `__tests__/${file}`)
      .sort();
    expect(onDisk.length).toBeGreaterThan(0);
    expect(listed("-c", "vitest.db.config.mts")).toEqual(onDisk);
    expect(listed()).toEqual([]);
  }, 60_000);

  it("refuses a database that is not the local ci one before any suite", () => {
    const run = vitest(["run", "-c", "vitest.db.config.mts"], {
      CI: "true",
      DATABASE_URL: "postgresql://ci@db.example.invalid:5432/ci",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("The database tier runs only in CI");
    expect(run.stdout).toContain("no tests");
  }, 60_000);
});
