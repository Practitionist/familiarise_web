/**
 * The number of Jest test files may only go down: a new test is a Vitest one (`*.vt.test.ts`).
 *
 * Usage: tsx scripts/ci/check-jest-ratchet.ts <base-ref>
 */
import { execFileSync } from "node:child_process";

import { gitBin } from "./git-bin";

// A git ref name, never an option: no leading `-`, no whitespace or `..`.
const REF = /^(?!-)(?!.*\.\.)[\w./@^~-]+$/;

export const jestTestFiles = (paths: string[]) =>
  paths.filter((p) => /\.test\.tsx?$/.test(p) && !/\.vt\.test\.tsx?$/.test(p));

function filesAt(ref: string): string[] {
  return execFileSync(gitBin(), ["ls-tree", "-r", "-z", "--name-only", ref], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }).split("\0");
}

function main(base: string | undefined) {
  if (!base || !REF.test(base)) {
    console.error("usage: check-jest-ratchet.ts <base-ref>");
    process.exit(2);
  }
  const before = new Set(jestTestFiles(filesAt(base)));
  const after = jestTestFiles(filesAt("HEAD"));
  console.log(
    `Jest test files: ${before.size} on ${base}, ${after.length} here`,
  );
  if (after.length <= before.size) return;
  console.error(
    "The number of Jest test files went up. Write new tests for Vitest, as `<name>.vt.test.ts` (docs/testing/jest-to-vitest.md). New Jest files:",
  );
  for (const file of after.filter((f) => !before.has(f))) {
    console.error(`  ${file}`);
  }
  process.exit(1);
}

if (process.argv[1]?.endsWith("check-jest-ratchet.ts")) main(process.argv[2]);
