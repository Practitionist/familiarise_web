/** @vitest-environment node */
import { afterAll, beforeAll, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

// Netlify bundles each entry with esbuild and loads the packages from node_modules in
// plain Node: no Next resolver, no react-server condition, and on Lambda no require(esm).
const root = path.join(__dirname, "../..");
const functionsDir = path.join(root, "netlify/functions");
const entries = fs
  .readdirSync(functionsDir)
  .filter((file) => /\.(m|c)?[jt]s$/.test(file));

// Inside the checkout, so the bundle resolves the checkout's node_modules.
let outDir = "";
beforeAll(() => {
  outDir = fs.mkdtempSync(path.join(root, ".netlify-function-bundles-"));
});
afterAll(() => fs.rmSync(outDir, { recursive: true, force: true }));

/** Imports the bundle as Lambda would; an ES module links its whole graph here. */
function loadInPlainNode(bundle: string): string {
  const script = `import(${JSON.stringify(bundle)}).then((m) => console.log("LOADED", typeof m.default), (e) => console.log("FAILED", e.message.split("\\n")[0]))`;
  return execFileSync(
    process.execPath,
    ["--no-experimental-require-module", "-e", script],
    {
      cwd: outDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        PG_POOL_MAX: "1",
        DATABASE_URL: "postgresql://user:pass@localhost:5432/unused",
        UPSTASH_REDIS_REST_URL: "https://redis.invalid",
        UPSTASH_REDIS_REST_TOKEN: "unused",
      },
      timeout: 60_000,
    },
  )
    .trim()
    .split("\n")
    .filter((line) => /^(LOADED|FAILED)/.test(line))
    .join("\n");
}

it.each(entries)(
  "netlify/functions/%s builds as an ES module and loads in plain Node",
  async (file) => {
    // A CommonJS bundle defers each lazy import's require() until a job runs it.
    expect(file).toMatch(/\.m[jt]s$/);
    const bundle = path.join(outDir, file.replace(/\.m?[jt]s$/, ".mjs"));
    await build({
      entryPoints: [path.join(functionsDir, file)],
      absWorkingDir: root,
      outfile: bundle,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      logLevel: "silent",
    });
    expect(loadInPlainNode(bundle)).toBe("LOADED function");
  },
  90_000,
);
