/**
 * @jest-environment node
 */

import { fileFingerprint } from "@/lib/storage/file-fingerprint";

const KiB = 1024;
const SAMPLE = 64 * KiB;
/** A small synthetic part size: three parts of 100 KiB and a 50 KiB tail part. */
const PART = 100 * KiB;
const SIZE = 3 * PART + 50 * KiB;

const bytesOf = (size: number) =>
  Uint8Array.from({ length: size }, (_, i) => (i * 31 + 7) % 251);

function sampled(bytes: Uint8Array, partSizeBytes = PART) {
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

describe("fileFingerprint", () => {
  it("is 64 lowercase hex characters and stable for the same bytes", async () => {
    const a = await sampled(bytesOf(SIZE)).fingerprint;
    const b = await sampled(bytesOf(SIZE)).fingerprint;
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
  });

  it.each([
    ["the first byte of part 1", 0],
    ["the last sampled byte of part 2", PART + SAMPLE - 1],
    ["the first byte of part 3", 2 * PART],
    ["a byte inside part 4's head", 3 * PART + 10],
    ["the last byte of the file", SIZE - 1],
    ["the first byte of the tail sample", SIZE - SAMPLE],
  ])("differs when one byte changes in %s", async (_label, at) => {
    const base = bytesOf(SIZE);
    expect(await sampled(flipped(base, at)).fingerprint).not.toBe(
      await sampled(base).fingerprint,
    );
  });

  it("differs for the same sampled bytes at another size", async () => {
    const base = bytesOf(SIZE);
    const longer = new Uint8Array(SIZE + 1);
    longer.set(base);
    expect(await sampled(longer).fingerprint).not.toBe(
      await sampled(base).fingerprint,
    );
  });

  it("reads the head of every part, then the tail, and nothing else", async () => {
    const { fingerprint, reads } = sampled(bytesOf(SIZE));
    await fingerprint;
    expect(reads).toEqual([
      [0, SAMPLE],
      [PART, PART + SAMPLE],
      [2 * PART, 2 * PART + SAMPLE],
      [3 * PART, SIZE],
      [SIZE - SAMPLE, SIZE],
    ]);
  });

  it("reads at most 64 KiB per part plus the tail of a 128-part upload", async () => {
    const partSizeBytes = 16 * 1024 * KiB;
    const size = 128 * partSizeBytes;
    let total = 0;
    await fileFingerprint({
      size,
      partSizeBytes,
      read: async (start, endExclusive) => {
        total += endExclusive - start;
        return new Uint8Array(endExclusive - start);
      },
    });
    expect(total).toBe(129 * SAMPLE);
  });
});
