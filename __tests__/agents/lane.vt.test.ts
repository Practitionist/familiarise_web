/** @vitest-environment node */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { gitBin } from "../../scripts/ci/git-bin";
import {
  boardTable,
  claimable,
  type Lane,
  laneStates,
  parseBranch,
  ProgrammeSchema,
} from "../../scripts/dev/lane";

const lane = (id: string, over: Partial<Lane> = {}): Lane => ({
  id,
  title: id,
  priority: "P1",
  worker: "sonnet-medium",
  needs: [],
  docker: false,
  files: [],
  decisions: [],
  ...over,
});
const attempt = (
  id: string,
  n: number,
  ageHours: number | null,
  pr: "open" | "merged" | "closed" | null = null,
) => ({
  lane: id,
  attempt: n,
  branch: `claude/vitest-${id}-try${n}`,
  ageHours,
  pr: pr && { number: n, state: pr },
});
const ids = (states: ReturnType<typeof laneStates>, docker = true) =>
  claimable(states, docker).map((s) => s.lane.id);

describe("lane states", () => {
  it("reads a lane from its branch and ignores every other branch", () => {
    expect(parseBranch("claude/docs-booking-changes-try12")).toEqual({
      programme: "docs",
      lane: "booking-changes",
      attempt: 12,
    });
    expect(parseBranch("claude/vitest-batch-2")).toBeNull();
    expect(parseBranch("dev")).toBeNull();
  });

  it("takes the state from the newest attempt, and a merge from any attempt", () => {
    const lanes = ["a", "b", "c", "d", "e", "f"].map((id) => lane(id));
    const states = laneStates(lanes, [
      attempt("b", 1, 1),
      attempt("c", 1, 6),
      attempt("d", 1, 90, "open"),
      attempt("e", 1, null, "merged"),
      attempt("e", 2, 1),
      attempt("f", 1, 1, "closed"),
      attempt("f", 2, 2),
    ]);
    expect(states.map((s) => s.state)).toEqual([
      "free",
      "claimed",
      "stale",
      "in review",
      "merged",
      "claimed",
    ]);
  });

  it("offers P0 first and leaves out what is held, waiting or needs Docker", () => {
    const lanes = [
      lane("later", { priority: "P2" }),
      lane("held", { priority: "P0" }),
      lane("first", { priority: "P0" }),
      lane("stopped"),
      lane("waits", { priority: "P0", needs: ["held"] }),
      lane("database", { priority: "P0", docker: true }),
      lane("finish", { priority: "P0", needs: ["*"] }),
    ];
    const states = laneStates(lanes, [
      attempt("held", 1, 0),
      attempt("stopped", 1, 7),
    ]);
    expect(ids(states)).toEqual(["first", "database", "stopped", "later"]);
    expect(ids(states, false)).toEqual(["first", "stopped", "later"]);

    const done = laneStates(
      lanes,
      lanes
        .filter((l) => l.id !== "finish")
        .map((l) => attempt(l.id, 1, null, "merged")),
    );
    expect(ids(done)).toEqual(["finish"]);
  });

  it("writes one board row for each lane", () => {
    const board = boardTable(
      laneStates([lane("a"), lane("b")], [attempt("a", 1, null, "merged")]),
    );
    expect(board).toContain("1 of 2 lanes merged");
    expect(board).toContain("| P1 | `a` | a | merged | #1 |");
    expect(board).toContain("| P1 | `b` | b | free |  |");
  });
});

describe("claiming", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lane-claim-"));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(gitBin(), args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
    }).trim();

  it("gives a branch to one machine only, even from the same commit", async () => {
    const hub = path.join(root, "hub.git");
    git(root, "init", "-q", "--bare", hub);
    const machines = ["a", "b"].map((name) => path.join(root, name));
    git(root, "init", "-q", "-b", "dev", machines[0]);
    git(machines[0], "commit", "-q", "--allow-empty", "-m", "base");
    git(machines[0], "push", "-q", hub, "dev");
    git(machines[0], "remote", "add", "origin", hub);
    git(root, "clone", "-q", "-b", "dev", hub, machines[1]);

    const { claim } = await import("../../scripts/dev/lane");
    const cwd = process.cwd();
    const branch = "claude/vitest-x-try1";
    Object.assign(process.env, {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    });
    try {
      const won = machines.map((machine) => {
        process.chdir(machine);
        return claim(branch, "dev");
      });
      expect(won).toEqual([true, false]);
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("lane lists", () => {
  const lists = ["vitest-migration", "playwright", "docs-revamp"]
    .map((skill) => `.claude/skills/${skill}/lanes.json`)
    .filter((file) => fs.existsSync(file));

  it.each(lists)("%s names each lane and path once", (file) => {
    const { lanes } = ProgrammeSchema.parse(
      JSON.parse(fs.readFileSync(file, "utf8")),
    );
    const names = lanes.map((l) => l.id);
    expect(new Set(names).size).toBe(names.length);
    for (const need of lanes.flatMap((l) => l.needs))
      expect(["*", ...names]).toContain(need);
    const paths = lanes.flatMap((l) => [...l.files, ...l.decisions]);
    expect(new Set(paths).size).toBe(paths.length);
  });
});
