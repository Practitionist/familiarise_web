/**
 * The `_contract` migration folders added since the last migrated commit. db-migrate.yml's
 * preflight runs it on a push and ends the run on any: the gate refuses an unnamed contract.
 *
 * The range is BASE..SHA, BASE being the head of the branch's last run that migrated, or had
 * nothing to migrate since one. When BASE is not a commit id or not an ancestor of SHA, it is
 * SHA's first parent (every folder, for a first commit) and the notice asks for any other one.
 *
 * Usage: tsx scripts/ci/pending-contracts.ts <last migrated commit> <github.sha> <github.ref_name>
 * Appends `contracts=<folders, comma-separated>` to $GITHUB_OUTPUT.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { gitBin } from "./git-bin";

const ROOT = path.join(__dirname, "..", "..");
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ADDED_CONTRACT =
  /^A\tprisma\/migrations\/([^/]+_contract)\/migration\.sql$/;

/** Folders ending `_contract` whose migration.sql a `git diff --name-status` adds. */
export function addedContracts(nameStatus: string): string[] {
  return nameStatus
    .split("\n")
    .map((line) => ADDED_CONTRACT.exec(line)?.[1])
    .filter((folder): folder is string => folder !== undefined);
}

function git(root: string, args: string[]): string {
  return execFileSync(gitBin(), args, {
    cwd: root,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

function isCommit(root: string, ref: string): boolean {
  try {
    git(root, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${ref}^{commit}`,
    ]);
    return true;
  } catch {
    return false;
  }
}

function isAncestor(root: string, base: string, sha: string): boolean {
  try {
    git(root, ["merge-base", "--is-ancestor", "--end-of-options", base, sha]);
    return true;
  } catch {
    return false;
  }
}

export type PendingContracts = {
  contracts: string[];
  /** False when the range fell back to the pushed commit's parent, so it may miss one. */
  fromLastMigrated: boolean;
};

/** The `_contract` folders added between the last migrated commit `base` and `sha`. */
export function pendingContracts(
  base: string,
  sha: string,
  root: string = ROOT,
): PendingContracts {
  if (!COMMIT_ID.test(sha) || !isCommit(root, sha))
    throw new Error(
      `the pushed sha ${JSON.stringify(sha)} is not a commit id in this checkout`,
    );
  const fromLastMigrated =
    COMMIT_ID.test(base) && isCommit(root, base) && isAncestor(root, base, sha);
  let from = base;
  if (!fromLastMigrated)
    from = isCommit(root, `${sha}^1`)
      ? `${sha}^1`
      : git(root, ["hash-object", "-t", "tree", "/dev/null"]);
  const contracts = addedContracts(
    git(root, [
      "diff",
      "--name-status",
      "--no-renames",
      "--diff-filter=A",
      "--end-of-options",
      from,
      sha,
      "--",
      "prisma/migrations",
    ]),
  );
  return { contracts, fromLastMigrated };
}

/** What the run says when it stops for a pending contract. */
export function contractNotice(
  contracts: string[],
  branch: string,
  fromLastMigrated: boolean,
): string {
  const notice = `A _contract folder is waiting to be applied on ${branch}: ${contracts.join(", ")}. A run that a merge starts cannot apply one, so nothing was applied and no approval was requested. Start DB Migrate by hand on ${branch} with the migration input "${contracts.join(",")}". That run also applies every other pending folder.`;
  return fromLastMigrated
    ? notice
    : `${notice} The last migrated commit was not found, so the list may be incomplete: name every other pending _contract folder too.`;
}

function main([base = "", sha = "", branch = "this branch"]: string[]): void {
  const { contracts, fromLastMigrated } = pendingContracts(base, sha);
  if (process.env.GITHUB_OUTPUT)
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `contracts=${contracts.join(",")}\n`,
    );
  if (contracts.length === 0) {
    console.log("pending-contracts: none; the migrate job waits for approval");
    return;
  }
  console.log(
    `::notice title=DB migrate::${contractNotice(contracts, branch, fromLastMigrated)}`,
  );
}

if (path.basename(process.argv[1] ?? "") === "pending-contracts.ts") {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(
      `::error title=DB migrate::${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
