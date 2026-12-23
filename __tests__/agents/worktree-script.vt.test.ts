/** @vitest-environment node */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Runs the real script on a throwaway repository with a bare remote.
const SCRIPT = path.join(__dirname, "../../scripts/dev/worktree.sh");

let tmp: string;
let main: string;

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
}

function run(...args: string[]) {
  return spawnSync("bash", [SCRIPT, ...args], { cwd: main, encoding: "utf8" });
}

function write(file: string, body: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

const inode = (root: string, file: string) =>
  fs.statSync(path.join(root, file)).ino;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "worktree-script-"));
  main = path.join(tmp, "repo");
  const remote = path.join(tmp, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["init", "-q", "-b", "dev", main]);
  git(main, "config", "user.name", "t");
  git(main, "config", "user.email", "t@example.invalid");
  write(path.join(main, ".gitignore"), "node_modules\n");
  write(path.join(main, "package-lock.json"), "{}\n");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "init");
  git(main, "remote", "add", "origin", remote);
  git(main, "push", "-q", "origin", "dev");
  write(path.join(main, "node_modules/pkg/index.js"), "1");
  write(path.join(main, "node_modules/.prisma/client/index.js"), "2");
  write(path.join(main, "node_modules/.cache/tool"), "3");
});

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("worktree.sh", () => {
  it("links the packages and copies the generated client", () => {
    const r = run("add", "claude/one");
    expect(r.status).toBe(0);
    const dir = path.join(tmp, "fw-claude-one");
    const linked = "node_modules/pkg/index.js";
    const client = "node_modules/.prisma/client/index.js";
    // macOS clones instead of linking, which gives the file its own inode.
    expect(inode(dir, linked) === inode(main, linked)).toBe(
      process.platform === "linux",
    );
    expect(inode(dir, client)).not.toBe(inode(main, client));
    expect(fs.existsSync(path.join(dir, "node_modules/.cache"))).toBe(false);
  });

  it("removes a worktree only when nothing in it would be lost", () => {
    const dir = path.join(tmp, "fw-claude-two");
    expect(run("add", "claude/two").status).toBe(0);
    git(main, "config", "status.showUntrackedFiles", "no");
    write(path.join(dir, "draft.txt"), "x");
    expect(run("remove", "fw-claude-two").stderr).toContain("uncommitted");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "work");
    expect(run("remove", "fw-claude-two").stderr).toContain("on no remote");
    git(dir, "push", "-q", "origin", "claude/two");
    expect(run("remove", "../fw-claude-two").status).toBe(0);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(path.join(main, "node_modules/pkg/index.js"))).toBe(
      true,
    );
    expect(run("remove", "repo").stderr).toContain("main checkout");
  });

  it("refuses a folder name that two worktrees share", () => {
    for (const parent of ["a", "b"]) {
      const dir = path.join(tmp, parent, "same");
      git(main, "worktree", "add", "-q", "--detach", dir);
    }
    expect(run("remove", "same").stderr).toContain("give the path");
    expect(run("remove", path.join(tmp, "a", "same")).status).toBe(0);
  });

  it("asks for npm ci when the main checkout has no node_modules", () => {
    fs.rmSync(path.join(main, "node_modules"), { recursive: true });
    const r = run("add", "claude/three");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("run 'npm ci'");
  });
});
