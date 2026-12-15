/**
 * The content fingerprint a multipart upload session stores at open and checks
 * before signing parts, so a resume sends parts of the same file. Client-safe.
 */

const hex = (digest: ArrayBuffer) =>
  Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

/**
 * SHA-256 over the size as a decimal ASCII string followed by the raw 32-byte
 * SHA-256 of every part (cut at `partSizeBytes`) in order, as lowercase hex.
 * Parts are read one at a time, so only one part is held in memory.
 */
export async function fileFingerprint(file: {
  size: number;
  partSizeBytes: number;
  read: (
    start: number,
    endExclusive: number,
  ) => Promise<Uint8Array<ArrayBuffer>>;
}): Promise<string> {
  const { size, partSizeBytes } = file;
  const sizeText = Uint8Array.from(String(size), (c) => c.charCodeAt(0));
  const partCount = Math.ceil(size / partSizeBytes);
  const message = new Uint8Array(sizeText.length + 32 * partCount);
  message.set(sizeText, 0);
  for (let part = 0; part < partCount; part++) {
    const start = part * partSizeBytes;
    const bytes = await file.read(start, Math.min(start + partSizeBytes, size));
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    message.set(new Uint8Array(digest), sizeText.length + 32 * part);
  }
  return hex(await crypto.subtle.digest("SHA-256", message));
}
