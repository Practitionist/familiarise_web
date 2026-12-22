// Invariant: a product editor keeps its form, and what the owner typed, when a
// background refetch fails for a retryable reason; it shows an inline notice
// with Retry. A failed first load, or a refetch that answers 403 or 404 (access
// lost), still leaves the editor for the error boundary or the not-found page.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useParams: () => ({
    consultantId: "cp_1",
    type: "digital-product",
    offeringId: "dp_1",
  }),
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/dashboard",
}));
// The session-backed zone hook loads the auth client, which jsdom cannot import.
vi.mock("@/lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));
vi.mock("@/components/offerings/editor/OfferingEditorContainer", () => ({
  OfferingEditorContainer: () => null,
}));
// The editor itself is out of scope: a stand-in with one uncontrolled field.
vi.mock("@/components/offerings/editor/DigitalProductEditorContainer", () => ({
  DigitalProductEditorContainer: ({
    product,
  }: {
    product: { title: string };
  }) => <input aria-label="Title" defaultValue={product.title} />,
}));
vi.mock("@/components/DashboardErrorBoundary", () => ({
  DashboardErrorBoundary: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { OrgProductEditor } from "@/app/dashboard/organization/[orgId]/catalog/products/[productId]/OrgProductEditor";
import EditOfferingPage from "@/app/dashboard/consultant/[consultantId]/(features)/offerings/[type]/[offeringId]/edit/page";
import { digitalProductQueryKey } from "@/components/offerings/editor/load-offering";

const product = vi.hoisted(() => ({
  id: "dp_1",
  title: "Saved title",
  subtitle: null,
  slug: "saved-title",
  description: "A product.",
  category: "DOCUMENT",
  pricePaise: 50_000,
  status: "DRAFT",
  coverImagePath: null,
  allowVideoDownload: false,
  takenDownAt: null,
  takedownReason: null,
  assets: [],
  sections: [],
  purchaseCount: 0,
  buyerCount: 0,
}));

class Boundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    return this.state.error ? (
      <p data-testid="boundary">{this.state.error.message}</p>
    ) : (
      this.props.children
    );
  }
}

const fetchMock = vi.fn();
let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

const respond = (status: number, body: unknown = {}) =>
  Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  fetchMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));
async function waitFor(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await flush();
  expect(check()).toBe(true);
}

const titleField = () =>
  container.querySelector<HTMLInputElement>('input[aria-label="Title"]');
const boundary = () => container.querySelector('[data-testid="boundary"]');

const editors: Array<[string, () => React.ReactElement]> = [
  ["organisation", () => <OrgProductEditor orgId="org_1" productId="dp_1" />],
  ["consultant", () => <EditOfferingPage />],
];

function mount(editor: () => React.ReactElement) {
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <Boundary>{editor()}</Boundary>
      </QueryClientProvider>,
    ),
  );
}

async function refetch() {
  await act(() =>
    client.invalidateQueries({ queryKey: digitalProductQueryKey("dp_1") }),
  );
  await flush();
}

describe.each(editors)("the %s product editor", (_name, editor) => {
  it("keeps the form and the typed value through a failed refetch, with a retry notice", async () => {
    fetchMock.mockImplementationOnce(() => respond(200, { data: product }));
    mount(editor);
    await waitFor(() => titleField() !== null);
    titleField()!.value = "Typed but unsaved";

    fetchMock.mockImplementationOnce(() => respond(500));
    await refetch();

    expect(boundary()).toBeNull();
    expect(titleField()?.value).toBe("Typed but unsaved");
    const notice = container.querySelector('[role="alert"]');
    expect(notice?.textContent).toMatch(/Couldn.t refresh this product/);
    expect(notice?.querySelector("button")?.textContent).toBe("Retry");
  });

  it("throws to the boundary when the first load fails", async () => {
    fetchMock.mockImplementationOnce(() => respond(500));
    mount(editor);
    await waitFor(() => boundary() !== null);
    expect(titleField()).toBeNull();
  });

  it.each([403, 404])(
    "leaves the editor when a refetch answers %s",
    async (status) => {
      fetchMock.mockImplementationOnce(() => respond(200, { data: product }));
      mount(editor);
      await waitFor(() => titleField() !== null);

      fetchMock.mockImplementationOnce(() => respond(status));
      await refetch();

      await waitFor(() => boundary() !== null);
      expect(titleField()).toBeNull();
    },
  );
});
