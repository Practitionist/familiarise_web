/**
 * The content fingerprint a multipart upload session stores at open and checks
 * before signing parts, so a resume sends parts of the same file. Client-safe.
 */

const SAMPLE_BYTES = 64 * 1024;

const hex = (digest: ArrayBuffer) =>
  Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

/**
 * SHA-256 over the size as a decimal string, the first 64 KiB of every part
 * (cut at `partSizeBytes`) and the last 64 KiB of the file, as lowercase hex.
 */
export async function fileFingerprint(file: {
  size: number;
  partSizeBytes: number;
  read: (start: number, endExclusive: number) => Promise<Uint8Array>;
}): Promise<string> {
  const { size, partSizeBytes } = file;
  const ranges: Array<[number, number]> = [];
  for (let start = 0; start < size; start += partSizeBytes) {
    ranges.push([start, Math.min(start + SAMPLE_BYTES, size)]);
  }
  ranges.push([Math.max(0, size - SAMPLE_BYTES), size]);

  const chunks: Uint8Array[] = [
    Uint8Array.from(String(size), (c) => c.charCodeAt(0)),
  ];
  for (const [start, end] of ranges) chunks.push(await file.read(start, end));
  const message = new Uint8Array(
    chunks.reduce((sum, chunk) => sum + chunk.length, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    message.set(chunk, offset);
    offset += chunk.length;
  }
  return hex(await crypto.subtle.digest("SHA-256", message));
}
