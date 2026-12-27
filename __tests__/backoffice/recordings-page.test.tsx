import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as React from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The Recordings page: it opens on what needs a person, lists recordings and
 * uploads as one table with their state in words, keeps tab, search and page
 * in the URL, and names storage files with no recording in one line.
 */

const listeners = vi.hoisted(() => new Set<() => void>());
const urlStore = vi.hoisted(() => ({
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  snapshot: () => window.location.search,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/recordings",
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
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/admin",
      can: () => true,
    }),
  }),
);
vi.mock(
  "@/components/dashboard/backoffice/recordings/RefusedOrphanPagesPanel",
  () => ({
    RefusedOrphanPagesPanel: ({ canDelete }: { canDelete: boolean }) => (
      <p>storage files notice{canDelete ? " (can delete)" : ""}</p>
    ),
  }),
);

import {
  RecordingsPage,
  type OrphanFiles,
} from "@/components/dashboard/backoffice/recordings/RecordingsPage";
import type { RecordingListRow } from "@/lib/backoffice/recording-states";

const session = {
  id: "appt-1",
  type: "MENTORSHIP" as const,
  title: "Career coaching",
};
const host = { id: "u-h", name: "Ravi", email: "ravi@example.com" };
const rows: RecordingListRow[] = [
  {
    kind: "upload",
    id: "up-1",
    status: "REJECTED",
    purpose: "SESSION_RECORDING",
    fileName: "batch-3.mp4",
    session,
    sessionAt: "2026-11-20T10:00:00.000Z",
    host,
    recordedAt: "2026-11-21T10:00:00.000Z",
    attention: "UPLOAD_REJECTED",
    error: "Not a video",
  },
  {
    kind: "recording",
    id: "rec-1",
    status: "READY",
    removalReason: null,
    session,
    sessionAt: "2026-11-20T10:00:00.000Z",
    host,
    recordedAt: "2026-11-20T10:00:00.000Z",
    attention: "COPY_EXPIRING",
    error: null,
  },
];

const fetchMock = vi.fn();
const reads = () =>
  fetchMock.mock.calls.map(([url]) =>
    Object.fromEntries(new URL(String(url), "http://x").searchParams),
  );

function renderPage(url: string, orphanFiles: OrphanFiles = "none") {
  window.history.replaceState(null, "", url);
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RecordingsPage orphanFiles={orphanFiles} canDeleteOrphans />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async function () {
    return {
      ok: true,
      json: async () => ({ rows, total: 2, page: 1, pageSize: 50 }),
    };
  });
  global.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => {
  vi.useRealTimers();
});

it("opens on Needs attention, with All as the second tab, each read from the list's route", async () => {
  renderPage("/dashboard/admin/recordings");
  await screen.findAllByText("Career coaching");
  expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual([
    "Needs attention",
    "All",
  ]);
  expect(screen.getByRole("tab", { name: "Needs attention" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(String(fetchMock.mock.calls[0][0])).toMatch(
    /^\/api\/admin\/recordings\?/,
  );
  expect(reads()[0]).toEqual({ tab: "needs-attention", page: "1" });

  fireEvent.mouseDown(screen.getByRole("tab", { name: "All" }));
  await waitFor(() => expect(reads().at(-1)).toMatchObject({ tab: "all" }));
  expect(window.location.search).toBe("?show=all");
});

it("lists recordings and uploads as one table: session, host, recorded and state in words", async () => {
  renderPage("/dashboard/admin/recordings");
  await screen.findAllByText("Career coaching");
  const table = screen.getByRole("table");
  expect(
    within(table)
      .getAllByRole("columnheader")
      .map((th) => th.textContent),
  ).toEqual(["Session", "Host", "Recorded", "State"]);
  const [upload, recording] = within(table).getAllByRole("row").slice(1);

  // The session links to the booking's own page; an upload names its file.
  expect(
    within(upload).getByRole("link", { name: "Career coaching" }),
  ).toHaveAttribute("href", "/dashboard/admin/appointments/appt-1");
  expect(within(upload).getByText(/batch-3\.mp4/)).toBeInTheDocument();
  expect(within(upload).getByText("Upload rejected")).toBeInTheDocument();
  expect(
    within(upload).getByText("The uploaded file did not pass its check"),
  ).toBeInTheDocument();
  expect(within(upload).getByText("Not a video")).toBeInTheDocument();
  expect(within(upload).getByText("21 Nov 2026, 3:30 pm IST")).toHaveAttribute(
    "title",
    "21 Nov 2026, 10:00 am UTC",
  );

  expect(within(recording).getByText("Ravi")).toBeInTheDocument();
  expect(
    within(recording).getByText("Ready, not yet saved to our storage"),
  ).toBeInTheDocument();
  // No stored token, vendor name or storage word reaches the table.
  expect(table.textContent).not.toMatch(
    /READY|REJECTED|COPY_EXPIRING|Stream|bucket|Subscription/,
  );
  // Nothing here retries or plays a recording.
  expect(within(table).queryByRole("button")).toBeNull();
});

it("searches after the pause and keeps the search and page in the URL", async () => {
  vi.useFakeTimers();
  renderPage("/dashboard/admin/recordings?show=all&page=3");
  fireEvent.change(screen.getByLabelText("Search recordings"), {
    target: { value: "appt-1" },
  });
  await act(async () => {
    vi.advanceTimersByTime(300);
  });
  expect(window.location.search).toBe("?show=all&q=appt-1");
  await waitFor(() =>
    expect(reads().at(-1)).toEqual({ tab: "all", page: "1", q: "appt-1" }),
  );
});

it("says all is well on an empty Needs attention, and that nothing matches on an empty search", async () => {
  fetchMock.mockImplementation(async function () {
    return {
      ok: true,
      json: async () => ({ rows: [], total: 0, page: 1, pageSize: 50 }),
    };
  });
  const first = renderPage("/dashboard/admin/recordings");
  expect(
    await screen.findByText("No recording needs attention"),
  ).toBeInTheDocument();
  first.unmount();
  renderPage("/dashboard/admin/recordings?q=zzz");
  expect(
    await screen.findByText("Nothing matches this search"),
  ).toBeInTheDocument();
});

it("shows the storage-files notice only when the server found files waiting", async () => {
  const none = renderPage("/dashboard/admin/recordings", "none");
  await screen.findAllByText("Career coaching");
  expect(screen.queryByText(/storage files notice/)).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  none.unmount();

  const some = renderPage("/dashboard/admin/recordings", "some");
  expect(
    screen.getByText("storage files notice (can delete)"),
  ).toBeInTheDocument();
  some.unmount();

  renderPage("/dashboard/admin/recordings", "unreadable");
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Storage files with no recording could not be checked. Reload to try again.",
  );
  expect(screen.queryByText(/storage files notice/)).toBeNull();
});
