/**
 * The settings uploaders against their routes' schemas: every body a browser
 * client sends parses under the schema its route parses with, and the client
 * reads the route's success body. The PUT to storage is mocked and `fetch`
 * answers locally; no request leaves the process.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockPut = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => undefined));
vi.mock("@/lib/documents/direct-upload", async () => ({
  ...(await vi.importActual<object>("@/lib/documents/direct-upload")),
  putFileWithProgress: (...a: unknown[]) => mockPut(...a),
}));
const mockProbe = vi.hoisted(() => vi.fn());
vi.mock("@/lib/storage/multipart-client", () => ({
  probeLocalFile: (...a: unknown[]) => mockProbe(...a),
}));

import type { ZodTypeAny } from "zod";

import {
  ImageCommitRequestSchema,
  ImageUploadUrlRequestSchema,
} from "@/lib/storage/image-upload-policy";
import { uploadImage } from "@/lib/storage/image-upload-client";
import {
  IntroVideoCommitRequestSchema,
  IntroVideoUploadUrlRequestSchema,
} from "@/lib/profiles/intro-video-contract";
import {
  IntroVideoUploadError,
  uploadIntroVideo,
} from "@/lib/profiles/intro-video-client";
import {
  CertificateCommitRequestSchema,
  CertificateUploadUrlRequestSchema,
} from "@/lib/profiles/certificate-file-contract";
import { uploadCertificateFile } from "@/lib/profiles/certificate-file-client";

const SIGNED = "https://proj.supabase.co/storage/v1/upload/sign?token=t";
type Route = { schema: ZodTypeAny; respond: unknown; status?: number };
let routes: Record<string, Route> = {};
const seen: Array<{ url: string; body: unknown }> = [];

/** jsdom has no `Response`; the clients read only `ok`, `status` and `json()`. */
const reply = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(),
  json: async () => body,
});

const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
  const body: unknown = init?.body ? JSON.parse(String(init.body)) : null;
  seen.push({ url, body });
  const route = routes[url];
  if (!route) return reply(404, {});
  const parsed = route.schema.safeParse(body);
  if (!parsed.success) {
    return reply(400, { code: "INVALID_INPUT" });
  }
  return reply(route.status ?? 200, route.respond);
});

beforeEach(() => {
  vi.clearAllMocks();
  seen.length = 0;
  routes = {};
  global.fetch = mockFetch as unknown as typeof fetch;
});

const file = (name: string, type: string, size = 2048) =>
  new File([new Uint8Array(size)], name, { type });

describe("image uploaders (display image, cover image)", () => {
  it.each([
    [{ target: "DISPLAY_IMAGE" } as const, "display/u1/k.png"],
    [
      { target: "CONSULTANT_COVER", expertProfileId: "cp1" } as const,
      "covers/cp1/k.png",
    ],
  ])("%j sends bodies both image routes accept", async (subject, path) => {
    routes = {
      "/api/uploads/image/upload-url": {
        schema: ImageUploadUrlRequestSchema,
        respond: { path, signedUrl: SIGNED, token: "t", mimeType: "image/png" },
      },
      "/api/uploads/image/commit": {
        schema: ImageCommitRequestSchema,
        respond: { url: `https://cdn.test/${path}` },
      },
    };
    await expect(
      uploadImage(subject, file("a.png", "image/png"), () => undefined),
    ).resolves.toBe(`https://cdn.test/${path}`);
    expect(seen.map((s) => s.url)).toEqual([
      "/api/uploads/image/upload-url",
      "/api/uploads/image/commit",
    ]);
    expect(seen[1].body).toEqual({ ...subject, path });
  });
});

describe("intro video uploader", () => {
  const okProbe = {
    ok: true,
    videoCodec: "avc1",
    audioCodec: "mp4a",
    durationSeconds: 60,
    width: 1280,
    height: 720,
    fragmented: false,
  };

  it("sends bodies the intro video routes accept and reads the commit", async () => {
    mockProbe.mockResolvedValue(okProbe);
    routes = {
      "/api/consultant/intro-video/upload-url": {
        schema: IntroVideoUploadUrlRequestSchema,
        respond: { path: "intro/cp1/k.mp4", signedUrl: SIGNED, token: "t" },
      },
      "/api/consultant/intro-video/commit": {
        schema: IntroVideoCommitRequestSchema,
        respond: {
          url: "https://cdn.test/intro/cp1/k.mp4",
          durationSeconds: 60,
        },
      },
    };
    const stages: string[] = [];
    await expect(
      uploadIntroVideo(file("intro.mp4", "video/mp4"), (s) =>
        stages.push(s.kind),
      ),
    ).resolves.toEqual({
      url: "https://cdn.test/intro/cp1/k.mp4",
      durationSeconds: 60,
    });
    expect(stages[0]).toBe("checking");
    expect(stages).toContain("uploading");
    expect(stages.at(-1)).toBe("verifying");
    expect(mockPut).toHaveBeenCalledWith(
      SIGNED,
      expect.any(File),
      "video/mp4",
      expect.any(Function),
    );
  });

  it.each([
    [
      "HEVC",
      { ok: false, reason: "UNSUPPORTED_VIDEO_CODEC", codec: "hvc1" },
      "This file is HEVC (H.265). Export it as H.264 MP4.",
    ],
    [
      "a 121 s video",
      { ...okProbe, durationSeconds: 121 },
      "The video is longer than 2 minutes. Trim it and upload it again.",
    ],
    [
      "a video whose length can't be read",
      { ...okProbe, durationSeconds: 0, fragmented: true },
      "We couldn't read how long this video is. Export it again as H.264 MP4 and upload that.",
    ],
  ])(
    "rejects %s in the browser with the fix, before any request",
    async (_label, probe, message) => {
      mockProbe.mockResolvedValue(probe);
      const upload = uploadIntroVideo(
        file("intro.mp4", "video/mp4"),
        () => undefined,
      );
      await expect(upload).rejects.toBeInstanceOf(IntroVideoUploadError);
      await expect(upload).rejects.toThrow(message);
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it("shows the server's refusal and says whether retrying can help", async () => {
    mockProbe.mockResolvedValue(okProbe);
    routes = {
      "/api/consultant/intro-video/upload-url": {
        schema: IntroVideoUploadUrlRequestSchema,
        respond: { path: "intro/cp1/k.mp4", signedUrl: SIGNED, token: "t" },
      },
      "/api/consultant/intro-video/commit": {
        schema: IntroVideoCommitRequestSchema,
        status: 422,
        respond: {
          code: "VIDEO_UNPLAYABLE",
          error: "x",
          reason: "UNSUPPORTED_AUDIO_CODEC",
          codec: "ac-3",
        },
      },
    };
    const error = await uploadIntroVideo(
      file("intro.mp4", "video/mp4"),
      () => undefined,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IntroVideoUploadError);
    expect((error as IntroVideoUploadError).retryable).toBe(false);
    expect((error as Error).message).toBe(
      "Its audio is ac-3. Export it with AAC audio.",
    );
  });
});

describe("certificate file uploader", () => {
  it("sends bodies the certificate routes accept and reads the commit", async () => {
    const base = "/api/user/certifications/c1/file";
    routes = {
      [`${base}/upload-url`]: {
        schema: CertificateUploadUrlRequestSchema,
        respond: {
          uploadUrl: SIGNED,
          storagePath: "certifications/u1/k.pdf",
          mimeType: "application/pdf",
        },
      },
      [`${base}/commit`]: {
        schema: CertificateCommitRequestSchema,
        respond: {
          file: {
            originalName: "aws.pdf",
            mimeType: "application/pdf",
            sizeBytes: 2048,
          },
        },
      },
    };
    await expect(
      uploadCertificateFile(
        "c1",
        file("aws.pdf", "application/pdf"),
        () => undefined,
      ),
    ).resolves.toEqual({
      originalName: "aws.pdf",
      mimeType: "application/pdf",
      sizeBytes: 2048,
    });
    expect(seen[1].body).toEqual({
      originalName: "aws.pdf",
      mimeType: "application/pdf",
      storagePath: "certifications/u1/k.pdf",
    });
  });

  it("refuses a Word file in the browser, naming the certificate types", async () => {
    await expect(
      uploadCertificateFile(
        "c1",
        file("cv.docx", "application/msword"),
        () => undefined,
      ),
    ).rejects.toThrow("Upload a PDF, JPEG, PNG or WebP file.");
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
