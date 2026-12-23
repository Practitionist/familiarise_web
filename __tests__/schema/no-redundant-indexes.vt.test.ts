/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

interface IndexDecl {
  model: string;
  columns: string[];
}

interface ModelKeys {
  keys: IndexDecl[];
  indexes: IndexDecl[];
}

/** Every `@unique`, `@id`, `@@unique`, `@@id` (keys) and `@@index` (indexes) of every model. */
function readKeysAndIndexes(schema: string): ModelKeys {
  const result: ModelKeys = { keys: [], indexes: [] };
  let model: string | null = null;
  for (const raw of schema.split("\n")) {
    const open = /^model\s+(\w+)\s*\{/.exec(raw);
    if (open) {
      model = open[1];
      continue;
    }
    if (raw.startsWith("}")) model = null;
    if (!model) continue;
    const line = raw.replace(/\/\/.*$/, "").trim();
    const block = /^@@(unique|index|id)\(\s*\[([^\]]*)\]/.exec(line);
    if (block) {
      const columns = block[2]
        .split(",")
        .map((c) => c.trim().replace(/\(.*\)/, ""))
        .filter(Boolean);
      (block[1] === "index" ? result.indexes : result.keys).push({
        model,
        columns,
      });
      continue;
    }
    const field = /^(\w+)\s+[\w.]+(?:\[\])?\??\s+(.*)$/.exec(line);
    if (field && /@(unique|id)\b/.test(field[2])) {
      result.keys.push({ model, columns: [field[1]] });
    }
  }
  return result;
}

const isPrefix = (shorter: string[], longer: string[]) =>
  shorter.length <= longer.length && shorter.every((c, i) => longer[i] === c);

/** A plain `@@index` that a key or another index already serves from its leading columns. */
function redundantIndexes(schema: string): string[] {
  const { keys, indexes } = readKeysAndIndexes(schema);
  const found: string[] = [];
  indexes.forEach((index, i) => {
    const byKey = keys.some(
      (k) => k.model === index.model && isPrefix(index.columns, k.columns),
    );
    const byIndex = indexes.some(
      (other, j) =>
        j !== i &&
        other.model === index.model &&
        isPrefix(index.columns, other.columns) &&
        (index.columns.length < other.columns.length || j < i),
    );
    if (byKey || byIndex) {
      found.push(`${index.model} [${index.columns.join(", ")}]`);
    }
  });
  return found;
}

describe("schema.prisma indexes", () => {
  it("reads keys and indexes in every spelling", () => {
    const fixture = [
      "model A {",
      "  id String @id",
      "  a  String @unique",
      "  b  String",
      "  c  String",
      "  @@unique([b, c])",
      "  @@index([a])",
      "  @@index([b])",
      "  @@index([c, b(sort: Desc)])",
      "  @@index([b, c, a])",
      "  // @@index([c])",
      "}",
    ].join("\n");
    expect(redundantIndexes(fixture)).toEqual(["A [a]", "A [b]"]);
  });

  it("finds the schema's indexes", () => {
    const schema = readFileSync(
      join(process.cwd(), "prisma/schema.prisma"),
      "utf8",
    );
    expect(readKeysAndIndexes(schema).indexes.length).toBeGreaterThan(400);
  });

  it("declares no index that a unique or another index already serves", () => {
    const schema = readFileSync(
      join(process.cwd(), "prisma/schema.prisma"),
      "utf8",
    );
    expect(redundantIndexes(schema)).toEqual([]);
  });
});
