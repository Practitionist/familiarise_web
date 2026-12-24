/** @vitest-environment node */
// db-migrate.yml starts on every push and decides for itself whether a migration
// is pending. These run its own steps in a throwaway repository.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { runStep, throwawayRepo, workflowYaml } from "../fixtures/ci-workflow";

const FILE = "db-migrate.yml";
const workflow = workflowYaml(FILE);
const migration = (name: string) => `prisma/migrations/${name}/migration.sql`;

let repo: ReturnType<typeof throwawayRepo>;
beforeEach(() => {
  repo = throwawayRepo();
});
afterEach(() => rmSync(repo.dir, { recursive: true, force: true }));

const pending = (BASE: string, SHA: string) =>
  runStep("range", repo.dir, { BASE, SHA }, FILE);

describe("whether a push has a migration to apply", () => {
  it("has none when prisma/migrations is unchanged since the base", () => {
    const base = repo.commit(migration("0_baseline"));
    const head = repo.commit("lib/a.ts", "prisma/schema.prisma");

    expect(pending(base, head)).toBe("pending=false");
  });

  it("has one that any push since the base added", () => {
    const base = repo.commit(migration("0_baseline"));
    repo.commit(migration("1_add"));
    const head = repo.commit("lib/a.ts");

    expect(pending(base, head)).toBe("pending=true");
  });

  it.each([
    ["the previous commit, no run having migrated", "HEAD^1"],
    ["empty", ""],
    ["a commit the checkout lacks", "1".repeat(40)],
  ])("goes on to the approval when the base is %s", (_name, base) => {
    repo.commit(migration("0_baseline"));
    const head = repo.commit("lib/a.ts");

    expect(pending(base, head)).toBe("pending=true");
  });

  it("goes on to the approval after a rewritten history", () => {
    const root = repo.commit(migration("0_baseline"));
    const base = repo.commit("lib/a.ts");
    repo.git("reset", "-q", "--hard", root);
    const head = repo.commit("lib/b.ts");

    expect(pending(base, head)).toBe("pending=true");
  });

  it("goes on to the approval when the comparison fails", () => {
    const base = repo.commit(migration("0_baseline"));

    expect(pending(base, "2".repeat(40))).toBe("pending=true");
  });
});

/** The step run only when the range holds no migration. */
const NOTHING =
  /- name: (.+)\n(?: {8}#.*\n)* {8}if: steps\.range\.outputs\.pending == 'false'\n/.exec(
    workflow,
  )?.[1];

type Job = {
  name: string;
  conclusion: string;
  steps: { name: string; conclusion: string }[];
};
const preflight = (nothing: "success" | "skipped"): Job => ({
  name: "Pick the environment",
  conclusion: "success",
  steps: [{ name: NOTHING ?? "", conclusion: nothing }],
});
const migrate = (conclusion: "success" | "skipped"): Job => ({
  name: "migrate",
  conclusion,
  steps: [],
});
const migrated = [preflight("skipped"), migrate("success")];
const unchanged = [preflight("success"), migrate("skipped")];
const stoppedForContract = [preflight("skipped"), migrate("skipped")];

/** The base the step picks, given the successful runs newest first. */
function base(runs: { sha: string; jobs: Job[] | "unreadable" }[]): string {
  const bin = path.join(repo.dir, ".git", "bin");
  const data = path.join(repo.dir, ".git", "runs");
  mkdirSync(bin);
  mkdirSync(data);
  // `gh run list|view ... --jq <expression>` over the files in FAKE_RUNS.
  writeFileSync(
    path.join(bin, "gh"),
    '#!/bin/sh\nif [ "$2" = list ]; then file=list; else file="$3"; fi\nfor last; do :; done\nexec jq -r "$last" "$FAKE_RUNS/$file.json"\n',
  );
  chmodSync(path.join(bin, "gh"), 0o755);
  writeFileSync(
    path.join(data, "list.json"),
    JSON.stringify(runs.map((r, i) => ({ databaseId: i, headSha: r.sha }))),
  );
  runs.forEach((run, i) =>
    writeFileSync(
      path.join(data, `${i}.json`),
      run.jobs === "unreadable"
        ? "not json"
        : JSON.stringify({ jobs: run.jobs }),
    ),
  );
  return runStep(
    "base",
    repo.dir,
    {
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_RUNS: data,
      REF_NAME: "dev",
    },
    FILE,
  ).replace("base=", "");
}

describe("the commit a push is compared with", () => {
  const [a, b] = ["a".repeat(40), "b".repeat(40)];

  it("is the newest run that migrated", () => {
    expect(
      base([
        { sha: a, jobs: migrated },
        { sha: b, jobs: migrated },
      ]),
    ).toBe(a);
  });

  it("is a newer run that found nothing to migrate, so such runs never push it out of reach", () => {
    expect(NOTHING).toBeDefined();
    expect(
      base([
        { sha: a, jobs: unchanged },
        { sha: b, jobs: migrated },
      ]),
    ).toBe(a);
  });

  it("is never a run that stopped for a pending contract", () => {
    expect(
      base([
        { sha: a, jobs: stoppedForContract },
        { sha: b, jobs: migrated },
      ]),
    ).toBe(b);
  });

  it.each([
    ["no run counts", [{ sha: a, jobs: stoppedForContract }]],
    [
      "a run's jobs cannot be read",
      [
        { sha: a, jobs: "unreadable" as const },
        { sha: b, jobs: migrated },
      ],
    ],
  ])("is unknown when %s", (_name, runs) => {
    expect(base(runs)).toBe("HEAD^1");
  });
});

describe("db-migrate.yml's trigger and gates", () => {
  it("starts on every push, with no path filter GitHub could cut short", () => {
    expect(workflow).toContain("  push:\n    branches: [dev, prod]\n");
    expect(workflow).not.toMatch(/^ +paths(-ignore)?:/m);
  });

  it("enters the environment only with a migration pending, and always by hand", () => {
    // Skipped on a hand-started run, whose empty output is not 'false'.
    expect(workflow).toMatch(
      /if: github\.event_name == 'push'\n {8}id: range\n/,
    );
    expect(workflow).toContain("pending: ${{ steps.range.outputs.pending }}");
    expect(workflow).toContain(
      "if: needs.preflight.outputs.contracts == '' && needs.preflight.outputs.pending != 'false'\n",
    );
  });

  it("never lets a newer push cancel a queued run", () => {
    expect(workflow).toContain(
      "  group: db-migrate-${{ github.ref_name }}\n  cancel-in-progress: false\n  queue: max\n",
    );
  });
});
