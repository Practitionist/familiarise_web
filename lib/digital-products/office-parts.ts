/**
 * What an Office package says about its own parts. `[Content_Types].xml` gives
 * each part its type and a `.rels` file says what a part is to another, so a
 * macro or an embedded object is found whatever its file is called.
 */

export type OfficePartProblem =
  "OFFICE_MACRO" | "EMBEDDED_OBJECT" | "PART_LIST_UNREADABLE";

const MACRO = /vbaproject|vbadata|macroenabled|macrosheet/;
const OBJECT = /oleobject|activex|\/relationships\/control$/;

/** Whether an entry declares the types or the relationships of other parts. */
export function isPartList(name: string): boolean {
  const base = name.toLowerCase().split(/[\\/]/).pop() ?? "";
  return base === "[content_types].xml" || base.endsWith(".rels");
}

/** The text of a part list in the two encodings the format allows; null for any other. */
function decode(bytes: Uint8Array): string | null {
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? "utf-16le"
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? "utf-16be"
        : "utf-8";
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

const unescapeXml = (value: string) =>
  value.replace(/&#(x[0-9a-f]+|\d+);/gi, (whole, code: string) => {
    const point = /^x/i.test(code)
      ? parseInt(code.slice(1), 16)
      : parseInt(code, 10);
    return point <= 0x10ffff ? String.fromCodePoint(point) : whole;
  });

/** The first forbidden part a part list declares, or null. */
export function partListProblem(bytes: Uint8Array): OfficePartProblem | null {
  const xml = decode(bytes);
  // The format forbids a DTD, which could spell a type through an entity.
  if (xml === null || xml.includes("\0") || /<!DOCTYPE|<!ENTITY/i.test(xml))
    return "PART_LIST_UNREADABLE";
  const declared = xml.match(/<\?xml[^>]*encoding\s*=\s*["']([^"']+)/i)?.[1];
  if (declared && !/^utf-(8|16)$/i.test(declared))
    return "PART_LIST_UNREADABLE";
  for (const [, double, single] of xml.matchAll(
    /\b(?:Content)?Type\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
  )) {
    const type = unescapeXml(double ?? single ?? "")
      .trim()
      .toLowerCase();
    if (MACRO.test(type)) return "OFFICE_MACRO";
    if (OBJECT.test(type)) return "EMBEDDED_OBJECT";
  }
  return null;
}
