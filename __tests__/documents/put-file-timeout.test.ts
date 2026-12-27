/**
 * The storage PUT is bounded by a deadline derived from the file's size, and a
 * timed-out or aborted PUT rejects as a network failure the callers already show.
 */

import { beforeEach, expect, it } from "vitest";
import {
  asFileActionError,
  putFileWithProgress,
} from "@/lib/documents/direct-upload";

const MB = 1024 * 1024;
const sent: FakeXhr[] = [];
const last = () => sent[sent.length - 1]!;

class FakeXhr {
  status = 0;
  timeout = 0;
  upload = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  open() {}
  setRequestHeader() {}
  send() {
    sent.push(this);
  }
}

beforeEach(() => {
  sent.length = 0;
  Object.defineProperty(globalThis, "XMLHttpRequest", {
    value: FakeXhr,
    configurable: true,
    writable: true,
  });
});

function fileOf(size: number): File {
  const file = new File([], "a.pdf", { type: "application/pdf" });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

it("sets a deadline that grows with the file and covers a slow link", () => {
  void putFileWithProgress("https://s.test/put", fileOf(MB), "application/pdf");
  const small = last().timeout;
  void putFileWithProgress(
    "https://s.test/put",
    fileOf(250 * MB),
    "application/pdf",
  );
  const large = last().timeout;
  expect(small).toBeGreaterThanOrEqual(60_000);
  expect(small).toBeLessThan(5 * 60_000);
  expect(large).toBeGreaterThan(small);
  // 250 MB at half a megabit per second still fits.
  expect(large).toBeGreaterThanOrEqual(((250 * MB) / (64 * 1024)) * 1000);
});

it.each(["ontimeout", "onabort"] as const)(
  "rejects on %s as a network failure",
  async (event) => {
    const put = putFileWithProgress(
      "https://s.test/put",
      fileOf(MB),
      "application/pdf",
    );
    last()[event]?.();
    const error = await put.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TypeError);
    expect(asFileActionError(error).code).toBe("NETWORK");
  },
);
