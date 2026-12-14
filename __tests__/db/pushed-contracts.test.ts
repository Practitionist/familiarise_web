/**
 * @jest-environment node
 */

/** Which `_contract` folders a push adds; db-migrate.yml ends an automatic run on any. */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { gitBin } from "@/scripts/ci/git-bin";
import {
  addedContracts,
  contractNotice,
  pushedContracts,
} from "@/scripts/ci/pushed-contracts";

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

describe("the notice for a push that adds a contract", () => {
  it("names the folders and the input to start the run by hand with", () => {
    expect(
      contractNotice(
        ["20270102000000_drop_x_contract", "20270103000000_drop_y_contract"],
        "dev",
      ),
    ).toBe(
      'This push adds 20270102000000_drop_x_contract, 20270103000000_drop_y_contract. An automatic run cannot apply a _contract folder, so nothing was applied and no approval was requested. Start DB Migrate by hand on dev with the migration input "20270102000000_drop_x_contract,20270103000000_drop_y_contract", adding any other pending _contract folder. That run also applies the ordinary folders this push adds.',
    );
  });
});

describe("the contract folders a push adds", () => {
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
  const ZEROS = "0".repeat(40);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fw-push-"));
    git("init", "-q");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("finds a contract anywhere in the pushed range, and only there", () => {
    const old = commit("0_baseline", "20270101000000_drop_old_contract");
    commit("20270102000000_add_x");
    commit("20270103000000_drop_x_contract", "20270103000100_add_y");
    const head = commit("20270104000000_add_z");
    expect(pushedContracts(old, head, root)).toEqual([
      "20270103000000_drop_x_contract",
    ]);
    expect(pushedContracts(git("rev-parse", "HEAD^1"), head, root)).toEqual([]);
  });

  it("compares with the pushed commit's parent when before is zeros, empty or unknown", () => {
    commit("0_baseline", "20270101000000_drop_old_contract");
    const head = commit("20270102000000_drop_x_contract");
    for (const before of [ZEROS, "", undefined, "1".repeat(40)])
      expect(pushedContracts(before, head, root)).toEqual([
        "20270102000000_drop_x_contract",
      ]);
  });

  it("reads every folder of a first commit", () => {
    const head = commit("0_baseline", "20270101000000_drop_old_contract");
    expect(pushedContracts(ZEROS, head, root)).toEqual([
      "20270101000000_drop_old_contract",
    ]);
  });

  it("refuses a pushed sha that is not a full commit id", () => {
    commit("0_baseline");
    expect(() => pushedContracts(ZEROS, "HEAD", root)).toThrow(
      /not a commit id/,
    );
  });
});
