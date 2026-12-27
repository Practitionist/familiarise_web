import { beforeEach, expect, it, vi } from "vitest";
import * as React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * A class series at its own page: a header with its title, schedule and id,
 * then the series actions, worded for what each does.
 */

const mockSurfaces = vi.hoisted(() => new Set<string>());
const mockToast = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/admin",
      can: (surface: string) => mockSurfaces.has(surface),
    }),
  }),
);

import { ClassSeriesPage } from "@/components/dashboard/backoffice/appointments/ClassSeriesPage";
import type { ClassSeriesView } from "@/lib/backoffice/class-series-types";
import { registerReauthHandler } from "@/lib/auth/reauth-client";

const series: ClassSeriesView = {
  classId: "class-9",
  appointmentId: "appt-9",
  title: "Guitar for beginners",
  status: "SCHEDULED",
  cancellable: true,
  series: {
    N: 8,
    delivered: 2,
    remaining: 5,
    neverScheduled: 0,
    misses: 1,
    hostMisses: 1,
    exitRight: false,
    exitThreshold: 3,
  },
  reliability: { active: false, since: null },
  upcoming: [{ id: "o4", ordinal: 4, startsAt: "2026-12-20T10:00:00.000Z" }],
  cancelledSessions: [
    {
      id: "o3",
      ordinal: 3,
      startsAt: "2026-11-20T10:00:00.000Z",
      hostCancelledAt: "2026-11-19T10:00:00.000Z",
      voided: false,
      seatsSettledAt: null,
      makeUp: null,
    },
  ],
  seats: [],
};

/** What the cancel preview answers for a class: every paid seat's undelivered sessions. */
const PREVIEW = {
  refundPct: 100,
  estimatedRefundPaise: 1_250_000,
  currency: "INR",
  hoursUntilNextSession: null,
  prorated: false,
  fundingRail: null,
  wholeEvent: true,
  attendeeCount: 5,
  supportSeatCount: 0,
};
const PREVIEW_URL = "/api/appointments/appt-9/cancel/preview";

const fetchMock = vi.fn();

function renderPage(url = "/x", view: ClassSeriesView = series) {
  window.history.replaceState(null, "", url);
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ClassSeriesPage series={view} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mockToast.mockReset();
  mockSurfaces.clear();
  mockSurfaces.add("classSeries.support").add("classSeries.money");
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => ({
    ok: true,
    json: async () => {
      if (init?.method)
        return { result: { scanned: 1, stamped: 1, refunded: 4 } };
      return input === PREVIEW_URL ? PREVIEW : series;
    },
  }));
  global.fetch = fetchMock as unknown as typeof fetch;
});

it("heads the page with the class title, its schedule and a copyable id, from the server's own read", () => {
  renderPage("/x?tab=past");
  expect(
    screen.getByRole("heading", { level: 1, name: "Guitar for beginners" }),
  ).toBeInTheDocument();
  const header = screen.getByRole("banner");
  expect(within(header).getByText("Scheduled")).toBeInTheDocument();
  expect(
    within(header).getByText("2 of 8 sessions delivered"),
  ).toBeInTheDocument();
  expect(
    within(header).getByText("20 Dec 2026, 3:30 pm IST"),
  ).toBeInTheDocument();
  expect(within(header).getByText("class-9")).toBeInTheDocument();
  expect(
    within(header).getByRole("button", { name: "Copy Class ID" }),
  ).toBeInTheDocument();
  // The breadcrumb: the list as the operator left it, the booking, then this page.
  const crumbs = within(
    within(header).getByRole("navigation", { name: "Breadcrumb" }),
  );
  expect(crumbs.getByRole("link", { name: "Appointments" })).toHaveAttribute(
    "href",
    "/dashboard/admin/appointments?tab=past",
  );
  expect(
    crumbs.getByRole("link", { name: "Guitar for beginners" }),
  ).toHaveAttribute("href", "/dashboard/admin/appointments/appt-9?tab=past");
  expect(crumbs.getByText("Class series")).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(within(header).queryByRole("link", { name: "Booking" })).toBeNull();
  // The series is on screen before any request answers.
  expect(screen.getByText("Upcoming sessions")).toBeInTheDocument();
});

it("gives its two closed dialogs different keys, so React logs no duplicate-key error", () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  renderPage();
  const sameKey = logged.mock.calls.filter(([message]) =>
    String(message).includes("two children with the same key"),
  );
  logged.mockRestore();
  expect(sameKey).toEqual([]);
});

it("refunding a missed session says what it does, posts the session, and words the route's answer", async () => {
  renderPage();
  expect(document.body.textContent).not.toMatch(/sweep|Settle now/i);
  fireEvent.click(
    screen.getByRole("button", { name: "Refund missed session" }),
  );
  const dialog = await screen.findByRole("dialog");
  expect(dialog).toHaveTextContent("Refund this missed session");
  expect(dialog).toHaveTextContent(
    "Every seat that held this session gets one session's price back, once 14 days have passed with no make-up. If the 14 days are not over yet, nothing changes.",
  );
  expect(dialog.textContent).not.toMatch(/sweep/i);
  // A session with a make-up, or inside its 14 days, refunds nobody.
  expect(within(dialog).getByRole("note")).toHaveTextContent(
    "If the 14 days have passed with no make-up, every seat that held this session is refunded one session's price. A session that was made up refunds nobody. A refund cannot be undone.",
  );
  fireEvent.change(screen.getByLabelText("Reason (kept in the activity log)"), {
    target: { value: "No make-up was ever offered" },
  });
  const refundSeats = within(dialog).getByRole("button", {
    name: "Refund seats",
  });
  expect(refundSeats).toBeDisabled();
  fireEvent.change(within(dialog).getByLabelText(/to confirm/), {
    target: { value: "REFUND" },
  });
  fireEvent.click(refundSeats);

  await waitFor(() =>
    expect(fetchMock.mock.calls.some(([, init]) => init?.method)).toBe(true),
  );
  const [url, init] = fetchMock.mock.calls.find(([, i]) => i?.method) as [
    string,
    RequestInit,
  ];
  expect(url).toBe("/api/admin/class-series/sweeps/settle-session");
  expect(JSON.parse(String(init.body))).toEqual({
    occurrenceId: "o3",
    confirm: "REFUND",
    reason: "No make-up was ever offered",
  });
  await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
  expect(mockToast).toHaveBeenCalledWith({
    title: "Missed session refunded to 4 seats",
  });
});

it("cancelling the whole series shows its paid seats and their refund, says it cannot be undone and holds until CANCEL is typed, which it sends", async () => {
  renderPage();
  fireEvent.click(screen.getByRole("button", { name: "Cancel whole series" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByRole("note")).toHaveTextContent(
    "A cancel cannot be undone.",
  );
  fireEvent.change(screen.getByLabelText("Reason (kept in the activity log)"), {
    target: { value: "The host left the platform" },
  });
  await waitFor(() =>
    expect(dialog).toHaveTextContent(
      "Refunds ₹12,500.00 across 5 paid attendees.",
    ),
  );
  const confirm = within(dialog).getByRole("button", { name: "Cancel series" });
  expect(confirm).toBeDisabled();
  fireEvent.change(within(dialog).getByLabelText(/to confirm/), {
    target: { value: "CANCEL" },
  });
  expect(confirm).toBeEnabled();
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(fetchMock.mock.calls.some(([, init]) => init?.method)).toBe(true),
  );
  const [url, init] = fetchMock.mock.calls.find(([, i]) => i?.method) as [
    string,
    RequestInit,
  ];
  expect(url).toBe("/api/admin/class-series/class-9/cancel-series");
  expect(JSON.parse(String(init.body))).toEqual({
    confirm: "CANCEL",
    reason: "The host left the platform",
  });
});

it("asks for a fresh sign-in when the series cancel answers REAUTH_REQUIRED, then sends the same typed cancel again", async () => {
  const reauth = vi.fn(async () => true);
  registerReauthHandler(reauth);
  const posts: RequestInit[] = [];
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    if (!init?.method)
      return {
        ok: true,
        json: async () => (input === PREVIEW_URL ? PREVIEW : series),
      };
    posts.push(init);
    return posts.length === 1
      ? {
          ok: false,
          status: 403,
          clone: () => ({ json: async () => ({ code: "REAUTH_REQUIRED" }) }),
          json: async () => ({ code: "REAUTH_REQUIRED" }),
        }
      : { ok: true, status: 200, json: async () => ({}) };
  });
  renderPage();
  fireEvent.click(screen.getByRole("button", { name: "Cancel whole series" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(screen.getByLabelText("Reason (kept in the activity log)"), {
    target: { value: "The host left the platform" },
  });
  fireEvent.change(within(dialog).getByLabelText(/to confirm/), {
    target: { value: "CANCEL" },
  });
  const confirm = within(dialog).getByRole("button", { name: "Cancel series" });
  await waitFor(() => expect(confirm).toBeEnabled());
  fireEvent.click(confirm);
  await waitFor(() => expect(posts).toHaveLength(2));
  expect(reauth).toHaveBeenCalledTimes(1);
  for (const init of posts)
    expect(JSON.parse(String(init.body))).toEqual({
      confirm: "CANCEL",
      reason: "The host left the platform",
    });
  registerReauthHandler(null);
});

it("cancelling one session for the host asks for CANCEL, says it cannot be undone, and sends the word", async () => {
  fetchMock.mockImplementation(async (input: string) => ({
    ok: true,
    status: 200,
    json: async () =>
      input.includes("/refund?")
        ? { refundPaise: 200_000, refusal: null }
        : series,
  }));
  renderPage();
  fireEvent.click(screen.getByRole("button", { name: "Cancel for host" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByRole("note")).toHaveTextContent(
    "A cancel cannot be undone.",
  );
  fireEvent.change(screen.getByLabelText("Reason (kept in the activity log)"), {
    target: { value: "The host is unwell" },
  });
  const confirm = within(dialog).getByRole("button", {
    name: "Cancel session",
  });
  expect(confirm).toBeDisabled();
  fireEvent.change(within(dialog).getByLabelText(/to confirm/), {
    target: { value: "CANCEL" },
  });
  await waitFor(() => expect(confirm).toBeEnabled());
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(fetchMock.mock.calls.some(([, init]) => init?.method)).toBe(true),
  );
  const [url, init] = fetchMock.mock.calls.find(([, i]) => i?.method) as [
    string,
    RequestInit,
  ];
  expect(url).toBe("/api/admin/class-series/class-9/cancel-session");
  expect(JSON.parse(String(init.body))).toEqual({
    occurrenceId: "o4",
    confirm: "CANCEL",
    reason: "The host is unwell",
  });
});

it("does not offer the series cancel on a class that can no longer be cancelled", () => {
  renderPage("/x", { ...series, status: "CANCELLED", cancellable: false });
  expect(screen.getByRole("button", { name: "Add note" })).toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Cancel whole series" }),
  ).toBeNull();
});

it("keeps the money actions from a viewer without them", () => {
  mockSurfaces.delete("classSeries.money");
  renderPage();
  expect(
    screen.queryByRole("button", { name: "Refund missed session" }),
  ).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Cancel whole series" }),
  ).toBeNull();
  expect(
    screen.getByRole("button", { name: "Grant make-up" }),
  ).toBeInTheDocument();
});
