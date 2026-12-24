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
 * The Appointments list: tabs with counts, a table of bookings whose rows open
 * the booking's own page, and tab, filters, search, day range and order in the URL.
 */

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
const mockPush = vi.hoisted(() => vi.fn());
const mockSurfaces = vi.hoisted(() => new Set<string>());

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/staff/appointments",
  useRouter: () => ({ push: mockPush }),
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
vi.mock("@/hooks/use-media-query", () => ({
  useMediaQuery: () => true,
}));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/staff",
      can: (surface: string) => mockSurfaces.has(surface),
    }),
  }),
);

import { OperatorAppointmentsClient } from "@/components/dashboard/shared/OperatorAppointmentsClient";
import {
  staffAppointmentsPayloadSchema,
  type StaffAppointment,
} from "@/lib/data/staff-appointments-schema";

const ID = "8b2f6c1e-1d2a-4f3b-9c4d-5e6f7a8b9c0d";

// The shape `getStaffAppointments` returns: a lowercased kind and status.
const APPOINTMENT: StaffAppointment = {
  id: ID,
  type: "subscription",
  title: "Career coaching",
  consultant: { id: "c1", name: "Asha", email: "asha@x.test", avatar: null },
  consultee: { id: "u1", name: "Ravi", email: "ravi@x.test", avatar: null },
  scheduledAt: "2026-11-20T10:00:00.000Z",
  endsAt: "2026-11-20T10:30:00.000Z",
  outcome: "LEARNER_ABSENT",
  seriesId: null,
  duration: 30,
  status: "approved",
  bookingSource: "DIRECT_CHECKOUT",
  free: false,
  removed: false,
  parkedSessions: 0,
  planEnded: false,
  hasIssue: false,
  issueType: null,
  payment: {
    id: "p1",
    amountPaise: 50_000,
    currency: "INR",
    status: "SUCCEEDED",
    gateway: "RAZORPAY",
    expiresAt: null,
  },
  reschedule: null,
  createdAt: "2026-11-01T10:00:00.000Z",
};
const UNDATED: StaffAppointment = {
  ...APPOINTMENT,
  id: "0193a8b2-5c4e-7abc-8def-0123456789ab",
  title: "Plan with no session",
  scheduledAt: null,
  endsAt: undefined,
  outcome: null,
  parkedSessions: 2,
};

const fetchMock = vi.fn();
const COUNTS = { upcoming: 4, today: 1, past: 7, cancelled: 2, all: 14 };

function bookingsBody(rows: StaffAppointment[]) {
  return staffAppointmentsPayloadSchema.parse({
    appointments: rows,
    counts: COUNTS,
    pagination: {
      total: rows.length,
      page: 1,
      limit: 20,
      totalPages: 1,
      hasMore: false,
    },
  });
}

function renderPage(url: string) {
  window.history.replaceState(null, "", url);
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <OperatorAppointmentsClient />
    </QueryClientProvider>,
  );
}

/** The query of every list read, in order. */
const listReads = () =>
  fetchMock.mock.calls
    .map(([url]) => new URL(String(url), "http://x"))
    .filter((url) => url.pathname === "/api/staff/appointments")
    .map((url) => Object.fromEntries(url.searchParams));

beforeEach(() => {
  mockPush.mockReset();
  mockToast.mockReset();
  mockSurfaces.clear();
  mockSurfaces.add("classSeries.support").add("users.read");
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input, "http://x");
    if (url.pathname === "/api/admin/sessions/needs-human") {
      return {
        ok: true,
        json: async () => ({ items: [], total: 3, page: 1, pageSize: 20 }),
      };
    }
    return {
      ok: true,
      json: async () => bookingsBody([APPOINTMENT, UNDATED]),
    };
  });
  global.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  vi.useRealTimers();
});

it("shows the tabs with their counts in place of stat tiles, opening on Upcoming", async () => {
  renderPage("/dashboard/staff/appointments");
  await screen.findAllByText("Career coaching");

  const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent);
  expect(tabs).toEqual([
    "Upcoming4",
    "Needs decision3",
    "Today1",
    "Past7",
    "Cancelled2",
    "All14",
    "Awaiting payment",
  ]);
  expect(screen.getByRole("tab", { name: /Upcoming/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(listReads()[0]).toEqual({ tab: "upcoming", page: "1", limit: "20" });
  // The decision queue's count is its own list's total, read from the queue.
  expect(
    fetchMock.mock.calls.some(([url]) =>
      String(url).startsWith("/api/admin/sessions/needs-human?"),
    ),
  ).toBe(true);
});

it("lists bookings as a table: when, title, expert, learner, status, amount, outcome and a copyable id", async () => {
  renderPage("/dashboard/staff/appointments");
  await screen.findAllByText("Career coaching");

  const table = screen.getByRole("table");
  expect(
    within(table)
      .getAllByRole("columnheader")
      .map((th) => th.textContent),
  ).toEqual([
    "When",
    "Title",
    "Expert",
    "Learner",
    "Status",
    "Amount",
    "Outcome",
    "Booking ID",
  ]);
  const [row, undated] = within(table).getAllByRole("row").slice(1);
  // The time is the date over the time of day, each with its UTC reading.
  expect(within(row).getByText("20 Nov 2026")).toHaveAttribute(
    "title",
    "IST day · 20 Nov 2026, 10:00 am UTC",
  );
  expect(within(row).getByText("3:30 pm IST")).toHaveAttribute(
    "title",
    "20 Nov 2026, 10:00 am UTC",
  );
  // The kind is worded for the operator, never "Subscription".
  expect(within(row).getByText("Mentorship")).toBeInTheDocument();
  expect(row.textContent).not.toMatch(/subscription/i);
  expect(within(row).getByText("Asha").closest("a")).toHaveAttribute(
    "href",
    "/dashboard/staff/users/c1",
  );
  expect(within(row).getByText("Ravi").closest("a")).toHaveAttribute(
    "href",
    "/dashboard/staff/users/u1",
  );
  expect(within(row).getByText("Confirmed")).toBeInTheDocument();
  expect(within(row).getByText("₹500.00")).toBeInTheDocument();
  expect(within(row).getByText("Learner never joined")).toBeInTheDocument();
  expect(within(row).getByText(ID)).toBeInTheDocument();
  expect(
    within(row).getByRole("button", { name: "Copy Booking ID" }),
  ).toBeInTheDocument();

  // The table fits a laptop screen: the title wraps between words and keeps a
  // minimum width, and the people and id cells are capped (the id's title and
  // copy button still carry all of it).
  const title = within(row).getByText("Career coaching");
  expect(title).toHaveClass("break-words");
  expect(title.className).not.toContain("overflow-wrap:anywhere");
  expect(title.parentElement).toHaveClass("min-w-[9rem]");
  expect(within(row).getByText("Asha").closest("td")).toHaveClass(
    "max-w-[12rem]",
  );
  expect(within(row).getByText("Ravi").closest("td")).toHaveClass(
    "max-w-[12rem]",
  );
  const id = within(row).getByText(ID);
  expect(id.closest("td")).toHaveClass("max-w-[8rem]");
  expect(id).toHaveClass("truncate");
  expect(id).toHaveAttribute("title", ID);

  // A booking with no session says so instead of showing another date as its time.
  expect(within(undated).getByText("No session yet")).toBeInTheDocument();
  expect(within(undated).getByText("Needs decision")).toBeInTheDocument();
});

it("a row is a link to the booking's own page and carries the list's filters", async () => {
  renderPage("/dashboard/staff/appointments?tab=past&type=webinar");
  const link = (
    await screen.findAllByRole("link", { name: /Career coaching/ })
  )[0];
  expect(link).toHaveAttribute(
    "href",
    `/dashboard/staff/appointments/${ID}?tab=past&type=webinar`,
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(listReads()[0]).toMatchObject({ tab: "past", type: "WEBINAR" });
});

it("typing searches every booking after the pause, and Clear resets search and filters", async () => {
  vi.useFakeTimers();
  renderPage("/dashboard/staff/appointments?type=webinar");

  const input = screen.getByLabelText("Search appointments");
  fireEvent.change(input, { target: { value: "pay_ABC123" } });
  expect(window.location.search).toBe("?type=webinar");
  await act(async () => {
    vi.advanceTimersByTime(300);
  });
  // A pasted id is looked for on All, whatever tab it was typed on.
  expect(window.location.search).toBe("?type=webinar&q=pay_ABC123&tab=all");
  await waitFor(() =>
    expect(listReads().at(-1)).toMatchObject({
      tab: "all",
      search: "pay_ABC123",
      type: "WEBINAR",
    }),
  );

  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(window.location.search).toBe("?tab=all");
  expect(input).toHaveValue("");
});

it("the day range, the status filter and the When order go to the URL and the read", async () => {
  renderPage("/dashboard/staff/appointments?tab=all");
  await screen.findAllByText("Career coaching");

  fireEvent.change(screen.getByLabelText("From"), {
    target: { value: "2026-11-01" },
  });
  fireEvent.change(screen.getByLabelText("To"), {
    target: { value: "2026-11-30" },
  });
  await waitFor(() =>
    expect(listReads().at(-1)).toMatchObject({
      from: "2026-11-01",
      to: "2026-11-30",
    }),
  );
  expect(window.location.search).toBe("?tab=all&from=2026-11-01&to=2026-11-30");

  // All opens newest first; the header turns it around.
  const when = screen.getByRole("button", { name: /When/ });
  expect(when.closest("th")).toHaveAttribute("aria-sort", "descending");
  fireEvent.click(when);
  await waitFor(() =>
    expect(listReads().at(-1)).toMatchObject({ sort: "asc" }),
  );
  expect(window.location.search).toContain("sort=when");
});

it("switching tab keeps the search and starts at the tab's first page and own order", async () => {
  renderPage("/dashboard/staff/appointments?tab=all&q=asha&page=3&sort=when");
  await screen.findAllByText("Career coaching");
  fireEvent.mouseDown(screen.getByRole("tab", { name: /Today/ }));
  await waitFor(() => expect(window.location.search).toBe("?tab=today&q=asha"));
  expect(listReads().at(-1)).toEqual({
    tab: "today",
    page: "1",
    limit: "20",
    search: "asha",
  });
});

it("j, k and Enter move through the rows and open the booking", async () => {
  renderPage("/dashboard/staff/appointments");
  await screen.findAllByText("Career coaching");
  fireEvent.keyDown(document.body, { key: "j" });
  fireEvent.keyDown(document.body, { key: "j" });
  fireEvent.keyDown(document.body, { key: "k" });
  fireEvent.keyDown(document.body, { key: "Enter" });
  expect(mockPush).toHaveBeenCalledWith(`/dashboard/staff/appointments/${ID}`);
});

it("the Needs decision tab shows the queue, not the bookings table, and no expert-strikes card", async () => {
  renderPage("/dashboard/staff/appointments?tab=needs-decision");
  expect(
    await screen.findByText("No session is waiting on a decision"),
  ).toBeInTheDocument();
  expect(screen.queryByLabelText("Search appointments")).toBeNull();
  expect(screen.queryByText(/Expert reliability/)).toBeNull();
  expect(
    fetchMock.mock.calls.some(([url]) =>
      String(url).includes("expert-strikes"),
    ),
  ).toBe(false);
});

it("hides the decision queue from a viewer who may not read it", async () => {
  mockSurfaces.delete("classSeries.support");
  renderPage("/dashboard/staff/appointments?tab=needs-decision");
  await screen.findAllByText("Career coaching");
  expect(screen.queryByRole("tab", { name: /Needs decision/ })).toBeNull();
  expect(
    fetchMock.mock.calls.some(([url]) => String(url).includes("needs-human")),
  ).toBe(false);
});

it("a failed read shows a retry in the table and no toast", async () => {
  fetchMock.mockImplementation(async function () {
    return {
      ok: false,
      status: 500,
      json: async () => ({ error: "Failed to fetch appointments" }),
    };
  });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  renderPage("/dashboard/staff/appointments?tab=all");
  expect(
    (await screen.findAllByRole("button", { name: /try again|retry/i })).length,
  ).toBeGreaterThan(0);
  expect(mockToast).not.toHaveBeenCalled();
});
