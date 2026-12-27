/**
 * A product file's multipart row through the shared upload hook: a cancel the
 * server does not confirm keeps the file, Retry after a reload verifies an
 * assembled file without asking for it, and a finished row is handed back to the list.
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { ProductUploadItem } from "@/components/offerings/editor/ProductUploadItem";

const PATH = "/api/digital-products/dp_1/assets/a_1/upload";
const COMMIT = "/api/digital-products/dp_1/assets/a_1/commit";

const sessionJson = (status: string) => ({
  id: "s-1",
  status,
  originalName: "course.mp4",
  sizeBytes: 40,
  partSizeBytes: 16 * 1024 * 1024,
  partCount: 1,
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  uploadedPartNumbers: [],
  rejectReason: null,
  recordingId: null,
  contentFingerprint: null,
});
const json = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => body,
});

const sent: string[] = [];
/** The product routes: `session` answers the session read, `answer` everything else. */
function mockRoutes(
  status: string,
  answer: (method: string, url: string) => ReturnType<typeof json> | null,
) {
  sent.length = 0;
  global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    sent.push(`${method} ${url}`);
    return answer(method, url) ?? json(sessionJson(status));
  }) as unknown as typeof fetch;
}

const renderItem = () => {
  const onDismiss = vi.fn();
  const onFinished = vi.fn();
  render(
    <ProductUploadItem
      productId="dp_1"
      category="VIDEO"
      resume={{ assetId: "a_1", name: "course.mp4", sizeBytes: 40 }}
      active={false}
      onReserved={() => undefined}
      onFinished={onFinished}
      onDismiss={onDismiss}
    />,
  );
  return { onDismiss, onFinished };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("a product file's multipart row", () => {
  it("keeps the file and its row when the server does not confirm the cancel", async () => {
    mockRoutes("OPEN", (method) =>
      method === "DELETE" ? json({ code: "SERVER_ERROR" }, 503) : null,
    );
    const { onDismiss } = renderItem();
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(/Paused at 0%/),
    );
    fireEvent.click(
      screen.getByRole("button", { name: /cancel course\.mp4/i }),
    );
    await waitFor(() => expect(sent).toContain(`DELETE ${PATH}`));
    await settle();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent(/Paused at 0%\. ./);
  });

  it("Retry after a reload verifies an assembled file without asking for it", async () => {
    let commits = 0;
    mockRoutes("ASSEMBLED", (_method, url) => {
      if (url !== COMMIT) return null;
      commits += 1;
      return commits <= 2
        ? json({ error: "Storage is unavailable" }, 503)
        : json({ data: { status: "VERIFIED", reason: null } });
    });
    renderItem();
    const retry = await screen.findByRole(
      "button",
      { name: /retry course\.mp4/i },
      { timeout: 5_000 },
    );
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Uploaded"),
    );
    expect(sent).not.toContain(`POST ${PATH}/parts`);
  }, 15_000);

  it("a finished row is handed to the list to dismiss, sending no cancel", async () => {
    mockRoutes("ASSEMBLED", (_method, url) =>
      url === COMMIT
        ? json({ data: { status: "VERIFIED", reason: null } })
        : null,
    );
    const { onDismiss } = renderItem();
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Uploaded"),
    );
    fireEvent.click(
      screen.getByRole("button", { name: /dismiss course\.mp4/i }),
    );
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(sent.some((s) => s.startsWith("DELETE"))).toBe(false);
  });

  it("hands the list the commit's real outcome when a newer version superseded the file", async () => {
    mockRoutes("ASSEMBLED", (_method, url) =>
      url === COMMIT
        ? json({ data: { status: "SUPERSEDED", reason: null } })
        : null,
    );
    const { onFinished } = renderItem();
    await waitFor(() =>
      expect(onFinished).toHaveBeenCalledWith({
        kind: "judged",
        name: expect.any(String),
        result: { status: "SUPERSEDED", reason: null },
      }),
    );
    expect(onFinished).not.toHaveBeenCalledWith(
      expect.objectContaining({
        result: { status: "VERIFIED", reason: null },
      }),
    );
  });
});
