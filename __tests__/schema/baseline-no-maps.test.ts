/**
 * The database names every table, enum, column and enum value by its Prisma
 * name. A map survives only for stored text that cannot be a Prisma name.
 */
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

  it("maps a column or value only to stored text that is not an identifier", () => {
    const mapped = [...schema.matchAll(/(?<!@)@map\("([^"]*)"\)/g)].map(
      (m) => m[1],
    );
    expect(mapped.filter((text) => /^[A-Za-z_]\w*$/.test(text))).toEqual([]);
  });
});
