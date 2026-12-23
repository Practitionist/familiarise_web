/**
 * The number of Jest unit test files may only go down: a new test is a Vitest one (`*.vt.test.ts`).
 * The baseline is read from the merge base with the given ref; the database tier is not counted.
 *
 * Usage: [GITHUB_BASE_REF=<branch>] tsx scripts/ci/check-jest-ratchet.ts   (compares with origin/<branch>, default dev)
 */
import { execFileSync } from "node:child_process";

import { gitBin } from "./git-bin";

// A git ref name, never an option: no leading `-`, no whitespace or `..`.
const REF = /^(?!-)(?!.*\.\.)[\w./@^~-]+$/;

export const jestTestFiles = (paths: string[]) =>
  paths.filter(
    (p) => /\.test\.tsx?$/.test(p) && !/\.(vt|db)\.test\.tsx?$/.test(p),
  );

/** What to print when the count went up, or null when it did not. */
export function ratchetFailure(
  before: string[],
  after: string[],
): string | null {
  const known = new Set(jestTestFiles(before));
  const now = jestTestFiles(after);
  if (now.length <= known.size) return null;
  const added = now.filter((file) => !known.has(file));
  const quoted = added.map((file) => `'${file}'`).join(" ");
  return [
    `The number of Jest test files went up, from ${known.size} to ${now.length}. New unit tests are Vitest (docs/testing/jest-to-vitest.md).`,
    "New Jest files:",
    ...added.map((file) => `  ${file}`),
    "Convert them with:",
    `  node_modules/.bin/tsx scripts/dev/vitest/convert.ts ${quoted}`,
  ].join("\n");
}

const git = (...args: string[]) =>
  execFileSync(gitBin(), args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

const filesAt = (ref: string) =>
  git("ls-tree", "-r", "-z", "--name-only", ref).split("\0");

function main(branch: string) {
  const base = `origin/${branch}`;
  if (!REF.test(branch)) {
    console.error(`GITHUB_BASE_REF is not a branch name: ${branch}`);
    process.exit(2);
  }
  const mergeBase = git("merge-base", base, "HEAD").trim();
  const failure = ratchetFailure(filesAt(mergeBase), filesAt("HEAD"));
  if (failure) {
    console.error(failure);
    process.exit(1);
  }
  console.log(`No rise in Jest test files since the merge base with ${base}.`);
}

if (process.argv[1]?.endsWith("check-jest-ratchet.ts")) {
  main(process.env.GITHUB_BASE_REF || "dev");
}
