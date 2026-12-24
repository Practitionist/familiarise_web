/**
 * The database names every table, enum, column and enum value by its Prisma
 * name. A map survives only on an enum value whose stored text is not an
 * upper-case name (a resolution's "720p", an end reason's "call_ended").
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const schema = readFileSync(
  join(process.cwd(), "prisma/schema.prisma"),
  "utf8",
);

describe("the schema without maps", () => {
  it("renames no table or enum", () => {
    expect(schema.match(/@@map\("[^"]*"\)/g) ?? []).toEqual([]);
  });

  it("maps only an enum value, and only to stored text that is not an upper-case name", () => {
    const mapped = schema
      .split("\n")
      .filter((line) => /(?<!@)@map\(/.test(line));
    const value = /^\s+[A-Z][A-Z0-9_]*\s+@map\("([^"]*)"\)\s*$/;
    expect(mapped.filter((line) => !value.test(line))).toEqual([]);
    expect(
      mapped.filter((line) =>
        /^[A-Z][A-Z0-9_]*$/.test(line.match(value)?.[1] ?? ""),
      ),
    ).toEqual([]);
  });
});
