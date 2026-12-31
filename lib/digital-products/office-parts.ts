/**
 * What an Office package says about its own parts. `[Content_Types].xml` gives
 * each part its type and a `.rels` file says what a part is to another, so a
 * macro or an embedded object is found whatever its file is called.
 */

export type OfficePartProblem =
  "OFFICE_MACRO" | "EMBEDDED_OBJECT" | "PART_LIST_UNREADABLE";

const MACRO = /vbaproject|vbadata|macroenabled|macrosheet/;
const OBJECT = /(?:oleobject|activex|\/relationships\/control$)/;

/** Whether an entry declares the types or the relationships of other parts. */
export function isPartList(name: string): boolean {
  const base = name.toLowerCase().split(/[\\/]/).pop() ?? "";
  return base === "[content_types].xml" || base.endsWith(".rels");
}

/** The byte order mark names the encoding; without one the format means UTF-8. */
function encodingOf(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return "utf-8";
}

const MAX_DECLARATION = 512;

/** Whether the XML declaration, if there is one, names no encoding or one the format allows. */
function namesAllowedEncoding(xml: string): boolean {
  if (!xml.startsWith("<?xml")) return true;
  const end = xml.indexOf("?>");
  if (end < 0 || end > MAX_DECLARATION) return false;
  const named = /encoding\s*=\s*["']([^"']+)/i.exec(xml.slice(0, end))?.[1];
  return !named || /^utf-(?:8|16)$/i.test(named);
}

/** The text of a part list in the two encodings the format allows; null for any other. */
function decode(bytes: Uint8Array): string | null {
  let xml: string;
  try {
    xml = new TextDecoder(encodingOf(bytes), { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  return namesAllowedEncoding(xml) && !xml.includes("\0") ? xml : null;
}

const unescapeXml = (value: string) =>
  value.replace(/&#(x[0-9a-f]{1,16}|\d{1,16});/gi, (whole, code: string) => {
    const point = /^x/i.test(code)
      ? Number.parseInt(code.slice(1), 16)
      : Number.parseInt(code, 10);
    return point <= 0x10ffff ? String.fromCodePoint(point) : whole;
  });

/** Markup that holds no declaration, by how it opens and what ends it. */
const SKIPPED = [
  ["<!--", "-->"],
  ["<![CDATA[", "]]>"],
  ["<?", "?>"],
] as const;
// Bounded, and matched at one place only, so a hostile list costs no stack and little time.
const TAG_NAME = /<\/?[^\s=<>"'/!?&]{1,256}/y;
const ATTRIBUTE_NAME =
  /\s{1,1024}([^\s=<>"'/!?&]{1,256})\s{0,1024}=\s{0,1024}/y;
const TAG_END = /\s{0,1024}\/?>/y;

function matchAt(pattern: RegExp, xml: string, at: number) {
  pattern.lastIndex = at;
  return pattern.exec(xml);
}

/** The end of a comment, CDATA or instruction that starts here; 0 when none does, null when it never ends. */
function skippedEnd(xml: string, at: number): number | null {
  const kind = SKIPPED.find(([opens]) => xml.startsWith(opens, at));
  if (!kind) return 0;
  const [opens, ends] = kind;
  const end = xml.indexOf(ends, at + opens.length);
  return end < 0 ? null : end + ends.length;
}

// Real types stay under 100 characters.
const MAX_TYPE = 1_000;

/** Reads one well-formed tag, adding its `Type` and `ContentType` values; its end, or null when it is not one or a type is too long. */
function readTag(xml: string, start: number, types: string[]): number | null {
  const name = matchAt(TAG_NAME, xml, start);
  if (!name) return null;
  let at = start + name[0].length;
  for (;;) {
    const end = matchAt(TAG_END, xml, at);
    if (end) return at + end[0].length;
    const attribute = matchAt(ATTRIBUTE_NAME, xml, at);
    if (!attribute) return null;
    const open = at + attribute[0].length;
    const quote = xml[open];
    if (quote !== '"' && quote !== "'") return null;
    const close = xml.indexOf(quote, open + 1);
    if (close < 0) return null;
    if (/^(?:content)?type$/i.test(attribute[1])) {
      if (close - open > MAX_TYPE + 1) return null;
      types.push(xml.slice(open + 1, close));
    }
    at = close + 1;
  }
}

/** A reference `unescapeXml` does not resolve: a name only a DTD could define, or a padded number. */
const UNKNOWN_REFERENCE =
  /&(?!(?:amp|lt|gt|quot|apos|#\d{1,16}|#x[0-9a-f]{1,16});)/i;

function typeProblem(written: string): OfficePartProblem | null {
  if (UNKNOWN_REFERENCE.test(written)) return "PART_LIST_UNREADABLE";
  const type = unescapeXml(written).trim().toLowerCase();
  if (MACRO.test(type)) return "OFFICE_MACRO";
  return OBJECT.test(type) ? "EMBEDDED_OBJECT" : null;
}

/**
 * The first forbidden part a part list declares, or null. A list with a piece
 * that cannot be read is refused. A DTD is such a piece: the format forbids
 * one, and it could spell a type through an entity.
 */
export function partListProblem(bytes: Uint8Array): OfficePartProblem | null {
  const xml = decode(bytes);
  if (xml === null) return "PART_LIST_UNREADABLE";
  for (let at = xml.indexOf("<"); at >= 0;) {
    const types: string[] = [];
    const end = skippedEnd(xml, at) || readTag(xml, at, types);
    if (end === null) return "PART_LIST_UNREADABLE";
    for (const type of types) {
      const problem = typeProblem(type);
      if (problem) return problem;
    }
    at = xml.indexOf("<", end);
  }
  return null;
}
