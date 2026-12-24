/** @vitest-environment node */
// A newer dev push cancels the run before it, so what a dev run compares with
// must be the last dev commit whose run succeeded. These run ci.yaml's own steps.
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { ciYaml, runStep, throwawayRepo } from "../fixtures/ci-workflow";

type Run = { head_sha: string; conclusion: string | null };

const SCRIPT = "scripts/ci/last-green-base.sh";
let repo: ReturnType<typeof throwawayRepo>;

beforeEach(() => {
  repo = throwawayRepo();
  const bin = path.join(repo.dir, ".git", "bin");
  mkdirSync(bin);
  // `gh api <url> --jq <expression>` over the runs in FAKE_RUNS.
  writeFileSync(
    path.join(bin, "gh"),
    '#!/bin/sh\necho "$2" >>"$FAKE_RUNS.calls"\nexec jq -r "$4" "$FAKE_RUNS"\n',
  );
  chmodSync(path.join(bin, "gh"), 0o755);
  mkdirSync(path.join(repo.dir, ".git", "info"), { recursive: true });
  writeFileSync(path.join(repo.dir, ".git", "info", "exclude"), "scripts/ci\n");
  const source = path.join(__dirname, "../..", SCRIPT);
  if (existsSync(source)) {
    mkdirSync(path.join(repo.dir, "scripts", "ci"), { recursive: true });
    copyFileSync(source, path.join(repo.dir, SCRIPT));
  }
});

afterEach(() => rmSync(repo.dir, { recursive: true, force: true }));

const runsFile = () => path.join(repo.dir, ".git", "runs.json");

/** What the `since` step hands the later steps, given the runs newest first. */
function since(
  runs: Run[] | "unreadable",
  { event = "push", ref = "refs/heads/dev", before = "pushed-before" } = {},
): string {
  writeFileSync(
    runsFile(),
    runs === "unreadable"
      ? "not json"
      : JSON.stringify({ workflow_runs: runs }),
  );
  return runStep("since", repo.dir, {
    PATH: `${path.join(repo.dir, ".git", "bin")}:${process.env.PATH}`,
    FAKE_RUNS: runsFile(),
    GITHUB_REPOSITORY: "owner/name",
    EVENT: event,
    REF: ref,
    BEFORE: before,
  }).replace("before=", "");
}

const green = (head_sha: string): Run => ({ head_sha, conclusion: "success" });

it("takes the last dev push when its run succeeded", () => {
  const first = repo.commit("lib/a.ts");
  const second = repo.commit("lib/b.ts");
  repo.commit("lib/c.ts");

  expect(since([green(second), green(first)])).toBe(second);
  expect(readFileSync(`${runsFile()}.calls`, "utf8")).toContain(
    "actions/workflows/ci.yaml/runs?branch=dev&event=push&status=success",
  );
});

it.each(["failure", "cancelled", null])(
  "goes back past a run that ended %s",
  (conclusion) => {
    const tested = repo.commit("lib/a.ts");
    const untested = repo.commit("lib/b.ts");
    repo.commit("lib/c.ts");

    expect(since([{ head_sha: untested, conclusion }, green(tested)])).toBe(
      tested,
    );
  },
);

it("passes over a green commit that is not behind this one", () => {
  const tested = repo.commit("lib/a.ts");
  repo.git("checkout", "-q", "-b", "rewritten");
  const dropped = repo.commit("lib/dropped.ts");
  repo.git("checkout", "-q", "-");
  repo.commit("lib/b.ts");

  expect(since([green("0".repeat(40)), green(dropped), green(tested)])).toBe(
    tested,
  );
});

it("compares a re-run of a green head with the green commit before it", () => {
  const tested = repo.commit("lib/a.ts");
  const head = repo.commit("lib/b.ts");

  expect(since([green(head), green(tested)])).toBe(tested);
});

it.each([
  ["no run has succeeded", []],
  ["the runs cannot be read", "unreadable" as const],
])("gives nothing when %s, so everything runs", (_name, runs) => {
  repo.commit("lib/a.ts");

  expect(since(runs)).toBe("");
  expect(
    runStep("pick", repo.dir, { EVENT: "push", BEFORE: "", RELEASE: "false" }),
  ).toBe("code=true db=true");
});

it("still tests the code of a cancelled run after a docs-only push", () => {
  const tested = repo.commit("lib/a.ts");
  const untested = repo.commit("lib/b.ts");
  repo.commit("docs/a.md");
  const picked = (before: string) =>
    runStep("pick", repo.dir, {
      EVENT: "push",
      BEFORE: before,
      RELEASE: "false",
    });

  expect(picked(untested)).toBe("code=false db=false");
  expect(
    picked(
      since([{ head_sha: untested, conclusion: "cancelled" }, green(tested)], {
        before: untested,
      }),
    ),
  ).toBe("code=true db=true");
});

it.each([
  ["a staging push", { ref: "refs/heads/staging" }],
  ["a prod push", { ref: "refs/heads/prod" }],
  ["a pull request", { event: "pull_request", ref: "refs/pull/1/merge" }],
  ["a manual run on dev", { event: "workflow_dispatch" }],
])("leaves the base of %s as GitHub sent it", (_name, run) => {
  repo.commit("lib/a.ts");

  expect(since([], run)).toBe("pushed-before");
  expect(existsSync(`${runsFile()}.calls`)).toBe(false);
});

// Jest runs suites side by side, so a step run from a test must not use a shared path.
it("keeps a step's scratch file inside the repository it runs in", () => {
  repo.commit("lib/a.ts");
  runStep("pick", repo.dir, { EVENT: "push", BEFORE: "", RELEASE: "false" });
  const before = repo.git("rev-parse", "HEAD");
  repo.commit("lib/b.ts");
  runStep("pick", repo.dir, {
    EVENT: "push",
    BEFORE: before,
    RELEASE: "false",
  });

  expect(existsSync(path.join(repo.dir, ".git", "all.z"))).toBe(true);
});

it("hands every comparing step that base, not the previous tip", () => {
  const befores = ciYaml().match(/^ +BEFORE: .+$/gm) ?? [];

  expect(befores.map((line) => line.trim())).toEqual([
    "BEFORE: ${{ github.event.before }}",
    "BEFORE: ${{ steps.since.outputs.before }}",
    "BEFORE: ${{ needs.changes.outputs.before }}",
    "BEFORE: ${{ needs.changes.outputs.before }}",
  ]);
});

/** A `concurrency` expression as GitHub evaluates it for one run. */
function concurrency(
  key: "group" | "cancel-in-progress",
  github: Record<string, unknown>,
): unknown {
  const block = ciYaml().slice(ciYaml().indexOf("\nconcurrency:\n"));
  const expression = new RegExp(`\\n  ${key}: .*\\$\\{\\{ ([^}]+) \\}\\}`).exec(
    block,
  )?.[1];
  if (!expression) throw new Error(`ci.yaml: no concurrency ${key}`);
  return vm.runInNewContext(expression, { github });
}

const devPush = {
  workflow: "CI",
  event_name: "push",
  ref: "refs/heads/dev",
  run_id: "1",
  run_attempt: "1",
  // GitHub reads a missing property as null; JavaScript needs the object.
  event: { pull_request: {} },
};
const pr = {
  event_name: "pull_request",
  ref: "refs/pull/7/merge",
  event: { pull_request: { number: 7 } },
};

it.each([
  ["a dev push", {}, "refs/heads/dev", true],
  ["a re-run of a dev push", { run_attempt: "2" }, "1", true],
  ["a manual run on dev", { event_name: "workflow_dispatch" }, "1", true],
  ["a pull request", pr, 7, true],
  [
    "a staging push",
    { ref: "refs/heads/staging" },
    "refs/heads/staging",
    false,
  ],
  ["a prod push", { ref: "refs/heads/prod" }, "refs/heads/prod", false],
])("groups %s", (_name, run, group, cancels) => {
  const github = { ...devPush, ...run };

  expect(concurrency("group", github)).toBe(group);
  expect(concurrency("cancel-in-progress", github)).toBe(cancels);
});
