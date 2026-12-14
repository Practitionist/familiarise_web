/**
 * The `_contract` migration folders a push adds. db-migrate.yml's preflight runs it on a
 * push and ends the automatic run on any: the gate refuses a contract the input does not name.
 *
 * The pushed range is BEFORE..SHA; when BEFORE is all zeros, empty or not a commit in this
 * checkout, it is SHA's first parent, and for a first commit every folder SHA holds.
 *
 * Usage: BEFORE=<github.event.before> SHA=<github.sha> BRANCH=<github.ref_name> tsx scripts/ci/pushed-contracts.ts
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

/** The `_contract` folders added between `before` and `sha`. */
export function pushedContracts(
  before: string | undefined,
  sha: string,
  root: string = ROOT,
): string[] {
  if (!COMMIT_ID.test(sha) || !isCommit(root, sha))
    throw new Error(
      `the pushed sha ${JSON.stringify(sha)} is not a commit id in this checkout`,
    );
  let from: string;
  if (
    before &&
    COMMIT_ID.test(before) &&
    !/^0+$/.test(before) &&
    isCommit(root, before)
  )
    from = before;
  else if (isCommit(root, `${sha}^1`)) from = `${sha}^1`;
  else from = git(root, ["hash-object", "-t", "tree", "/dev/null"]);
  return addedContracts(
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
}

/** What the run says when it stops for a pushed contract. */
export function contractNotice(contracts: string[], branch: string): string {
  return `This push adds ${contracts.join(", ")}. An automatic run cannot apply a _contract folder, so nothing was applied and no approval was requested. Start DB Migrate by hand on ${branch} with the migration input "${contracts.join(",")}", adding any other pending _contract folder. That run also applies the ordinary folders this push adds.`;
}

function main(): void {
  const contracts = pushedContracts(process.env.BEFORE, process.env.SHA ?? "");
  if (process.env.GITHUB_OUTPUT)
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `contracts=${contracts.join(",")}\n`,
    );
  if (contracts.length === 0) {
    console.log("pushed-contracts: none; the migrate job waits for approval");
    return;
  }
  const notice = contractNotice(contracts, process.env.BRANCH ?? "this branch");
  console.log(`::notice title=DB migrate::${notice}`);
  if (process.env.GITHUB_STEP_SUMMARY)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${notice}\n`);
}

if (path.basename(process.argv[1] ?? "") === "pushed-contracts.ts") {
  try {
    main();
  } catch (error) {
    console.error(
      `::error title=DB migrate::${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
