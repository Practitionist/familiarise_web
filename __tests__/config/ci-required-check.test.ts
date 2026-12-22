/** @jest-environment node */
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
  DB_NEEDED: "true",
  CHANGES: "success",
  GUARDS: "success",
  TYPECHECK: "success",
  UNIT_TESTS: "success",
  DB_TESTS: "success",
  BUILD: "skipped",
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
