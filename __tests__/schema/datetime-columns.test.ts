/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

interface DateTimeField {
  model: string;
  field: string;
  native: string | null;
}

/** The calendar days; every other DateTime is an instant. */
const CALENDAR_DAYS = [
  "Certification.expiryDate",
  "Certification.issueDate",
  "InvoiceCreditUse.transferredOn",
  "OrganizationInvoiceReceipt.receivedOn",
  "PurchaseOrder.poDate",
  "PurchaseOrder.validUntil",
  "TDSRecord.form26QFilingDate",
  "User.dateOfBirth",
  "WorkExperience.endDate",
  "WorkExperience.startDate",
];

/** Every DateTime field of every model, with its `@db.` native type when it has one. */
function dateTimeFields(schema: string): DateTimeField[] {
  const found: DateTimeField[] = [];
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
    const field = /^(\w+)\s+DateTime(?:\[\])?\??(?:\s+(.*))?$/.exec(line);
    if (!field) continue;
    const native = /@db\.(\w+(?:\(\d+\))?)/.exec(field[2] ?? "");
    found.push({ model, field: field[1], native: native ? native[1] : null });
  }
  return found;
}

const schema = readFileSync(
  join(process.cwd(), "prisma/schema.prisma"),
  "utf8",
);
const fields = dateTimeFields(schema);

describe("schema.prisma DateTime columns", () => {
  it("reads every shape of a DateTime line", () => {
    const fixture = [
      "model A {",
      "  a DateTime",
      "  b DateTime? @db.Timestamptz(3)",
      "  c DateTime @default(now()) @db.Timestamptz // a note",
      "  d DateTime @db.Date",
      "  e DateTime[]",
      "  // f DateTime",
      "}",
      "  g DateTime",
    ].join("\n");
    expect(dateTimeFields(fixture)).toEqual([
      { model: "A", field: "a", native: null },
      { model: "A", field: "b", native: "Timestamptz(3)" },
      { model: "A", field: "c", native: "Timestamptz" },
      { model: "A", field: "d", native: "Date" },
      { model: "A", field: "e", native: null },
    ]);
  });

  it("finds the schema's DateTime fields", () => {
    expect(fields.length).toBeGreaterThan(600);
  });

  it("stores every instant as timestamptz(3) and every calendar day as a date", () => {
    const wrong = fields
      .filter((f) => {
        const expected = CALENDAR_DAYS.includes(`${f.model}.${f.field}`)
          ? "Date"
          : "Timestamptz(3)";
        return f.native !== expected;
      })
      .map((f) => `${f.model}.${f.field} (${f.native ?? "timestamp"})`);
    expect(wrong).toEqual([]);
  });

  it("names exactly the calendar days as dates", () => {
    const dates = fields
      .filter((f) => f.native === "Date")
      .map((f) => `${f.model}.${f.field}`)
      .sort();
    expect(dates).toEqual(CALENDAR_DAYS);
  });
});
