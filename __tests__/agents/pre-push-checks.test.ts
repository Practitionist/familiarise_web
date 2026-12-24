/** @vitest-environment node */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Runs the real script and queue in a throwaway repository with stubbed tools.
const SCRIPTS = path.join(__dirname, "../../scripts/dev");

describe("pre-push-checks.sh", () => {
  let tmp: string;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pre-push-"));
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("runs no later step after an interrupt", async () => {
    const repo = path.join(tmp, "repo");
    const ran = path.join(tmp, "ran");
    fs.mkdirSync(path.join(repo, "scripts/dev"), { recursive: true });
    fs.mkdirSync(path.join(repo, "node_modules/.bin"), { recursive: true });
    for (const name of ["pre-push-checks.sh", "heavy.sh"]) {
      const copy = path.join(repo, "scripts/dev", name);
      fs.copyFileSync(path.join(SCRIPTS, name), copy);
      fs.chmodSync(copy, 0o755);
    }
    // The first step waits to be interrupted; every tool records that it ran.
    for (const tool of "prisma tsc eslint prettier tsx jest vitest".split(
      " ",
    )) {
      const wait = tool === "prisma" ? "sleep 30" : "";
      fs.writeFileSync(
        path.join(repo, "node_modules/.bin", tool),
        `#!/bin/bash\necho ${tool} >>${ran}\n${wait}\n`,
        { mode: 0o755 },
      );
    }
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
    git("init", "-q");
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.invalid");
    git("commit", "-q", "--allow-empty", "-m", "init");
    git("update-ref", "refs/remotes/origin/dev", "HEAD");

    // Its own process group, so the interrupt reaches it as a terminal's would.
    const child = spawn("bash", ["scripts/dev/pre-push-checks.sh", "logs"], {
      cwd: repo,
      env: { ...process.env, FW_HEAVY_DIR: path.join(tmp, "state") },
      detached: true,
      stdio: "ignore",
    });
    const done = new Promise((resolve) => child.on("close", resolve));
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(ran) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    process.kill(-child.pid!, "SIGINT");

    expect(await done).toBe(130);
    expect(fs.readFileSync(ran, "utf8").trim()).toBe("prisma");
  }, 30_000);
});
