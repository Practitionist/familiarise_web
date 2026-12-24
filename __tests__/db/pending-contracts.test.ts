/**
 * @vitest-environment node
 */

/** The `_contract` folders added since the last migrated commit; db-migrate.yml ends a push run on any. */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { gitBin } from "@/scripts/ci/git-bin";
import {
  addedContracts,
  contractNotice,
  pendingContracts,
} from "@/scripts/ci/pending-contracts";

const wrap = (sql: string) =>
  ["BEGIN;", "SET LOCAL lock_timeout = '3s';", sql, "COMMIT;"].join("\n");

describe("the folders a diff adds", () => {
  it("counts only the migration.sql of an added folder ending _contract", () => {
    const diff = [
      "A\tprisma/migrations/20270102000000_drop_x_contract/migration.sql",
      "A\tprisma/migrations/20270102000100_add_y/migration.sql",
      "A\tprisma/migrations/20270102000200_drop_z_contract/notes.md",
      "M\tprisma/migrations/20270101000000_drop_w_contract/migration.sql",
      "A\tprisma/migrations/migration_lock.toml",
      "",
    ].join("\n");
    expect(addedContracts(diff)).toEqual(["20270102000000_drop_x_contract"]);
  });
});

describe("the notice for a pending contract", () => {
  const contracts = [
    "20270102000000_drop_x_contract",
    "20270103000000_drop_y_contract",
  ];

  it("names the folders and the input, true whichever push added them", () => {
    expect(contractNotice(contracts, "dev", true)).toBe(
      'A _contract folder is waiting to be applied on dev: 20270102000000_drop_x_contract, 20270103000000_drop_y_contract. A run that a merge starts cannot apply one, so nothing was applied and no approval was requested. Start DB Migrate by hand on dev with the migration input "20270102000000_drop_x_contract,20270103000000_drop_y_contract". That run also applies every other pending folder.',
    );
  });

  it("asks for any other pending contract when the last migrated commit was not found", () => {
    expect(contractNotice(contracts, "dev", false)).toMatch(
      / The last migrated commit was not found, so the list may be incomplete: name every other pending _contract folder too\.$/,
    );
  });
});

describe("db-migrate.yml reads contracts from the last migrated commit", () => {
  const workflow = fs.readFileSync(
    path.join(__dirname, "..", "..", ".github", "workflows", "db-migrate.yml"),
    "utf8",
  );
  const step = /- name: Stop for a pending _contract folder\n[\s\S]*?\n\n/.exec(
    workflow,
  )?.[0];

  it("passes the base step's commit, the pushed sha and the branch", () => {
    expect(step).toContain("BASE: ${{ steps.base.outputs.base }}");
    expect(step).toContain(
      'run: node_modules/.bin/tsx scripts/ci/pending-contracts.ts "$BASE" "$SHA" "$BRANCH"',
    );
    expect(step).not.toContain("github.event.before");
    expect(workflow.indexOf("id: base")).toBeLessThan(
      workflow.indexOf("id: contracts"),
    );
  });

  it("skips the migrate job, and so its approval, when any is found", () => {
    expect(workflow).toContain(
      "contracts: ${{ steps.contracts.outputs.contracts }}",
    );
    expect(workflow).toMatch(
      /\n {2}migrate:\n {4}needs: preflight\n(?: {4}#.*\n)* {4}if: needs\.preflight\.outputs\.contracts == '' &&/,
    );
  });
});

describe("the contract folders added since the last migrated commit", () => {
  let root: string;
  const git = (...args: string[]) =>
    execFileSync(
      gitBin(),
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: root, encoding: "utf8" },
    ).trim();
  const write = (folder: string) => {
    const file = path.join(
      root,
      "prisma",
      "migrations",
      folder,
      "migration.sql",
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, wrap(`SELECT '${folder}';`));
  };
  const commit = (...folders: string[]) => {
    for (const folder of folders) write(folder);
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "c");
    return git("rev-parse", "HEAD");
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fw-push-"));
    git("init", "-q");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("finds a contract an earlier push added, whose run was cancelled in the queue", () => {
    const migrated = commit("0_baseline", "20270101000000_add_a");
    commit("20270102000000_drop_x_contract");
    const head = commit("20270103000000_add_b");
    expect(pendingContracts(migrated, head, root)).toEqual({
      contracts: ["20270102000000_drop_x_contract"],
      fromLastMigrated: true,
    });
  });

  it("does not find a contract a named run already applied", () => {
    commit("0_baseline");
    const named = commit("20270102000000_drop_x_contract");
    const head = commit("20270103000000_add_b");
    expect(pendingContracts(named, head, root)).toEqual({
      contracts: [],
      fromLastMigrated: true,
    });
  });

  it("finds a still-pending contract on an ordinary push after it", () => {
    const migrated = commit("0_baseline");
    commit("20270102000000_drop_x_contract");
    commit("20270103000000_add_b");
    const head = commit("20270104000000_add_c");
    const found = pendingContracts(migrated, head, root);
    expect(found.contracts).toEqual(["20270102000000_drop_x_contract"]);
    expect(
      contractNotice(found.contracts, "dev", found.fromLastMigrated),
    ).toMatch(
      /^A _contract folder is waiting to be applied on dev: 20270102000000_drop_x_contract\./,
    );
  });

  it("reads from the pushed commit's parent when no run has migrated yet (base HEAD^1)", () => {
    commit("0_baseline", "20270101000000_drop_old_contract");
    const head = commit("20270102000000_drop_x_contract");
    expect(pendingContracts("HEAD^1", head, root)).toEqual({
      contracts: ["20270102000000_drop_x_contract"],
      fromLastMigrated: false,
    });
  });

  it("falls back to the pushed commit's parent when the base is not an ancestor or not a commit", () => {
    commit("0_baseline");
    git("checkout", "-q", "-b", "other");
    const stray = commit("20270101000000_drop_stray_contract");
    git("checkout", "-q", "-");
    commit("20270102000000_add_a");
    const head = commit("20270103000000_add_b");
    for (const notAncestor of [stray, "1".repeat(40), "", "--output=x"])
      expect(pendingContracts(notAncestor, head, root)).toEqual({
        contracts: [],
        fromLastMigrated: false,
      });
  });

  it("reads every folder of a first commit", () => {
    const head = commit("0_baseline", "20270101000000_drop_old_contract");
    expect(pendingContracts("HEAD^1", head, root)).toEqual({
      contracts: ["20270101000000_drop_old_contract"],
      fromLastMigrated: false,
    });
  });

  it("refuses a pushed sha that is not a full commit id", () => {
    commit("0_baseline");
    expect(() => pendingContracts("HEAD^1", "HEAD", root)).toThrow(
      /not a commit id/,
    );
  });
});
