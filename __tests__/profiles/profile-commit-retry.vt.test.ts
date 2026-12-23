/**
 * The certificate file and intro video commits answer a repeated grant with
 * the committed file, so a commit that gets no answer or a 5xx is sent once
 * more with the same grant; a 4xx is a definite refusal and is not resent.
 * The PUT to storage and the local probe are mocked; `fetch` answers locally.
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

import { uploadCertificateFile } from "@/lib/profiles/certificate-file-client";
import {
  IntroVideoUploadError,
  uploadIntroVideo,
} from "@/lib/profiles/intro-video-client";

const SIGNED = "https://proj.supabase.co/storage/v1/upload/sign?token=t";
const CERT_FILE = {
  originalName: "aws.pdf",
  mimeType: "application/pdf",
  sizeBytes: 2048,
};
const VIDEO = { url: "https://cdn.test/intro/cp1/k.mp4", durationSeconds: 60 };

/** jsdom has no `Response`; the clients read only `ok`, `status` and `json()`. */
const reply = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: async () => body,
  }) as Response;

type Answer = Response | "network";
const commitAnswers: Answer[] = [];
const commitBodies: unknown[] = [];
let committed: unknown;
const CERT_GRANT = "certifications/u1/c1/k.pdf";
const VIDEO_GRANT = "intro/cp1/k.mp4";
const COMMIT_ROUTES = new Set([
  "/api/user/certifications/c1/file/commit",
  "/api/consultant/intro-video/commit",
]);

beforeEach(() => {
  vi.clearAllMocks();
  commitAnswers.length = 0;
  commitBodies.length = 0;
  mockProbe.mockResolvedValue({
    ok: true,
    videoCodec: "avc1",
    audioCodec: "mp4a",
    durationSeconds: 60,
    width: 1280,
    height: 720,
    fragmented: false,
  });
  global.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const href = String(url);
    if (href === "/api/user/certifications/c1/file/upload-url") {
      return reply(200, {
        uploadUrl: SIGNED,
        storagePath: CERT_GRANT,
        mimeType: "application/pdf",
      });
    }
    if (href === "/api/consultant/intro-video/upload-url") {
      return reply(200, {
        path: VIDEO_GRANT,
        signedUrl: SIGNED,
        token: "t",
      });
    }
    // Anything but a POST to a commit route is a request no client should send.
    if (!COMMIT_ROUTES.has(href) || init?.method !== "POST") {
      return reply(404, { code: "NOT_FOUND", error: "x" });
    }
    commitBodies.push(JSON.parse(String(init.body)));
    const next = commitAnswers.shift() ?? reply(200, committed);
    if (next === "network") throw new TypeError("Failed to fetch");
    return next;
  }) as typeof fetch;
});

const certificate = () => {
  committed = { file: CERT_FILE };
  return uploadCertificateFile(
    "c1",
    new File([new Uint8Array(2048)], "aws.pdf", { type: "application/pdf" }),
    () => undefined,
  );
};
const introVideo = () => {
  committed = VIDEO;
  return uploadIntroVideo(
    new File([new Uint8Array(2048)], "intro.mp4", { type: "video/mp4" }),
    () => undefined,
  );
};

describe.each([
  ["certificate file", certificate, CERT_FILE, { storagePath: CERT_GRANT }],
  ["intro video", introVideo, VIDEO, { path: VIDEO_GRANT }],
])("%s commit", (_name, run, result, grant) => {
  it("resends the same grant after no answer and answers the committed file", async () => {
    commitAnswers.push("network");
    await expect(run()).resolves.toEqual(result);
    expect(commitBodies).toEqual([
      expect.objectContaining(grant),
      expect.objectContaining(grant),
    ]);
  });

  it("resends the same grant after a 5xx and answers the committed file", async () => {
    commitAnswers.push(reply(503, { code: "STORAGE_UNAVAILABLE" }));
    await expect(run()).resolves.toEqual(result);
    expect(commitBodies).toEqual([
      expect.objectContaining(grant),
      expect.objectContaining(grant),
    ]);
  });

  it("does not resend a 4xx refusal", async () => {
    commitAnswers.push(reply(409, { code: "SUPERSEDED", error: "x" }));
    await expect(run()).rejects.toThrow();
    expect(commitBodies).toHaveLength(1);
  });

  it("resends only once", async () => {
    commitAnswers.push(reply(502, {}), reply(502, {}));
    await expect(run()).rejects.toThrow();
    expect(commitBodies).toHaveLength(2);
  });
});

it("a certificate commit refused on the resend keeps the certificate type copy", async () => {
  commitAnswers.push(
    "network",
    reply(415, { code: "UNSUPPORTED_FILE_TYPE", error: "x" }),
  );
  await expect(certificate()).rejects.toThrow(
    "Upload a PDF, JPEG, PNG or WebP file.",
  );
});

it("an intro video commit refused on the resend keeps the server's reason", async () => {
  commitAnswers.push(
    reply(500, { code: "SERVER_ERROR", error: "x" }),
    reply(422, {
      code: "VIDEO_UNPLAYABLE",
      error: "x",
      reason: "UNSUPPORTED_AUDIO_CODEC",
      codec: "ac-3",
    }),
  );
  const error = await introVideo().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(IntroVideoUploadError);
  expect((error as Error).message).toBe(
    "Its audio is ac-3. Export it with AAC audio.",
  );
});
