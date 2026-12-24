/** @vitest-environment node */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Runs the real script with Docker, Prisma, Jest and Vitest replaced by stubs.
const SCRIPT = path.join(__dirname, "../../scripts/dev/db-tier-local.sh");
const HEAVY = path.join(__dirname, "../../scripts/dev/heavy.sh");
const DOTENV = path.join(__dirname, "../../node_modules/dotenv");
const MARKER = "fw-dbtier-jest-start";
const SET_CLIENT = "CLIENT=node_modules/.prisma/client";
const SCHEMA = "model A {\n  id Int\n}\n";

let tmp: string;
let repo: string;
let bin: string;

function stub(file: string, body: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
}

// A generated client for one schema, in the shape Prisma writes it.
function clientFixture(name: string, schema: string) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  const config = JSON.stringify(
    { inlineSchema: schema, sourceMap: "" },
    null,
    2,
  );
  fs.writeFileSync(path.join(dir, "index.js"), `const config = ${config}\n`);
  fs.writeFileSync(path.join(dir, "schema.prisma"), schema);
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "db-tier-local-"));
  repo = path.join(tmp, "repo");
  bin = path.join(tmp, "bin");
  fs.mkdirSync(path.join(repo, "scripts/dev"), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(repo, "scripts/dev/db-tier-local.sh"));
  fs.copyFileSync(HEAVY, path.join(repo, "scripts/dev/heavy.sh"));
  fs.chmodSync(path.join(repo, "scripts/dev/heavy.sh"), 0o755);
  fs.mkdirSync(path.join(repo, "prisma/sql"), { recursive: true });
  // A Windows checkout: the same schema with CRLF and unformatted spacing.
  fs.writeFileSync(
    path.join(repo, "prisma/schema.prisma"),
    "model A {\r\n    id   Int\r\n}\r\n",
  );
  clientFixture("client-a", SCHEMA);
  clientFixture("client-b", SCHEMA.replace("Int", "String"));
  for (const f of [
    "check-constraints",
    "ledger-triggers",
    "payment-legs-triggers",
    "analytics-views",
    "database-settings",
    "uuidv7",
  ]) {
    fs.writeFileSync(path.join(repo, `prisma/sql/${f}.sql`), "");
  }
  fs.mkdirSync(path.join(repo, "node_modules"), { recursive: true });
  fs.symlinkSync(DOTENV, path.join(repo, "node_modules/dotenv"));
  stub(
    path.join(repo, "node_modules/.bin/prisma"),
    [
      'if [[ "$1" != generate ]]; then echo "SELECT 1;"; exit 0; fi',
      'env | grep "^PROBE" > "$STUB_ENV_OUT.generate"',
      SET_CLIENT,
      'mkdir -p "$CLIENT"',
      'for f in ${STUB_GENERATED:-client-a/*}; do cp "$STUB_CLIENTS"/$f "$CLIENT"; done',
      'touch -t 202001010000 "$CLIENT"/*',
      '[[ -z "${STUB_GENERATE_FAIL:-}" ]]',
    ].join("\n"),
  );
  stub(
    path.join(repo, "node_modules/.bin/jest"),
    [
      'env | grep "^PROBE" > "$STUB_ENV_OUT"',
      'echo "$*" > "$STUB_ENV_OUT.jest"',
      SET_CLIENT,
      'for f in ${STUB_SWAPS:-}; do cp "$STUB_CLIENTS"/$f "$CLIENT"; done',
      '[[ -z "${STUB_DELETE:-}" ]] || rm -rf "$CLIENT"',
      'echo "Tests:       1 passed, 1 total"',
    ].join("\n"),
  );
  stub(
    path.join(repo, "node_modules/.bin/vitest"),
    [
      'echo "$*" > "$STUB_ENV_OUT.vitest"',
      'echo "      Tests  1 passed (1)"',
      'exit "${STUB_VITEST_RC:-0}"',
    ].join("\n"),
  );
  stub(
    path.join(repo, "node_modules/.bin/tsx"),
    [
      'echo "$* CI=${CI-unset} shadow=$SHADOW_DATABASE_URL" > "$STUB_ENV_OUT.gate"',
      '[[ -z "${STUB_GATE_FAIL:-}" ]]',
    ].join("\n"),
  );
  stub(
    path.join(bin, "docker"),
    [
      'echo "$*" >> "$STUB_ENV_OUT.docker"',
      'case "$1" in',
      "  port) echo 127.0.0.1:55432 ;;",
      "  run) echo stub-container ;;",
      '  logs) [[ -n "${STUB_LOGS_FAIL:-}" ]] && exit 1',
      '    [[ -z "${STUB_NO_MARKER:-}" ]] && echo "x LOG:  statement: SELECT \'' +
        MARKER +
        "'\"",
      '    echo "x LOG:  execute <unnamed>: SELECT 1" ;;',
      "  exec) [[ \" $* \" == *' -i '* ]] && cat >/dev/null ;;",
      "  *) ;;",
      "esac",
      "exit 0",
    ].join("\n"),
  );
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
  git("init", "-q");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  );
});

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const queue = () => path.join(tmp, "heavy");

function runScript(args: string[], env: Record<string, string> = {}) {
  const log = path.join(tmp, `run-${Date.now()}.log`);
  const envOut = path.join(tmp, "jest-env.txt");
  const r = spawnSync("bash", ["scripts/dev/db-tier-local.sh", ...args, log], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FW_HEAVY_DIR: queue(),
      STUB_ENV_OUT: envOut,
      STUB_CLIENTS: tmp,
      ...env,
    },
  });
  return { ...r, log, envOut };
}

describe("db-tier-local.sh", () => {
  it("blanks every key the dotenv grammar accepts", () => {
    fs.writeFileSync(
      path.join(repo, ".env"),
      'PROBE = sentinel\n  export PROBE2=sentinel\nPROBE_MULTI="line one\nline two"\nPROBE_PLAIN=x\n',
    );
    const r = runScript([]);
    expect(r.status).toBe(0);
    for (const seen of [r.envOut, `${r.envOut}.generate`]) {
      const blanked = fs.readFileSync(seen, "utf8").trim().split("\n");
      expect(blanked.sort()).toEqual(
        ["PROBE=", "PROBE2=", "PROBE_MULTI=", "PROBE_PLAIN="].sort(),
      );
    }
  });

  const ran = (envOut: string, runner: "jest" | "vitest") =>
    fs.existsSync(`${envOut}.${runner}`)
      ? fs.readFileSync(`${envOut}.${runner}`, "utf8").trim().split(" ")
      : null;
  const forget = () => {
    for (const runner of ["jest", "vitest"]) {
      fs.rmSync(path.join(tmp, `jest-env.txt.${runner}`), { force: true });
    }
  };

  it.each([
    [
      "no file",
      ["-t", "refund"],
      ["-t", "refund", "--passWithNoTests"],
      ["-t", "refund", "--passWithNoTests"],
    ],
    [
      "a Jest file",
      ["a.db.test.ts", "-t", "refund"],
      ["a.db.test.ts", "-t", "refund"],
      null,
    ],
    [
      "a Vitest file",
      ["a.db.vt.test.ts", "-t", "refund"],
      null,
      ["-t", "refund", "a.db.vt.test.ts"],
    ],
    [
      "one of each",
      ["a.db.test.ts", "b.db.vt.test.ts"],
      ["a.db.test.ts"],
      ["b.db.vt.test.ts"],
    ],
  ])("sends each runner its arguments for %s", (_what, args, jest, vitest) => {
    forget();
    const log = path.join(tmp, "args.log");
    const envOut = path.join(tmp, "jest-env.txt");
    const r = spawnSync(
      "bash",
      ["scripts/dev/db-tier-local.sh", log, ...args],
      {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          FW_HEAVY_DIR: queue(),
          STUB_ENV_OUT: envOut,
          STUB_CLIENTS: tmp,
        },
      },
    );
    expect(r.status).toBe(0);
    expect(ran(envOut, "jest")?.slice(4) ?? null).toEqual(jest);
    expect(ran(envOut, "vitest")?.slice(3) ?? null).toEqual(vitest);
  });

  it("fails the run when only Vitest fails", () => {
    const r = runScript([], { STUB_VITEST_RC: "1" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("jest rc: 0");
    expect(r.stdout).toContain("vitest rc: 1");
  });

  it("runs the migration gate on its own shadow database before jest", () => {
    const r = runScript([]);
    expect(r.status).toBe(0);
    expect(fs.readFileSync(`${r.envOut}.docker`, "utf8")).toMatch(
      /^exec \S+ createdb -U postgres migrations_shadow$/m,
    );
    expect(fs.readFileSync(`${r.envOut}.gate`, "utf8").trim()).toBe(
      "scripts/ci/check-migrations.ts CI=unset shadow=postgresql://postgres:postgres@localhost:55432/migrations_shadow",
    );
    const failed = runScript([], { STUB_GATE_FAIL: "1" });
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain("ABORT: the migration gate failed");
  });

  it("counts the statements after the start marker", () => {
    const r = runScript(["--log-statements"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("statements: 1 in");
  });

  it.each([
    ["docker logs failed", { STUB_LOGS_FAIL: "1" }],
    ["start marker not in the log", { STUB_NO_MARKER: "1" }],
  ])("reports the measurement unavailable when %s", (reason, env) => {
    const r = runScript(["--log-statements"], env);
    expect(r.status).toBe(3);
    expect(r.stdout).toContain(`statements: UNAVAILABLE (${reason})`);
    expect(r.stdout).toContain("jest rc: 0");
    expect(fs.existsSync(`${r.log}.statements`)).toBe(false);
  });

  it.each([
    ["is swapped", { STUB_SWAPS: "client-b/*" }],
    ["is swapped and restored", { STUB_SWAPS: "client-b/* client-a/*" }],
    [
      "has only index.js swapped and restored",
      { STUB_SWAPS: "client-b/index.js client-a/index.js" },
    ],
    ["is deleted", { STUB_DELETE: "1" }],
  ])("voids the run when the client %s during jest", (_how, env) => {
    const r = runScript([], env);
    expect(r.status).toBe(4);
    expect(r.stdout).toContain("jest rc: 0");
    expect(r.stdout).toContain("CLIENT SWAPPED");
  });

  it("reports a swap over an unavailable measurement", () => {
    const r = runScript(["--log-statements"], {
      STUB_SWAPS: "client-b/*",
      STUB_LOGS_FAIL: "1",
    });
    expect(r.status).toBe(4);
    expect(r.stdout).toContain("statements: UNAVAILABLE");
  });

  it.each([
    [
      "index.js is not from this schema",
      { STUB_GENERATED: "client-a/* client-b/index.js" },
      "ABORT: the generated client does not match",
    ],
    [
      "prisma generate fails",
      { STUB_GENERATE_FAIL: "1" },
      "ABORT: prisma generate failed",
    ],
  ])("aborts before jest when %s", (_why, env, message) => {
    const r = runScript([], env);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(message);
    expect(r.stdout).not.toContain("jest rc");
    expect(fs.readdirSync(path.join(queue(), "run"))).toEqual([]);
  });
});
