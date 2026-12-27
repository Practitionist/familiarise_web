import { afterEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

import { RecordingUploadControl } from "@/components/recordings/RecordingUpload";
import {
  fingerprintLocalFile,
  probeLocalFile,
} from "@/lib/storage/multipart-client";
import {
  presignPartsBodySchema,
  UPLOAD_MAX_BYTES,
  UPLOAD_PART_SIZE_BYTES,
  uploadRejectCopy,
} from "@/lib/storage/multipart-contract";
import {
  openUploadBodySchema,
  type UploadSlot,
} from "@/lib/stream/recording-upload-contract";
import { DisplayZoneProvider } from "@/lib/time/zoned-format";

// jsdom has no SubtleCrypto; the fingerprint digests through Node's.
Object.defineProperty(globalThis, "crypto", {
  configurable: true,
  value: webcrypto,
});

import { audio, concat, ftyp, moov, video } from "../fixtures/mp4";

const slot = (over: Partial<UploadSlot> = {}): UploadSlot => ({
  ordinal: 1,
  occurrenceId: "occ-1",
  regime: "GROUP",
  refusal: null,
  hasRecording: false,
  liveUploadId: null,
  uploadedCount: 1,
  uploadLimit: 5,
  addUntil: "2027-03-01T00:00:00.000Z",
  ...over,
});

const sessionJson = (
  status: string,
  uploaded: number[] = [],
  contentFingerprint: string | null = null,
) => ({
  id: "s-1",
  status,
  originalName: "talk.mp4",
  sizeBytes: 0,
  partSizeBytes: 16 * 1024 * 1024,
  partCount: 1,
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  uploadedPartNumbers: uploaded,
  rejectReason: null,
  recordingId: null,
  contentFingerprint,
});

interface Sent {
  method: string;
  url: string;
  body: unknown;
}
const sent: Sent[] = [];
const json = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => body,
});

function mockApi(fileSize: number) {
  sent.length = 0;
  global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    sent.push({ method, url, body });
    const session = { ...sessionJson("OPEN"), sizeBytes: fileSize };
    if (method === "PUT") return json(null);
    // The open route stores the sent fingerprint and answers it back.
    if (url.endsWith("/uploads")) {
      return json(
        { ...session, contentFingerprint: body.contentFingerprint },
        201,
      );
    }
    if (url.endsWith("/parts")) {
      return json({ parts: [{ partNumber: 1, url: "https://r2/part/1" }] });
    }
    if (url.endsWith("/complete")) return json({ status: "ASSEMBLED" });
    if (url.endsWith("/verify"))
      return json({ status: "DONE", recordingId: "r-1" });
    if (method === "DELETE") return json({ status: "ABORTED" });
    return json({ ...sessionJson("OPEN", []), sizeBytes: fileSize });
  }) as unknown as typeof fetch;
}

// Dates print in the pinned display zone, whatever the runner's own zone is.
const renderControl = (s: UploadSlot) =>
  render(
    <DisplayZoneProvider zone="Asia/Kolkata">
      <QueryClientProvider client={new QueryClient()}>
        <RecordingUploadControl appointmentId="apt-1" slot={s} />
      </QueryClientProvider>
    </DisplayZoneProvider>,
  );

const mp4 = () =>
  new File([concat(ftyp(), moov(video(), audio()))], "talk.mp4", {
    type: "video/mp4",
  });
/** The same name and size as `mp4()`, with its last byte changed. */
const reExported = () => {
  const bytes = concat(ftyp(), moov(video(), audio()));
  bytes[bytes.length - 1] = (bytes[bytes.length - 1]! + 1) % 256;
  return new File([bytes], "talk.mp4", { type: "video/mp4" });
};
const fingerprintOf = (file: File) =>
  fingerprintLocalFile(file, UPLOAD_PART_SIZE_BYTES);
const MISMATCH = /different from the one this upload was started with/;
const CHECKING = "Checking the file";
const calls = () =>
  sent.map((s) => `${s.method} ${s.url.replace(/^.*uploads/, "")}`);

/** Holds every SHA-256 digest until `release`, so a test can act while the fingerprint is pending. */
function holdDigests() {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: {
      subtle: {
        digest: async (algorithm: string, data: Uint8Array<ArrayBuffer>) => {
          await gate;
          return webcrypto.subtle.digest(algorithm, data);
        },
      },
    },
  });
  return () => release();
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

afterEach(() => {
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: webcrypto,
  });
});

/** Reload with a resumable session holding `fingerprint`; returns the resume picker. */
async function reloadResumable(fingerprint: string, size: number) {
  mockApi(size);
  const api = global.fetch;
  global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    if ((init.method ?? "GET") === "GET") {
      sent.push({ method: "GET", url, body: null });
      return json({ ...sessionJson("OPEN", [], fingerprint), sizeBytes: size });
    }
    return api(url, init);
  }) as unknown as typeof fetch;
  const { container } = renderControl(slot({ liveUploadId: "s-1" }));
  await waitFor(() =>
    expect(screen.getByRole("status")).toHaveTextContent(/Paused at 0%/),
  );
  const picker =
    container.querySelector<HTMLInputElement>('input[type="file"]');
  if (!picker) throw new Error("no resume picker");
  return picker;
}

describe("RecordingUploadControl", () => {
  it("a group upload needs the attestation, and what it sends parses under each route's schema", async () => {
    const file = mp4();
    mockApi(file.size);
    renderControl(slot());

    fireEvent.click(
      screen.getByRole("button", { name: /upload a recording/i }),
    );
    // The limits are stated before a file is chosen.
    expect(
      screen.getByText(/1 of 5 uploaded recordings for this session\./),
    ).toHaveTextContent("You can add one until 1 Mar 2027");
    const picker = screen.getByLabelText(/choose or drop the mp4/i);
    expect(picker).toBeDisabled();
    expect(screen.getByText(/Tick the box to choose a file/)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(picker).not.toBeDisabled();
    expect(screen.queryByText(/Tick the box to choose a file/)).toBeNull();
    fireEvent.change(picker, { target: { files: [file] } });

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Uploaded"),
    );
    // Verified: a passive confirmation.
    expect(mockToast).toHaveBeenCalledWith({
      title: "Recording added",
      description: "It's on this session now.",
    });
    expect(mockToast).toHaveBeenCalledTimes(1);
    const open = sent.find((s) => s.url.endsWith("/uploads"));
    const fingerprint = await fingerprintOf(file);
    expect(openUploadBodySchema.parse(open?.body)).toEqual({
      occurrenceId: "occ-1",
      originalName: "talk.mp4",
      sizeBytes: file.size,
      attested: true,
      contentFingerprint: fingerprint,
    });
    for (const p of sent.filter((s) => s.url.endsWith("/parts"))) {
      expect(presignPartsBodySchema.parse(p.body).contentFingerprint).toBe(
        fingerprint,
      );
    }
    expect(
      sent.map((s) => s.method + " " + s.url.replace(/^.*uploads/, "")),
    ).toEqual([
      "POST ",
      "POST /s-1/parts",
      "PUT https://r2/part/1",
      "POST /s-1/complete",
      "POST /s-1/verify",
    ]);
  });

  it("refuses an HEVC file in the browser before opening an upload", async () => {
    mockApi(0);
    renderControl(slot({ regime: "ONE_TO_ONE" }));
    fireEvent.click(
      screen.getByRole("button", { name: /upload a recording/i }),
    );
    const hevc = new File([concat(ftyp(), moov(video("hvc1")))], "phone.mp4", {
      type: "video/mp4",
    });
    fireEvent.change(screen.getByLabelText(/choose or drop the mp4/i), {
      target: { files: [hevc] },
    });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "This file is HEVC (H.265). Export it as H.264 MP4.",
      ),
    );
    expect(sent).toHaveLength(0);
  });

  it("shows a live upload as resumable after a reload, and Cancel sends a bodiless DELETE", async () => {
    mockApi(40);
    renderControl(slot({ liveUploadId: "s-1" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(/Paused at 0%/),
    );
    expect(
      screen.getByRole("progressbar", {
        name: /upload progress for talk\.mp4/i,
      }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /cancel talk\.mp4/i }));
    await waitFor(() =>
      expect(sent.some((s) => s.method === "DELETE")).toBe(true),
    );
    expect(sent.find((s) => s.method === "DELETE")?.body).toBeNull();
  });

  it("resumes the host's own live upload on open, and gives an expired one back with a DELETE", async () => {
    const file = mp4();
    const fingerprint = await fingerprintOf(file);
    sent.length = 0;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      sent.push({ method, url, body: null });
      if (url.endsWith("/uploads")) {
        return json({ code: "UPLOAD_IN_PROGRESS", uploadId: "s-1" }, 409);
      }
      if (url.endsWith("/parts")) return json({ code: "UPLOAD_EXPIRED" }, 410);
      if (method === "DELETE") return json({ status: "ABORTED" });
      return json({
        ...sessionJson("OPEN", [], fingerprint),
        sizeBytes: file.size,
      });
    }) as unknown as typeof fetch;
    renderControl(slot({ regime: "ONE_TO_ONE" }));
    fireEvent.click(
      screen.getByRole("button", { name: /upload a recording/i }),
    );
    fireEvent.change(screen.getByLabelText(/choose or drop the mp4/i), {
      target: { files: [file] },
    });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        /left unfinished for too long/,
      ),
    );
    await waitFor(() =>
      expect(
        sent.map((s) => `${s.method} ${s.url.replace(/^.*uploads/, "")}`),
      ).toEqual(["POST ", "GET /s-1", "POST /s-1/parts", "DELETE /s-1"]),
    );
  });

  it("after a reload, an upload R2 already assembled goes straight to verify and sends no part", async () => {
    sent.length = 0;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      sent.push({ method, url, body: null });
      if (url.endsWith("/verify")) {
        return json({ status: "DONE", recordingId: "r-1" });
      }
      return json({ ...sessionJson("ASSEMBLED"), sizeBytes: 40 });
    }) as unknown as typeof fetch;
    renderControl(slot({ liveUploadId: "s-1" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Uploaded"),
    );
    expect(calls()).toEqual(["GET /s-1", "POST /s-1/verify"]);
  });

  it("on open, the host's own upload R2 already assembled for this file goes to verify and sends no part", async () => {
    const file = mp4();
    const fingerprint = await fingerprintOf(file);
    sent.length = 0;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      sent.push({ method, url, body: null });
      if (url.endsWith("/uploads")) {
        return json({ code: "UPLOAD_IN_PROGRESS", uploadId: "s-1" }, 409);
      }
      if (url.endsWith("/verify")) {
        return json({ status: "DONE", recordingId: "r-1" });
      }
      return json({
        ...sessionJson("ASSEMBLED", [], fingerprint),
        sizeBytes: file.size,
      });
    }) as unknown as typeof fetch;
    renderControl(slot({ regime: "ONE_TO_ONE" }));
    fireEvent.click(
      screen.getByRole("button", { name: /upload a recording/i }),
    );
    fireEvent.change(screen.getByLabelText(/choose or drop the mp4/i), {
      target: { files: [file] },
    });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Uploaded"),
    );
    expect(calls()).toEqual(["POST ", "GET /s-1", "POST /s-1/verify"]);
  });

  it("after a reload, refuses to resume a same-name same-size file with other bytes, and resumes the true file", async () => {
    const file = mp4();
    const fingerprint = await fingerprintOf(file);
    mockApi(file.size);
    const api = global.fetch;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      if ((init.method ?? "GET") === "GET") {
        sent.push({ method: "GET", url, body: null });
        return json({
          ...sessionJson("OPEN", [], fingerprint),
          sizeBytes: file.size,
        });
      }
      return api(url, init);
    }) as unknown as typeof fetch;
    const { container } = renderControl(slot({ liveUploadId: "s-1" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(/Paused at 0%/),
    );
    const picker =
      container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!picker) throw new Error("no resume picker");

    fireEvent.change(picker, { target: { files: [reExported()] } });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(MISMATCH),
    );
    expect(calls()).toEqual(["GET /s-1"]);
    expect(
      screen.getByRole("button", { name: /cancel talk\.mp4/i }),
    ).toBeInTheDocument();

    fireEvent.change(picker, { target: { files: [file] } });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Uploaded"),
    );
    expect(calls()).toEqual([
      "GET /s-1",
      "GET /s-1",
      "POST /s-1/parts",
      "PUT https://r2/part/1",
      "POST /s-1/complete",
      "POST /s-1/verify",
    ]);
    const parts = sent.find((s) => s.url.endsWith("/parts"));
    expect(presignPartsBodySchema.parse(parts?.body).contentFingerprint).toBe(
      fingerprint,
    );
  });

  it("resumes the host's own live upload for the same bytes under another name", async () => {
    const file = mp4();
    const renamed = new File([file], "talk-final.mp4", { type: "video/mp4" });
    const fingerprint = await fingerprintOf(file);
    mockApi(file.size);
    const api = global.fetch;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      if (url.endsWith("/uploads")) {
        sent.push({ method, url, body: null });
        return json({ code: "UPLOAD_IN_PROGRESS", uploadId: "s-1" }, 409);
      }
      if (method === "GET") {
        sent.push({ method, url, body: null });
        return json({
          ...sessionJson("OPEN", [], fingerprint),
          sizeBytes: file.size,
        });
      }
      return api(url, init);
    }) as unknown as typeof fetch;
    renderControl(slot({ regime: "ONE_TO_ONE" }));
    fireEvent.click(
      screen.getByRole("button", { name: /upload a recording/i }),
    );
    fireEvent.change(screen.getByLabelText(/choose or drop the mp4/i), {
      target: { files: [renamed] },
    });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Uploaded"),
    );
    expect(calls()).toEqual([
      "POST ",
      "GET /s-1",
      "POST /s-1/parts",
      "PUT https://r2/part/1",
      "POST /s-1/complete",
      "POST /s-1/verify",
    ]);
  });

  it("does not reuse the host's own live upload for a different file, and Cancel gives it back", async () => {
    const original = await fingerprintOf(mp4());
    const other = reExported();
    sent.length = 0;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      sent.push({ method, url, body: null });
      if (url.endsWith("/uploads")) {
        return json({ code: "UPLOAD_IN_PROGRESS", uploadId: "s-1" }, 409);
      }
      if (method === "DELETE") return json({ status: "ABORTED" });
      return json({
        ...sessionJson("OPEN", [], original),
        sizeBytes: other.size,
      });
    }) as unknown as typeof fetch;
    renderControl(slot({ regime: "ONE_TO_ONE" }));
    fireEvent.click(
      screen.getByRole("button", { name: /upload a recording/i }),
    );
    fireEvent.change(screen.getByLabelText(/choose or drop the mp4/i), {
      target: { files: [other] },
    });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(MISMATCH),
    );
    expect(calls()).toEqual(["POST ", "GET /s-1"]);
    fireEvent.click(screen.getByRole("button", { name: /cancel talk\.mp4/i }));
    await waitFor(() => expect(calls()).toContain("DELETE /s-1"));
    expect(calls().some((c) => c.includes("/parts"))).toBe(false);
  });

  it("shows a resume as checking while the fingerprint is pending, then refuses a different file", async () => {
    const file = mp4();
    const picker = await reloadResumable(await fingerprintOf(file), file.size);
    const release = holdDigests();

    fireEvent.change(picker, { target: { files: [reExported()] } });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(CHECKING),
    );
    expect(
      screen.getByText(/whole file is read before it uploads/),
    ).toBeTruthy();
    expect(calls()).toEqual(["GET /s-1"]);

    release();
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(MISMATCH),
    );
    expect(calls()).toEqual(["GET /s-1"]);
  });

  it("Cancel during a resume's check gives the session back and signs no part", async () => {
    const file = mp4();
    const picker = await reloadResumable(await fingerprintOf(file), file.size);
    const release = holdDigests();

    fireEvent.change(picker, { target: { files: [file] } });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(CHECKING),
    );
    fireEvent.click(screen.getByRole("button", { name: /cancel talk\.mp4/i }));
    await waitFor(() => expect(calls()).toContain("DELETE /s-1"));

    release();
    await settle();
    expect(calls()).toEqual(["GET /s-1", "DELETE /s-1"]);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("Cancel during a new upload's check stops it and opens nothing", async () => {
    mockApi(0);
    const release = holdDigests();
    renderControl(slot({ regime: "ONE_TO_ONE" }));
    fireEvent.click(
      screen.getByRole("button", { name: /upload a recording/i }),
    );
    fireEvent.change(screen.getByLabelText(/choose or drop the mp4/i), {
      target: { files: [mp4()] },
    });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(CHECKING),
    );
    fireEvent.click(screen.getByRole("button", { name: /cancel talk\.mp4/i }));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());

    release();
    await settle();
    expect(sent).toHaveLength(0);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("Cancel while the upload is being opened gives the opened session back", async () => {
    const file = mp4();
    mockApi(file.size);
    const api = global.fetch;
    let answerOpen: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => {
      answerOpen = resolve;
    });
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/uploads")) await opened;
      return api(url, init);
    }) as unknown as typeof fetch;
    renderControl(slot({ regime: "ONE_TO_ONE" }));
    fireEvent.click(
      screen.getByRole("button", { name: /upload a recording/i }),
    );
    fireEvent.change(screen.getByLabelText(/choose or drop the mp4/i), {
      target: { files: [file] },
    });
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /cancel talk\.mp4/i }));

    answerOpen();
    await waitFor(() => expect(calls()).toContain("DELETE /s-1"));
    await settle();
    expect(calls()).toEqual(["POST ", "DELETE /s-1"]);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("replaces the button with a reason that names nobody when the learner has not consented", () => {
    mockApi(0);
    renderControl(
      slot({ regime: "ONE_TO_ONE", refusal: "RECORDING_CONSENT_MISSING" }),
    );
    expect(
      screen.queryByRole("button", { name: /upload a recording/i }),
    ).toBeNull();
    expect(
      screen.getByText(
        /only when the learner, and any other host who took part, allowed/i,
      ),
    ).toBeInTheDocument();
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

describe("local checks run before the fingerprint", () => {
  const pick = (file: File) => {
    renderControl(slot({ regime: "ONE_TO_ONE" }));
    fireEvent.click(
      screen.getByRole("button", { name: /upload a recording/i }),
    );
    fireEvent.change(screen.getByLabelText(/choose or drop the mp4/i), {
      target: { files: [file] },
    });
  };

  it("refuses a file over 2 GB without reading it for the fingerprint or opening an upload", async () => {
    mockApi(0);
    const digest = countDigests();
    const file = mp4();
    Object.defineProperty(file, "size", { value: UPLOAD_MAX_BYTES + 1 });
    pick(file);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "This file is over 2 GB. Export a shorter or smaller H.264 MP4.",
      ),
    );
    expect(digest).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it("refuses a file that is not an MP4 without reading it for the fingerprint or opening an upload", async () => {
    mockApi(0);
    const file = new File(["not a video at all"], "talk.mp4", {
      type: "video/mp4",
    });
    const probe = await probeLocalFile(file);
    if (probe.ok) throw new Error("the fixture must fail the probe");
    const digest = countDigests();
    pick(file);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        uploadRejectCopy(probe.reason, probe.codec),
      ),
    );
    expect(digest).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });
});

/** A promise a test answers later, for holding one request open. */
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Starts a 1:1 upload of `file` from the dialog. */
function startUpload(file: File) {
  fireEvent.click(screen.getByRole("button", { name: /upload a recording/i }));
  fireEvent.change(screen.getByLabelText(/choose or drop the mp4/i), {
    target: { files: [file] },
  });
}

describe("upload row ownership", () => {
  it("aborts the part upload when the control unmounts, and leaves the session to resume", async () => {
    const file = mp4();
    mockApi(file.size);
    const api = global.fetch;
    let putSignal: AbortSignal | undefined;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (init.method === "PUT") {
        putSignal = init.signal ?? undefined;
        return new Promise((_resolve, reject) =>
          init.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          ),
        );
      }
      return api(url, init);
    }) as unknown as typeof fetch;
    const view = renderControl(slot({ regime: "ONE_TO_ONE" }));
    startUpload(file);
    await waitFor(() => expect(putSignal).toBeDefined());
    view.unmount();
    expect(putSignal?.aborted).toBe(true);
    await settle();
    expect(calls()).not.toContain("DELETE /s-1");
    expect(calls()).not.toContain("POST /s-1/complete");
  });

  it("a late reload answer does not turn an upload this tab is sending into Resume", async () => {
    const file = mp4();
    mockApi(file.size);
    const api = global.fetch;
    const reload = deferred<void>();
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      if (method === "GET") {
        await reload.promise;
        return json({ ...sessionJson("OPEN"), sizeBytes: file.size });
      }
      if (method === "PUT") return new Promise<Response>(() => undefined);
      return api(url, init);
    }) as unknown as typeof fetch;
    renderControl(slot({ regime: "ONE_TO_ONE", liveUploadId: "s-1" }));
    startUpload(file);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(/^0% · /),
    );
    reload.resolve();
    await settle();
    expect(screen.getByRole("status")).toHaveTextContent(/^0% · /);
    expect(
      screen.queryByRole("button", { name: /resume talk\.mp4/i }),
    ).toBeNull();
  });

  it("keeps the session and Cancel when the server does not confirm the cancel", async () => {
    mockApi(40);
    const api = global.fetch;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (init.method === "DELETE") {
        sent.push({ method: "DELETE", url, body: null });
        return json({ code: "SERVER_ERROR" }, 503);
      }
      return api(url, init);
    }) as unknown as typeof fetch;
    renderControl(slot({ liveUploadId: "s-1" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(/Paused at 0%/),
    );
    fireEvent.click(screen.getByRole("button", { name: /cancel talk\.mp4/i }));
    await waitFor(() => expect(calls()).toContain("DELETE /s-1"));
    await settle();
    expect(screen.getByRole("status")).toHaveTextContent(/Paused at 0%\. ./);
    expect(
      screen.getByRole("button", { name: /cancel talk\.mp4/i }),
    ).toBeInTheDocument();
  });

  it("an older cancel's answer does not clear the upload started after it", async () => {
    const file = mp4();
    mockApi(file.size);
    const api = global.fetch;
    const deletes = [deferred<void>(), deferred<void>()];
    let deleteCount = 0;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      if (method === "DELETE") {
        await deletes[deleteCount++]!.promise;
        return json({ status: "ABORTED" });
      }
      if (method === "PUT") return new Promise<Response>(() => undefined);
      if (url.endsWith("/uploads")) {
        const body = JSON.parse(String(init.body));
        return json(
          {
            ...sessionJson("OPEN", [], body.contentFingerprint),
            id: "s-2",
            sizeBytes: file.size,
          },
          201,
        );
      }
      return api(url, init);
    }) as unknown as typeof fetch;
    renderControl(slot({ regime: "ONE_TO_ONE", liveUploadId: "s-1" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(/Paused at 0%/),
    );
    const cancelButton = screen.getByRole("button", {
      name: /cancel talk\.mp4/i,
    });
    fireEvent.click(cancelButton);
    fireEvent.click(cancelButton);
    await waitFor(() => expect(deleteCount).toBe(2));
    deletes[0]!.resolve();
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    startUpload(file);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(/^0% · /),
    );
    deletes[1]!.resolve();
    await settle();
    expect(screen.getByRole("status")).toHaveTextContent(/^0% · /);
  });

  it("Retry after a reload verifies an assembled upload without asking for the file", async () => {
    let verifies = 0;
    sent.length = 0;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      sent.push({ method, url, body: null });
      if (url.endsWith("/verify")) {
        verifies += 1;
        return verifies <= 3
          ? json({ code: "STORAGE_UNAVAILABLE" }, 503)
          : json({ status: "DONE", recordingId: "r-1" });
      }
      return json({ ...sessionJson("ASSEMBLED"), sizeBytes: 40 });
    }) as unknown as typeof fetch;
    renderControl(slot({ liveUploadId: "s-1" }));
    const retry = await screen.findByRole(
      "button",
      { name: /retry talk\.mp4/i },
      { timeout: 10_000 },
    );
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Uploaded"),
    );
  }, 20_000);

  it("a finished row can be dismissed, and another part uploaded", async () => {
    const file = mp4();
    mockApi(file.size);
    renderControl(slot({ regime: "ONE_TO_ONE" }));
    startUpload(file);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Uploaded"),
    );
    fireEvent.click(screen.getByRole("button", { name: /dismiss talk\.mp4/i }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(
      screen.getByRole("button", { name: /upload a recording/i }),
    ).toBeInTheDocument();
    expect(calls()).not.toContain("DELETE /s-1");
  });

  it("a cancel during the open that the server does not confirm shows the session again, paused", async () => {
    const file = mp4();
    mockApi(file.size);
    const api = global.fetch;
    const opened = deferred<void>();
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/uploads")) await opened.promise;
      if (init.method === "DELETE") {
        sent.push({ method: "DELETE", url, body: null });
        return json({ code: "SERVER_ERROR" }, 503);
      }
      return api(url, init);
    }) as unknown as typeof fetch;
    renderControl(slot({ regime: "ONE_TO_ONE" }));
    startUpload(file);
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /cancel talk\.mp4/i }));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());

    opened.resolve();
    await waitFor(() => expect(calls()).toContain("DELETE /s-1"));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(/Paused at 0%\. ./),
    );
    expect(
      screen.getByRole("button", { name: /cancel talk\.mp4/i }),
    ).toBeInTheDocument();
  });

  it("Resume does nothing while a cancel is waiting for the server", async () => {
    const file = mp4();
    mockApi(file.size);
    const api = global.fetch;
    const deleted = deferred<void>();
    let firstPut = true;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      if (method === "DELETE") {
        sent.push({ method, url, body: null });
        await deleted.promise;
        return json({ status: "ABORTED" });
      }
      // The open route stores the sent fingerprint and answers it back.
      if (url.endsWith("/uploads")) {
        const body = JSON.parse(String(init.body));
        return json(
          {
            ...sessionJson("OPEN", [], body.contentFingerprint),
            sizeBytes: file.size,
          },
          201,
        );
      }
      if (method === "GET") {
        sent.push({ method, url, body: null });
        return json({ ...sessionJson("OPEN"), sizeBytes: file.size });
      }
      if (method === "PUT" && firstPut) {
        firstPut = false;
        sent.push({ method, url, body: null });
        return new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          ),
        );
      }
      return api(url, init);
    }) as unknown as typeof fetch;
    renderControl(slot({ regime: "ONE_TO_ONE" }));
    startUpload(file);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(/^0% · /),
    );
    fireEvent.click(screen.getByRole("button", { name: /pause talk\.mp4/i }));
    fireEvent.click(screen.getByRole("button", { name: /cancel talk\.mp4/i }));
    await waitFor(() => expect(calls()).toContain("DELETE /s-1"));
    const before = calls().length;
    fireEvent.click(screen.getByRole("button", { name: /resume talk\.mp4/i }));
    await settle();
    expect(calls().length).toBe(before);

    deleted.resolve();
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    await settle();
    expect(calls().length).toBe(before);
  });

  it("Remove on a failed row cancels its session on the server", async () => {
    const file = mp4();
    mockApi(file.size);
    const api = global.fetch;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/parts")) {
        sent.push({ method: "POST", url, body: null });
        return json({ code: "INVALID_INPUT" }, 400);
      }
      return api(url, init);
    }) as unknown as typeof fetch;
    renderControl(slot({ regime: "ONE_TO_ONE" }));
    startUpload(file);
    const remove = await screen.findByRole("button", {
      name: /remove talk\.mp4/i,
    });
    fireEvent.click(remove);
    await waitFor(() => expect(calls()).toContain("DELETE /s-1"));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("a part R2 refuses for good fails without Retry", async () => {
    const file = mp4();
    mockApi(file.size);
    const api = global.fetch;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (init.method === "PUT") return json(null, 400);
      return api(url, init);
    }) as unknown as typeof fetch;
    renderControl(slot({ regime: "ONE_TO_ONE" }));
    startUpload(file);
    await screen.findByRole("button", { name: /remove talk\.mp4/i });
    expect(
      screen.queryByRole("button", { name: /retry talk\.mp4/i }),
    ).toBeNull();
  });

  it("an expired session whose give-back fails can still be given back with Remove", async () => {
    const file = mp4();
    const fingerprint = await fingerprintOf(file);
    let deletes = 0;
    sent.length = 0;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      sent.push({ method, url, body: null });
      if (url.endsWith("/uploads")) {
        return json({ code: "UPLOAD_IN_PROGRESS", uploadId: "s-1" }, 409);
      }
      if (url.endsWith("/parts")) return json({ code: "UPLOAD_EXPIRED" }, 410);
      if (method === "DELETE") {
        deletes += 1;
        return deletes === 1
          ? json({ code: "SERVER_ERROR" }, 503)
          : json({ status: "ABORTED" });
      }
      return json({
        ...sessionJson("OPEN", [], fingerprint),
        sizeBytes: file.size,
      });
    }) as unknown as typeof fetch;
    renderControl(slot({ regime: "ONE_TO_ONE" }));
    startUpload(file);
    const remove = await screen.findByRole("button", {
      name: /remove talk\.mp4/i,
    });
    await waitFor(() => expect(deletes).toBe(1));
    fireEvent.click(remove);
    await waitFor(() => expect(deletes).toBe(2));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("a session read that fails after a reload offers Retry, which restores the row", async () => {
    let reads = 0;
    sent.length = 0;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      sent.push({ method, url, body: null });
      reads += 1;
      return reads === 1
        ? json({ code: "SERVER_ERROR" }, 503)
        : json({ ...sessionJson("OPEN"), sizeBytes: 40 });
    }) as unknown as typeof fetch;
    renderControl(slot({ liveUploadId: "s-1" }));
    const retry = await screen.findByRole("button", { name: /retry/i });
    expect(
      screen.queryByRole("button", { name: /upload a recording/i }),
    ).toBeNull();
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(/Paused at 0%/),
    );
  });

  it("says the whole file is read only while a file is being read, not while Retry re-reads the session", async () => {
    let reads = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    sent.length = 0;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      sent.push({ method: init.method ?? "GET", url, body: null });
      reads += 1;
      if (reads === 1) return json({ code: "SERVER_ERROR" }, 503);
      await held;
      return json({ ...sessionJson("OPEN"), sizeBytes: 40 });
    }) as unknown as typeof fetch;
    renderControl(slot({ liveUploadId: "s-1" }));
    fireEvent.click(await screen.findByRole("button", { name: /retry/i }));

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(CHECKING),
    );
    expect(
      screen.queryByText(/whole file is read before it uploads/),
    ).toBeNull();
    release();
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(/Paused at 0%/),
    );
  });

  it("confirms a verified upload once when Retry finishes it after a reload", async () => {
    let verifies = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    sent.length = 0;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      sent.push({ method, url, body: null });
      if (url.endsWith("/verify")) {
        verifies += 1;
        return verifies <= 3
          ? json({ code: "STORAGE_UNAVAILABLE" }, 503)
          : json({ status: "DONE", recordingId: "r-1" });
      }
      // The reload's read answers at once; Retry's read waits so its checking state can be seen.
      if (verifies >= 3) await held;
      return json({ ...sessionJson("ASSEMBLED"), sizeBytes: 40 });
    }) as unknown as typeof fetch;
    renderControl(slot({ liveUploadId: "s-1" }));
    const retry = await screen.findByRole(
      "button",
      { name: /retry talk\.mp4/i },
      { timeout: 10_000 },
    );
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(CHECKING),
    );
    // Retry without the file reads only the session.
    expect(
      screen.queryByText(/whole file is read before it uploads/),
    ).toBeNull();
    release();
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Uploaded"),
    );
    expect(
      mockToast.mock.calls.filter(([t]) => t.title === "Recording added"),
    ).toHaveLength(1);
  }, 20_000);

  it("sends no further verify once the control unmounts during a retry wait", async () => {
    let verifies = 0;
    sent.length = 0;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      sent.push({ method, url, body: null });
      if (url.endsWith("/verify")) {
        verifies += 1;
        return json({ code: "STORAGE_UNAVAILABLE" }, 503);
      }
      return json({ ...sessionJson("ASSEMBLED"), sizeBytes: 40 });
    }) as unknown as typeof fetch;
    const view = renderControl(slot({ liveUploadId: "s-1" }));
    await waitFor(() => expect(verifies).toBe(1));
    view.unmount();
    await new Promise((r) => setTimeout(r, 2_500));
    expect(verifies).toBe(1);
  }, 10_000);

  it("Retry after a verify answer was lost finishes a DONE upload instead of sending parts", async () => {
    const file = mp4();
    mockApi(file.size);
    const api = global.fetch;
    let verifies = 0;
    let done = false;
    global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      if (url.endsWith("/uploads")) {
        const body = JSON.parse(String(init.body));
        return json(
          {
            ...sessionJson("OPEN", [], body.contentFingerprint),
            sizeBytes: file.size,
          },
          201,
        );
      }
      if (url.endsWith("/verify")) {
        sent.push({ method, url, body: null });
        verifies += 1;
        if (verifies <= 3) {
          // The server committed the recording, but its answer never arrived.
          done = true;
          return json({ code: "STORAGE_UNAVAILABLE" }, 503);
        }
        return json({ status: "DONE", recordingId: "r-1" });
      }
      if (method === "GET") {
        sent.push({ method, url, body: null });
        return json({
          ...sessionJson(done ? "DONE" : "OPEN"),
          sizeBytes: file.size,
        });
      }
      return api(url, init);
    }) as unknown as typeof fetch;
    renderControl(slot({ regime: "ONE_TO_ONE" }));
    startUpload(file);
    const retry = await screen.findByRole(
      "button",
      { name: /retry talk\.mp4/i },
      { timeout: 10_000 },
    );
    const partsBefore = calls().filter((c) => c.endsWith("/parts")).length;
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Uploaded"),
    );
    expect(calls().filter((c) => c.endsWith("/parts")).length).toBe(
      partsBefore,
    );
  }, 20_000);
});
