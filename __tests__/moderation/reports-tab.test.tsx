/**
 * The Reports tab is a table of the queue the Moderation badge counts, in the
 * order the route sends (longest waiting first). Its filters live in the URL,
 * a row opens the report's own page, and j, k and Enter walk the rows.
 */
import { afterEach, expect, it, vi } from "vitest";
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
  usePathname: () => "/dashboard/admin/moderation",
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
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/admin",
      can: () => true,
    }),
  }),
);
vi.mock("../../hooks/use-media-query", () => ({
  useMediaQuery: () => true,
}));

import { ReportsTab } from "../../components/dashboard/backoffice/moderation/ReportsTab";
import {
  NEXT_REPORT_ID,
  REPORT_ID,
  listReport,
  ok,
  reportsPage,
} from "../fixtures/moderation-reports";

const originalFetch = global.fetch;
const mockFetch = vi.fn();
const reportUrls = () =>
  mockFetch.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith("/api/staff/moderation/reports?"));

function renderTab(search: string, reports: unknown[]) {
  window.history.replaceState(null, "", `/dashboard/admin/moderation${search}`);
  mockFetch.mockImplementation(async () => ok(reportsPage(reports)));
  global.fetch = mockFetch as unknown as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ReportsTab />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  global.fetch = originalFetch;
});

const rows = () => within(screen.getByRole("table")).getAllByRole("row");

it("opens on the pending reports the badge counts, with no other filter and no Clear", async () => {
  renderTab("", [listReport()]);
  await screen.findAllByText("Review of Asha Rao · 1★");
  const asked = new URLSearchParams(reportUrls()[0].split("?")[1]);
  expect(asked.get("status")).toBe("PENDING");
  expect(asked.get("type")).toBeNull();
  expect(asked.get("search")).toBeNull();
  expect(screen.getByRole("combobox", { name: "Status" })).toHaveTextContent(
    "Pending",
  );
  expect(screen.getByRole("combobox", { name: "Type" })).toHaveTextContent(
    "All types",
  );
  expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
});

it("shows the rows in the order the route sends them: what, who reported, reason, reports, age and status", async () => {
  renderTab("", [
    listReport(),
    listReport({
      id: NEXT_REPORT_ID,
      type: "PROFILE",
      review: null,
      reviewId: null,
      reportCount: 1,
    }),
  ]);
  await screen.findAllByText("Review of Asha Rao · 1★");
  const [head, first, second] = rows();
  expect(
    within(head)
      .getAllByRole("columnheader")
      .map((cell) => cell.textContent),
  ).toEqual(["Reported", "Reported by", "Reason", "Reports", "Age", "Status"]);
  expect(first).toHaveTextContent("Review of Asha Rao · 1★");
  expect(first).toHaveTextContent("Spam or unverified claim");
  expect(first).toHaveTextContent("Asha Rao");
  expect(second).toHaveTextContent("Profile of Kiran Shah");
  expect(within(first).getAllByRole("cell")[3]).toHaveTextContent("3");
});

it("a row carries two badges, its type and its status, and no chip per booking signal", async () => {
  renderTab("", [
    listReport({
      targetUser: { ...listReport().targetUser, banned: true },
    }),
  ]);
  await screen.findAllByText("Review of Asha Rao · 1★");
  const [, row] = rows();
  for (const chip of ["Refund", "Open support", "Dispute"]) {
    expect(within(row).queryByText(chip)).toBeNull();
  }
  expect(within(row).getByText("Review")).toBeInTheDocument();
  expect(within(row).getByText("Pending")).toBeInTheDocument();
  // The ban is words on the target line, not a third badge.
  expect(row).toHaveTextContent("Banned");
});

it("links each row to the report's own page, carrying the list's filters", async () => {
  renderTab("?type=REVIEW&q=late", [listReport()]);
  await screen.findAllByText("Review of Asha Rao · 1★");
  const asked = new URLSearchParams(reportUrls().at(-1)?.split("?")[1]);
  expect(asked.get("type")).toBe("REVIEW");
  expect(asked.get("search")).toBe("late");
  const [, row] = rows();
  expect(within(row).getByRole("link")).toHaveAttribute(
    "href",
    `/dashboard/admin/moderation/reports/${REPORT_ID}?q=late&type=REVIEW`,
  );
});

it("says all caught up when the open queue is empty", async () => {
  renderTab("", []);
  expect(await screen.findByText("All caught up")).toBeInTheDocument();
  expect(screen.queryByText("Nothing matches these filters")).toBeNull();
});

it("says nothing matches when a filter empties the list, and Clear returns to the open queue", async () => {
  renderTab("?type=MESSAGE&status=DISMISSED", []);
  expect(
    await screen.findByText("Nothing matches these filters"),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(await screen.findByText("All caught up")).toBeInTheDocument();
  expect(window.location.search).toBe("");
  const asked = new URLSearchParams(reportUrls().at(-1)?.split("?")[1]);
  expect(asked.get("status")).toBe("PENDING");
  expect(asked.get("type")).toBeNull();
});

it("Clear returns the search to empty and the status to Pending", async () => {
  renderTab("?status=ESCALATED", [listReport()]);
  fireEvent.change(screen.getByRole("searchbox", { name: "Search reports" }), {
    target: { value: "spam" },
  });
  await waitFor(() =>
    expect(reportUrls().some((url) => url.includes("search=spam"))).toBe(true),
  );
  expect(window.location.search).toBe("?status=ESCALATED&q=spam");
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull(),
  );
  expect(screen.getByRole("searchbox", { name: "Search reports" })).toHaveValue(
    "",
  );
  expect(screen.getByRole("combobox", { name: "Status" })).toHaveTextContent(
    "Pending",
  );
});

it("j and k move through the rows and Enter opens the one they are on", async () => {
  renderTab("", [listReport(), listReport({ id: NEXT_REPORT_ID })]);
  await screen.findAllByText("Review of Asha Rao · 1★");
  fireEvent.keyDown(document.body, { key: "j" });
  fireEvent.keyDown(document.body, { key: "j" });
  await waitFor(() =>
    expect(rows()[2]).toHaveAttribute("data-state", "selected"),
  );
  fireEvent.keyDown(document.body, { key: "k" });
  await waitFor(() =>
    expect(rows()[1]).toHaveAttribute("data-state", "selected"),
  );
  fireEvent.keyDown(document.body, { key: "Enter" });
  expect(mockPush).toHaveBeenCalledWith(
    `/dashboard/admin/moderation/reports/${REPORT_ID}`,
  );
});
