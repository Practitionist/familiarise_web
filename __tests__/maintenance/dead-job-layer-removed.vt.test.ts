/**
 * @vitest-environment node
 */

/**
 * The job registry (lib/cron/cleanup-registry.ts) is the only entry layer for a
 * background job. These pins fail if a CLI wrapper, a GITHUB_OUTPUT step
 * writer or a Prisma disconnect export comes back.
 */

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(__dirname, "../..");
const read = (relative: string): string =>
  fs.readFileSync(path.join(root, relative), "utf8");
const exists = (relative: string): boolean =>
  fs.existsSync(path.join(root, relative));

function sourcesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(root, dir), {
    withFileTypes: true,
  })) {
    const relative = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourcesUnder(relative));
    else if (/\.(ts|mts|tsx)$/.test(entry.name)) out.push(relative);
  }
  return out;
}

describe("dead job layer stays deleted", () => {
  const scripts = (
    JSON.parse(read("package.json")) as { scripts: Record<string, string> }
  ).scripts;

  it("package.json has no db:migrate against the shared database", () => {
    expect(scripts["db:migrate"]).toBeUndefined();
  });

  it("package.json has no CLI script for a registry job", () => {
    expect(scripts["scripts:cleanup-abandoned-payments"]).toBeUndefined();
    expect(scripts["scripts:release-earnings"]).toBeUndefined();
  });

  it("the two job cores have no direct-run tail", () => {
    for (const file of [
      "scripts/payments/cleanup-abandoned-payments.ts",
      "scripts/earnings/release-earnings.ts",
    ]) {
      expect(read(file)).not.toContain("process.argv[1]");
      expect(read(file)).not.toContain("runAllCleanupTasks");
      expect(read(file)).not.toContain("runReleaseTask");
    }
  });

  it("jobs/stream/transfer-recordings.ts is gone; the background function is the live path", () => {
    expect(exists("jobs/stream/transfer-recordings.ts")).toBe(false);
  });

  it("job-sentry keeps init and flush only", () => {
    const source = read("lib/observability/job-sentry.ts");
    expect(source).not.toMatch(/runJob|markStepFailed|GITHUB_OUTPUT/);
    expect(source).toContain("export function initJobSentry");
    expect(source).toContain("export async function flushJobSentry");
  });

  it("jobs/** has no direct-run tail", () => {
    const offenders = sourcesUnder("jobs").filter((file) =>
      /require\.main === module/.test(read(file)),
    );
    expect(offenders).toEqual([]);
  });

  it("abortIfMaintenance is gone while the other maintenance readers stay", () => {
    const source = read("lib/maintenance-cron.ts");
    expect(source).not.toContain("abortIfMaintenance");
    expect(source).toContain("export async function assertNotInMaintenance");
    expect(source).toContain("readMaintenancePhase");
  });

  it("no scripts file exports disconnectDatabase", () => {
    const offenders = sourcesUnder("scripts").filter((file) =>
      read(file).includes("disconnectDatabase"),
    );
    expect(offenders).toEqual([]);
  });

  it("the abandoned-payments registry entry does not disconnect the shared client", () => {
    expect(read("lib/cron/cleanup-registry.ts")).not.toMatch(/\$disconnect/);
    expect(read("lib/cron/cleanup-registry.ts")).not.toContain(
      "disconnectDatabase",
    );
  });

  it("the Directus webhook stub is gone", () => {
    expect(exists("app/api/webhooks/directus/route.ts")).toBe(false);
    expect(read(".env.sample")).not.toContain("DIRECTUS_WEBHOOK_SECRET");
  });

  it("only CRON_SECRET authenticates a job caller", () => {
    const offenders = [
      ...sourcesUnder("lib"),
      ...sourcesUnder("app"),
      ...sourcesUnder("netlify"),
    ].filter((file) => read(file).includes("VERCEL_CRON_SECRET"));
    expect(offenders).toEqual([]);
    expect(read(".env.sample")).not.toContain("VERCEL_CRON_SECRET");
  });
});
