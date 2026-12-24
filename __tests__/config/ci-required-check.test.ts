/** @vitest-environment node */
import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

// Runs the required check's script exactly as ci.yaml holds it, so a job that
// failed, was cancelled or was skipped by mistake cannot pass it.
function gateScript(): string {
  const workflow = readFileSync(
    path.join(__dirname, "../../.github/workflows/ci.yaml"),
    "utf8",
  );
  const gate = workflow.slice(workflow.indexOf("\n  test-and-build:"));
  const marker = "        run: |\n";
  if (!gate.includes(marker)) throw new Error("ci.yaml: no gate script");
  return gate.slice(gate.indexOf(marker) + marker.length);
}

const devRun = {
  RELEASE: "false",
  CODE: "true",
  DOCS_GUARDS: "skipped",
  DB_NEEDED: "true",
  CHANGES: "success",
  GUARDS: "success",
  TYPECHECK: "success",
  UNIT_TESTS: "success",
  DB_TESTS: "success",
  BUILD: "skipped",
};

const docsOnly = {
  CODE: "false",
  DOCS_GUARDS: "success",
  GUARDS: "skipped",
  TYPECHECK: "skipped",
  UNIT_TESTS: "skipped",
  DB_NEEDED: "false",
  DB_TESTS: "skipped",
};

function exitCode(results: Partial<typeof devRun>): number | null {
  return spawnSync("bash", ["-e", "-c", gateScript()], {
    env: { ...process.env, ...devRun, ...results },
  }).status;
}

it.each([
  ["a run with the database tier", {}],
  ["a run without it", { DB_NEEDED: "false", DB_TESTS: "skipped" }],
  ["a release run", { RELEASE: "true", BUILD: "success" }],
  ["a docs-only change", docsOnly],
  ["a docs-only release change", { ...docsOnly, RELEASE: "true" }],
])("passes %s", (_name, results) => {
  expect(exitCode(results)).toBe(0);
});

const jobs = ["CHANGES", "GUARDS", "TYPECHECK", "UNIT_TESTS", "DB_TESTS"];

it.each(
  jobs.flatMap((job) =>
    ["failure", "cancelled", "skipped", ""].map((result) => [job, result]),
  ),
)("fails when %s is '%s'", (job, result) => {
  expect(exitCode({ [job]: result })).toBe(1);
});

it.each([
  ["the database decision is missing", { DB_NEEDED: "" }],
  ["the tier failed though not needed", { DB_NEEDED: "false" }],
  ["a release run skipped the build", { RELEASE: "true" }],
  ["a release build failed", { RELEASE: "true", BUILD: "failure" }],
  ["a build ran outside a release", { BUILD: "failure" }],
])("fails when %s", (_name, results) => {
  expect(exitCode(results)).toBe(1);
});

it.each([
  "CHANGES",
  "DOCS_GUARDS",
  "GUARDS",
  "TYPECHECK",
  "UNIT_TESTS",
  "DB_TESTS",
  "BUILD",
])("fails a docs-only change when %s does not match", (job) => {
  expect(exitCode({ ...docsOnly, [job]: "failure" })).toBe(1);
  expect(exitCode({ ...docsOnly, [job]: "cancelled" })).toBe(1);
});

it.each([
  ["the docs guards did not run", { ...docsOnly, DOCS_GUARDS: "skipped" }],
  ["a code job ran anyway", { ...docsOnly, GUARDS: "success" }],
  ["the code decision is missing", { ...docsOnly, CODE: "" }],
  ["a code change also ran the docs guards", { DOCS_GUARDS: "success" }],
])("fails when %s", (_name, results) => {
  expect(exitCode(results)).toBe(1);
});

// The comment guard blocks a release only from here, on the code path and the docs-only one.
it.each(["docs-guards", "guards"])(
  "%s runs the comment guard on a release into prod",
  (job) => {
    const workflow = readFileSync(
      path.join(__dirname, "../../.github/workflows/ci.yaml"),
      "utf8",
    );
    const body = workflow
      .split(`\n  ${job}:\n`)[1]
      .split(/\n {2}[a-z-]+:\n/)[0];
    expect(body).toMatch(
      /if: github\.base_ref == 'prod' \|\| github\.event_name == 'workflow_dispatch'\n\s+run: .*check-comment-archaeology\.ts origin\/prod/,
    );
  },
);
