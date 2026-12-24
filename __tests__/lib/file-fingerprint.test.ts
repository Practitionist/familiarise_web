/**
 * @vitest-environment node
 */

import { describe, expect, it } from "vitest";
import { fileFingerprint } from "@/lib/storage/file-fingerprint";
import { UPLOAD_PART_SIZE_BYTES } from "@/lib/storage/multipart-contract";

/** A small synthetic part size: three parts of 256 bytes and a 100-byte final part. */
const PART = 256;
const SIZE = 3 * PART + 100;

const bytesOf = (size: number) =>
  Uint8Array.from({ length: size }, (_, i) => (i * 31 + 7) % 251);

function hashed(bytes: Uint8Array, partSizeBytes = PART) {
  const reads: Array<[number, number]> = [];
  const fingerprint = fileFingerprint({
    size: bytes.length,
    partSizeBytes,
    read: async (start, endExclusive) => {
      reads.push([start, endExclusive]);
      return bytes.slice(start, endExclusive);
    },
  });
  return { fingerprint, reads };
}

const flipped = (bytes: Uint8Array, at: number) => {
  const copy = bytes.slice();
  copy[at] = (copy[at]! + 1) % 256;
  return copy;
};

/**
 * A file of `size` bytes generated on demand, one range at a time, so a
 * multi-part file at the real part size never exists in memory whole.
 */
const generated = (size: number, changed: Record<number, number> = {}) => ({
  size,
  partSizeBytes: UPLOAD_PART_SIZE_BYTES,
  read: async (start: number, endExclusive: number) => {
    const chunk = new Uint8Array(endExclusive - start).fill(
      Math.floor(start / UPLOAD_PART_SIZE_BYTES) + 1,
    );
    for (const [at, value] of Object.entries(changed)) {
      const offset = Number(at) - start;
      if (offset >= 0 && offset < chunk.length) chunk[offset] = value;
    }
    return chunk;
  },
});

describe("fileFingerprint", () => {
  it("is 64 lowercase hex characters and stable for the same bytes", async () => {
    const a = await hashed(bytesOf(SIZE)).fingerprint;
    const b = await hashed(bytesOf(SIZE)).fingerprint;
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
  });

  it("differs when any one byte changes, wherever it sits", async () => {
    const base = bytesOf(SIZE);
    const original = await hashed(base).fingerprint;
    const named = [
      PART / 2, // the middle of part 1
      2 * PART - 1, // the last byte of part 2
      2 * PART, // the first byte of part 3
      3 * PART + 50, // the middle of the final short part
    ];
    const offsets = Array.from({ length: SIZE }, (_, i) => i);
    expect(offsets).toEqual(expect.arrayContaining(named));
    const seen = new Set([original]);
    for (const at of offsets) {
      const fingerprint = await hashed(flipped(base, at)).fingerprint;
      expect(fingerprint).not.toBe(original);
      seen.add(fingerprint);
    }
    expect(seen.size).toBe(SIZE + 1);
  });

  it("at the real part size, tells apart files that differ only past each part's first 64 KiB and before the last 64 KiB", async () => {
    const size = 3 * UPLOAD_PART_SIZE_BYTES + 1024 * 1024;
    // One byte in an already-sent part and one in a part still to send.
    const inPart1 = UPLOAD_PART_SIZE_BYTES / 2;
    const inPart3 = 3 * UPLOAD_PART_SIZE_BYTES - 4096;
    for (const at of [inPart1, inPart3]) {
      const partStart = at - (at % UPLOAD_PART_SIZE_BYTES);
      expect(at).toBeGreaterThanOrEqual(partStart + 64 * 1024);
      expect(at).toBeLessThan(size - 64 * 1024);
    }

    const original = await fileFingerprint(generated(size));
    const both = await fileFingerprint(
      generated(size, { [inPart1]: 0xaa, [inPart3]: 0xbb }),
    );
    const onlyPart1 = await fileFingerprint(
      generated(size, { [inPart1]: 0xaa }),
    );
    const onlyPart3 = await fileFingerprint(
      generated(size, { [inPart3]: 0xbb }),
    );
    expect(new Set([original, both, onlyPart1, onlyPart3]).size).toBe(4);
  });

  it("reads every byte once, one whole part per read, in order, never two reads at a time", async () => {
    const partSizeBytes = 64;
    const size = 128 * partSizeBytes - 10;
    const reads: Array<[number, number]> = [];
    let pending = 0;
    let mostPending = 0;
    await fileFingerprint({
      size,
      partSizeBytes,
      read: async (start, endExclusive) => {
        reads.push([start, endExclusive]);
        pending += 1;
        mostPending = Math.max(mostPending, pending);
        await new Promise((resolve) => setTimeout(resolve, 0));
        pending -= 1;
        return new Uint8Array(endExclusive - start);
      },
    });
    expect(reads).toEqual(
      Array.from({ length: 128 }, (_, i) => [
        i * partSizeBytes,
        Math.min((i + 1) * partSizeBytes, size),
      ]),
    );
    expect(mostPending).toBe(1);
  });

  it("reads the small test file as its four parts", async () => {
    const { fingerprint, reads } = hashed(bytesOf(SIZE));
    await fingerprint;
    expect(reads).toEqual([
      [0, PART],
      [PART, 2 * PART],
      [2 * PART, 3 * PART],
      [3 * PART, SIZE],
    ]);
  });

  it("differs at another size, whether bytes are added or cut", async () => {
    const base = bytesOf(SIZE);
    const original = await hashed(base).fingerprint;
    const longer = new Uint8Array(SIZE + 1);
    longer.set(base);
    expect(await hashed(longer).fingerprint).not.toBe(original);
    expect(await hashed(base.slice(0, SIZE - 1)).fingerprint).not.toBe(
      original,
    );
  });

  it("stops at the first read that fails", async () => {
    const reads: number[] = [];
    await expect(
      fileFingerprint({
        size: SIZE,
        partSizeBytes: PART,
        read: async (start) => {
          reads.push(start);
          if (start === PART) throw new Error("unreadable");
          return new Uint8Array(PART);
        },
      }),
    ).rejects.toThrow("unreadable");
    expect(reads).toEqual([0, PART]);
  });
});
