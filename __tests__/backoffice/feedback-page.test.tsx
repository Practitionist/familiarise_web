/**
 * The Feedback page: three tabs over the five stored statuses, a table whose
 * rows open their full text in place, one named message per action, a batch
 * Mark seen with each row's own outcome, and a support case that starts from a
 * feedback's author and title.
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
  usePathname: () => "/dashboard/staff/feedback",
  useRouter: () => ({ push: vi.fn() }),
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
let mockCanOpenCases = vi.hoisted(() => true);
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/staff",
      can: (surface: string) =>
        mockCanOpenCases || surface !== "tickets.manage",
    }),
  }),
);
vi.mock("../../hooks/use-media-query", () => ({
  useMediaQuery: () => true,
}));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

import { FeedbackPage } from "../../components/dashboard/shared/FeedbackPage";

// jsdom has no ResizeObserver; the Radix checkbox only needs it to exist.
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const A = "0191a1b2-0000-7000-8000-00000000000a";
const B = "0191a1b2-0000-7000-8000-00000000000b";

const feedback = (patch: Record<string, unknown> = {}) => ({
  id: A,
  title: "Calendar sync",
  description: "Please add Outlook.\nGoogle alone is not enough for my team.",
  rating: 4,
  category: "FEATURE_REQUEST",
  status: "PENDING",
  user: {
    id: "u-asha",
    name: "Asha Rao",
    email: "asha@example.test",
    image: "https://lh3.googleusercontent.com/a/asha",
    role: "USER",
  },
  createdAt: "2026-11-16T09:00:00.000Z",
  updatedAt: "2026-11-16T09:00:00.000Z",
  ...patch,
});

const ok = (body: unknown) =>
  ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

const originalFetch = global.fetch;
const mockFetch = vi.fn();
const listUrls = () =>
  mockFetch.mock.calls
    .filter(([, init]) => !init?.method)
    .map(([url]) => new URLSearchParams(String(url).split("?")[1]));
const writes = () =>
  mockFetch.mock.calls
    .filter(([, init]) => init?.method)
    .map(([url, init]) => ({
      method: init.method as string,
      url: String(url),
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    }));

function renderPage({
  search = "",
  rows = [feedback()],
  answer = {},
}: {
  search?: string;
  rows?: unknown[];
  /** What a write answers. */
  answer?: unknown;
} = {}) {
  window.history.replaceState(null, "", `/dashboard/staff/feedback${search}`);
  mockFetch.mockReset();
  mockFetch.mockImplementation(async (_url: string, init?: RequestInit) =>
    init?.method
      ? ok(answer)
      : ok({
          feedbacks: rows,
          counts: { new: 4, seen: 5, done: 6 },
          categories: ["BUG_REPORT", "FEATURE_REQUEST", "SUPPORT_FLOW"],
          pagination: { total: rows.length, page: 1, limit: 20, totalPages: 1 },
        }),
  );
  global.fetch = mockFetch as unknown as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <FeedbackPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mockCanOpenCases = true;
  mockToast.mockClear();
});
afterEach(() => {
  global.fetch = originalFetch;
});

/** The desktop table, once the first page has loaded. */
const table = () => screen.findByRole("table");
const button = (name: string) => screen.getByRole("button", { name });

describe("the Feedback page", () => {
  it("is titled Feedback, with three counted tabs, no stat cards and no id column", async () => {
    renderPage();
    expect(
      screen.getByRole("heading", { level: 1, name: "Feedback" }),
    ).toBeInTheDocument();
    expect(await screen.findByRole("tab", { name: "New (4)" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("tab", { name: "Seen (5)" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Done (6)" })).toBeInTheDocument();
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(
      within(await table())
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent)
        .filter(Boolean),
    ).toEqual(["Submitted", "Who", "Category", "Rating", "Title"]);
    for (const gone of [
      "Manage and respond to user feedback across the platform",
      "Acknowledged",
      "In Progress",
      "Resolved",
      "Total",
      A.slice(0, 8).toUpperCase(),
    ]) {
      expect(screen.queryByText(gone)).toBeNull();
    }
    // One request serves the rows and all three counts.
    expect(listUrls()).toHaveLength(1);
    expect(listUrls()[0].get("state")).toBe("new");
    expect(listUrls()[0].get("order")).toBe("desc");
  });

  it("keeps the tab, filters and sort in the URL and asks the route for them", async () => {
    renderPage({ search: "?state=done&category=BUG_REPORT&rating=2" });
    expect(
      await screen.findByRole("tab", { name: "Done (6)" }),
    ).toHaveAttribute("aria-selected", "true");
    const asked = listUrls()[0];
    expect(asked.get("state")).toBe("done");
    expect(asked.get("category")).toBe("BUG_REPORT");
    expect(asked.get("rating")).toBe("2");

    fireEvent.mouseDown(screen.getByRole("tab", { name: "Seen (5)" }));
    await waitFor(() =>
      expect(window.location.search).toBe(
        "?state=seen&category=BUG_REPORT&rating=2",
      ),
    );
    fireEvent.mouseDown(screen.getByRole("tab", { name: "New (4)" }));
    await waitFor(() =>
      expect(window.location.search).toBe("?category=BUG_REPORT&rating=2"),
    );

    fireEvent.click(button("Submitted"));
    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).get("sort")).toBe(
        "createdAt",
      ),
    );
    await waitFor(() => expect(listUrls().at(-1)?.get("order")).toBe("asc"));

    fireEvent.click(button("Clear"));
    await waitFor(() => expect(window.location.search).toBe(""));
  });

  it("shows who, category and rating, and links the author to their account", async () => {
    renderPage();
    const row = within(await table())
      .getByText("Calendar sync")
      .closest("tr") as HTMLElement;
    expect(within(row).getByRole("link", { name: /Asha Rao/ })).toHaveAttribute(
      "href",
      "/dashboard/staff/users/u-asha",
    );
    expect(row).toHaveTextContent("Feature request");
    expect(within(row).getByLabelText("4 out of 5")).toHaveTextContent("4/5");
    // The author's photo is not loaded from its host.
    expect(document.querySelector("img")).toBeNull();
  });

  it("opens the full text in the row, not in a dialog", async () => {
    renderPage();
    const title = within(await table()).getByRole("button", {
      name: "Calendar sync",
    });
    expect(title).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/Google alone is not enough/)).toBeNull();
    fireEvent.click(title);
    expect(title).toHaveAttribute("aria-expanded", "true");
    const row = title.closest("tr") as HTMLElement;
    expect(row).toHaveTextContent(
      "Please add Outlook. Google alone is not enough for my team.",
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(title);
    expect(screen.queryByText(/Google alone is not enough/)).toBeNull();
  });
});

describe("a row's actions", () => {
  it("Mark seen writes ACKNOWLEDGED and says so", async () => {
    renderPage();
    const row = within(await table())
      .getByText("Calendar sync")
      .closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Mark seen" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({
      method: "PATCH",
      url: `/api/staff/feedbacks/${A}`,
      body: { status: "ACKNOWLEDGED" },
    });
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({ title: "Marked as seen" }),
    );
    expect(JSON.stringify(mockToast.mock.calls)).not.toMatch(
      /Status updated successfully/,
    );
  });

  it("Mark done, in the opened row, writes RESOLVED", async () => {
    renderPage();
    fireEvent.click(
      within(await table()).getByRole("button", { name: "Calendar sync" }),
    );
    fireEvent.click(
      within(await table()).getByRole("button", { name: "Mark done" }),
    );
    await waitFor(() =>
      expect(writes()[0]?.body).toEqual({ status: "RESOLVED" }),
    );
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({ title: "Marked as done" }),
    );
  });

  it.each([
    ["ACKNOWLEDGED", "seen", "Mark done", "RESOLVED", "Marked as done"],
    ["IN_PROGRESS", "seen", "Mark done", "RESOLVED", "Marked as done"],
    ["RESOLVED", "done", "Reopen", "PENDING", "Reopened"],
    ["CLOSED", "done", "Reopen", "PENDING", "Reopened"],
  ])(
    "a %s feedback sits under %s and offers %s, which writes %s",
    async (status, state, label, written, said) => {
      renderPage({ search: `?state=${state}`, rows: [feedback({ status })] });
      const row = within(await table())
        .getByText("Calendar sync")
        .closest("tr") as HTMLElement;
      expect(
        within(row)
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(["Calendar sync", label]);
      // Only new feedback can be ticked for the batch.
      expect(within(await table()).queryByRole("checkbox")).toBeNull();
      fireEvent.click(within(row).getByRole("button", { name: label }));
      await waitFor(() =>
        expect(writes()[0]?.body).toEqual({ status: written }),
      );
      await waitFor(() =>
        expect(mockToast).toHaveBeenCalledWith({ title: said }),
      );
    },
  );

  it("says what the route said when a change is refused", async () => {
    renderPage();
    const row = within(await table())
      .getByText("Calendar sync")
      .closest("tr") as HTMLElement;
    mockFetch.mockImplementationOnce(async function () {
      return {
        ok: false,
        status: 409,
        json: async () => ({
          error: "Feedback status was modified concurrently",
        }),
      };
    });
    fireEvent.click(within(row).getByRole("button", { name: "Mark seen" }));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        title: "The feedback was not updated",
        description: "Feedback status was modified concurrently",
        variant: "destructive",
      }),
    );
  });
});

describe("batch Mark seen", () => {
  it("sends the ticked rows in one request and shows each one that could not be changed", async () => {
    renderPage({
      rows: [feedback(), feedback({ id: B, title: "Dark mode" })],
      answer: {
        results: [
          { id: A, title: "Calendar sync", ok: true },
          {
            id: B,
            title: "Dark mode",
            ok: false,
            error: "Already seen or done.",
          },
        ],
      },
    });
    await table();
    expect(screen.queryByRole("toolbar")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all rows" }));
    const bar = screen.getByRole("toolbar", {
      name: "Actions on the selected feedback",
    });
    expect(bar).toHaveTextContent("2 selected");
    fireEvent.click(within(bar).getByRole("button", { name: "Mark seen" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({
      method: "POST",
      url: "/api/staff/feedbacks/batch",
      body: { ids: [A, B], status: "ACKNOWLEDGED" },
    });
    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent("1 marked as seen, 1 could not be:");
    expect(notice).toHaveTextContent("Dark mode: Already seen or done.");
    // The selection is spent, so the bar is gone.
    await waitFor(() => expect(screen.queryByRole("toolbar")).toBeNull());
    // The live region holds text only: the button sits beside it.
    expect(within(notice).queryByRole("button")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("Open as support case", () => {
  it("opens the outbound request for the feedback's author, with its title as the subject", async () => {
    renderPage();
    fireEvent.click(
      within(await table()).getByRole("button", { name: "Calendar sync" }),
    );
    fireEvent.click(
      within(await table()).getByRole("button", {
        name: "Open as support case",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("New outbound support request");
    expect(dialog).toHaveTextContent("Asha Rao · asha@example.test");
    expect(within(dialog).getByLabelText("Subject *")).toHaveValue(
      "Calendar sync",
    );
    expect(within(dialog).getByLabelText("Message *")).toHaveValue("");
  });

  it("is not offered to a viewer who cannot open cases", async () => {
    mockCanOpenCases = false;
    renderPage();
    fireEvent.click(
      within(await table()).getByRole("button", { name: "Calendar sync" }),
    );
    expect(
      screen.queryByRole("button", { name: "Open as support case" }),
    ).toBeNull();
  });
});
