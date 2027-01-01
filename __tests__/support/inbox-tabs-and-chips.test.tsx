/**
 * The inbox has four tabs, each with its count, and a chip for each other
 * queue only while that queue holds a case. One request feeds every count.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import { SupportInboxShell } from "@/components/dashboard/backoffice/support/SupportInboxShell";

vi.mock("@/lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/staff/support",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSelectedLayoutSegment: () => null,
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
vi.mock("@/lib/navigation/history", () => ({
  replaceUrl: (target: string) => {
    window.history.replaceState(null, "", target);
    window.dispatchEvent(new PopStateEvent("popstate"));
  },
}));
vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/staff",
      can: () => true,
    }),
  }),
);
vi.mock("@/components/dashboard/backoffice/support/CaseList", () => ({
  CaseList: () => null,
}));
vi.mock(
  "@/components/dashboard/backoffice/support/StaffSupportComposeDialog",
  () => ({ StaffSupportComposeDialog: () => null }),
);

vi.mock("@/hooks/use-media-query", () => ({
  useMediaQuery: () => false,
  useIsDesktop: () => true,
}));
const ARTICLES = {} as Parameters<typeof SupportInboxShell>[0]["articles"];

const ZERO = {
  "needs-reply": 0,
  mine: 0,
  unassigned: 0,
  all: 0,
  "sla-at-risk": 0,
  "evidence-overdue": 0,
  appeals: 0,
  privacy: 0,
  "financial-pending": 0,
};

const originalFetch = global.fetch;
const mockFetch = vi.fn();

function renderInbox(url: string, counts: Partial<typeof ZERO>) {
  window.history.replaceState(null, "", url);
  mockFetch.mockImplementation(async function () {
    return {
      ok: true,
      json: async () => ({ counts: { ...ZERO, ...counts } }),
    };
  });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <SupportInboxShell articles={ARTICLES} helpArticles={[]} />
    </QueryClientProvider>,
  );
}

const chips = () =>
  screen
    .queryAllByRole("button")
    .filter((button) => button.hasAttribute("aria-pressed"));

beforeEach(() => {
  mockFetch.mockReset();
  global.fetch = mockFetch as unknown as typeof fetch;
});
afterEach(() => {
  global.fetch = originalFetch;
});

it("shows four tabs with their counts and no chip while the other queues are empty", async () => {
  renderInbox("/dashboard/staff/support", {
    "needs-reply": 7,
    mine: 3,
    unassigned: 2,
    all: 41,
  });
  const tabs = within(screen.getByRole("tablist", { name: "Views" }));
  expect(
    await tabs.findByRole("tab", { name: "Needs a reply 7" }),
  ).toHaveAttribute("aria-selected", "true");
  expect(tabs.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Needs a reply7",
    "Yours3",
    "Nobody has it2",
    "All41",
  ]);
  expect(chips()).toHaveLength(0);
  expect(screen.queryByText("Self-serve only")).not.toBeInTheDocument();
  // Every count came from the one request; the only other read is the list's own.
  expect(mockFetch.mock.calls.map(([url]) => String(url))).toEqual([
    "/api/staff/support-inbox/counts",
    "/api/staff/support-inbox?",
  ]);
  // The header no longer carries the team's totals.
  expect(screen.queryByText(/Open cases/)).not.toBeInTheDocument();
  expect(screen.queryByText(/Avg first response/)).not.toBeInTheDocument();
});

it("shows a chip only for a queue that holds a case, and opens that view from it", async () => {
  renderInbox("/dashboard/staff/support", {
    "needs-reply": 1,
    "sla-at-risk": 2,
    appeals: 1,
  });
  await screen.findByRole("button", { name: "Deadline near or past 2" });
  expect(chips().map((chip) => chip.textContent)).toEqual([
    "Deadline near or past2",
    "Appeals1",
  ]);
  fireEvent.click(screen.getByRole("button", { name: "Appeals 1" }));
  expect(window.location.search).toBe("?view=appeals");
  expect(screen.getByRole("button", { name: "Appeals 1" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // No tab is the open view while a chip is.
  expect(
    screen
      .getAllByRole("tab")
      .every((tab) => tab.getAttribute("aria-selected") === "false"),
  ).toBe(true);
  // Pressing the open chip again returns to the default tab.
  fireEvent.click(screen.getByRole("button", { name: "Appeals 1" }));
  expect(window.location.search).toBe("");
});

it("keeps a linked view open and leavable even when its queue is empty", async () => {
  renderInbox("/dashboard/staff/support?view=sla-at-risk", {});
  const chip = await screen.findByRole("button", {
    name: "Deadline near or past 0",
  });
  expect(chip).toHaveAttribute("aria-pressed", "true");
  expect(chips()).toHaveLength(1);
});

it("still opens the self-serve view from its link, without a tab for it", async () => {
  renderInbox("/dashboard/staff/support?view=self-serve", {});
  expect(
    await screen.findByRole("button", { name: "Self-serve only" }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByRole("tab", { name: /Self-serve/ })).toBeNull();
});
