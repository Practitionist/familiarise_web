import { describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";

import { fingerprintLocalFile } from "@/lib/storage/multipart-client";

// jsdom has no SubtleCrypto; the fingerprint digests through Node's.
Object.defineProperty(globalThis, "crypto", {
  configurable: true,
  value: webcrypto,
});

const PART = 64;
const bytes = Uint8Array.from({ length: 4 * PART - 7 }, (_, i) => i % 251);

describe("fingerprintLocalFile", () => {
  it("gives the same bytes under another name the same fingerprint, and another size another", async () => {
    const original = await fingerprintLocalFile(
      new File([bytes], "talk.mp4"),
      PART,
    );
    expect(
      await fingerprintLocalFile(new File([bytes], "renamed.mp4"), PART),
    ).toBe(original);
    expect(
      await fingerprintLocalFile(
        new File([bytes.slice(0, -1)], "talk.mp4"),
        PART,
      ),
    ).not.toBe(original);
  });

  it("reads no further part once its signal aborts", async () => {
    const controller = new AbortController();
    const realSlice = Blob.prototype.slice;
    // The host cancels while the first part is being read.
    const slice = vi
      .spyOn(Blob.prototype, "slice")
      .mockImplementation(function (this: Blob, start, end) {
        controller.abort();
        return realSlice.call(this, start, end);
      });
    try {
      await expect(
        fingerprintLocalFile(
          new File([bytes], "talk.mp4"),
          PART,
          controller.signal,
        ),
      ).rejects.toBe(controller.signal.reason);
      expect(slice).toHaveBeenCalledTimes(1);
    } finally {
      slice.mockRestore();
    }
  });
});
