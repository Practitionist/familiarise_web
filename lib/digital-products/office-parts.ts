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

/** The text of a part list in the two encodings the format allows; null for any other. */
function decode(bytes: Uint8Array): string | null {
  let xml: string;
  try {
    xml = new TextDecoder(encodingOf(bytes), { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  const declared = /<\?xml[^>]*encoding\s*=\s*["']([^"']+)/i.exec(xml)?.[1];
  const readable = !declared || /^utf-(?:8|16)$/i.test(declared);
  return readable && !xml.includes("\0") ? xml : null;
}

const unescapeXml = (value: string) =>
  value.replace(/&#(x[0-9a-f]+|\d+);/gi, (whole, code: string) => {
    const point = /^x/i.test(code)
      ? Number.parseInt(code.slice(1), 16)
      : Number.parseInt(code, 10);
    return point <= 0x10ffff ? String.fromCodePoint(point) : whole;
  });

/** Real tags here carry a handful; a bound keeps the match small. */
const MAX_ATTRIBUTES = 64;
const NAME = `[^\\s=<>"'/!?&]+`;
const VALUE = `(?:"[^"<]*"|'[^'<]*')`;
/** One piece of markup from its `<`: a comment, CDATA, an instruction or a well-formed tag. */
const MARKUP = new RegExp(
  [
    "<!--[\\s\\S]*?-->",
    "<!\\[CDATA\\[[\\s\\S]*?\\]\\]>",
    "<\\?[\\s\\S]*?\\?>",
    `</?${NAME}(?:\\s+${NAME}\\s*=\\s*${VALUE}){0,${MAX_ATTRIBUTES}}\\s*/?>`,
  ].join("|"),
  "y",
);

/**
 * The element tags of a document, in order; null when a piece cannot be read.
 * A DTD is such a piece: the format forbids one, and it could spell a type
 * through an entity.
 */
function tagsOf(xml: string): string[] | null {
  const tags: string[] = [];
  for (let at = xml.indexOf("<"); at >= 0;) {
    MARKUP.lastIndex = at;
    const piece = MARKUP.exec(xml)?.[0];
    if (!piece) return null;
    if (!/^<[!?]/.test(piece)) tags.push(piece);
    at = xml.indexOf("<", at + piece.length);
  }
  return tags;
}

const TAG_NAME = new RegExp(`^</?${NAME}`);
const ATTRIBUTE = new RegExp(`\\s+(${NAME})\\s*=\\s*(${VALUE})`, "y");

/** The values of a tag's `Type` and `ContentType`, read attribute by attribute. */
function typesOf(tag: string): string[] {
  const types: string[] = [];
  const attributes = tag.replace(TAG_NAME, "");
  ATTRIBUTE.lastIndex = 0;
  for (
    let found = ATTRIBUTE.exec(attributes);
    found;
    found = ATTRIBUTE.exec(attributes)
  ) {
    const [, name, quoted] = found;
    if (/^(?:content)?type$/i.test(name))
      types.push(unescapeXml(quoted.slice(1, -1)).trim().toLowerCase());
  }
  return types;
}

/** A named reference other than XML's own five, which only a DTD could define. */
const UNKNOWN_REFERENCE = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/i;

/** The first forbidden part a part list declares, or null. */
export function partListProblem(bytes: Uint8Array): OfficePartProblem | null {
  const xml = decode(bytes);
  const tags = xml === null ? null : tagsOf(xml);
  if (tags === null) return "PART_LIST_UNREADABLE";
  if (tags.some((tag) => UNKNOWN_REFERENCE.test(tag)))
    return "PART_LIST_UNREADABLE";
  for (const type of tags.flatMap(typesOf)) {
    if (MACRO.test(type)) return "OFFICE_MACRO";
    if (OBJECT.test(type)) return "EMBEDDED_OBJECT";
  }
  return null;
}
