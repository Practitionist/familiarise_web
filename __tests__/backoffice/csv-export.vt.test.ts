/**
 * @vitest-environment node
 */

import { describe, expect, it } from "vitest";
import {
  CSV_EXPORT_ROW_CAP,
  CSV_EXPORT_TRUNCATED_HEADER,
  csvExportResponse,
  csvOperatorTime,
  csvRupees,
  toCsv,
  type CsvColumn,
} from "@/lib/backoffice/csv-export";
import { escapeCsvField, guardCsvFormula } from "@/lib/csv/keyset-export";

interface Row {
  name: string | null;
  note: string | number | null;
}

const COLUMNS: CsvColumn<Row>[] = [
  { header: "Name", cell: (r) => r.name },
  { header: "Note", cell: (r) => r.note },
];

const BOM = "\uFEFF";
const lines = (csv: string) => csv.slice(BOM.length).split("\r\n");

describe("toCsv", () => {
  it("opens with a byte-order mark and ends each line with CRLF", () => {
    const csv = toCsv([{ name: "Priya", note: "ok" }], COLUMNS);
    expect(csv.startsWith(BOM)).toBe(true);
    expect(csv.slice(BOM.length)).toBe("Name,Note\r\nPriya,ok\r\n");
  });

  it("quotes a cell that holds a comma, a quote or a line break", () => {
    const csv = toCsv(
      [
        { name: "Rao, Priya", note: 'said "hello"' },
        { name: "two\nlines", note: null },
      ],
      COLUMNS,
    );
    expect(csv.slice(BOM.length)).toBe(
      'Name,Note\r\n"Rao, Priya","said ""hello"""\r\n"two\nlines",\r\n',
    );
  });

  it.each(["=1+1", "+91 98765 43210", "-cmd|' /C calc'!A0", "@SUM(A1)"])(
    "puts a quote before %s so a spreadsheet does not run it",
    (value) => {
      const [, row] = lines(toCsv([{ name: value, note: null }], COLUMNS));
      expect(row.startsWith(`'${value.charAt(0)}`)).toBe(true);
    },
  );

  it("leaves a negative number a number", () => {
    const [, row] = lines(toCsv([{ name: "x", note: "-500.00" }], COLUMNS));
    expect(row).toBe("x,-500.00");
  });

  it.each([
    ["a space", " =1+1"],
    ["a tab", "\t=1+1"],
    ["a carriage return", "\r=1+1"],
    ["a line feed", "\n=1+1"],
    ["a no-break space", "\u00A0+1"],
    ["an ideographic space", "\u3000@SUM(A1)"],
    ["several kinds of whitespace", " \t\n -cmd"],
  ])("guards a formula that follows %s", (_name, value) => {
    expect(guardCsvFormula(value)).toBe(`'${value}`);
    const guarded = escapeCsvField(value);
    expect(guarded.replace(/^"/, "").startsWith("'")).toBe(true);
  });

  it("guards a cell that opens with a tab, a carriage return or a line feed, whatever follows", () => {
    expect(guardCsvFormula("\tname")).toBe("'\tname");
    expect(guardCsvFormula("\rname")).toBe("'\rname");
    expect(guardCsvFormula("\nname")).toBe("'\nname");
  });

  it("leaves ordinary text alone, also after a space", () => {
    expect(guardCsvFormula(" Priya Rao")).toBe(" Priya Rao");
    expect(guardCsvFormula("a = b")).toBe("a = b");
    expect(escapeCsvField("Rao - Priya")).toBe("Rao - Priya");
  });

  it("treats only an exact plain number as a number", () => {
    expect(guardCsvFormula("-500")).toBe("-500");
    expect(guardCsvFormula("-500.25")).toBe("-500.25");
    expect(escapeCsvField(-500)).toBe("-500");
    expect(guardCsvFormula(" -500")).toBe("' -500");
    expect(guardCsvFormula("-500 ")).toBe("'-500 ");
    expect(guardCsvFormula("+500")).toBe("'+500");
    expect(guardCsvFormula("-5e3")).toBe("'-5e3");
  });

  it("keeps the rupee sign and non-Latin names as they are", () => {
    const [, row] = lines(toCsv([{ name: "प्रिया", note: "₹1,500" }], COLUMNS));
    expect(row).toBe('प्रिया,"₹1,500"');
  });

  it("writes only the header line for no rows", () => {
    expect(toCsv([], COLUMNS)).toBe(`${BOM}Name,Note\r\n`);
  });
});

describe("cell formats", () => {
  it("writes paise as rupees with two decimals and no grouping", () => {
    expect(csvRupees(150_000)).toBe("1500.00");
    expect(csvRupees(12_345)).toBe("123.45");
    expect(csvRupees(5)).toBe("0.05");
  });

  it("writes an instant as India time", () => {
    expect(csvOperatorTime("2026-11-01T20:15:00.000Z")).toBe(
      "2026-11-02 01:45",
    );
    expect(csvOperatorTime(null)).toBe("");
  });
});

describe("csvExportResponse", () => {
  const rowsOf = (n: number): Row[] =>
    Array.from({ length: n }, (_, i) => ({ name: `row-${i}`, note: i }));
  // 19:00 UTC on the 1st is already the 2nd in India.
  const NOW = new Date("2026-11-01T19:00:00.000Z");

  it("is a CSV attachment named with the India date, with the mark as its first bytes", async () => {
    const res = csvExportResponse("payments", rowsOf(2), COLUMNS, NOW);
    expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toBe(
      'attachment; filename="payments-2026-11-02.csv"',
    );
    expect(res.headers.get(CSV_EXPORT_TRUNCATED_HEADER)).toBeNull();
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
  });

  it("sends every row at the cap, with no truncation header", async () => {
    const res = csvExportResponse(
      "payments",
      rowsOf(CSV_EXPORT_ROW_CAP),
      COLUMNS,
    );
    expect(res.headers.get(CSV_EXPORT_TRUNCATED_HEADER)).toBeNull();
    expect((await res.text()).trimEnd().split("\r\n")).toHaveLength(
      CSV_EXPORT_ROW_CAP + 1,
    );
  });

  it("drops the row past the cap and says the export is incomplete", async () => {
    const res = csvExportResponse(
      "payments",
      rowsOf(CSV_EXPORT_ROW_CAP + 1),
      COLUMNS,
    );
    expect(res.headers.get(CSV_EXPORT_TRUNCATED_HEADER)).toBe("1");
    const body = (await res.text()).trimEnd().split("\r\n");
    expect(body).toHaveLength(CSV_EXPORT_ROW_CAP + 1);
    expect(body.at(-1)).toBe(
      `row-${CSV_EXPORT_ROW_CAP - 1},${CSV_EXPORT_ROW_CAP - 1}`,
    );
  });

  it("stays far below 4 MB at the cap with wide rows", async () => {
    const wide = Array.from({ length: CSV_EXPORT_ROW_CAP }, () => ({
      name: "n".repeat(120),
      note: "t".repeat(280),
    }));
    const res = csvExportResponse("payments", wide, COLUMNS);
    expect((await res.arrayBuffer()).byteLength).toBeLessThan(
      4 * 1024 * 1024 * 0.6,
    );
  });
});
