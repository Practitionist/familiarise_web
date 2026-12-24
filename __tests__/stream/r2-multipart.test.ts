/**
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  abortR2MultipartUpload,
  completeR2MultipartUpload,
  createR2MultipartUpload,
  createR2PresignedUploadPartUrl,
  listR2MultipartParts,
  R2NoSuchUploadError,
} from "@/lib/storage/r2-client";

const originalEnv = process.env;
const originalFetch = global.fetch;

beforeEach(() => {
  process.env = {
    ...originalEnv,
    R2_S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
    R2_ACCESS_KEY_ID: "key",
    R2_SECRET_ACCESS_KEY: "secret",
    R2_BUCKET: "familiarise-recordings",
  };
});

afterEach(() => {
  process.env = originalEnv;
  global.fetch = originalFetch;
});

const xml = (status: number, body: string) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: "",
  text: async () => body,
});

describe("createR2PresignedUploadPartUrl", () => {
  it("signs content-length, with the part number and upload id in the canonical query", () => {
    const url = new URL(
      createR2PresignedUploadPartUrl({
        key: "recordings/r-1/upload-s-1.mp4",
        uploadId: "up/1+x",
        partNumber: 7,
        contentLength: 16_777_216,
        expiresInSeconds: 3600,
        now: new Date("2026-11-29T10:00:00Z"),
      }),
    );
    expect(url.pathname).toBe(
      "/familiarise-recordings/recordings/r-1/upload-s-1.mp4",
    );
    expect(url.searchParams.get("partNumber")).toBe("7");
    expect(url.searchParams.get("uploadId")).toBe("up/1+x");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;host",
    );
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes the signature when the byte count changes", () => {
    const sign = (contentLength: number) =>
      new URL(
        createR2PresignedUploadPartUrl({
          key: "k.mp4",
          uploadId: "u",
          partNumber: 1,
          contentLength,
          expiresInSeconds: 60,
          now: new Date("2026-11-29T10:00:00Z"),
        }),
      ).searchParams.get("X-Amz-Signature");
    expect(sign(100)).not.toBe(sign(101));
  });
});

describe("multipart calls", () => {
  it("creates an upload on the named bucket and returns its id", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        xml(
          200,
          "<InitiateMultipartUploadResult><UploadId>u-9</UploadId></InitiateMultipartUploadResult>",
        ),
      );
    global.fetch = fetchMock as unknown as typeof fetch;
    await expect(
      createR2MultipartUpload({
        key: "p/a.mp4",
        bucket: "products",
        contentType: "video/mp4",
      }),
    ).resolves.toBe("u-9");
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      "/products/p/a.mp4?uploads=",
    );
  });

  it("pages ListParts until R2 says the listing is complete", async () => {
    const part = (n: number) =>
      `<Part><PartNumber>${n}</PartNumber><ETag>&quot;e${n}&quot;</ETag><Size>${n * 10}</Size></Part>`;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        xml(
          200,
          `<ListPartsResult><IsTruncated>true</IsTruncated><NextPartNumberMarker>2</NextPartNumberMarker>${part(1)}${part(2)}</ListPartsResult>`,
        ),
      )
      .mockResolvedValueOnce(
        xml(
          200,
          `<ListPartsResult><IsTruncated>false</IsTruncated>${part(3)}</ListPartsResult>`,
        ),
      );
    global.fetch = fetchMock as unknown as typeof fetch;

    const parts = await listR2MultipartParts({ key: "k.mp4", uploadId: "u" });

    expect(parts).toEqual([
      { partNumber: 1, size: 10, etag: '"e1"' },
      { partNumber: 2, size: 20, etag: '"e2"' },
      { partNumber: 3, size: 30, etag: '"e3"' },
    ]);
    expect(String(fetchMock.mock.calls[1][0])).toContain(
      "part-number-marker=2",
    );
  });

  it("refuses a page marker that does not advance", async () => {
    const page = xml(
      200,
      "<ListPartsResult><IsTruncated>true</IsTruncated><NextPartNumberMarker>1</NextPartNumberMarker></ListPartsResult>",
    );
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce(page) as unknown as typeof fetch;
    await expect(
      listR2MultipartParts({ key: "k.mp4", uploadId: "u" }),
    ).rejects.toThrow(/did not advance/);
  });

  it("propagates a body read that fails after a 200 instead of answering no parts", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "",
      text: async () => {
        throw new Error("socket hang up");
      },
    }) as unknown as typeof fetch;
    await expect(
      listR2MultipartParts({ key: "k.mp4", uploadId: "u" }),
    ).rejects.toThrow(/socket hang up/);
  });

  it("answers a complete, empty listing with no parts", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValue(
        xml(
          200,
          "<ListPartsResult><IsTruncated>false</IsTruncated></ListPartsResult>",
        ),
      ) as unknown as typeof fetch;
    await expect(
      listR2MultipartParts({ key: "k.mp4", uploadId: "u" }),
    ).resolves.toEqual([]);
  });

  it.each([
    ["ListParts", () => listR2MultipartParts({ key: "k.mp4", uploadId: "u" })],
    [
      "CompleteMultipartUpload",
      () =>
        completeR2MultipartUpload({ key: "k.mp4", uploadId: "u", parts: [] }),
    ],
  ])("%s answers NoSuchUpload with its own error", async (_name, run) => {
    global.fetch = vi
      .fn()
      .mockResolvedValue(
        xml(404, "<Error><Code>NoSuchUpload</Code></Error>"),
      ) as unknown as typeof fetch;
    await expect(run()).rejects.toBeInstanceOf(R2NoSuchUploadError);
  });

  it("abort reports a missing upload as done and a refusal as a failure", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        xml(404, "<Error><Code>NoSuchUpload</Code></Error>"),
      )
      .mockResolvedValueOnce(xml(500, "boom"))
      .mockResolvedValueOnce(
        xml(404, "<Error><Code>NoSuchBucket</Code></Error>"),
      ) as unknown as typeof fetch;
    await expect(
      abortR2MultipartUpload({ key: "k.mp4", uploadId: "u" }),
    ).resolves.toEqual({ success: true, notFound: true });
    await expect(
      abortR2MultipartUpload({ key: "k.mp4", uploadId: "u" }),
    ).resolves.toMatchObject({ success: false });
    // A missing bucket confirms nothing about the upload.
    await expect(
      abortR2MultipartUpload({ key: "k.mp4", uploadId: "u" }),
    ).resolves.toMatchObject({ success: false });
  });

  it("abort sends the caller's signal, and its own deadline when given none", async () => {
    const fetchMock = vi.fn().mockResolvedValue(xml(204, ""));
    global.fetch = fetchMock as unknown as typeof fetch;
    const caller = new AbortController();

    await abortR2MultipartUpload({
      key: "k.mp4",
      uploadId: "u",
      signal: caller.signal,
    });
    await abortR2MultipartUpload({ key: "k.mp4", uploadId: "u" });

    const signals = fetchMock.mock.calls.map(
      ([, init]) => (init as RequestInit).signal,
    );
    expect(signals[0]).toBe(caller.signal);
    expect(signals[1]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).not.toBe(caller.signal);
  });

  it("abort answers an aborted signal as a failure, not a throw", async () => {
    global.fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    ) as unknown as typeof fetch;
    const caller = new AbortController();

    const pending = abortR2MultipartUpload({
      key: "k.mp4",
      uploadId: "u",
      signal: caller.signal,
    });
    caller.abort();

    await expect(pending).resolves.toMatchObject({ success: false });
  });
});
