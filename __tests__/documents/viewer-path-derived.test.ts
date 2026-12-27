/**
 * @vitest-environment node
 */

/**
 * A document row stores no viewer link: the path is derived from the row's own
 * id at read time, so it can never disagree with the id.
 */

import { expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { documentRowData } from "@/lib/documents/upload-pipeline";
import { getDocumentViewerUrl } from "@/lib/documents/urls";

const party = {
  role: "learner",
  userId: "u-1",
} as unknown as Parameters<typeof documentRowData>[0]["party"];

it("writes no fileUrl on a new appointment document, and its viewer path follows its id", () => {
  const row = documentRowData({
    appointmentId: "appt-1",
    party,
    stored: { fileName: "a.pdf", fileSize: 10, mimeType: "application/pdf" },
    storagePath: "documents/appt-1/a.pdf",
    originalName: "a.pdf",
    description: null,
    parentDocumentId: null,
    rootDocumentId: null,
    versionNo: 1,
  });
  expect(row).not.toHaveProperty("fileUrl");
  expect(getDocumentViewerUrl(row.id)).toBe(`/files/documents/${row.id}`);
});
