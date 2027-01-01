/**
 * The sign-in gate (lib/auth/sign-in-gate.ts) checks what Better Auth's hooks report. A session or
 * account row written past the library is never reported, so no code of the app may write one.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const SCAN_ROOTS = ["app", "lib", "jobs", "scripts"];
const DIRECT_WRITE =
  /\b(?:session|account)\s*\.\s*(?:create|upsert)\w*\s*\(|\b(?:sessions|accounts)\s*:\s*\{\s*create|INSERT\s+INTO\s+"(?:Session|Account)"/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" ? [] : sourceFiles(full);
    }
    return /\.(?:ts|tsx|mts|mjs)$/.test(entry.name) ? [full] : [];
  });
}

describe("rows that let somebody in", () => {
  it("recognises a direct write", () => {
    expect("await tx.session.create({").toMatch(DIRECT_WRITE);
    expect("prisma.account.createMany({").toMatch(DIRECT_WRITE);
    expect("accounts: { create: {").toMatch(DIRECT_WRITE);
  });

  it("are written by Better Auth alone", () => {
    const direct = SCAN_ROOTS.flatMap((root) =>
      sourceFiles(path.join(ROOT, root)),
    )
      .filter((file) => DIRECT_WRITE.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(ROOT, file));
    expect(direct).toEqual([]);
  });
});
