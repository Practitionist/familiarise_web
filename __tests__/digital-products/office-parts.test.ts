/**
 * @vitest-environment node
 */

/** Every way a part list can write a type is read; whatever cannot be read is refused. */

import { describe, expect, it } from "vitest";
import { ZIP_LIMITS } from "@/lib/digital-products/constants";
import {
  isPartList,
  partListProblem,
} from "@/lib/digital-products/office-parts";

const MACRO = "application/vnd.ms-office.vbaProject";
const read = (xml: string) => partListProblem(Buffer.from(xml));
const list = (inside: string) => `<Types>${inside}</Types>`;
const part = (type = MACRO) =>
  list(`<Override PartName="/a.xml" ContentType="${type}"/>`);

describe("a macro type is found", () => {
  it.each([
    ["in double quotes", part()],
    ["in single quotes", list(`<Override ContentType='${MACRO}'/>`)],
    ["with space around =", list(`<Override ContentType \n=\t "${MACRO}" />`)],
    ["as a default", list(`<Default Extension="xml" ContentType="${MACRO}"/>`)],
    ["on a prefixed element", list(`<ct:Override ContentType="${MACRO}"/>`)],
    [
      "on an element with content",
      list(`<Override ContentType="${MACRO}"></Override>`),
    ],
    ["in capitals", part(MACRO.toUpperCase())],
    ["with space inside the quotes", part(` ${MACRO} `)],
    ["with decimal references", part(MACRO.replace("P", "&#80;"))],
    ["with hex references", part(MACRO.replace("P", "&#x50;"))],
    ["after a comment holding a quote", `<!-- Type=" -->${part()}`],
    ["after CDATA holding a quote", list(`<![CDATA[ Type=" ]]>`) + part()],
    ["after an instruction holding a quote", `<?x Type="?>${part()}`],
    [
      "after a value holding the other quote",
      list(`<Override PartName="/a Type='" ContentType="${MACRO}"/>`),
    ],
    [
      "after a value holding >",
      list(`<Override PartName="/a>b" ContentType="${MACRO}"/>`),
    ],
    ["after a harmless declaration", part("text/xml") + part()],
    [
      "as a relationship",
      `<Relationship Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject"/>`,
    ],
    ["with a UTF-8 mark", `\uFEFF${part()}`],
  ])("%s", (_how, xml) => {
    expect(read(xml)).toBe("OFFICE_MACRO");
  });

  it.each(["utf-16le", "utf-16be"])("in %s", (encoding) => {
    const bytes = Buffer.from(`\uFEFF${part()}`, "utf16le");
    if (encoding === "utf-16be") bytes.swap16();
    expect(partListProblem(bytes)).toBe("OFFICE_MACRO");
  });
});

describe("a list that cannot be read in full is refused", () => {
  it.each([
    ["a DTD", `<!DOCTYPE t [<!ENTITY e "x">]>${part("&e;")}`],
    ["an unclosed comment", `<!-- ${part("text/xml")}`],
    ["an unclosed value", list(`<Override ContentType="text/xml`)],
    ["a value without quotes", list(`<Override ContentType=${MACRO}/>`)],
    ["an unclosed tag", `<Types`],
    [
      "another encoding",
      `<?xml version="1.0" encoding="UTF-7"?>${part("text/xml")}`,
    ],
    ["a padded reference", part(`vba&#${"0".repeat(20)}80;roject`)],
    ["an undefined reference", part("vba&unknown;Project")],
    ["a type longer than any real one", part("a".repeat(1_001))],
    ["a type of many references", part("&#9;".repeat(251))],
  ])("%s", (_what, xml) => {
    expect(read(xml)).toBe("PART_LIST_UNREADABLE");
  });

  it("UTF-16 without its mark, and bytes that are no text", () => {
    expect(partListProblem(Buffer.from(part(), "utf16le"))).toBe(
      "PART_LIST_UNREADABLE",
    );
    expect(partListProblem(Buffer.from([0x3c, 0xc3, 0x28]))).toBe(
      "PART_LIST_UNREADABLE",
    );
  });
});

it("passes harmless types and what is only mentioned in a comment or text", () => {
  expect(read(part("text/xml"))).toBeNull();
  expect(read(`<!-- ContentType="${MACRO}" -->${part("text/xml")}`)).toBeNull();
  expect(read(list(`ContentType="${MACRO}"`))).toBeNull();
  expect(
    read(list(`<Override PartName="/vbaProject.xml" ContentType="text/xml"/>`)),
  ).toBeNull();
});

it("reads a long value that is not a type", () => {
  const link = `https://example.com/?q=${"a".repeat(5_000)}`;
  expect(
    read(`<Relationship Type="http://x/hyperlink" Target="${link}"/>`),
  ).toBeNull();
});

it("answers quickly on hostile lists of the largest size", () => {
  const size = ZIP_LIMITS.maxPartListBytes;
  const fill = (piece: string) => piece.repeat(size / piece.length);
  const started = performance.now();
  for (const xml of [
    fill("<"),
    fill("<a "),
    fill("<!--"),
    fill("<?xml "),
    `<?xml ${fill("encoding ")}?>`,
    `<a Type="${fill("&#80;")}"/>`,
    `<a Type="${fill("&#1")}"/>`,
    `<a Type="&#${fill("1")}"/>`,
    `<!--${fill("-")}-->`,
    `<?${fill("?x")}?>`,
    `<![CDATA[${fill("]]")}]]>`,
    fill("<a>"),
    `<a${fill(" ")}>`,
    fill('<a b="'),
    `<${fill("a")}>`,
    `<a ${fill("x")}>`,
    `<a${fill(' b="c"')}/>`,
    `<a b="${fill("c")}"/>`,
  ])
    read(xml);
  expect(performance.now() - started).toBeLessThan(15_000);
});

it("knows a part list by its name", () => {
  for (const name of [
    "[Content_Types].xml",
    "[content_types].XML",
    "_rels/.rels",
    "word\\_rels\\document.xml.RELS",
  ])
    expect(isPartList(name)).toBe(true);
  expect(isPartList("word/document.xml")).toBe(false);
});
