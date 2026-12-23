/**
 * The sections editor inside the real product editor, whose Files slot sits in
 * the offering form: adding a section by the button or by Enter sends only the
 * create request, never submits the offering form or navigates, and the
 * editor renders no form nested in that form.
 */
import { beforeEach, expect, it, vi } from "vitest";
const mockPush = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockPush,
    replace: mockPush,
    back: vi.fn(),
    refresh: vi.fn(),
  }),
  usePathname: () => "/dashboard",
  useSearchParams: () => new URLSearchParams(),
}));
// schemas/plans loads the ESM-only bad-words checker; its validations are not under test here.
vi.mock(
  "../../utils/contentValidation",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/content-validation-stub.vt")
    >("../fixtures/content-validation-stub.vt"),
);
vi.mock("@/lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));
// The editor container imports the product list, whose share link reads the session.
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "user_1" } } }),
}));

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DigitalProductEditorContainer } from "@/components/offerings/editor/DigitalProductEditorContainer";
import type { OwnedDigitalProduct } from "@/components/offerings/editor/load-offering";
import { productSectionTitleSchema } from "@/schemas/digital-products";

const product: OwnedDigitalProduct = {
  id: "dp_1",
  title: "Video course",
  subtitle: null,
  slug: "video-course-1a2b",
  description: "A course in short videos.",
  category: "VIDEO",
  pricePaise: 50_000,
  status: "DRAFT",
  coverImagePath: null,
  allowVideoDownload: false,
  takenDownAt: null,
  takedownReason: null,
  assets: [],
  sections: [{ id: "sec_1", title: "Week 1", order: 0 }],
  purchaseCount: 0,
  buyerCount: 0,
};

// jsdom has no ResizeObserver; the editor's Radix controls only need it to exist.
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const fetchMock = vi.fn<(url: string, init?: RequestInit) => unknown>();
beforeEach(() => {
  mockPush.mockReset();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ data: {} }),
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

function mountEditor() {
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <DigitalProductEditorContainer
        home={{ kind: "consultant", consultantId: "cp_1" }}
        product={product}
      />
    </QueryClientProvider>,
  );
  const outer = view.container.querySelector("form");
  if (!outer) throw new Error("The offering editor renders no form");
  const submits = vi.fn();
  outer.addEventListener("submit", submits);
  return { outer, submits };
}

const requests = () =>
  fetchMock.mock.calls.map(([url, init]) => ({
    url,
    method: init?.method,
    body: init?.body ? (JSON.parse(String(init.body)) as unknown) : null,
  }));

it("renders no form inside the offering form", () => {
  const { outer } = mountEditor();
  expect(screen.getByLabelText("New section title")).toBeTruthy();
  expect(outer.querySelector("form")).toBeNull();
});

it("adds a section with the button without submitting the offering form", async () => {
  const { submits } = mountEditor();
  fireEvent.change(screen.getByLabelText("New section title"), {
    target: { value: " Week 2 " },
  });
  fireEvent.click(screen.getByRole("button", { name: "Add section" }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  const sent = requests();
  expect(sent.map((r) => `${r.method} ${r.url}`)).toEqual([
    "POST /api/digital-products/dp_1/sections",
  ]);
  expect(productSectionTitleSchema.parse(sent[0].body)).toEqual({
    title: "Week 2",
  });
  expect(submits).not.toHaveBeenCalled();
  expect(mockPush).not.toHaveBeenCalled();
});

it("adds a section with Enter in the title and keeps the key from the offering form", async () => {
  const { submits } = mountEditor();
  const input = screen.getByLabelText("New section title");
  fireEvent.change(input, { target: { value: "Week 2" } });
  // A prevented Enter is what stops the browser's implicit submission of the outer form.
  expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  expect(requests().map((r) => `${r.method} ${r.url}`)).toEqual([
    "POST /api/digital-products/dp_1/sections",
  ]);
  expect(submits).not.toHaveBeenCalled();
  expect(mockPush).not.toHaveBeenCalled();

  // An empty title sends nothing, and Enter still never reaches the outer form.
  fetchMock.mockClear();
  fireEvent.change(input, { target: { value: "   " } });
  expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("saves a section's new title on Enter and keeps the key from the offering form", async () => {
  const { submits } = mountEditor();
  const rename = screen.getByLabelText("Title of Week 1");
  fireEvent.change(rename, { target: { value: "Basics" } });
  expect(fireEvent.keyDown(rename, { key: "Enter" })).toBe(false);
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  const sent = requests();
  expect(sent.map((r) => `${r.method} ${r.url}`)).toEqual([
    "PATCH /api/digital-products/dp_1/sections/sec_1",
  ]);
  expect(productSectionTitleSchema.parse(sent[0].body)).toEqual({
    title: "Basics",
  });
  expect(submits).not.toHaveBeenCalled();
});
