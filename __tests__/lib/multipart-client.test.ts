/**
 * @vitest-environment node
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  openUpload,
  recordingUploadPath,
  sendMissingParts,
  UploadRequestError,
} from "@/lib/storage/multipart-client";
import {
  presignPartsBodySchema,
  type UploadSessionView,
} from "@/lib/storage/multipart-contract";
import { openUploadBodySchema } from "@/lib/stream/recording-upload-contract";

const FINGERPRINT = "c".repeat(64);
const session = (uploaded: number[] = []): UploadSessionView => ({
  id: "s-1",
  status: "OPEN",
  originalName: "talk.mp4",
  sizeBytes: 50,
  partSizeBytes: 10,
  partCount: 5,
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  uploadedPartNumbers: uploaded,
  rejectReason: null,
  recordingId: null,
  contentFingerprint: FINGERPRINT,
});
const file = new Blob([new Uint8Array(50)]);
const PATH = recordingUploadPath("s-1");

interface Call {
  url: string;
  method: string;
  body: unknown;
}
/** API and R2 in one fetch: presigns answer every asked part; PUTs answer from `putStatus`. */
function fakeFetch(putStatus: (partNumber: number, attempt: number) => number) {
  const calls: Call[] = [];
  const attempts = new Map<number, number>();
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    const body =
      typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    calls.push({ url, method, body });
    if (url.endsWith("/parts")) {
      const { partNumbers } = presignPartsBodySchema.parse(body);
      return Response.json({
        parts: partNumbers.map((n) => ({
          partNumber: n,
          url: `https://r2/part/${n}`,
        })),
      });
    }
    const part = Number(url.split("/").pop());
    const attempt = (attempts.get(part) ?? 0) + 1;
    attempts.set(part, attempt);
    return new Response(null, { status: putStatus(part, attempt) });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return { calls, puts: () => calls.filter((c) => c.method === "PUT") };
}

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

describe("sendMissingParts", () => {
  it("on resume sends only the parts R2 does not hold, and counts the held bytes first", async () => {
    const api = fakeFetch(() => 200);
    const progress: number[] = [];
    await sendMissingParts(PATH, session([1, 3]), file, {
      signal: new AbortController().signal,
      contentFingerprint: FINGERPRINT,
      onProgress: (b) => progress.push(b),
    });
    expect(
      api
        .puts()
        .map((c) => c.url)
        .sort(),
    ).toEqual(["https://r2/part/2", "https://r2/part/4", "https://r2/part/5"]);
    expect(progress[0]).toBe(20);
    expect(progress.at(-1)).toBe(50);
  });

  it("retries a failed part with backoff and then succeeds", async () => {
    const api = fakeFetch((part, attempt) =>
      part === 2 && attempt < 3 ? 503 : 200,
    );
    await sendMissingParts(PATH, session(), file, {
      signal: new AbortController().signal,
      contentFingerprint: FINGERPRINT,
      onProgress: () => undefined,
      backoffMs: 1,
    });
    expect(api.puts().filter((c) => c.url.endsWith("/2"))).toHaveLength(3);
  });

  it("signs a part again after R2 refuses its URL", async () => {
    const api = fakeFetch((part, attempt) =>
      part === 1 && attempt === 1 ? 403 : 200,
    );
    await sendMissingParts(PATH, session([2, 3, 4, 5]), file, {
      signal: new AbortController().signal,
      contentFingerprint: FINGERPRINT,
      onProgress: () => undefined,
      backoffMs: 1,
    });
    expect(api.calls.filter((c) => c.url.endsWith("/parts"))).toHaveLength(2);
  });

  it("gives up on a part R2 refuses for good", async () => {
    fakeFetch((part) => (part === 1 ? 400 : 200));
    await expect(
      sendMissingParts(PATH, session(), file, {
        signal: new AbortController().signal,
        contentFingerprint: FINGERPRINT,
        onProgress: () => undefined,
        backoffMs: 1,
      }),
    ).rejects.toThrow(/refused/);
  });

  /** The presign route answers `status` the first `times` times, then signs every asked part. */
  function throttledPresign(status: number, code: string, times = 1) {
    let presigns = 0;
    global.fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (!url.endsWith("/parts")) return new Response(null, { status: 200 });
      presigns += 1;
      if (presigns <= times) return Response.json({ code }, { status });
      const { partNumbers } = presignPartsBodySchema.parse(
        JSON.parse(String(init.body)),
      );
      return Response.json({
        parts: partNumbers.map((n) => ({
          partNumber: n,
          url: `https://r2/part/${n}`,
        })),
      });
    }) as unknown as typeof fetch;
    return () => presigns;
  }

  it.each([
    [429, "RATE_LIMITED"],
    [408, "not-a-code"],
  ])(
    "backs off and retries a %s from the presign route instead of failing the upload",
    async (status, code) => {
      const presigns = throttledPresign(status, code);
      await expect(
        sendMissingParts(PATH, session(), file, {
          signal: new AbortController().signal,
          contentFingerprint: FINGERPRINT,
          onProgress: () => undefined,
          backoffMs: 1,
        }),
      ).resolves.toBeUndefined();
      expect(presigns()).toBeGreaterThan(1);
    },
  );

  it("fails at once on a presign refusal a retry cannot change", async () => {
    throttledPresign(409, "UPLOAD_CLOSED", Infinity);
    await expect(
      sendMissingParts(PATH, session(), file, {
        signal: new AbortController().signal,
        contentFingerprint: FINGERPRINT,
        onProgress: () => undefined,
        backoffMs: 1,
      }),
    ).rejects.toMatchObject({ code: "UPLOAD_CLOSED", status: 409 });
  });

  it("gives up a stalled part PUT at its deadline and retries it, without a pause", async () => {
    vi.useFakeTimers();
    try {
      const puts: string[] = [];
      let stalled = false;
      global.fetch = vi.fn(async (url: string, init: RequestInit) => {
        if (url.endsWith("/parts")) {
          const { partNumbers } = presignPartsBodySchema.parse(
            JSON.parse(String(init.body)),
          );
          return Response.json({
            parts: partNumbers.map((n) => ({
              partNumber: n,
              url: `https://r2/part/${n}`,
            })),
          });
        }
        puts.push(url);
        if (url.endsWith("/1") && !stalled) {
          stalled = true;
          return new Promise<Response>((_resolve, reject) =>
            init.signal?.addEventListener("abort", () =>
              reject(init.signal?.reason),
            ),
          );
        }
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch;
      const outer = new AbortController();
      const done = sendMissingParts(PATH, session(), file, {
        signal: outer.signal,
        contentFingerprint: FINGERPRINT,
        onProgress: () => undefined,
        backoffMs: 1,
      });
      await vi.advanceTimersByTimeAsync(61_000);
      expect(puts.filter((u) => u.endsWith("/1"))).toHaveLength(2);
      await expect(done).resolves.toBeUndefined();
      expect(outer.signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts no PUT once a pause lands while the part was being signed", async () => {
    const controller = new AbortController();
    const methods: string[] = [];
    let signParts: () => void = () => undefined;
    const signed = new Promise<void>((resolve) => {
      signParts = resolve;
    });
    global.fetch = vi.fn(async (url: string, init: RequestInit) => {
      methods.push(init.method ?? "GET");
      if (url.endsWith("/parts")) {
        await signed;
        const { partNumbers } = presignPartsBodySchema.parse(
          JSON.parse(String(init.body)),
        );
        return Response.json({
          parts: partNumbers.map((n) => ({
            partNumber: n,
            url: `https://r2/part/${n}`,
          })),
        });
      }
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    const done = sendMissingParts(PATH, session(), file, {
      signal: controller.signal,
      contentFingerprint: FINGERPRINT,
      onProgress: () => undefined,
    });
    await new Promise((r) => setTimeout(r, 10));
    controller.abort(new Error("paused"));
    signParts();
    await expect(done).rejects.toThrow("paused");
    expect(methods).not.toContain("PUT");
  });

  it("gives up a stalled part-signing request at its deadline and signs again", async () => {
    vi.useFakeTimers();
    try {
      let presigns = 0;
      global.fetch = vi.fn(async (url: string, init: RequestInit) => {
        if (!url.endsWith("/parts")) return new Response(null, { status: 200 });
        presigns += 1;
        if (presigns === 1) {
          return new Promise<Response>((_resolve, reject) =>
            init.signal?.addEventListener("abort", () =>
              reject(init.signal?.reason),
            ),
          );
        }
        const { partNumbers } = presignPartsBodySchema.parse(
          JSON.parse(String(init.body)),
        );
        return Response.json({
          parts: partNumbers.map((n) => ({
            partNumber: n,
            url: `https://r2/part/${n}`,
          })),
        });
      }) as unknown as typeof fetch;
      const done = sendMissingParts(PATH, session(), file, {
        signal: new AbortController().signal,
        contentFingerprint: FINGERPRINT,
        onProgress: () => undefined,
        backoffMs: 1,
      });
      await vi.advanceTimersByTimeAsync(31_000);
      expect(presigns).toBeGreaterThan(1);
      await expect(done).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("pausing aborts the in-flight PUTs and sends nothing that would close the session", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    global.fetch = vi.fn(async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`);
      if (url.endsWith("/parts")) {
        const { partNumbers } = presignPartsBodySchema.parse(
          JSON.parse(String(init.body)),
        );
        return Response.json({
          parts: partNumbers.map((n) => ({
            partNumber: n,
            url: `https://r2/part/${n}`,
          })),
        });
      }
      controller.abort(new Error("paused"));
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        );
        if (init.signal?.aborted) reject(init.signal.reason);
      });
    }) as unknown as typeof fetch;

    await expect(
      sendMissingParts(PATH, session(), file, {
        signal: controller.signal,
        contentFingerprint: FINGERPRINT,
        onProgress: () => undefined,
      }),
    ).rejects.toThrow("paused");
    expect(calls.some((c) => /DELETE|complete|verify/.test(c))).toBe(false);
  });
});

describe("contract", () => {
  it("the open request parses under the route's schema", async () => {
    const sent: unknown[] = [];
    global.fetch = vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return Response.json(
        { code: "UPLOAD_IN_PROGRESS", uploadId: "s-9" },
        { status: 409 },
      );
    }) as unknown as typeof fetch;
    const error = await openUpload({
      occurrenceId: "occ-1",
      originalName: "talk.mp4",
      sizeBytes: 50,
      attested: true,
      contentFingerprint: FINGERPRINT,
    }).catch((e: unknown) => e);
    expect(openUploadBodySchema.safeParse(sent[0]).success).toBe(true);
    expect(error).toBeInstanceOf(UploadRequestError);
    expect(error).toMatchObject({
      code: "UPLOAD_IN_PROGRESS",
      fields: { uploadId: "s-9" },
    });
  });

  it("every presign request parses under the route's schema, at most 20 parts each", async () => {
    const api = fakeFetch(() => 200);
    const big = { ...session(), sizeBytes: 450, partCount: 45 };
    await sendMissingParts(PATH, big, new Blob([new Uint8Array(450)]), {
      signal: new AbortController().signal,
      contentFingerprint: FINGERPRINT,
      onProgress: () => undefined,
    });
    const presigns = api.calls.filter((c) => c.url.endsWith("/parts"));
    expect(presigns.length).toBeGreaterThan(1);
    for (const p of presigns)
      expect(presignPartsBodySchema.parse(p.body).contentFingerprint).toBe(
        FINGERPRINT,
      );
  });
});
