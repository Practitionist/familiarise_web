/**
 * Moderation is two queues on one page: Reports and Products. Each tab's count
 * is the queue the Moderation badge adds up; the Products tab opens on the
 * products with an open report; dismissing a product report takes it out of
 * the count.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/moderation",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => {
    const search = useSyncExternalStore(
      (notify) => {
        window.addEventListener("popstate", notify);
        return () => window.removeEventListener("popstate", notify);
      },
      () => window.location.search,
    );
    return new URLSearchParams(search);
  },
}));
vi.mock("../../lib/navigation/history", () => ({
  replaceUrl: (target: string) => {
    window.history.replaceState(null, "", target);
    window.dispatchEvent(new PopStateEvent("popstate"));
  },
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      tree: "admin",
      basePath: "/dashboard/admin",
      can: () => true,
    }),
  }),
);
vi.mock("../../hooks/use-media-query", () => ({
  useMediaQuery: () => true,
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
// The audited-action client sends the viewer's identity header, which needs the auth client.
vi.mock("../../lib/auth/reauth-client", () => ({
  fetchWithReauth: (input: RequestInfo | URL, init?: RequestInit) =>
    fetch(input, init),
}));

import { ModerationPageClient } from "../../app/dashboard/(backoffice)/[tree]/moderation/ModerationPageClient";
import { ProductDecision } from "../../components/dashboard/backoffice/products/ProductDecision";
import { useBackofficeNavCounts } from "../../components/dashboard/backoffice/useBackofficeNavCounts";
import { ok, reportsPage } from "../fixtures/moderation-reports";

const AT = "2026-12-01T06:00:00.000Z";
const productRow = (over: Record<string, unknown> = {}) => ({
  id: "dp-1",
  title: "Interview kit",
  owner: { id: "u-a", name: "Asha", email: "asha@example.com" },
  organizationName: null,
  category: "DOCUMENT",
  pricePaise: 49_900,
  status: "PUBLISHED",
  takenDownAt: null,
  fileCount: 2,
  totalBytes: 4096,
  videoSeconds: null,
  purchases: 3,
  openReports: 2,
  oldestOpenReportAt: AT,
  ...over,
});

const originalFetch = global.fetch;
const mockFetch = vi.fn();
const requested = (prefix: string) =>
  mockFetch.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith(prefix));

/** The queue counts `nav-counts?detail=1` answers; `productReports` can change between reads. */
let productReportCount = 2;
const navCounts = () => ({
  counts: { moderation: 12 + productReportCount },
  queues: {
    reports: { count: 12, oldestAt: AT },
    productReports: {
      count: productReportCount,
      oldestAt: productReportCount > 0 ? AT : null,
    },
  },
});

function serve(products: unknown[]) {
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (init?.method === "POST") {
      // A dismissed report no longer counts as open.
      productReportCount -= 1;
      return ok({ id: "r-1", resolvedAt: AT });
    }
    if (path.startsWith("/api/backoffice/nav-counts")) return ok(navCounts());
    if (path.startsWith("/api/admin/digital-products")) {
      return ok({
        rows: products,
        total: products.length,
        page: 1,
        pageSize: 50,
      });
    }
    return ok(reportsPage([]));
  });
  global.fetch = mockFetch as unknown as typeof fetch;
}

const withQueries = (ui: React.ReactNode) => (
  <QueryClientProvider
    client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
  >
    {ui}
  </QueryClientProvider>
);

function renderPage(search: string, products: unknown[] = []) {
  window.history.replaceState(null, "", `/dashboard/admin/moderation${search}`);
  serve(products);
  render(withQueries(<ModerationPageClient />));
}

beforeEach(() => {
  productReportCount = 2;
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("the Moderation page", () => {
  it("has two tabs, each with its queue's count, and no stat cards", async () => {
    renderPage("");
    expect(
      await screen.findByRole("tab", { name: "Reports (12)" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      screen.getByRole("tab", { name: "Products (2)" }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(requested("/api/backoffice/nav-counts")).toEqual([
      "/api/backoffice/nav-counts?tree=admin&detail=1",
    ]);
    for (const card of [
      "Pending Reports",
      "Reported reviews",
      "Resolved Today",
    ]) {
      expect(screen.queryByText(card)).toBeNull();
    }
    expect(requested("/api/staff/moderation/stats")).toEqual([]);
    expect(requested("/api/staff/moderation/reviews")).toEqual([]);
  });

  it("keeps the tab in the URL and starts the other tab without this one's filters", async () => {
    renderPage("?status=DISMISSED&q=late");
    fireEvent.mouseDown(
      await screen.findByRole("tab", { name: "Products (2)" }),
    );
    await waitFor(() => expect(window.location.search).toBe("?tab=products"));
    expect(screen.getByRole("tab", { name: "Products (2)" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Reports (12)" }));
    await waitFor(() => expect(window.location.search).toBe(""));
  });
});

describe("the Products tab", () => {
  it("opens on the products with an open report, each row a link to its decision page", async () => {
    renderPage("?tab=products", [productRow()]);
    await screen.findAllByText("Interview kit");
    const asked = new URLSearchParams(
      requested("/api/admin/digital-products")[0].split("?")[1],
    );
    expect(asked.get("view")).toBe("reported");
    expect(asked.get("q")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Show" })).toHaveTextContent(
      "Has open reports",
    );
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
    const [head, row] = within(screen.getByRole("table")).getAllByRole("row");
    expect(
      within(head)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent)
        .slice(0, 4),
    ).toEqual(["Product", "Owner", "Open reports", "Oldest report"]);
    expect(within(row).getByRole("link")).toHaveAttribute(
      "href",
      "/dashboard/admin/products/dp-1",
    );
  });

  it("reads all products as a filter value, and searches by the URL's text", async () => {
    renderPage("?tab=products&view=all&q=kit", [productRow()]);
    await screen.findAllByText("Interview kit");
    const asked = new URLSearchParams(
      requested("/api/admin/digital-products").at(-1)?.split("?")[1],
    );
    expect(asked.get("view")).toBe("all");
    expect(asked.get("q")).toBe("kit");
    expect(screen.getByRole("combobox", { name: "Show" })).toHaveTextContent(
      "All products",
    );
  });

  it("says all caught up when no product has an open report", async () => {
    renderPage("?tab=products");
    expect(await screen.findByText("All caught up")).toBeInTheDocument();
  });

  it("says nothing matches when a filter empties the list", async () => {
    renderPage("?tab=products&view=takenDown");
    expect(
      await screen.findByText("Nothing matches these filters"),
    ).toBeInTheDocument();
  });
});

describe("dismissing a product report", () => {
  function OpenProductReports() {
    const count = useBackofficeNavCounts({ detail: true }).data?.queues
      ?.productReports?.count;
    return <p>Open product reports: {count ?? "…"}</p>;
  }

  it("posts the reason to the dismiss route and takes the report out of the count", async () => {
    serve([]);
    render(
      withQueries(
        <>
          <OpenProductReports />
          <ProductDecision
            product={{
              id: "dp-1",
              title: "Interview kit",
              takenDownAt: null,
              takedownReason: null,
            }}
            openReports={[
              {
                id: "r-1",
                reason: "Not what it says",
                createdAt: AT,
                reporter: {
                  id: "u-r",
                  name: "Riya",
                  email: "riya@example.com",
                },
              },
            ]}
            canModerate
            canRestore={false}
          />
        </>,
      ),
    );
    expect(
      await screen.findByText("Open product reports: 2"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss report" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox"), {
      target: { value: "The listing matches its files" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Dismiss report" }),
    );

    expect(
      await screen.findByText("Open product reports: 1"),
    ).toBeInTheDocument();
    const [url, init] = mockFetch.mock.calls.find(
      ([, options]) => options?.method === "POST",
    ) as [string, RequestInit];
    expect(url).toBe("/api/admin/digital-products/dp-1/reports/r-1/dismiss");
    expect(JSON.parse(String(init.body))).toEqual({
      reason: "The listing matches its files",
    });
  });

  it("offers Restore, not Take down, on a taken-down product, and only to a viewer who may restore", () => {
    serve([]);
    const taken = {
      id: "dp-1",
      title: "Interview kit",
      takenDownAt: AT,
      takedownReason: "Pirated",
    };
    const { unmount } = render(
      withQueries(
        <ProductDecision
          product={taken}
          openReports={[]}
          canModerate
          canRestore
        />,
      ),
    );
    expect(screen.getByRole("button", { name: "Restore" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Take down" })).toBeNull();
    unmount();
    render(
      withQueries(
        <ProductDecision
          product={taken}
          openReports={[]}
          canModerate
          canRestore={false}
        />,
      ),
    );
    expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
    expect(screen.getByText("Pirated")).toBeInTheDocument();
  });
});
