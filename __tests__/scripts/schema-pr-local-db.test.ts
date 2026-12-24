/**
 * @vitest-environment node
 */

/** The local-only guard of `npm run db:schema-pr-local`, the check of a schema PR's UI before it merges. */

import { describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";

import {
  currentBranch,
  localDatabasePlan,
} from "@/scripts/dev/schema-pr-local-db";

vi.mock("node:child_process", () => ({
  spawnSync: vi.fn(function () {
    return { status: 0, stdout: "feat/a\n" };
  }),
}));

const A = "a".repeat(20);
const LOCAL = "postgresql://postgres:pw@localhost:5432/postgres";

describe("localDatabasePlan", () => {
  it("names a new database beside the local server, from the branch", () => {
    expect(localDatabasePlan(LOCAL, undefined, "feat/Add-Plan_Sort")).toEqual({
      refusal: null,
      name: "fw_pr_feat_add_plan_sort",
      url: "postgresql://postgres:pw@localhost:5432/fw_pr_feat_add_plan_sort",
    });
  });

  it("takes the name it is given, on 127.0.0.1 too", () => {
    expect(
      localDatabasePlan(
        "postgresql://postgres:pw@127.0.0.1:5433/postgres",
        "check_one",
        "dev",
      ),
    ).toMatchObject({ refusal: null, name: "check_one" });
  });

  it("keeps a long branch name inside Postgres's 63 characters", () => {
    const plan = localDatabasePlan(LOCAL, undefined, `feat/${"x".repeat(90)}`);
    expect(plan.refusal).toBeNull();
    expect(plan.refusal === null && plan.name.length).toBeLessThanOrEqual(63);
  });

  it.each([
    ["no URL", undefined],
    [
      "the dev project's direct URL",
      `postgresql://postgres:p@db.${A}.supabase.co:5432/postgres`,
    ],
    [
      "a pooler URL",
      `postgresql://postgres.${A}:p@aws-0-ap-south-1.pooler.supabase.com:6543/postgres`,
    ],
    ["another host", "postgresql://postgres:p@db.example.com:5432/postgres"],
    ["a host in the query", `${LOCAL}?host=db.example.com`],
    ["an unreadable URL", "garbage"],
  ])("refuses %s", (_label, url) => {
    expect(localDatabasePlan(url, "check_one", "dev").refusal).toMatch(
      /refusing|not set/,
    );
  });

  it.each([
    "Mixed",
    "1abc",
    "has-dash",
    "a b",
    `x${"y".repeat(63)}`,
    '"; drop',
  ])("refuses the database name %j", (name) => {
    expect(localDatabasePlan(LOCAL, name, "dev").refusal).toMatch(/refusing/);
  });
});

it("runs git from a fixed location, never through PATH", () => {
  expect(currentBranch()).toBe("feat/a");
  expect(
    path.isAbsolute(vi.mocked(spawnSync, { deep: true }).mock.calls[0][0]),
  ).toBe(true);
});
