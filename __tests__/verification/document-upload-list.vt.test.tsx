/**
 * @vitest-environment jsdom
 */

/**
 * The verification upload list keys every row by its own id, so two files
 * with the same name stay two rows and removing one keeps the other.
 */
import { describe, expect, it, vi } from "vitest";
import React, { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";

import {
  VerificationDocumentUpload,
  type UploadedDocument,
} from "@/components/verification/VerificationDocumentUpload";

function Harness({
  onUpload,
}: {
  onUpload: (file: File) => Promise<UploadedDocument>;
}) {
  const [documents, setDocuments] = useState<UploadedDocument[]>([]);
  return (
    <VerificationDocumentUpload
      documents={documents}
      onDocumentsChange={setDocuments}
      onUpload={onUpload}
    />
  );
}

const scan = () =>
  new File(["%PDF-1.4"], "scan.pdf", { type: "application/pdf" });

async function choose(container: HTMLElement, file: File) {
  const input = container.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error("no file input");
  await act(async () => {
    fireEvent.change(input, { target: { files: [file] } });
  });
}

const uploaded = (id: string): UploadedDocument => ({
  id,
  fileName: `${id}.pdf`,
  originalName: "scan.pdf",
  fileSize: 8,
  mimeType: "application/pdf",
  storagePath: `verification/u1/${id}.pdf`,
  status: "uploaded",
});

describe("VerificationDocumentUpload with two files of the same name", () => {
  it("keeps two failed rows and removes only the one asked for", async () => {
    const onUpload = vi.fn(async () => {
      throw new Error("Storage refused it");
    });
    const { container } = render(<Harness onUpload={onUpload} />);

    await choose(container, scan());
    await choose(container, scan());
    expect(screen.getAllByText("scan.pdf")).toHaveLength(2);

    await act(async () => {
      fireEvent.click(screen.getAllByRole("button")[0]);
    });
    expect(screen.getAllByText("scan.pdf")).toHaveLength(1);
  });

  it("keeps an earlier failed row when a same-named file then uploads", async () => {
    const onUpload = vi
      .fn<(file: File) => Promise<UploadedDocument>>()
      .mockRejectedValueOnce(new Error("Storage refused it"))
      .mockResolvedValueOnce(uploaded("doc-1"));
    const { container } = render(<Harness onUpload={onUpload} />);

    await choose(container, scan());
    await choose(container, scan());
    expect(screen.getAllByText("scan.pdf")).toHaveLength(2);
    expect(screen.getByText("Storage refused it")).toBeTruthy();
  });
});
