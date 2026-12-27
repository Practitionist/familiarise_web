/**
 * The video controls against the routes' own schemas: the seller's download
 * switch sends a body the PATCH schema takes, a large video goes up in parts
 * through the product session routes and is verified by the commit route, an
 * HEVC file is refused in the browser before any request, a resume takes only
 * the bytes the session was opened with, and the buyer's
 * Play control reads the play route's answer, hides Download unless the
 * expert allows it, and points a paid buyer whose video won't play to support.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";

import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// Parts start above 8 bytes here, so a fixture-sized MP4 takes the multipart path.
vi.mock("@/lib/digital-products/constants", async () => ({
  ...(await vi.importActual<typeof import("@/lib/digital-products/constants")>(
    "@/lib/digital-products/constants",
  )),
  DIGITAL_PRODUCT_MULTIPART_THRESHOLD_BYTES: 8,
}));

import { ProductFilesManager } from "@/components/offerings/editor/ProductFilesManager";
import { BuyerFileList } from "@/components/digital-products/BuyerFileList";
import {
  assetCommitResponseSchema,
  assetPlaybackSchema,
  assetUploadRequestSchema,
  assetUploadResponseSchema,
  updateDigitalProductSchema,
} from "@/schemas/digital-products";
import { fingerprintLocalFile } from "@/lib/storage/multipart-client";
import {
  cancelResultSchema,
  completeResultSchema,
  presignPartsBodySchema,
  uploadSessionSchema,
} from "@/lib/storage/multipart-contract";

import { audio, concat, ftyp, mdat, moov, video } from "../fixtures/mp4";

// jsdom has no SubtleCrypto; the fingerprint digests through Node's.
Object.defineProperty(globalThis, "crypto", {
  configurable: true,
  value: webcrypto,
});

interface Sent {
  method: string;
  url: string;
  body: unknown;
}
const sent: Sent[] = [];
const reply = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => body,
});

/** `contentFingerprint` is what the session row holds: the reserve's, or this one for a session read back. */
function mockApi(fileSize: number, contentFingerprint: string | null = null) {
  sent.length = 0;
  const session = {
    id: "mu_1",
    status: "OPEN",
    originalName: "lesson.mp4",
    sizeBytes: fileSize,
    partSizeBytes: 16 * 1024 * 1024,
    partCount: 1,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    uploadedPartNumbers: [],
    rejectReason: null,
    recordingId: null,
    contentFingerprint,
  };
  global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    sent.push({ method, url, body });
    if (method === "PUT") return reply(null);
    if (url.endsWith("/upload-url")) {
      return reply(
        assetUploadResponseSchema.parse({
          data: {
            kind: "multipart",
            assetId: "as_9",
            session: {
              ...session,
              contentFingerprint: body.contentFingerprint,
            },
          },
        }),
        201,
      );
    }
    if (url.endsWith("/upload/parts")) {
      return reply({ parts: [{ partNumber: 1, url: "https://r2/part/1" }] });
    }
    if (url.endsWith("/upload/complete")) {
      return reply(completeResultSchema.parse({ status: "ASSEMBLED" }));
    }
    if (url.endsWith("/commit")) {
      return reply(
        assetCommitResponseSchema.parse({
          data: { status: "VERIFIED", reason: null },
        }),
      );
    }
    if (url.endsWith("/upload") && method === "GET") {
      return reply(uploadSessionSchema.parse(session));
    }
    if (url.endsWith("/upload") && method === "DELETE") {
      return reply(cancelResultSchema.parse({ status: "ABORTED" }));
    }
    if (url.endsWith("/play")) {
      return reply(
        assetPlaybackSchema.parse({
          url: "https://r2/products/as_9.mp4?sig=1",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );
    }
    return reply({ data: { id: "dp_1" } });
  }) as unknown as typeof fetch;
}

const onChanged = vi.fn(async () => undefined);
const renderManager = (allowVideoDownload = false) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProductFilesManager
        productId="dp_1"
        category="VIDEO"
        allowVideoDownload={allowVideoDownload}
        isPublished={false}
        buyerCount={0}
        sections={[]}
        assets={[]}
        onChanged={onChanged}
      />
    </QueryClientProvider>,
  );
const mp4Bytes = (codec = "avc1") =>
  concat(ftyp(), moov(video(codec), audio()), mdat(32));
const mp4 = (codec = "avc1") =>
  new File([mp4Bytes(codec)], "lesson.mp4", { type: "video/mp4" });
/** The same name and size as `mp4()`, with its last byte changed. */
const reExported = () => {
  const bytes = mp4Bytes();
  bytes[bytes.length - 1] = (bytes[bytes.length - 1]! + 1) % 256;
  return new File([bytes], "lesson.mp4", { type: "video/mp4" });
};
const PART_SIZE = 16 * 1024 * 1024;
const MISMATCH = /different from the one this upload was started with/;
const pendingVideo = (sizeBytes: number) => ({
  id: "as_9",
  lineageId: "as_9",
  originalName: "lesson.mp4",
  displayName: "lesson.mp4",
  mimeType: "video/mp4",
  sizeBytes,
  durationSeconds: null,
  order: 0,
  sectionId: null,
  version: 1,
  status: "PENDING" as const,
  rejectReason: null,
  verifiedAt: null,
  createdAt: "2026-11-29T06:00:00Z",
  multipartUpload: { status: "OPEN" as const },
});

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: webcrypto,
  });
});

/** Counts the SHA-256 digests the fingerprint takes; the local checks hash nothing. */
function countDigests() {
  const digest = vi.fn((algorithm: string, data: Uint8Array<ArrayBuffer>) =>
    webcrypto.subtle.digest(algorithm, data),
  );
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: { subtle: { digest } },
  });
  return digest;
}

describe("seller controls", () => {
  it("states the limits and sends the download switch as the PATCH schema takes it", async () => {
    mockApi(0);
    renderManager();
    expect(
      screen.getByText(
        "MP4 (H.264 video, AAC audio) · up to 2 GB each, 10 GB and 20 files in all",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Without it, buyers can only watch the videos in the app.",
      ),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("switch", {
        name: "Allow buyers to download the video files",
      }),
    );
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      method: "PATCH",
      url: "/api/digital-products/dp_1",
    });
    expect(updateDigitalProductSchema.parse(sent[0].body)).toEqual({
      allowVideoDownload: true,
    });
  });

  it("uploads a large video in parts through the product session routes, then commits it", async () => {
    const file = mp4();
    mockApi(file.size);
    renderManager();
    fireEvent.change(screen.getByLabelText(/add files/i), {
      target: { files: [file] },
    });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(
      assetUploadRequestSchema.parse(
        sent.find((s) => s.url.endsWith("/upload-url"))?.body,
      ),
    ).toEqual({
      fileName: "lesson.mp4",
      mimeType: "video/mp4",
      sizeBytes: file.size,
      contentFingerprint: await fingerprintLocalFile(file, PART_SIZE),
    });
    const parts = sent.filter((s) => s.url.endsWith("/parts"));
    expect(parts).toHaveLength(1);
    for (const p of parts) {
      expect(presignPartsBodySchema.parse(p.body).contentFingerprint).toBe(
        await fingerprintLocalFile(file, PART_SIZE),
      );
    }
    expect(
      sent.map(
        (s) =>
          `${s.method} ${s.url.replace("/api/digital-products/dp_1/assets", "")}`,
      ),
    ).toEqual([
      "POST /upload-url",
      "POST /as_9/upload/parts",
      "PUT https://r2/part/1",
      "POST /as_9/upload/complete",
      "POST /as_9/commit",
    ]);
  });

  it("refuses a video over 2 GB without reading it for the fingerprint or reserving it", async () => {
    mockApi(0);
    const digest = countDigests();
    renderManager();
    const file = mp4();
    Object.defineProperty(file, "size", { value: 2 * 1024 ** 3 + 1 });
    fireEvent.change(screen.getByLabelText(/add files/i), {
      target: { files: [file] },
    });
    await waitFor(() =>
      expect(
        screen.getByText(
          "Files must be between 1 byte and 2 GB. Export a smaller file, or split it.",
        ),
      ).toBeTruthy(),
    );
    expect(digest).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it("refuses a file of another type without reading it for the fingerprint or reserving it", async () => {
    mockApi(0);
    const digest = countDigests();
    renderManager();
    fireEvent.change(screen.getByLabelText(/add files/i), {
      target: {
        files: [
          new File([mp4Bytes()], "lesson.mov", { type: "video/quicktime" }),
        ],
      },
    });
    await waitFor(() =>
      expect(screen.getByText(/This file type isn't supported/)).toBeTruthy(),
    );
    expect(digest).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it("refuses an HEVC video in the browser with the fix, before any request", async () => {
    mockApi(0);
    renderManager();
    fireEvent.change(screen.getByLabelText(/add files/i), {
      target: { files: [mp4("hvc1")] },
    });
    await waitFor(() =>
      expect(
        screen.getByText("This file is HEVC (H.265). Export it as H.264 MP4."),
      ).toBeTruthy(),
    );
    expect(sent).toHaveLength(0);
  });
});

it("shows a video left uploading as paused after a reload, and cancels it through the session route", async () => {
  mockApi(64 * 1024 * 1024);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProductFilesManager
        productId="dp_1"
        category="VIDEO"
        allowVideoDownload={false}
        isPublished={false}
        buyerCount={0}
        sections={[]}
        assets={[pendingVideo(64 * 1024 * 1024)]}
        onChanged={onChanged}
      />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByText("Paused at 0%")).toBeTruthy());
  // A resumed file is not listed twice, and offers no Verify.
  expect(screen.queryByText("Verify")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Cancel lesson.mp4" }));
  await waitFor(() =>
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([
      "GET /api/digital-products/dp_1/assets/as_9/upload",
      "DELETE /api/digital-products/dp_1/assets/as_9/upload",
    ]),
  );
});

it("refuses to resume a same-name, same-size file with other bytes, then resumes the original", async () => {
  const original = mp4();
  mockApi(original.size, await fingerprintLocalFile(original, PART_SIZE));
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <ProductFilesManager
        productId="dp_1"
        category="VIDEO"
        allowVideoDownload={false}
        isPublished={false}
        buyerCount={0}
        sections={[]}
        assets={[pendingVideo(original.size)]}
        onChanged={onChanged}
      />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByText("Paused at 0%")).toBeTruthy());
  const picker = container.querySelector<HTMLInputElement>(
    'input[type="file"][aria-hidden="true"]',
  );
  if (!picker) throw new Error("no resume picker");

  fireEvent.change(picker, { target: { files: [reExported()] } });
  await waitFor(() => expect(screen.getByText(MISMATCH)).toBeTruthy());
  expect(sent.some((s) => s.url.endsWith("/parts"))).toBe(false);
  expect(
    screen.getByRole("button", { name: "Cancel lesson.mp4" }),
  ).toBeTruthy();

  fireEvent.change(picker, { target: { files: [original] } });
  await waitFor(() =>
    expect(sent.some((s) => s.url.endsWith("/commit"))).toBe(true),
  );
  expect(
    sent.map(
      (s) =>
        `${s.method} ${s.url.replace("/api/digital-products/dp_1/assets", "")}`,
    ),
  ).toEqual([
    "GET /as_9/upload",
    "GET /as_9/upload",
    "POST /as_9/upload/parts",
    "PUT https://r2/part/1",
    "POST /as_9/upload/complete",
    "POST /as_9/commit",
  ]);
});

describe("buyer Play control", () => {
  const file = {
    id: "as_9",
    name: "Lesson 1.mp4",
    sizeBytes: 1000,
    video: { durationSeconds: 12 * 60 },
    downloadable: false,
    badge: null,
    updatedAt: null,
    sectionId: null,
  };

  it("plays from the play route's answer and offers no Download unless allowed", async () => {
    mockApi(0);
    const { rerender } = render(
      <BuyerFileList
        productId="dp_1"
        files={[file]}
        removed={[]}
        sections={[]}
        free={false}
        refundable={false}
      />,
    );
    expect(screen.getByText("12 min")).toBeTruthy();
    expect(screen.queryByLabelText("Download Lesson 1.mp4")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Play Lesson 1.mp4" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(
        within(dialog).getByLabelText("Lesson 1.mp4").getAttribute("src"),
      ).toBe("https://r2/products/as_9.mp4?sig=1"),
    );
    expect(sent.map((s) => s.url)).toEqual([
      "/api/digital-products/dp_1/assets/as_9/play",
    ]);

    rerender(
      <BuyerFileList
        productId="dp_1"
        files={[{ ...file, downloadable: true }]}
        removed={[]}
        sections={[]}
        free={false}
        refundable={false}
      />,
    );
    expect(screen.getByLabelText("Download Lesson 1.mp4")).toBeTruthy();
  });

  it("points a paid buyer whose video won't play to support for a refund, and a free claim not", async () => {
    /** Plays the video, fails it twice (the player retries once), and reads the dialog. */
    const unplayable = async (free: boolean) => {
      mockApi(0);
      const { unmount } = render(
        <BuyerFileList
          productId="dp_1"
          files={[file]}
          removed={[]}
          sections={[]}
          free={free}
          refundable={false}
        />,
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Play Lesson 1.mp4" }),
      );
      const dialog = await screen.findByRole("dialog");
      await waitFor(() =>
        expect(within(dialog).getByLabelText("Lesson 1.mp4")).toBeTruthy(),
      );
      fireEvent.error(within(dialog).getByLabelText("Lesson 1.mp4"));
      await waitFor(() => expect(sent).toHaveLength(2));
      fireEvent.error(within(dialog).getByLabelText("Lesson 1.mp4"));
      await within(dialog).findByText(
        "The video couldn't load. Try again, or open it in a new tab.",
      );
      const support = within(dialog).queryByRole("link", {
        name: "contact support",
      });
      const seen = {
        text: dialog.textContent,
        href: support?.getAttribute("href") ?? null,
      };
      unmount();
      return seen;
    };

    const paid = await unplayable(false);
    expect(paid.text).toContain(
      "If it still won't play, contact support: a video you bought and can't play can be refunded.",
    );
    expect(paid.href).toBe("/support");

    const free = await unplayable(true);
    expect(free.text).not.toContain("contact support");
    expect(free.href).toBeNull();
  });
});
