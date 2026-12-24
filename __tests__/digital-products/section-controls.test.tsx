/**
 * What the editor's section controls send, parsed by the routes' own schemas:
 * add, rename and reorder a section, and move a file into a section or out.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { ProductSectionsEditor } from "@/components/offerings/editor/ProductSectionsEditor";
import { ProductFilesManager } from "@/components/offerings/editor/ProductFilesManager";
import {
  moveAssetSectionSchema,
  productSectionTitleSchema,
  reorderProductSectionsSchema,
} from "@/schemas/digital-products";

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ data: {} }) });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

const sections = [
  { id: "sec_1", title: "Week 1", order: 0 },
  { id: "sec_2", title: "Week 2", order: 1 },
];
const mount = (ui: ReactElement) =>
  render(
    <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>,
  );
/** The last request: its URL, method and parsed JSON body. */
async function sent() {
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
  return {
    url,
    method: init.method,
    body: JSON.parse(String(init.body)) as unknown,
  };
}

it("adds, renames and reorders sections with bodies the routes accept", async () => {
  mount(
    <ProductSectionsEditor
      productId="dp_1"
      sections={sections}
      onChanged={async () => undefined}
    />,
  );

  fireEvent.change(screen.getByLabelText("New section title"), {
    target: { value: "  Week 3 " },
  });
  fireEvent.click(screen.getByRole("button", { name: "Add section" }));
  const added = await sent();
  expect(added).toMatchObject({
    url: "/api/digital-products/dp_1/sections",
    method: "POST",
  });
  expect(productSectionTitleSchema.parse(added.body)).toEqual({
    title: "Week 3",
  });

  fireEvent.change(screen.getByLabelText("Title of Week 1"), {
    target: { value: "Basics" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  const renamed = await sent();
  expect(renamed).toMatchObject({
    url: "/api/digital-products/dp_1/sections/sec_1",
    method: "PATCH",
  });
  expect(productSectionTitleSchema.parse(renamed.body)).toEqual({
    title: "Basics",
  });

  await waitFor(() =>
    expect(
      (screen.getByLabelText("Move section Week 1 down") as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
  fireEvent.click(screen.getByLabelText("Move section Week 1 down"));
  const reordered = await sent();
  expect(reordered).toMatchObject({
    url: "/api/digital-products/dp_1/sections/reorder",
    method: "POST",
  });
  expect(reorderProductSectionsSchema.parse(reordered.body)).toEqual({
    sectionIds: ["sec_2", "sec_1"],
  });
});

it("says a deleted section's files stay in the product", () => {
  mount(
    <ProductSectionsEditor
      productId="dp_1"
      sections={sections}
      onChanged={async () => undefined}
    />,
  );
  fireEvent.click(screen.getByLabelText("Delete section Week 2"));
  expect(
    screen.getByText(
      "Its files stay in the product and are listed under no section.",
    ),
  ).toBeTruthy();
});

it("moves a file into a section and out of every section", async () => {
  mount(
    <ProductFilesManager
      productId="dp_1"
      category="DOCUMENT"
      allowVideoDownload={false}
      isPublished={false}
      buyerCount={0}
      sections={sections}
      assets={[
        {
          id: "as_1",
          lineageId: "as_1",
          originalName: "guide.pdf",
          displayName: "guide.pdf",
          mimeType: "application/pdf",
          sizeBytes: 1024,
          durationSeconds: null,
          order: 0,
          sectionId: "sec_1",
          version: 1,
          status: "VERIFIED",
          rejectReason: null,
          verifiedAt: "2026-11-02T06:00:00Z",
          createdAt: "2026-11-02T06:00:00Z",
          multipartUpload: null,
        },
      ]}
      onChanged={async () => undefined}
    />,
  );
  const select = screen.getByLabelText("Section of guide.pdf");
  expect(
    [...(select as HTMLSelectElement).options].map((o) => o.textContent),
  ).toEqual(["No section", "Week 1", "Week 2"]);

  fireEvent.change(select, { target: { value: "sec_2" } });
  const moved = await sent();
  expect(moved).toMatchObject({
    url: "/api/digital-products/dp_1/assets/as_1/section",
    method: "PUT",
  });
  expect(moveAssetSectionSchema.parse(moved.body)).toEqual({
    sectionId: "sec_2",
  });

  await waitFor(() =>
    expect((select as HTMLSelectElement).disabled).toBe(false),
  );
  fireEvent.change(select, { target: { value: "" } });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  expect(moveAssetSectionSchema.parse((await sent()).body)).toEqual({
    sectionId: null,
  });
});

describe("while a section write and its read-back are in flight", () => {
  /** An onChanged whose read-back finishes only when `release` is called. */
  function heldReadBack() {
    let release = () => {};
    const onChanged = vi.fn(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    return { onChanged, release: () => release() };
  }

  it.each([
    [
      "add",
      () => {
        fireEvent.change(screen.getByLabelText("New section title"), {
          target: { value: "Week 3" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Add section" }));
      },
    ],
    [
      "rename",
      () => {
        fireEvent.change(screen.getByLabelText("Title of Week 1"), {
          target: { value: "Basics" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
      },
    ],
    [
      "reorder",
      () => {
        fireEvent.click(screen.getByLabelText("Move section Week 1 down"));
      },
    ],
  ])(
    "keeps the titles and the order arrows locked until the %s is read back",
    async (_n, act) => {
      const { onChanged, release } = heldReadBack();
      mount(
        <ProductSectionsEditor
          productId="dp_1"
          sections={sections}
          onChanged={onChanged}
        />,
      );
      act();
      await waitFor(() => expect(onChanged).toHaveBeenCalled());
      const locked = () =>
        [
          screen.getByLabelText("New section title"),
          screen.getByLabelText("Title of Week 2"),
          screen.getByLabelText("Move section Week 2 up"),
        ].map((el) => (el as HTMLInputElement).disabled);
      // The request has answered; the refreshed sections have not arrived.
      await new Promise((r) => setTimeout(r, 20));
      expect(locked()).toEqual([true, true, true]);
      release();
      await waitFor(() => expect(locked()).toEqual([false, false, false]));
    },
  );
});

it("ignores Enter that confirms an IME composition in either title", async () => {
  mount(
    <ProductSectionsEditor
      productId="dp_1"
      sections={sections}
      onChanged={async () => undefined}
    />,
  );
  const add = screen.getByLabelText("New section title");
  fireEvent.change(add, { target: { value: "日本" } });
  fireEvent.keyDown(add, { key: "Enter", isComposing: true });
  const rename = screen.getByLabelText("Title of Week 1");
  fireEvent.change(rename, { target: { value: "基礎" } });
  fireEvent.keyDown(rename, { key: "Enter", isComposing: true });
  // A mutation starts its request on a later tick.
  await new Promise((r) => setTimeout(r, 20));
  expect(fetchMock).not.toHaveBeenCalled();
  expect((add as HTMLInputElement).value).toBe("日本");
});

it("keeps a file's section select locked until its move is read back", async () => {
  let release = () => {};
  const onChanged = vi.fn(
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  mount(
    <ProductFilesManager
      productId="dp_1"
      category="DOCUMENT"
      allowVideoDownload={false}
      isPublished={false}
      buyerCount={0}
      sections={sections}
      assets={[
        {
          id: "as_1",
          lineageId: "as_1",
          originalName: "guide.pdf",
          displayName: "guide.pdf",
          mimeType: "application/pdf",
          sizeBytes: 1024,
          durationSeconds: null,
          order: 0,
          sectionId: null,
          version: 1,
          status: "VERIFIED",
          rejectReason: null,
          verifiedAt: "2026-11-02T06:00:00Z",
          createdAt: "2026-11-02T06:00:00Z",
          multipartUpload: null,
        },
      ]}
      onChanged={onChanged}
    />,
  );
  const select = screen.getByLabelText("Section of guide.pdf");
  fireEvent.change(select, { target: { value: "sec_1" } });
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 20));
  expect((select as HTMLSelectElement).disabled).toBe(true);
  release();
  await waitFor(() =>
    expect((select as HTMLSelectElement).disabled).toBe(false),
  );
});
