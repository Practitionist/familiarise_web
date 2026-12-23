/** @vitest-environment node */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";
import { z } from "zod";

function runProbes(extra: Record<string, string>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-leaks-"));
  const report = path.join(directory, "report.json");
  spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "-c",
      "vitest.leaks.config.mts",
      "--reporter=json",
      `--outputFile.json=${report}`,
    ],
    {
      env: {
        ...process.env,
        TZ: "UTC",
        VITEST_LEAK_DIR: directory,
        ...extra,
      },
      timeout: 60_000,
    },
  );
  const parsed: unknown = JSON.parse(fs.readFileSync(report, "utf8"));
  fs.rmSync(directory, { recursive: true, force: true });
  return reportSchema.parse(parsed).testResults.flatMap((suite) =>
    suite.assertionResults.map((test) => ({
      name: test.fullName,
      status: test.status,
    })),
  );
}

const reportSchema = z.object({
  testResults: z.array(
    z.object({
      assertionResults: z.array(
        z.object({ fullName: z.string(), status: z.string() }),
      ),
    }),
  ),
});

describe("what one Vitest file leaves for the next", () => {
  it("is nothing", { timeout: 90_000 }, () => {
    const results = runProbes({});
    expect(results.length).toBeGreaterThan(30);
    expect(results.filter((test) => test.status !== "passed")).toEqual([]);
  });

  it("would be seen without the reset file", { timeout: 90_000 }, () => {
    const failed = runProbes({ VITEST_LEAK_NO_RESET: "1" })
      .filter((test) => test.status === "failed")
      .map((test) => test.name);
    expect(failed).toContain(
      "second file in the worker finds process.env as it was",
    );
  });
});
