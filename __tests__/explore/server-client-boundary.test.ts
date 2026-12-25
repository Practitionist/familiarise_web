/** @vitest-environment node */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

/**
 * A server component gets only a reference to what a "use client" module
 * exports, so calling a plain function from one fails when the page renders.
 * Type checks and jsdom tests both miss it.
 */
const ROOTS = [
  "app/page.tsx",
  "app/explore",
  "components/explore",
  "components/home",
  "components/marketing",
];
const IMPORT = /import\s+\{([^}]*)\}\s+from\s+"([^"]+)"/g;
const isClient = (source: string) => /^\s*["']use client["']/.test(source);

function filesUnder(path: string): string[] {
  if (/\.tsx?$/.test(path)) return [path];
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const child = join(path, entry.name);
    if (entry.isDirectory()) return filesUnder(child);
    return /\.tsx?$/.test(entry.name) ? [child] : [];
  });
}

function sourceOf(from: string, target: string): string | null {
  const base = target.startsWith("@/")
    ? resolve(target.slice(2))
    : resolve(dirname(from), target);
  const file = [".tsx", ".ts", "/index.ts", "/index.tsx"]
    .map((end) => base + end)
    .find(existsSync);
  return file ? readFileSync(file, "utf8") : null;
}

it("never calls a client module's function from a page or layout's own module tree", () => {
  const offenders: string[] = [];
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    if (isClient(source)) return;
    for (const [, names, target] of source.matchAll(IMPORT)) {
      if (!/^(@\/|\.)/.test(target)) continue;
      const imported = sourceOf(file, target);
      if (!imported || !isClient(imported)) continue;
      for (const raw of names.split(",")) {
        const name = raw.trim();
        if (!name || name.startsWith("type ")) continue;
        const local = name.split(/\s+as\s+/).at(-1) ?? name;
        if (/^[a-z]/.test(local) && new RegExp(`\\b${local}\\(`).test(source)) {
          offenders.push(`${file} calls ${local} from ${target}`);
        }
      }
    }
    for (const [, , target] of source.matchAll(IMPORT)) {
      if (!/^(@\/(app|components)|\.)/.test(target)) continue;
      const base = target.startsWith("@/")
        ? target.slice(2)
        : join(dirname(file), target);
      const next = [".tsx", ".ts"].map((end) => base + end).find(existsSync);
      if (next) visit(next);
    }
  };
  for (const root of ROOTS) {
    for (const file of filesUnder(root)) {
      if (/(^|\/)(page|layout|loading|not-found)\.tsx$/.test(file)) visit(file);
    }
  }
  expect(offenders).toEqual([]);
});

/**
 * Next renders a loading file's own styles and scripts ahead of its content,
 * and scrolls to the first of them. With either, a page opened by a link keeps
 * the last page's scroll position until the next address change.
 */
it("gives the explore pages' loading files no font, stylesheet or client part", () => {
  const STATIC_IMPORT =
    /^(?:import|export)\s(?!type\b)[^;]*?from\s+"([^"]+)"/gm;
  const offenders: string[] = [];
  const visit = (loading: string, file: string, seen: Set<string>) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    if (isClient(source)) {
      offenders.push(`${loading} renders the client module ${file}`);
      return;
    }
    for (const [, target] of source.matchAll(STATIC_IMPORT)) {
      if (/^next\/(font|link|image)|\.css$/.test(target)) {
        offenders.push(`${loading} loads ${target} through ${file}`);
      }
      if (!/^(@\/|\.)/.test(target)) continue;
      const base = target.startsWith("@/")
        ? target.slice(2)
        : join(dirname(file), target);
      const next = [".tsx", ".ts", "/index.ts", "/index.tsx"]
        .map((end) => base + end)
        .find(existsSync);
      if (next) visit(loading, next, seen);
    }
  };
  const loadings = filesUnder("app/explore").filter((file) =>
    file.endsWith("/loading.tsx"),
  );
  expect(loadings.length).toBeGreaterThan(6);
  for (const file of loadings) visit(file, file, new Set());
  expect(offenders).toEqual([]);
});
