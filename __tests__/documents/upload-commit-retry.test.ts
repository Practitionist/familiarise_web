/**
 * A commit call that gets no answer, a 5xx or an unreadable success body may
 * hide a saved row, so the browser sends it once more with the same grant; a
 * 4xx is a definite refusal and is not resent.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { uploadBookingDocument } from "@/lib/documents/direct-upload";
import {
  addPlanMaterial,
  replacePlanMaterial,
} from "@/lib/plans/material-client";
import { uploadVerificationDocument } from "@/lib/verification/upload-client";

class FakeXhr {
  status = 200;
  upload: { onprogress: ((e: ProgressEvent) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  timeout = 0;
  open() {}
  setRequestHeader() {}
  send() {
    queueMicrotask(() => this.onload?.());
  }
}

type Answer = Response | "network";
const commitAnswers: Answer[] = [];
const commitBodies: unknown[] = [];
const COMMITTED_DOC = {
  success: true,
  data: {
    id: "doc_1",
    fileName: "a.pdf",
    originalName: "degree.pdf",
    fileSize: 8,
    mimeType: "application/pdf",
    fileUrl: "/x",
    storagePath: "verification/u1/a.pdf",
    description: null,
    status: "uploaded",
    isOnboardingUpload: false,
  },
};
/** The part of a fetch Response these clients read; jsdom has no Response. */
const reply = (status: number, read: () => Promise<unknown>) =>
  ({ ok: status >= 200 && status < 300, status, json: read }) as Response;
const json = (status: number, body: unknown) => reply(status, async () => body);

beforeEach(() => {
  commitAnswers.length = 0;
  commitBodies.length = 0;
  Object.defineProperty(globalThis, "XMLHttpRequest", {
    value: FakeXhr,
    configurable: true,
    writable: true,
  });
  globalThis.fetch = vi.fn(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      if (href.endsWith("/upload-url")) {
        return json(200, {
          uploadUrl: "https://storage.test/put",
          storagePath: "grant/path.pdf",
          mimeType: "application/pdf",
        });
      }
      commitBodies.push(JSON.parse(String(init?.body)));
      const next = commitAnswers.shift() ?? json(200, COMMITTED_DOC);
      if (next === "network") throw new TypeError("Failed to fetch");
      return next;
    },
  ) as typeof fetch;
});

const pdf = () =>
  new File([new Uint8Array(8)], "degree.pdf", { type: "application/pdf" });
const verification = () =>
  uploadVerificationDocument(pdf(), { onboarding: true });
const booking = () =>
  uploadBookingDocument({ appointmentId: "a1", file: pdf() });
const material = () =>
  addPlanMaterial({ kind: "webinar", planId: "p1", file: pdf() });
const replace = () =>
  replacePlanMaterial({
    kind: "webinar",
    planId: "p1",
    materialId: "m1",
    file: pdf(),
  });

describe.each([
  ["verification", verification],
  ["booking document", booking],
  ["plan material", material],
  ["plan material replace", replace],
])("%s commit", (_name, run) => {
  it("resends the same grant after no answer", async () => {
    commitAnswers.push("network");
    await run();
    expect(commitBodies).toHaveLength(2);
    expect(commitBodies[1]).toEqual(commitBodies[0]);
  });

  it("resends the same grant after a 5xx", async () => {
    commitAnswers.push(json(500, { error: "boom" }));
    await run();
    expect(commitBodies).toHaveLength(2);
    expect(commitBodies[1]).toEqual(commitBodies[0]);
  });

  it("does not resend a 4xx refusal", async () => {
    commitAnswers.push(json(400, { error: "refused", code: "QUOTA_EXCEEDED" }));
    await expect(run()).rejects.toThrow();
    expect(commitBodies).toHaveLength(1);
  });

  it("resends only once", async () => {
    commitAnswers.push(json(502, {}), json(502, {}));
    await expect(run()).rejects.toThrow();
    expect(commitBodies).toHaveLength(2);
  });
});

it("resends a verification commit whose success body cannot be read", async () => {
  commitAnswers.push(
    reply(200, async () => {
      throw new SyntaxError("Unexpected token <");
    }),
  );
  await expect(verification()).resolves.toMatchObject({ id: "doc_1" });
  expect(commitBodies).toHaveLength(2);
});
