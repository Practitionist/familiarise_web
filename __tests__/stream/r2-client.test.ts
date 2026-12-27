/**
 * @vitest-environment node
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import {
  isR2Configured,
  createR2PresignedGetUrl,
  streamMultipartToR2,
  deleteR2Object,
  getR2ObjectRange,
} from "@/lib/storage/r2-client";

describe("lib/storage/r2-client", () => {
  const originalEnv = process.env;
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      R2_S3_ENDPOINT: "https://test-account-123.r2.cloudflarestorage.com",
      R2_ACCESS_KEY_ID: "test-access-key",
      R2_SECRET_ACCESS_KEY: "test-secret-key",
      R2_BUCKET: "familiarise-recordings",
    };
  });

  afterEach(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe("isR2Configured", () => {
    it("returns true when all required R2 credentials are set", () => {
      expect(isR2Configured()).toBe(true);
    });

    it("returns false when any required R2 credential is missing", () => {
      delete process.env.R2_SECRET_ACCESS_KEY;
      expect(isR2Configured()).toBe(false);
    });
  });

  describe("createR2PresignedGetUrl", () => {
    it("creates a valid SigV4 presigned GET URL", () => {
      const url = createR2PresignedGetUrl({
        key: "recordings/2026/03/rec-1.mp4",
        expiresInSeconds: 3600,
      });
      const parsed = new URL(url);
      expect(parsed.origin).toBe(
        "https://test-account-123.r2.cloudflarestorage.com",
      );
      expect(parsed.pathname).toBe(
        "/familiarise-recordings/recordings/2026/03/rec-1.mp4",
      );
      expect(parsed.searchParams.get("X-Amz-Algorithm")).toBe(
        "AWS4-HMAC-SHA256",
      );
      expect(parsed.searchParams.get("X-Amz-Expires")).toBe("3600");
      expect(parsed.searchParams.get("X-Amz-Signature")).toMatch(
        /^[0-9a-f]{64}$/,
      );
    });
  });

  describe("streamMultipartToR2", () => {
    it("uses single PUT when stream fits within a single part", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: { get: () => '"etag-single"' },
        text: async () => "",
      });
      global.fetch = fetchMock as unknown as typeof fetch;

      const chunk = new Uint8Array([10, 20, 30, 40]);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk);
          controller.close();
        },
      });

      const result = await streamMultipartToR2({
        key: "recordings/small.mp4",
        stream,
        contentType: "video/mp4",
      });

      expect(result).toEqual({
        key: "recordings/small.mp4",
        size: 4,
        parts: 1,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(
        "https://test-account-123.r2.cloudflarestorage.com/familiarise-recordings/recordings/small.mp4",
      );
      expect(init.method).toBe("PUT");
    });

    it("executes S3 multipart upload when stream exceeds partSize", async () => {
      const fetchMock = vi
        .fn()
        // 1. CreateMultipartUpload
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () =>
            "<InitiateMultipartUploadResult><UploadId>upload-xyz</UploadId></InitiateMultipartUploadResult>",
        })
        // 2. UploadPart 1
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: { get: (h: string) => (h === "etag" ? '"etag-1"' : null) },
          text: async () => "",
        })
        // 3. UploadPart 2
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: { get: (h: string) => (h === "etag" ? '"etag-2"' : null) },
          text: async () => "",
        })
        // 4. CompleteMultipartUpload
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => "<CompleteMultipartUploadResult/>",
        });
      global.fetch = fetchMock as unknown as typeof fetch;

      const part1 = new Uint8Array(6 * 1024 * 1024);
      const part2 = new Uint8Array(1024);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(part1);
          controller.enqueue(part2);
          controller.close();
        },
      });

      const result = await streamMultipartToR2({
        key: "recordings/large.mp4",
        stream,
        contentType: "video/mp4",
        partSize: 5 * 1024 * 1024,
      });

      expect(result.size).toBe(part1.byteLength + part2.byteLength);
      expect(result.parts).toBe(2);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it("rejects and aborts when CompleteMultipartUpload returns an error inside a 200", async () => {
      const ok = (body: string, etag: string | null = null) => ({
        ok: true,
        status: 200,
        headers: { get: (h: string) => (h === "etag" ? etag : null) },
        text: async () => body,
      });
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          ok(
            "<InitiateMultipartUploadResult><UploadId>u-1</UploadId></InitiateMultipartUploadResult>",
          ),
        )
        .mockResolvedValueOnce(ok("", '"etag-1"'))
        .mockResolvedValueOnce(ok("", '"etag-2"'))
        .mockResolvedValueOnce(
          ok(
            "<Error><Code>InternalError</Code><Message>retry</Message></Error>",
          ),
        )
        .mockResolvedValueOnce(ok(""));
      global.fetch = fetchMock as unknown as typeof fetch;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(6 * 1024 * 1024));
          controller.enqueue(new Uint8Array(1024));
          controller.close();
        },
      });

      await expect(
        streamMultipartToR2({
          key: "recordings/err.mp4",
          stream,
          partSize: 5 * 1024 * 1024,
        }),
      ).rejects.toThrow(/CompleteMultipartUpload error InternalError/);
      expect((fetchMock.mock.calls[4][1] as RequestInit).method).toBe("DELETE");
    });

    it("aborts multipart upload if a part upload fails", async () => {
      const fetchMock = vi
        .fn()
        // 1. CreateMultipartUpload
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () =>
            "<InitiateMultipartUploadResult><UploadId>upload-fail</UploadId></InitiateMultipartUploadResult>",
        })
        // 2. UploadPart 1 fails
        .mockResolvedValueOnce({
          ok: false,
          status: 500,
          statusText: "Internal Server Error",
          text: async () => "InternalError",
        })
        // 3. AbortMultipartUpload
        .mockResolvedValueOnce({
          ok: true,
          status: 204,
          text: async () => "",
        });
      global.fetch = fetchMock as unknown as typeof fetch;

      const part1 = new Uint8Array(6 * 1024 * 1024);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(part1);
          controller.close();
        },
      });

      await expect(
        streamMultipartToR2({
          key: "recordings/fail.mp4",
          stream,
          contentType: "video/mp4",
          partSize: 5 * 1024 * 1024,
        }),
      ).rejects.toThrow(/R2 UploadPart #1 failed/);

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect((fetchMock.mock.calls[2][1] as RequestInit).method).toBe("DELETE");
    });
  });

  describe("streamMultipartToR2 part shaping, cancellation and XML", () => {
    type FetchInit = RequestInit & { body?: Uint8Array };

    /** Answers every R2 call; records each request's init. */
    function r2FetchMock() {
      let part = 0;
      return vi.fn(async (url: string, init: FetchInit) => {
        if (init.method === "POST" && url.includes("uploads")) {
          return {
            ok: true,
            status: 200,
            text: async (): Promise<string> =>
              "<InitiateMultipartUploadResult><UploadId>u-1</UploadId></InitiateMultipartUploadResult>",
          };
        }
        if (init.method === "POST") {
          return {
            ok: true,
            status: 200,
            text: async (): Promise<string> =>
              "<CompleteMultipartUploadResult/>",
          };
        }
        part += 1;
        return {
          ok: true,
          status: 200,
          headers: {
            get: (h: string) => (h === "etag" ? `"etag-${part}&<x>"` : null),
          },
          text: async (): Promise<string> => "",
        };
      });
    }

    const partBodies = (fetchMock: Mock) =>
      fetchMock.mock.calls
        .filter(
          ([url, init]) => init.method === "PUT" && /partNumber=/.test(url),
        )
        .map(([, init]) => (init as FetchInit).body as Uint8Array);

    it("uploads a full part as soon as it is buffered once multipart has started", async () => {
      const fetchMock = r2FetchMock();
      global.fetch = fetchMock as unknown as typeof fetch;
      const pushes = [new Uint8Array(5), new Uint8Array(3), new Uint8Array(2)];
      const callsBeforeRead: number[] = [];
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            callsBeforeRead.push(fetchMock.mock.calls.length);
            const next = pushes.shift();
            if (next) controller.enqueue(next);
            else controller.close();
          },
        },
        // Pull only on an actual read, so the count reflects the upload loop.
        { highWaterMark: 0 },
      );

      const result = await streamMultipartToR2({
        key: "recordings/k.mp4",
        stream,
        partSize: 4,
      });

      // After the 3-byte chunk, 4 bytes are buffered: part 2 goes before the next read.
      expect(callsBeforeRead[2]).toBe(3);
      expect(result).toEqual({ key: "recordings/k.mp4", size: 10, parts: 3 });
      // R2 requires every non-final part to be the same size.
      expect(partBodies(fetchMock).map((b) => b.byteLength)).toEqual([4, 4, 2]);
    });

    it("sends each part as a view over its buffer instead of a copy", async () => {
      const fetchMock = r2FetchMock();
      global.fetch = fetchMock as unknown as typeof fetch;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(9));
          controller.close();
        },
      });

      await streamMultipartToR2({ key: "k.mp4", stream, partSize: 4 });

      const [first] = partBodies(fetchMock);
      expect(first.byteLength).toBe(4);
      expect(first.buffer.byteLength).toBeGreaterThan(first.byteLength);
    });

    it("passes the caller's signal to every upload request", async () => {
      const fetchMock = r2FetchMock();
      global.fetch = fetchMock as unknown as typeof fetch;
      const controller = new AbortController();
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(9));
          c.close();
        },
      });

      await streamMultipartToR2({
        key: "k.mp4",
        stream,
        partSize: 4,
        signal: controller.signal,
      });

      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(5);
      for (const [, init] of fetchMock.mock.calls) {
        expect((init as FetchInit).signal).toBe(controller.signal);
      }
    });

    it("aborts the upload with its own deadline after the caller's signal fired", async () => {
      const controller = new AbortController();
      const fetchMock = vi.fn(async (url: string, init: FetchInit) => {
        if (init.method === "POST" && url.includes("uploads")) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              "<InitiateMultipartUploadResult><UploadId>u-1</UploadId></InitiateMultipartUploadResult>",
          };
        }
        if (init.method === "PUT") {
          controller.abort();
          throw new DOMException("aborted", "AbortError");
        }
        return { ok: true, status: 204, text: async () => "" };
      });
      global.fetch = fetchMock as unknown as typeof fetch;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(9));
          c.close();
        },
      });

      await expect(
        streamMultipartToR2({
          key: "k.mp4",
          stream,
          partSize: 4,
          signal: controller.signal,
        }),
      ).rejects.toThrow("aborted");

      const abortCall = fetchMock.mock.calls.find(
        ([, init]) => init.method === "DELETE",
      );
      expect(abortCall).toBeDefined();
      const abortSignal = (abortCall?.[1] as FetchInit).signal;
      expect(abortSignal).toBeInstanceOf(AbortSignal);
      expect(abortSignal).not.toBe(controller.signal);
      expect(abortSignal?.aborted).toBe(false);
    });

    it("stops a stalled source read even when underlying cancellation never settles", async () => {
      const controller = new AbortController();
      const canceled = vi.fn(() => new Promise<void>(() => undefined));
      const stream = new ReadableStream<Uint8Array>({ cancel: canceled });
      const fetchMock = r2FetchMock();
      global.fetch = fetchMock as unknown as typeof fetch;
      const upload = streamMultipartToR2({
        key: "stalled.mp4",
        stream,
        signal: controller.signal,
      });
      const outcome = upload.then(
        () => ({ error: null }),
        (error: unknown) => ({ error }),
      );
      controller.abort(new Error("deadline"));
      await expect(outcome).resolves.toEqual({
        error: controller.signal.reason,
      });
      expect(canceled).toHaveBeenCalledWith(controller.signal.reason);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("aborts an open multipart upload when its source stalls, without completing it", async () => {
      const controller = new AbortController();
      const fetchMock = r2FetchMock();
      global.fetch = fetchMock as unknown as typeof fetch;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(9));
        },
      });
      const upload = streamMultipartToR2({
        key: "stalled-parts.mp4",
        stream,
        partSize: 4,
        signal: controller.signal,
      });
      const outcome = upload.then(
        () => ({ error: null }),
        (error: unknown) => ({ error }),
      );
      await new Promise(setImmediate);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      controller.abort(new Error("deadline"));
      await expect(outcome).resolves.toEqual({
        error: controller.signal.reason,
      });
      expect(
        fetchMock.mock.calls.some(([, init]) => init.method === "DELETE"),
      ).toBe(true);
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) => init.method === "POST" && !url.includes("uploads"),
        ),
      ).toBe(false);
    });

    it("XML-escapes part ETags in CompleteMultipartUpload", async () => {
      const fetchMock = r2FetchMock();
      global.fetch = fetchMock as unknown as typeof fetch;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(5));
          c.close();
        },
      });

      await streamMultipartToR2({ key: "k.mp4", stream, partSize: 4 });

      const complete = fetchMock.mock.calls.find(
        ([url, init]) => init.method === "POST" && !url.includes("uploads"),
      );
      const xml = Buffer.from(
        (complete?.[1] as FetchInit).body as Uint8Array,
      ).toString("utf8");
      expect(xml).toContain("<ETag>&quot;etag-1&amp;&lt;x&gt;&quot;</ETag>");
    });
  });

  describe("getR2ObjectRange", () => {
    /** A body that counts every chunk pulled from it and whether it was cancelled. */
    function trackedBody(bytes: Uint8Array) {
      const seen = { pulls: 0, cancelled: false };
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            seen.pulls += 1;
            controller.enqueue(bytes);
            controller.close();
          },
          cancel() {
            seen.cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return { stream, seen };
    }
    const answer = (
      status: number,
      bytes: Uint8Array,
      headers: Record<string, string> = {},
    ) => {
      const body = trackedBody(bytes);
      global.fetch = vi.fn(
        async () => new Response(body.stream, { status, headers }),
      ) as unknown as typeof fetch;
      return body.seen;
    };
    const read = () =>
      getR2ObjectRange({
        key: "recordings/a.mp4",
        start: 100,
        endInclusive: 107,
      });

    it("returns a 206's bytes and sends the range", async () => {
      const seen = answer(206, Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]), {
        "content-length": "8",
      });
      await expect(read()).resolves.toEqual(
        Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]),
      );
      expect(seen.pulls).toBe(1);
      const [, init] = vi.mocked(global.fetch, { deep: true }).mock.calls[0]!;
      expect((init?.headers as Record<string, string>).range).toBe(
        "bytes=100-107",
      );
    });

    it("refuses a 200 (range ignored) without reading the body", async () => {
      const seen = answer(200, new Uint8Array(1024), {
        "content-length": "1024",
      });
      await expect(read()).rejects.toThrow(/ignored the range/);
      expect(seen.pulls).toBe(0);
      expect(seen.cancelled).toBe(true);
    });

    it("refuses a 206 whose content-length exceeds the range without reading it", async () => {
      const seen = answer(206, new Uint8Array(9), { "content-length": "9" });
      await expect(read()).rejects.toThrow(/more than the 8 bytes/);
      expect(seen.pulls).toBe(0);
      expect(seen.cancelled).toBe(true);
    });

    it("refuses a 206 with no content-length that streams more than the range", async () => {
      answer(206, new Uint8Array(4096));
      await expect(read()).rejects.toThrow(/more than the 8 bytes/);
    });
  });

  describe("deleteR2Object", () => {
    const respond = (status: number, body = "") =>
      vi.fn().mockResolvedValue({
        ok: status < 300,
        status,
        statusText: status < 300 ? "No Content" : "Not Found",
        text: async () => body,
      }) as unknown as typeof fetch;

    it("returns success on 204", async () => {
      global.fetch = respond(204);
      expect(await deleteR2Object({ key: "recordings/exists.mp4" })).toEqual({
        success: true,
      });
    });

    it("counts only NoSuchKey as already gone", async () => {
      global.fetch = respond(404, "<Error><Code>NoSuchKey</Code></Error>");
      expect(await deleteR2Object({ key: "recordings/missing.mp4" })).toEqual({
        success: true,
        notFound: true,
      });
    });

    it("fails a 404 for a missing bucket or with no error code", async () => {
      global.fetch = respond(404, "<Error><Code>NoSuchBucket</Code></Error>");
      const noBucket = await deleteR2Object({ key: "recordings/a.mp4" });
      expect(noBucket.success).toBe(false);
      expect(noBucket.notFound).toBeUndefined();
      expect(noBucket.error).toMatch(/NoSuchBucket/);

      global.fetch = respond(404);
      expect(await deleteR2Object({ key: "recordings/b.mp4" })).toMatchObject({
        success: false,
      });
    });
  });
});
