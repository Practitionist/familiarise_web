/**
 * The announcements page: tabs by state with Live first, a badge on each row,
 * one form for a new and an edited announcement that sends start and end, and
 * a confirmation before a banner is taken off the site or put on it.
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const listeners = vi.hoisted(() => new Set<() => void>());
const urlStore = vi.hoisted(() => ({
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  snapshot: () => window.location.search,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/announcements",
  useSearchParams: () => {
    const search = React.useSyncExternalStore(
      urlStore.subscribe,
      urlStore.snapshot,
    );
    return React.useMemo(() => new URLSearchParams(search), [search]);
  },
}));
vi.mock("@/lib/navigation/history", () => ({
  replaceUrl: (target: string) => {
    window.history.replaceState(null, "", target);
    listeners.forEach((listener) => listener());
  },
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { AnnouncementsPage } from "@/components/dashboard/shared/AnnouncementsPage";

const HOUR = 3_600_000;
const soon = () => new Date(Date.now() + 48 * HOUR).toISOString();

function announcement(over: Record<string, unknown> = {}) {
  return {
    id: "a-1",
    title: "Diwali hours",
    content: "Support is closed on Friday",
    isActive: true,
    startDate: null,
    endDate: null,
    backgroundColor: "#000000",
    textColor: "#FFFFFF",
    linkUrl: "https://example.test/hours",
    linkText: "See hours",
    createdAt: "2026-11-16T09:00:00.000Z",
    ...over,
  };
}

const mockFetch = vi.fn();
const listRequests = () =>
  mockFetch.mock.calls
    .filter(([url, init]) => !init?.method && String(url).includes("/manage"))
    .map(([url]) => String(url));
const writes = () =>
  mockFetch.mock.calls
    .filter(([, init]) => init?.method)
    .map(([url, init]) => ({
      url: String(url),
      method: init.method,
      body: init.body ? JSON.parse(init.body) : null,
    }));

function renderPage(rows: unknown[], search = "") {
  window.history.replaceState(
    null,
    "",
    `/dashboard/admin/announcements${search}`,
  );
  mockFetch.mockImplementation(async function (
    _url: string,
    init?: RequestInit,
  ) {
    return {
      ok: true,
      status: 200,
      json: async () =>
        init?.method
          ? { success: true, data: {} }
          : {
              success: true,
              data: rows,
              total: rows.length,
              page: 1,
              limit: 20,
            },
    };
  });
  global.fetch = mockFetch as unknown as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <AnnouncementsPage />
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
beforeEach(() => mockFetch.mockReset());
afterEach(cleanup);

describe("tabs and badges", () => {
  it("lists Live first and opens on it, asking the list for that state", async () => {
    renderPage([announcement()]);

    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Live",
      "Scheduled",
      "Draft",
      "Ended",
      "All",
    ]);
    expect(
      screen.getByRole("tab", { name: "Live" }).getAttribute("aria-selected"),
    ).toBe("true");
    await waitFor(() =>
      expect(listRequests()).toEqual([
        "/api/announcements/manage?page=1&limit=20&state=live",
      ]),
    );
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Announcements",
    );
  });

  it("keeps the chosen tab in the URL and asks for that state", async () => {
    renderPage([]);
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Scheduled" }));

    await waitFor(() =>
      expect(window.location.search).toBe("?state=scheduled"),
    );
    await waitFor(() =>
      expect(listRequests()).toContain(
        "/api/announcements/manage?page=1&limit=20&state=scheduled",
      ),
    );
    expect(
      await screen.findByText("No announcements are scheduled"),
    ).toBeTruthy();
  });

  it("badges each row with its state, on the tab that lists every state", async () => {
    renderPage(
      [
        announcement({ id: "a-live", title: "Live one" }),
        announcement({
          id: "a-sched",
          title: "Scheduled one",
          startDate: soon(),
        }),
        announcement({ id: "a-draft", title: "Draft one", isActive: false }),
        announcement({
          id: "a-ended",
          title: "Ended one",
          endDate: "2026-01-01T00:00:00.000Z",
        }),
      ],
      "?state=all",
    );

    const badgeOf = async (title: string) => {
      const card = (await screen.findByText(title)).closest("div.rounded-xl");
      if (!(card instanceof HTMLElement)) throw new Error(`no card: ${title}`);
      return within(card);
    };
    expect((await badgeOf("Live one")).getByText("Live")).toBeTruthy();
    expect(
      (await badgeOf("Scheduled one")).getByText("Scheduled"),
    ).toBeTruthy();
    expect((await badgeOf("Draft one")).getByText("Draft")).toBeTruthy();
    const ended = await badgeOf("Ended one");
    expect(ended.getByText("Ended")).toBeTruthy();
    // An ended banner shows again only once its dates are edited.
    expect(ended.queryByRole("button", { name: /activate/i })).toBeNull();
    expect(listRequests()).toEqual([
      "/api/announcements/manage?page=1&limit=20",
    ]);
  });
});

describe("confirmations", () => {
  it("asks before a live banner is deactivated, and writes only once confirmed", async () => {
    renderPage([announcement()]);
    fireEvent.click(await screen.findByRole("button", { name: "Deactivate" }));

    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText("Remove this banner for everyone now?"),
    ).toBeTruthy();
    expect(writes()).toEqual([]);

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Remove banner" }),
    );
    await waitFor(() =>
      expect(writes()).toEqual([
        {
          url: "/api/announcements/a-1",
          method: "PATCH",
          body: { isActive: false },
        },
      ]),
    );
  });

  it("leaves the banner alone when the deactivation is cancelled", async () => {
    renderPage([announcement()]);
    fireEvent.click(await screen.findByRole("button", { name: "Deactivate" }));
    const dialog = await screen.findByRole("dialog");

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(writes()).toEqual([]);
  });

  it("asks before a banner is activated for everyone", async () => {
    renderPage([announcement({ isActive: false })], "?state=draft");
    fireEvent.click(await screen.findByRole("button", { name: "Activate" }));

    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText("Show this banner to everyone now?"),
    ).toBeTruthy();
    expect(writes()).toEqual([]);

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Show banner" }),
    );
    await waitFor(() =>
      expect(writes()).toEqual([
        {
          url: "/api/announcements/a-1",
          method: "PATCH",
          body: { isActive: true },
        },
      ]),
    );
  });

  it("deactivates a banner that is not showing yet without asking", async () => {
    renderPage([announcement({ startDate: soon() })], "?state=scheduled");
    fireEvent.click(await screen.findByRole("button", { name: "Deactivate" }));

    await waitFor(() =>
      expect(writes()).toEqual([
        {
          url: "/api/announcements/a-1",
          method: "PATCH",
          body: { isActive: false },
        },
      ]),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("the form", () => {
  it("creates with the start and end typed as India time", async () => {
    renderPage([]);
    fireEvent.click(screen.getByRole("button", { name: /new announcement/i }));
    const form = await screen.findByRole("dialog");

    fireEvent.change(within(form).getByLabelText("Title"), {
      target: { value: "Diwali hours" },
    });
    fireEvent.change(within(form).getByLabelText("Banner text"), {
      target: { value: "Support is closed on Friday" },
    });
    // Saved as a draft, so nothing goes on the site and nothing is asked.
    fireEvent.click(within(form).getByRole("switch", { name: "Active" }));
    fireEvent.change(within(form).getByLabelText(/^Starts/), {
      target: { value: "2030-01-10T10:00" },
    });
    fireEvent.change(within(form).getByLabelText(/^Ends/), {
      target: { value: "2030-01-12T18:30" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Create" }));

    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({
      url: "/api/announcements",
      method: "POST",
      body: {
        title: "Diwali hours",
        content: "Support is closed on Friday",
        isActive: false,
        backgroundColor: "#000000",
        textColor: "#FFFFFF",
        linkUrl: null,
        linkText: null,
        startDate: "2030-01-10T04:30:00.000Z",
        endDate: "2030-01-12T13:00:00.000Z",
        postToInbox: false,
      },
    });
  });

  it("refuses an end at or before the start before anything is sent", async () => {
    renderPage([]);
    fireEvent.click(screen.getByRole("button", { name: /new announcement/i }));
    const form = await screen.findByRole("dialog");
    fireEvent.change(within(form).getByLabelText(/^Starts/), {
      target: { value: "2030-01-10T10:00" },
    });
    fireEvent.change(within(form).getByLabelText(/^Ends/), {
      target: { value: "2030-01-10T10:00" },
    });

    expect(
      within(form).getByText("The end time must be after the start time."),
    ).toBeTruthy();
    expect(within(form).getByRole("button", { name: "Create" })).toBeDisabled();
  });

  it("is the same form for an edit, filled with the row and its dates, and clears a date with null", async () => {
    renderPage(
      [
        announcement({
          isActive: false,
          startDate: "2030-01-10T04:30:00.000Z",
          endDate: "2030-01-12T13:00:00.000Z",
        }),
      ],
      "?state=draft",
    );
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const form = await screen.findByRole("dialog");

    expect(within(form).getByLabelText("Title")).toHaveValue("Diwali hours");
    expect(within(form).getByLabelText(/^Starts/)).toHaveValue(
      "2030-01-10T10:00",
    );
    expect(within(form).getByLabelText(/^Ends/)).toHaveValue(
      "2030-01-12T18:30",
    );
    // Only a new announcement can be posted to inboxes.
    expect(within(form).queryByRole("checkbox", { name: /inbox/i })).toBeNull();

    fireEvent.change(within(form).getByLabelText(/^Ends/), {
      target: { value: "" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({
      url: "/api/announcements/a-1",
      method: "PATCH",
      body: {
        isActive: false,
        startDate: "2030-01-10T04:30:00.000Z",
        endDate: null,
      },
    });
  });

  it("asks before a new announcement that is active goes live, then creates it", async () => {
    renderPage([]);
    fireEvent.click(screen.getByRole("button", { name: /new announcement/i }));
    const form = await screen.findByRole("dialog");
    fireEvent.change(within(form).getByLabelText("Title"), {
      target: { value: "Diwali hours" },
    });
    fireEvent.change(within(form).getByLabelText("Banner text"), {
      target: { value: "Support is closed on Friday" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Create" }));

    const confirm = await screen.findByText(
      "Show this banner to everyone now?",
    );
    expect(writes()).toEqual([]);
    const dialog = confirm.closest("[role=dialog]");
    if (!(dialog instanceof HTMLElement)) throw new Error("no confirm dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Show banner" }),
    );

    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({
      url: "/api/announcements",
      method: "POST",
      body: { isActive: true, postToInbox: false },
    });
  });

  it("previews the banner with the component visitors see, as the text is typed", async () => {
    renderPage([]);
    fireEvent.click(screen.getByRole("button", { name: /new announcement/i }));
    const form = await screen.findByRole("dialog");
    fireEvent.change(within(form).getByLabelText("Banner text"), {
      target: { value: "Support is closed on Friday" },
    });
    fireEvent.change(within(form).getByLabelText("Link URL (optional)"), {
      target: { value: "https://example.test/hours" },
    });

    const preview = within(form).getByRole("region", {
      name: "Banner preview",
    });
    expect(
      within(preview).getByText("Support is closed on Friday"),
    ).toBeTruthy();
    expect(within(preview).getByText("Learn more")).toBeTruthy();
    // The preview's link and close button do nothing.
    expect(within(preview).queryByRole("link")).toBeNull();
    expect(
      within(preview).getByRole("button", { name: "Close announcement" }),
    ).toBeDisabled();
  });

  it("says inbox, not the vendor, on the inbox option", async () => {
    renderPage([]);
    fireEvent.click(screen.getByRole("button", { name: /new announcement/i }));
    const form = await screen.findByRole("dialog");

    expect(
      within(form).getByRole("checkbox", {
        name: "Also post to users' notification inbox",
      }),
    ).toBeTruthy();
    expect(form.textContent).not.toMatch(/novu/i);
  });
});
