/**
 * What an article file must really be, read from its whole content: a Word document by the parts its
 * zip directory names, Markdown by being plain UTF-8 text. Nothing is decompressed.
 */

const END_RECORD = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const END_RECORD_BYTES = 22;
const MAX_ZIP_COMMENT = 0xffff;

/** The names in a zip's central directory; empty when the bytes are not a readable zip. */
function zipEntryNames(bytes: Uint8Array): Set<string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const names = new Set<string>();
  const last = bytes.length - END_RECORD_BYTES;
  let end = last;
  while (end >= 0 && view.getUint32(end, true) !== END_RECORD) {
    end = last - end < MAX_ZIP_COMMENT ? end - 1 : -1;
  }
  if (end < 0) return names;
  try {
    const count = view.getUint16(end + 10, true);
    let at = view.getUint32(end + 16, true);
    for (let i = 0; i < count; i++) {
      if (view.getUint32(at, true) !== DIRECTORY_ENTRY) return new Set();
      const nameLength = view.getUint16(at + 28, true);
      const name = bytes.subarray(at + 46, at + 46 + nameLength);
      names.add(new TextDecoder().decode(name));
      at +=
        46 +
        nameLength +
        view.getUint16(at + 30, true) +
        view.getUint16(at + 32, true);
    }
  } catch {
    // An offset past the end of the file: not a zip anyone can open.
    return new Set();
  }
  return names;
}

function isWordDocument(bytes: Uint8Array): boolean {
  const names = zipEntryNames(bytes);
  return (
    names.has("[Content_Types].xml") &&
    names.has("word/document.xml") &&
    // A macro-enabled document renamed to .docx.
    !names.has("word/vbaProject.bin")
  );
}

/** A file that opens as a web page or an SVG, whatever its extension says. */
const MARKUP_DOCUMENT = /^\s*(?:<\?xml|<!doctype|<html|<svg|<script)/i;

function isMarkdownText(bytes: Uint8Array): boolean {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  // No control character belongs in text except these.
  const isBinary = /\p{Cc}/u.test(text.replace(/[\t\n\f\r]/g, ""));
  return text.trim() !== "" && !isBinary && !MARKUP_DOCUMENT.test(text);
}

export function isArticleContent(mimeType: string, bytes: Uint8Array): boolean {
  return mimeType === "text/markdown"
    ? isMarkdownText(bytes)
    : isWordDocument(bytes);
}
