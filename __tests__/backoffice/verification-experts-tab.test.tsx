/**
 * The Experts tab is a table of the queue the Verification badge counts, in
 * the order the route sends (longest waiting first). Its filters live in the
 * URL, a row opens the application's own page, and j, k and Enter walk the rows.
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

const mockPush = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/verification",
  useRouter: () => ({ push: mockPush }),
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
let mockManagesOrganizations = vi.hoisted(() => true);
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/admin",
      tree: "admin",
      can: (surface: string) =>
        mockManagesOrganizations || surface !== "organizations.manage",
    }),
  }),
);
vi.mock("../../hooks/use-media-query", () => ({
  useMediaQuery: () => true,
}));
vi.mock(
  "../../components/dashboard/backoffice/organizations/OrgVerificationQueue",
  () => ({ OrgVerificationQueue: () => <p>Organizations queue</p> }),
);

import { VerificationPageClient } from "../../app/dashboard/(backoffice)/[tree]/verification/VerificationPageClient";
import { ExpertsTab } from "../../components/dashboard/backoffice/verification/ExpertsTab";
import {
  APPLICATION_ID,
  NEXT_APPLICATION_ID,
  application,
  applicationsPage,
  ok,
  pdf,
} from "../fixtures/verification-applications";

const originalFetch = global.fetch;
const mockFetch = vi.fn();
const listUrls = () =>
  mockFetch.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith("/api/admin/verification?"));

const withQueries = (ui: React.ReactNode) => (
  <QueryClientProvider
    client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
  >
    {ui}
  </QueryClientProvider>
);

function serve(rows: unknown[]) {
  mockFetch.mockReset();
  mockFetch.mockImplementation(async (url: string) =>
    String(url).startsWith("/api/backoffice/nav-counts")
      ? ok({
          counts: { verification: 4 },
          queues: {
            expertVerification: { count: 3, oldestAt: null },
            orgVerification: { count: 1, oldestAt: null },
          },
        })
      : ok(applicationsPage(rows as never[])),
  );
  global.fetch = mockFetch as unknown as typeof fetch;
}

function renderTab(search: string, rows: unknown[]) {
  window.history.replaceState(
    null,
    "",
    `/dashboard/admin/verification${search}`,
  );
  serve(rows);
  render(withQueries(<ExpertsTab />));
}

beforeEach(() => {
  mockManagesOrganizations = true;
  mockPush.mockClear();
});
afterEach(() => {
  global.fetch = originalFetch;
});

const rows = () => within(screen.getByRole("table")).getAllByRole("row");
const older = application({
  submittedAt: "2026-11-01T09:00:00.000Z",
  documents: [pdf("doc-a", "Degree"), pdf("doc-b", "Licence")],
});
const newer = application({
  id: NEXT_APPLICATION_ID,
  submittedAt: "2026-11-20T09:00:00.000Z",
  consultant: { name: "Diya Shah", email: "diya@example.test" },
});

describe("the Experts tab", () => {
  it("opens on the pending set the badge counts: no status is sent, and no Clear is offered", async () => {
    renderTab("", [older]);
    await screen.findAllByText("Aarav Anderson");
    const asked = new URLSearchParams(listUrls()[0].split("?")[1]);
    // Without a status the route lists the badge's own predicate.
    expect(asked.get("status")).toBeNull();
    expect(asked.get("search")).toBeNull();
    expect(asked.get("page")).toBe("1");
    expect(screen.getByRole("combobox", { name: "Status" })).toHaveTextContent(
      "Pending review",
    );
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
  });

  it("keeps the route's order, oldest first, with applicant, field, age, document count and status", async () => {
    renderTab("", [older, newer]);
    await screen.findAllByText("Aarav Anderson");
    const [head, first, second] = rows();
    expect(
      within(head)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual(["Applicant", "Applied as", "Submitted", "Documents", "Status"]);
    expect(first).toHaveTextContent("Aarav Anderson");
    expect(first).toHaveTextContent("aarav@example.test");
    expect(first).toHaveTextContent("Careers");
    expect(first).toHaveTextContent(/ago/);
    expect(within(first).getAllByRole("cell")[3]).toHaveTextContent("2");
    expect(first).toHaveTextContent("Pending review");
    expect(second).toHaveTextContent("Diya Shah");
  });

  it("links each row to the application's own page, carrying the list's filters", async () => {
    renderTab("?status=NEEDS_INFO&q=aarav", [
      application({ status: "NEEDS_INFO" }),
    ]);
    const link = within(await screen.findByRole("table")).getByRole("link", {
      name: /Aarav Anderson/,
    });
    expect(link).toHaveAttribute(
      "href",
      `/dashboard/admin/verification/${APPLICATION_ID}?q=aarav&status=NEEDS_INFO`,
    );
    const asked = new URLSearchParams(listUrls()[0].split("?")[1]);
    expect(asked.get("status")).toBe("NEEDS_INFO");
    expect(asked.get("search")).toBe("aarav");
    expect(screen.getByRole("button", { name: "Clear" })).toBeInTheDocument();
  });

  it("walks the rows with j and k and opens the current one with Enter", async () => {
    renderTab("", [older, newer]);
    await screen.findAllByText("Aarav Anderson");
    fireEvent.keyDown(document.body, { key: "j" });
    fireEvent.keyDown(document.body, { key: "j" });
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(mockPush).toHaveBeenCalledWith(
      `/dashboard/admin/verification/${NEXT_APPLICATION_ID}`,
    );
    fireEvent.keyDown(document.body, { key: "k" });
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(mockPush).toHaveBeenLastCalledWith(
      `/dashboard/admin/verification/${APPLICATION_ID}`,
    );
  });

  it("moves back a page when the last applicant on its page is decided elsewhere", async () => {
    let pending = Array.from({ length: 21 }, (_, i) =>
      application({
        id: `0191a1b2-0000-7000-8000-${String(i).padStart(12, "0")}`,
        consultant: { name: `Applicant ${i + 1}` },
      }),
    );
    window.history.replaceState(
      null,
      "",
      "/dashboard/admin/verification?page=2",
    );
    mockFetch.mockReset();
    mockFetch.mockImplementation(async (url: string) => {
      const page = Number(
        new URL(String(url), "http://test").searchParams.get("page"),
      );
      return ok(
        applicationsPage(pending.slice((page - 1) * 20, page * 20), {
          page,
          total: pending.length,
        }),
      );
    });
    global.fetch = mockFetch as unknown as typeof fetch;
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <ExpertsTab />
      </QueryClientProvider>,
    );
    expect(await screen.findAllByText("Applicant 21")).not.toHaveLength(0);
    expect(screen.getByText("21–21 of 21")).toBeInTheDocument();

    // Another reviewer approves applicant 21; this list refetches.
    pending = pending.slice(0, 20);
    await client.invalidateQueries();

    expect(await screen.findByText("1–20 of 20")).toBeInTheDocument();
    expect(window.location.search).toBe("");
    expect(screen.queryByText("21–20 of 20")).toBeNull();
  });

  it("says all caught up on an empty queue, and offers Clear when a filter matched nothing", async () => {
    renderTab("", []);
    expect(await screen.findByText("All caught up")).toBeInTheDocument();
    window.history.replaceState(null, "", "/dashboard/admin/verification?q=zz");
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(
      await screen.findByText("Nothing matches these filters"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(window.location.search).toBe(""));
  });
});

describe("the Verification page", () => {
  function renderPage(search: string) {
    window.history.replaceState(
      null,
      "",
      `/dashboard/admin/verification${search}`,
    );
    serve([older]);
    render(withQueries(<VerificationPageClient />));
  }

  it("has an Experts and an Organizations tab, each with its queue's count, and no Documents tab", async () => {
    renderPage("");
    expect(
      await screen.findByRole("tab", { name: "Experts (3)" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      screen.getByRole("tab", { name: "Organizations (1)" }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.queryByRole("tab", { name: /Documents/ })).toBeNull();
    expect(screen.queryByText(/consultant/i)).toBeNull();
  });

  it("opens the Organizations tab from the queue's link and starts Experts clean on the way back", async () => {
    renderPage("?tab=organizations");
    expect(await screen.findByText("Organizations queue")).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole("tab", { name: /^Experts/ }));
    await waitFor(() => expect(window.location.search).toBe(""));
    fireEvent.mouseDown(screen.getByRole("tab", { name: /^Organizations/ }));
    await waitFor(() =>
      expect(window.location.search).toBe("?tab=organizations"),
    );
  });

  it("hides the Organizations tab from a viewer who does not manage organizations", async () => {
    mockManagesOrganizations = false;
    renderPage("?tab=organizations");
    expect(
      await screen.findByRole("tab", { name: /^Experts/ }),
    ).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(screen.queryByText("Organizations queue")).toBeNull();
  });
});
