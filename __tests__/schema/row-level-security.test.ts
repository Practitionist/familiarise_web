/**
 * @vitest-environment node
 */
import { expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { Prisma } from "@prisma/client";

import {
  MIGRATIONS_DIR,
  migrationFolders,
  splitStatements,
} from "@/scripts/ci/check-migrations";

const { models } = Prisma.dmmf.datamodel;

/** `Model.field` for every list field; the runtime datamodel does not say which fields are lists. */
const listFields = new Set(
  [
    ...fs
      .readFileSync(path.join(process.cwd(), "prisma/schema.prisma"), "utf8")
      .matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm),
  ].flatMap(([, model, body]) =>
    [...body.matchAll(/^\s+(\w+)\s+\w+\[\]/gm)].map(([, f]) => `${model}.${f}`),
  ),
);

/** A relation that is a list on both sides has no foreign key; Prisma stores it in a `_Name` join table. */
function implicitJoinTables(): string[] {
  const ends = models.flatMap((model) =>
    model.fields
      .filter((field) => field.relationName)
      .map((field) => ({
        relation: field.relationName,
        isList: listFields.has(`${model.name}.${field.name}`),
      })),
  );
  return [...new Set(ends.map((e) => e.relation))]
    .filter((r) => ends.every((e) => e.relation !== r || e.isList))
    .map((r) => `_${r}`);
}

/** The tables the migration history leaves in place, and those it turns row-level security on for. */
function historyTables(files: string[]) {
  const live = new Set<string>();
  const secured = new Set<string>();
  for (const statement of files.flatMap(splitStatements)) {
    const created = /^CREATE TABLE (?:IF NOT EXISTS )?"(\w+)"/.exec(statement);
    if (created) live.add(created[1]);
    const dropped = /^DROP TABLE (?:IF EXISTS )?"(\w+)"/.exec(statement);
    if (dropped) {
      live.delete(dropped[1]);
      secured.delete(dropped[1]);
    }
    const change =
      /^ALTER TABLE (?:IF EXISTS )?"(\w+)" (ENABLE|DISABLE) ROW LEVEL SECURITY$/.exec(
        statement,
      );
    if (change?.[2] === "ENABLE") secured.add(change[1]);
    if (change?.[2] === "DISABLE") secured.delete(change[1]);
    const renamed =
      /^ALTER TABLE (?:IF EXISTS )?"(\w+)" RENAME TO "(\w+)"$/.exec(statement);
    if (renamed) {
      if (live.delete(renamed[1])) live.add(renamed[2]);
      if (secured.delete(renamed[1])) secured.add(renamed[2]);
    }
  }
  return { live, secured };
}

const history = historyTables(
  migrationFolders().map((folder) =>
    fs.readFileSync(path.join(MIGRATIONS_DIR, folder, "migration.sql"), "utf8"),
  ),
);

it("turns row-level security on for every table the history creates", () => {
  expect(history.live.size).toBeGreaterThan(100);
  expect([...history.live].filter((t) => !history.secured.has(t))).toEqual([]);
  expect(history.secured).toContain("_prisma_migrations");
});

it("turns row-level security on for every table in schema.prisma, join tables included", () => {
  const joins = implicitJoinTables();
  expect(joins).toContain("_TopicToClassPlan");
  const tables = [...models.map((m) => m.dbName ?? m.name), ...joins];
  expect(tables.filter((t) => !history.secured.has(t))).toEqual([]);
});

it("catches a table whose migration forgets it, and one switched off later", () => {
  const { live, secured } = historyTables([
    'CREATE TABLE "Kept" ("id" UUID);\nCREATE TABLE "Forgotten" ("id" UUID);\nALTER TABLE "Kept" ENABLE ROW LEVEL SECURITY;',
    'CREATE TABLE "Off" ("id" UUID);\nALTER TABLE "Off" ENABLE ROW LEVEL SECURITY;\nALTER TABLE "Off" DISABLE ROW LEVEL SECURITY;',
  ]);
  expect([...live].filter((t) => !secured.has(t))).toEqual([
    "Forgotten",
    "Off",
  ]);
});

it("follows a table through a rename", () => {
  const { live, secured } = historyTables([
    'CREATE TABLE "Old" ("id" UUID);\nALTER TABLE "Old" ENABLE ROW LEVEL SECURITY;',
    'ALTER TABLE "Old" RENAME TO "New";',
  ]);
  expect([...live]).toEqual(["New"]);
  expect([...secured]).toEqual(["New"]);
});
