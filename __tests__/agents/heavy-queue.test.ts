/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Runs the real script against a fake machine: stubbed macOS tools report 16 GB,
// 8 GB of it free, and 8 cores.
const SCRIPT = path.join(__dirname, "../../scripts/dev/heavy.sh");

let tmp: string;
let state: string;
let trace: string;
const started: ChildProcess[] = [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "heavy-queue-"));
  state = path.join(tmp, "state");
  trace = path.join(tmp, "trace");
  const stubs = {
    uname: "echo Darwin",
    sysctl: '[[ $2 == hw.ncpu ]] && echo 8 || echo "$((16384 * 1048576))"',
    vm_stat:
      'echo "(page size of 4096 bytes)"; echo "Pages free: $((8192 * 256))."',
  };
  for (const [name, body] of Object.entries(stubs)) {
    fs.writeFileSync(path.join(tmp, name), `#!/bin/bash\n${body}\n`, {
      mode: 0o755,
    });
  }
});

afterEach(() => {
  for (const child of started.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      process.kill(-child.pid!, "SIGKILL");
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const env = () => ({
  ...process.env,
  PATH: `${tmp}:${process.env.PATH}`,
  FW_HEAVY_DIR: state,
});

/** Starts a queued job in its own process group; `output` is its stderr so far. */
function job(mem: number, label: string, command: string) {
  const child = spawn(
    "bash",
    [SCRIPT, "--mem", `${mem}`, "--label", label, "--", "bash", "-c", command],
    { env: env(), detached: true, stdio: ["ignore", "ignore", "pipe"] },
  );
  started.push(child);
  let output = "";
  child.stderr!.on("data", (chunk) => (output += chunk));
  const done = new Promise<number | null>((resolve) =>
    child.on("close", (code) => resolve(code)),
  );
  return { child, done, output: () => output };
}

const traced = (name: string) =>
  `echo start-${name} >>${trace}; sleep 1; echo end-${name} >>${trace}`;
const lines = () => fs.readFileSync(trace, "utf8").trim().split("\n");
const entries = (dir: "queue" | "run") =>
  fs.existsSync(path.join(state, dir))
    ? fs.readdirSync(path.join(state, dir))
    : [];

/** The holder has written its command's pid, so it no longer touches the lock or its reservation. */
const commandRecorded = () => {
  const [ticket] = entries("run");
  if (!ticket) return false;
  const [, command] = fs
    .readFileSync(path.join(state, "run", ticket), "utf8")
    .split(" ");
  return /^\d+$/.test(command ?? "");
};

async function until(condition: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition never held");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("heavy.sh", () => {
  vi.setConfig({ testTimeout: 30_000 });

  it("runs two small jobs at the same time", async () => {
    // Each exits 0 only if it sees the other one running.
    const meet = (mine: string, other: string) =>
      `touch ${tmp}/${mine}; for i in $(seq 100); do [ -e ${tmp}/${other} ] && exit 0; sleep 0.1; done; exit 1`;
    const a = job(1000, "a", meet("a", "b"));
    const b = job(1000, "b", meet("b", "a"));
    expect(await Promise.all([a.done, b.done])).toEqual([0, 0]);
  });

  it("starts jobs in order, so a small one never passes a large one", async () => {
    // The first job holds its place until both others are queued behind it.
    const go = path.join(tmp, "go");
    const first = job(
      4000,
      "first",
      `echo start-first >>${trace}; while [ ! -e ${go} ]; do sleep 0.1; done; echo end-first >>${trace}`,
    );
    await until(() => entries("run").length === 1);
    const large = job(4000, "large", traced("large"));
    await until(() => entries("queue").length === 1);
    const small = job(100, "small", traced("small"));
    await until(() => entries("queue").length === 2);
    await until(() => small.output().includes("waiting"));
    fs.writeFileSync(go, "");

    await Promise.all([first.done, large.done, small.done]);

    // Two large jobs never overlap, and the small one waits behind the second.
    expect(lines().slice(0, 3)).toEqual([
      "start-first",
      "end-first",
      "start-large",
    ]);
    expect(large.output()).toContain("4000 MB does not fit beside first");
    expect(small.output()).toContain("behind large in the queue");
  });

  it("frees the place of a holder and of a waiter that were killed", async () => {
    const holder = job(6000, "holder", "sleep 30");
    await until(commandRecorded);
    const waiter = job(6000, "waiter", "sleep 30");
    // Killed while it sleeps: a kill inside the lock leaves the lock for a minute.
    await until(() => waiter.output().includes("waiting"));
    process.kill(-waiter.child.pid!, "SIGKILL");
    process.kill(-holder.child.pid!, "SIGKILL");

    expect(await job(6000, "next", "exit 0").done).toBe(0);
    expect([...entries("queue"), ...entries("run")]).toEqual([]);
  });

  it("keeps the reservation of a command whose wrapper was killed", async () => {
    const holder = job(6000, "holder", traced("holder"));
    await until(() => fs.existsSync(trace) && commandRecorded());
    holder.child.kill("SIGKILL");

    expect(await job(6000, "next", traced("next")).done).toBe(0);
    expect(lines()).toEqual([
      "start-holder",
      "end-holder",
      "start-next",
      "end-next",
    ]);
  });

  it("refuses a state directory that is a link", async () => {
    fs.mkdirSync(path.join(tmp, "elsewhere"));
    fs.symlinkSync(path.join(tmp, "elsewhere"), state);

    expect(await job(100, "refused", "exit 0").done).toBe(2);
    expect(fs.readdirSync(path.join(tmp, "elsewhere"))).toEqual([]);
  });

  it("takes over the state lock of a killed process", async () => {
    const gone = spawnSync("true").pid;
    fs.mkdirSync(path.join(state, "mutex"), { recursive: true });
    fs.writeFileSync(path.join(state, "mutex", `${gone}`), "");

    expect(await job(100, "after", "exit 0").done).toBe(0);
  });

  it("stops the command and releases the reservation on a signal", async () => {
    const pidFile = path.join(tmp, "pid");
    const held = job(1000, "held", `sleep 30 & echo $! >${pidFile}; wait`);
    await until(() => fs.existsSync(pidFile) && fs.statSync(pidFile).size > 0);
    held.child.kill("SIGTERM");

    expect(await held.done).toBe(143);
    expect(entries("run")).toEqual([]);
    const grandchild = fs.readFileSync(pidFile, "utf8").trim();
    await until(
      () => spawnSync("bash", ["-c", `kill -0 ${grandchild}`]).status !== 0,
    );
  });

  it("passes the exit code through and runs an oversized job alone", async () => {
    expect(await job(1000, "fails", "exit 7").done).toBe(7);
    expect(await job(999_999, "huge", "exit 0").done).toBe(0);
    expect(entries("run")).toEqual([]);
  });

  it("reads the machine it runs on", () => {
    const fake = spawnSync("bash", [SCRIPT, "--machine"], { env: env() });
    expect(fake.stdout.toString().trim()).toBe(
      "total_mb=16384 available_mb=8192 cores=8",
    );
    const real = spawnSync("bash", [SCRIPT, "--machine"]);
    expect(real.stdout.toString()).toMatch(
      /^total_mb=[1-9]\d* available_mb=\d+ cores=[1-9]\d*$/m,
    );
  });
});
