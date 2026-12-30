/**
 * Next 15.5 bundles a React that can drop the wake-up of a suspended page change, so a click on a link
 * does nothing. This applies React's own fix to the installed copies before a build, and `--built` proves
 * that the browser bundle has it. Remove it when Next ships the fix: docs/performance/01-navigation-performance.md.
 */
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const COMPILED = "node_modules/next/dist/compiled";
const CHUNKS = ".next/static/chunks";

export const LOSES_PING =
  "? 0 === (executionContext & 2) && prepareFreshStack(root, 0)";
export const KEEPS_PING =
  "? 0 === (executionContext & 2) ? prepareFreshStack(root, 0) : (workInProgressRootPingedLanes |= pingedLanes)";

export type PingHandling = "loses" | "keeps" | "unknown";

/** The one line in a production build of React's client, or an error when it is not the line this knows. */
export function withPingKept(source: string, file: string): string {
  if (source.split(KEEPS_PING).length === 2) return source;
  if (source.split(LOSES_PING).length === 2)
    return source.replace(LOSES_PING, KEEPS_PING);
  throw new Error(
    `${file}: React's ping handling is not the text this script knows. If Next now ships the fix, remove the script; otherwise update it.`,
  );
}

/** How a minified chunk handles a ping, or null when it holds no copy of this React's client. */
export function pingHandlingInChunk(code: string): PingHandling | null {
  const start = code.search(/\.warmLanes&=~[\w$]+,/);
  if (start === -1) return null;
  const ping = code.slice(start, start + 400);
  if (/\?0===?\(2&[\w$]+\)&&[\w$]+\([\w$]+,0\):/.test(ping)) return "loses";
  if (/&&0===?\(2&[\w$]+\)\?[\w$]+\([\w$]+,0\):[\w$]+\|=/.test(ping))
    return "keeps";
  return "unknown";
}

/** Every production copy of the client, the profiling ones included. */
export function installedClients(): string[] {
  return ["react-dom", "react-dom-experimental"].flatMap((pkg) =>
    readdirSync(join(COMPILED, pkg, "cjs"))
      .filter((name) => /\.(production|profiling)\.js$/.test(name))
      .map((name) => join(COMPILED, pkg, "cjs", name))
      .filter((file) =>
        readFileSync(file, "utf8").includes("function pingSuspendedRoot("),
      ),
  );
}

function patchInstalled(): void {
  const files = installedClients();
  for (const pkg of ["react-dom", "react-dom-experimental"]) {
    const client = join(COMPILED, pkg, "cjs", "react-dom-client.production.js");
    if (!files.includes(client))
      throw new Error(`${client}: React's ping handling was not found.`);
  }
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const patched = withPingKept(source, file);
    if (patched === source) continue;
    // Renamed into place: worktrees share these files by hard link, and a write would change them all.
    writeFileSync(`${file}.tmp`, patched);
    renameSync(`${file}.tmp`, file);
  }
  console.log(
    `next-react-ping: ${files.length} copies of React keep the ping.`,
  );
}

function checkBuilt(): void {
  const found = readdirSync(CHUNKS, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".js"))
    .map((name) => ({
      name,
      handling: pingHandlingInChunk(readFileSync(join(CHUNKS, name), "utf8")),
    }))
    .filter(({ handling }) => handling !== null);
  const wrong = found.filter(({ handling }) => handling !== "keeps");
  if (found.length === 0 || wrong.length > 0)
    throw new Error(
      `The browser bundle does not have React's ping fix: ${wrong.map(({ name, handling }) => `${name} ${handling}`).join(", ") || "no copy of React found"}. Delete .next and build again; if it stays, update this script.`,
    );
  console.log(
    `next-react-ping: the browser bundle keeps the ping (${found.map(({ name }) => name).join(", ")}).`,
  );
}

if (process.argv[1]?.endsWith("next-react-ping.ts")) {
  if (process.argv.includes("--built")) checkBuilt();
  else patchInstalled();
}
