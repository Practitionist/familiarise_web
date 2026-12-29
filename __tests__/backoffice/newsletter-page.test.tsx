/**
 * The newsletter page: Compose and Subscribers are tabs in the URL, the
 * preview is the route's own render inside a frame that can run nothing, a
 * test goes to the admin with no reason asked, and a send to the list is
 * confirmed with the count the server gave for that audience.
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
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A URL store that re-renders on writes, standing in for the App Router's
// sync of `history.replaceState` into `useSearchParams`.
const listeners = vi.hoisted(() => new Set<() => void>());
const urlStore = vi.hoisted(() => ({
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  snapshot: () => window.location.search,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/newsletter",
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
const mockCan = vi.hoisted(() => ({ send: true }));
vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({ can: () => mockCan.send }),
  }),
);
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("@/hooks/use-media-query", () => ({
  useMediaQuery: () => true,
  useIsDesktop: () => true,
}));

import { NewsletterManagement } from "@/components/dashboard/backoffice/growth/NewsletterManagement";
import type { CampaignSummary } from "@/lib/newsletter/campaigns";
import {
  describeAudience,
  subscriberLine,
} from "@/components/dashboard/backoffice/growth/newsletter-requests";

/** What the broadcast route answers: `listRecentCampaigns()` as JSON. */
const mockCampaigns: { list: CampaignSummary[] } = { list: [] };
const RENDERED = "<meta x><p>Hello</p><div>footer</div>";
const mockFetch = vi.fn();
const mockTestSend = { sent: 1, failed: 0 };

const posts = () =>
  mockFetch.mock.calls
    .filter(([, init]) => init?.method === "POST")
    .map(([, init]) => JSON.parse(init.body));

function renderPage(search = "") {
  window.history.replaceState(null, "", `/dashboard/admin/newsletter${search}`);
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const answer = () => {
      if (body?.mode === "preview") {
        return {
          matching: 1300,
          sendable: 1240,
          skippedNoConsent: 40,
          skippedSuppressed: 15,
          skippedHeld: 5,
          limit: 2000,
        };
      }
      if (body?.mode === "render") return { html: RENDERED };
      if (body?.mode === "test") {
        return { success: true, ...mockTestSend, total: 1 };
      }
      if (body) return { success: true, campaignId: "c-1", queued: 2 };
      if (url.endsWith("/broadcast"))
        return JSON.parse(JSON.stringify({ campaigns: mockCampaigns.list }));
      return {
        items: [
          {
            id: "m-1",
            email: "ravi@example.test",
            name: "Ravi",
            status: "SUBSCRIBED",
            source: "FOOTER",
            tags: [],
            confirmedAt: "2026-12-01T00:00:00.000Z",
            unsubscribedAt: null,
            createdAt: "2026-12-01T00:00:00.000Z",
          },
        ],
        total: 1,
        page: 1,
        perPage: 50,
        stats: { SUBSCRIBED: 1240, PENDING: 86, UNSUBSCRIBED: 31, BOUNCED: 0 },
      };
    };
    return { ok: true, json: async () => answer() };
  });
  global.fetch = mockFetch as unknown as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <NewsletterManagement />
    </QueryClientProvider>,
  );
}

async function writeMessage() {
  fireEvent.change(screen.getByLabelText("Subject"), {
    target: { value: "Launch" },
  });
  fireEvent.change(screen.getByLabelText("Text, as HTML"), {
    target: { value: "<p>Hello</p>" },
  });
  // The preview is asked for once typing has paused.
  await act(async () => {
    vi.advanceTimersByTime(500);
  });
}

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
beforeEach(() => {
  vi.useFakeTimers();
  mockFetch.mockReset();
  mockToast.mockReset();
  mockCan.send = true;
  mockTestSend.sent = 1;
  mockTestSend.failed = 0;
  mockCampaigns.list = [];
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("tabs", () => {
  it("opens on writing one and keeps the chosen tab in the URL", async () => {
    renderPage();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Write one",
      "Who gets it",
    ]);
    expect(screen.getByLabelText("Subject")).toBeTruthy();

    fireEvent.mouseDown(screen.getByRole("tab", { name: "Who gets it" }));
    await waitFor(() =>
      expect(window.location.search).toBe("?show=subscribers"),
    );
    expect(await screen.findByLabelText("Search the list")).toBeTruthy();
  });

  it("opens straight on Subscribers from its URL", async () => {
    renderPage("?show=subscribers");
    expect(await screen.findAllByText("ravi@example.test")).not.toHaveLength(0);
    expect(screen.queryByLabelText("Subject")).toBeNull();
  });

  it("offers no Compose tab to a viewer who may not send", async () => {
    mockCan.send = false;
    renderPage();
    expect(await screen.findByLabelText("Search the list")).toBeTruthy();
    expect(screen.queryByLabelText("Subject")).toBeNull();
    expect(posts()).toEqual([]);
  });
});

describe("campaigns", () => {
  const finished = (unconfirmed: number): CampaignSummary => ({
    id: "c-1",
    subject: "Launch",
    status: "FINISHED",
    createdAt: new Date("2026-12-20T04:30:00.000Z"),
    finishedAt: new Date("2026-12-20T05:00:00.000Z"),
    queued: 0,
    sent: 117,
    failed: 1,
    unconfirmed,
    skipped: [],
  });

  it("counts messages that may have been delivered apart from failed ones, and says they are not sent again", async () => {
    mockCampaigns.list = [finished(2)];
    renderPage();
    expect(
      await screen.findByText(
        "0 waiting · 117 sent · 0 skipped · 1 failed · 2 not known",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(/it may have arrived, so we don’t send it again/),
    ).toBeTruthy();
  });

  it.each([
    ["an empty list", [], "Sent newsletters could not be loaded"],
    ["a list", [finished(0)], /could not be loaded again/],
  ])(
    "says so when %s can't be read again, and offers another try",
    async (_what, before, says) => {
      mockCampaigns.list = before;
      renderPage();
      await screen.findByText(
        before.length ? "Launch" : "No newsletter sent yet",
      );
      const answer = mockFetch.getMockImplementation();
      mockFetch.mockImplementation(async (url: string, init?: RequestInit) =>
        url.endsWith("/broadcast")
          ? new Response("{}", { status: 500 })
          : answer?.(url, init),
      );
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      expect(await screen.findByText(says)).toBeTruthy();
      expect(screen.getByRole("button", { name: /again/i })).toBeEnabled();
      expect(screen.queryByText("No newsletter sent yet")).toBeNull();
      expect(screen.queryAllByText("Launch")).toHaveLength(before.length);
    },
  );

  it("says nothing of unconfirmed messages when there are none", async () => {
    mockCampaigns.list = [finished(0)];
    renderPage();
    expect(
      await screen.findByText("0 waiting · 117 sent · 0 skipped · 1 failed"),
    ).toBeTruthy();
    expect(screen.queryByText(/Not known/i)).toBeNull();
  });
});

describe("subscribers", () => {
  it("says the totals in one line in place of the stat cards", async () => {
    renderPage("?show=subscribers");
    expect(
      await screen.findByText(
        "1,240 confirmed, 86 not confirmed yet, 31 unsubscribed",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("Awaiting confirmation")).toBeNull();
  });

  it("names bounced addresses only when there are some", () => {
    const stats = { SUBSCRIBED: 1240, PENDING: 86, UNSUBSCRIBED: 31 };
    expect(subscriberLine({ ...stats, BOUNCED: 0 })).toBe(
      "1,240 confirmed, 86 not confirmed yet, 31 unsubscribed",
    );
    expect(subscriberLine({ ...stats, BOUNCED: 4 })).toBe(
      "1,240 confirmed, 86 not confirmed yet, 31 unsubscribed, 4 bounced",
    );
  });

  it("keeps the status filter and the page in the URL and sends them to the list", async () => {
    renderPage("?show=subscribers&status=PENDING&page=2");
    await waitFor(() =>
      expect(mockFetch.mock.calls.map(([url]) => String(url))).toContain(
        "/api/admin/newsletter?status=PENDING&page=2&perPage=50",
      ),
    );
    // The export downloads the same filtered set.
    expect(
      screen.getByRole("link", { name: "Download CSV" }).getAttribute("href"),
    ).toBe("/api/admin/newsletter?status=PENDING&format=csv");
  });
});

it("searches the list after a pause in typing, and Clear resets it", async () => {
  renderPage("?show=subscribers");
  const searches = () =>
    mockFetch.mock.calls.map(([url]) =>
      new URL(String(url), "http://x").searchParams.get("search"),
    );
  const input = screen.getByLabelText("Search the list");
  fireEvent.change(input, { target: { value: "ravi@" } });
  expect(searches()).not.toContain("ravi@");
  await act(async () => {
    vi.advanceTimersByTime(300);
  });
  expect(searches()).toContain("ravi@");
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(input).toHaveValue("");
  expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
});

describe("compose", () => {
  it("shows the route's render in a frame that can run nothing", async () => {
    renderPage();
    await writeMessage();

    const frame = await screen.findByTitle("Newsletter preview");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame.hasAttribute("sandbox")).toBe(true);
    expect(frame.getAttribute("sandbox")).toBe("");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("srcdoc")).toBe(RENDERED);
    expect(frame.hasAttribute("src")).toBe(false);
    expect(posts()).toContainEqual({
      mode: "render",
      htmlBody: "<p>Hello</p>",
    });
  });

  it("offers a narrow width for the preview", async () => {
    renderPage();
    await writeMessage();
    const frame = await screen.findByTitle("Newsletter preview");
    expect(frame.className).not.toContain("max-w-sm");

    fireEvent.click(screen.getByRole("button", { name: "Phone" }));
    expect(frame.className).toContain("max-w-sm");
    expect(
      screen
        .getByRole("button", { name: "Phone" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("never injects HTML into the page itself", () => {
    const dir = join(process.cwd(), "components/dashboard/backoffice/growth");
    for (const file of readdirSync(dir)) {
      expect({
        file,
        injects: readFileSync(join(dir, file), "utf8").includes(
          "dangerouslySetInnerHTML",
        ),
      }).toEqual({ file, injects: false });
    }
  });

  it("says the audience and the server's count before anything is sent", async () => {
    renderPage();
    expect(await screen.findByText(/1,240 people will get it/)).toBeTruthy();
    expect(screen.getByText(/Every confirmed subscriber/)).toBeTruthy();
    expect(describeAudience({ role: "EXPERT", tags: ["beta", "india"] })).toBe(
      "Experts, tagged beta or india",
    );
    expect(describeAudience({ sources: ["FOOTER"] })).toBe(
      "Subscribers signed up through Footer",
    );
  });

  it("sends a test to the admin at once, with no reason and no dialog", async () => {
    renderPage();
    await writeMessage();

    fireEvent.click(screen.getByRole("button", { name: "Send me a test" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() =>
      expect(posts()).toContainEqual({
        mode: "test",
        subject: "Launch",
        htmlBody: "<p>Hello</p>",
      }),
    );
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Test sent to you" }),
      ),
    );
  });

  it("says a test that did not go out failed", async () => {
    mockTestSend.sent = 0;
    mockTestSend.failed = 1;
    renderPage();
    await writeMessage();

    fireEvent.click(screen.getByRole("button", { name: "Send me a test" }));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "The test was not sent",
          variant: "destructive",
        }),
      ),
    );
  });

  it.each([
    ["Send to the first 50", "Send to 50 people", "Launch"],
    ["Send to all 1,240", "Send to 1,240 people", ""],
  ])(
    "after %s (confirmed with %s) the subject reads %j",
    async (trigger, confirmLabel, subjectAfter) => {
      renderPage();
      await writeMessage();
      await screen.findByText(/1,240 people will get it/);

      fireEvent.click(
        screen.getByRole("button", { name: new RegExp(trigger) }),
      );
      const dialog = await screen.findByRole("dialog");
      fireEvent.change(within(dialog).getByLabelText("Reason"), {
        target: { value: "December product update" },
      });
      fireEvent.click(
        within(dialog).getByRole("button", { name: confirmLabel }),
      );

      await waitFor(() =>
        expect(mockToast).toHaveBeenCalledWith(
          expect.objectContaining({ title: "The newsletter is on its way" }),
        ),
      );
      expect(screen.getByLabelText("Subject")).toHaveValue(subjectAfter);
    },
  );

  it("confirms a send to the list with the count and still asks for the reason", async () => {
    renderPage();
    await writeMessage();
    await screen.findByText(/1,240 people will get it/);

    fireEvent.click(screen.getByRole("button", { name: "Send to all 1,240" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Send to 1,240 people?")).toBeTruthy();
    expect(
      within(dialog).getByText("An email can’t be taken back."),
    ).toBeTruthy();
    const confirm = within(dialog).getByRole("button", {
      name: "Send to 1,240 people",
    });
    expect(confirm).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText("Reason"), {
      target: { value: "December product update" },
    });
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(posts()).toContainEqual({
        mode: "all",
        subject: "Launch",
        htmlBody: "<p>Hello</p>",
        reason: "December product update",
        audience: {},
      }),
    );
  });
});
