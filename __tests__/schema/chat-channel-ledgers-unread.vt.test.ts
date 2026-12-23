/**
 * @vitest-environment node
 */

/**
 * The chat ledgers the contract migration drops (the four `chatFrozenAt` stamps,
 * `Appointment.chatChannelEnsuredAt`, `Organization.chatRetentionDays` and
 * `StreamRevocationOutbox.counterpartUserId`) are still declared, and no
 * production source reads or writes them: `ChatChannel` replaced every one.
 */

import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
const SCHEMA = readFileSync(path.join(ROOT, "prisma/schema.prisma"), "utf8");

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" ? [] : sourceFiles(full);
    }
    return /\.(ts|tsx|mts)$/.test(entry.name) ? [full] : [];
  });
}

const SOURCE = [
  "app",
  "lib",
  "actions",
  "components",
  "providers",
  "hooks",
  "jobs",
  "utils",
  "schemas",
  "types",
  "scripts",
  "netlify",
  "prisma/seedFiles",
].flatMap((dir) => sourceFiles(path.join(ROOT, dir)));

const read = (file: string) => readFileSync(file, "utf8");

describe("chat ledgers awaiting the contract migration", () => {
  it.each([
    ["Consultation", "chatFrozenAt"],
    ["Mentorship", "chatFrozenAt"],
    ["Webinar", "chatFrozenAt"],
    ["Class", "chatFrozenAt"],
    ["Appointment", "chatChannelEnsuredAt"],
    ["Organization", "chatRetentionDays"],
    ["StreamRevocationOutbox", "counterpartUserId"],
  ])("%s.%s is still declared", (model, field) => {
    const body = new RegExp(
      `^model ${model} \\{\\n([\\s\\S]*?)\\n\\}`,
      "m",
    ).exec(SCHEMA)?.[1];
    expect(body).toMatch(new RegExp(`^\\s{2}${field}\\s`, "m"));
  });

  it("no production source names a chat ledger column", () => {
    const hits = SOURCE.flatMap((file) =>
      ["chatFrozenAt", "chatChannelEnsuredAt", "chatRetentionDays"]
        .filter((name) => read(file).includes(name))
        .map((name) => `${path.relative(ROOT, file)}: ${name}`),
    );
    expect(hits).toEqual([]);
  });

  it("no source that touches the revocation outbox names counterpartUserId", () => {
    const hits = SOURCE.filter((file) => {
      const text = read(file);
      return (
        /streamRevocationOutbox|StreamRevocationOutbox|AccessRevocationRow/.test(
          text,
        ) && text.includes("counterpartUserId")
      );
    }).map((file) => path.relative(ROOT, file));
    expect(hits).toEqual([]);
  });
});
