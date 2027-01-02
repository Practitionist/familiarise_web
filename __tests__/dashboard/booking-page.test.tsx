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
 * A booking's own page: a header that names and links the booking, one
 * payment block, and every action under its outcome-worded label, sending what
 * it always sent and saying once what happened.
 */

const mockRefresh = vi.hoisted(() => vi.fn());
const mockSurfaces = vi.hoisted(() => new Set<string>());
const mockToast = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/appointments/x",
  useRouter: () => ({ push: vi.fn(), refresh: mockRefresh }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("@/lib/auth/reauth-client", () => ({
  fetchWithReauth: (url: string, init: RequestInit) => fetch(url, init),
}));
vi.mock("@/components/dashboard/shared/AppointmentTimeline", () => ({
  AppointmentTimeline: () => <div>booking history</div>,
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
vi.mock("@/components/dashboard/backoffice/money/BookingDocumentsOps", () => ({
  BookingDocumentsOps: () => <div>booking documents</div>,
}));

import { BookingPage } from "@/components/dashboard/backoffice/appointments/BookingPage";
import {
  missedSessionRefundToast,
  planExpiryToast,
} from "@/components/dashboard/backoffice/money/settlement-doors";
import { OUTCOME_SET_TOAST } from "@/components/dashboard/backoffice/money/SetOutcomeDialog";
import type { BookingOpsView } from "@/lib/backoffice/booking-ops-types";
import { opsReasonSchema } from "@/lib/backoffice/ops-reason";
import type { StaffAppointment } from "@/lib/data/staff-appointments-schema";
import { SESSION_OUTCOME_LABEL } from "@/lib/labels/session-labels";

const ID = "8b2f6c1e-1d2a-4f3b-9c4d-5e6f7a8b9c0d";
const DAY = 24 * 60 * 60 * 1000;
const NEXT = new Date(Date.now() + 3 * DAY).toISOString();
const NEXT_END = new Date(Date.now() + 3 * DAY + 30 * 60 * 1000).toISOString();

const booking: StaffAppointment = {
  id: ID,
  type: "mentorship",
  title: "Career coaching",
  expert: { id: "c1", name: "Asha", email: "asha@x.test", avatar: null },
  learner: { id: "u1", name: "Ravi", email: "ravi@x.test", avatar: null },
  scheduledAt: "2026-11-20T10:00:00.000Z",
  endsAt: "2026-11-20T10:30:00.000Z",
  outcome: null,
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

const opsView: BookingOpsView = {
  appointmentId: ID,
  type: "MENTORSHIP",
  classId: null,
  mentorshipId: "plan-1",
  cancellable: true,
  sessions: [
    {
      id: "s1",
      ordinal: 1,
      startsAt: "2026-11-20T10:00:00.000Z",
      endsAt: "2026-11-20T10:30:00.000Z",
      completionStatus: "COMPLETED",
      outcome: "LEARNER_ABSENT",
      parked: false,
    },
    {
      id: "s2",
      ordinal: 2,
      startsAt: NEXT,
      endsAt: NEXT_END,
      completionStatus: "SCHEDULED",
      outcome: null,
      parked: false,
    },
  ],
  payments: [
    {
      id: "p1",
      status: "SUCCEEDED",
      amountPaise: 50_000,
      currency: "INR",
      refundedPaise: 0,
      pendingRefundPaise: 0,
      refundable: true,
    },
  ],
  removedSeats: [],
};

const fetchMock = vi.fn();
let answers: Record<string, unknown> = {};

function renderPage(row: StaffAppointment = booking, url = `/x`) {
  window.history.replaceState(null, "", url);
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <BookingPage booking={row} />
    </QueryClientProvider>,
  );
}

/** The one POST an action sent: its URL and parsed body. */
async function posted(suffix: string) {
  await waitFor(() =>
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) => String(url).endsWith(suffix) && init?.method,
      ),
    ).toBe(true),
  );
  const [url, init] = fetchMock.mock.calls.find(
    ([u, i]) => String(u).endsWith(suffix) && i?.method,
  ) as [string, RequestInit];
  return { url, method: init.method, body: JSON.parse(String(init.body)) };
}

const typeReason = (text: string) =>
  fireEvent.change(screen.getByLabelText("Reason (kept in the activity log)"), {
    target: { value: text },
  });

beforeEach(() => {
  mockRefresh.mockReset();
  mockToast.mockReset();
  mockSurfaces.clear();
  for (const surface of [
    "appointments.manage",
    "appointments.cancelForPlatform",
    "users.read",
    "payments.read",
    "refunds.manage",
    "classSeries.support",
    "classSeries.money",
  ]) {
    mockSurfaces.add(surface);
  }
  answers = {};
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    if (init?.method) {
      const key = Object.keys(answers).find((k) => input.endsWith(k));
      return { ok: true, json: async () => (key ? answers[key] : {}) };
    }
    return { ok: true, json: async () => opsView };
  });
  global.fetch = fetchMock as unknown as typeof fetch;
});

it("heads the page with the title, the session time in IST, the status, the full id and the booking's links", async () => {
  renderPage(booking, "/x?tab=past&q=asha");
  await screen.findByText(/#1 ·/);

  expect(
    screen.getByRole("heading", { level: 1, name: "Career coaching" }),
  ).toBeInTheDocument();
  const header = screen.getByRole("banner");
  expect(within(header).getByText("Confirmed")).toBeInTheDocument();
  expect(within(header).getByText("Mentorship")).toBeInTheDocument();
  // The header's time and the session row print the same instant, India time, UTC on hover.
  const starts = screen.getAllByText("20 Nov 2026, 3:30 pm IST");
  expect(starts).toHaveLength(2);
  for (const node of starts) {
    expect(node).toHaveAttribute("title", "20 Nov 2026, 10:00 am UTC");
  }
  expect(within(header).getByText(ID)).toBeInTheDocument();
  expect(
    within(header).getByRole("button", { name: "Copy Booking ID" }),
  ).toBeInTheDocument();

  const href = (name: string) =>
    within(header).getByRole("link", { name }).getAttribute("href");
  // The people on the booking are named beside it, each linking to their page.
  expect(
    screen
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"))
      .filter((to) => to?.startsWith("/dashboard/admin/users/")),
  ).toEqual(["/dashboard/admin/users/c1", "/dashboard/admin/users/u1"]);
  fireEvent.keyDown(
    within(header).getByRole("button", { name: "More actions" }),
    { key: "Enter" },
  );
  const item = (name: string) =>
    screen.getByRole("menuitem", { name }).getAttribute("href");
  expect(item("Open payment")).toBe("/dashboard/admin/payments/p1");
  expect(item("Follow the money and events")).toBe(
    `/dashboard/admin/trace?kind=appointment&id=${ID}`,
  );
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  // Back returns to the list as the operator left it.
  expect(href("Appointments")).toBe(
    "/dashboard/admin/appointments?tab=past&q=asha",
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("links only what the viewer may open", async () => {
  mockSurfaces.delete("users.read");
  mockSurfaces.delete("payments.read");
  renderPage();
  await screen.findByText(/#1 ·/);
  for (const name of [
    "Open learner",
    "Open expert",
    "Open payment",
    "Open in Trace",
  ]) {
    expect(screen.queryByRole("link", { name })).toBeNull();
  }
});

it("shows one payment block, the panel's, and keeps documents, cancel and history on the page", async () => {
  renderPage();
  await screen.findByText(/#1 ·/);
  expect(screen.getAllByText("Payment")).toHaveLength(1);
  expect(screen.getAllByText(/₹500\.00/)).toHaveLength(1);
  expect(screen.queryByText(/Payment Details/i)).toBeNull();
  expect(document.body.textContent).not.toMatch(/RAZORPAY|Razorpay/);
  expect(screen.getByText("booking documents")).toBeInTheDocument();
  expect(screen.getByText("booking history")).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Cancel booking" }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("link", { name: "Refund this payment" }),
  ).toHaveAttribute(
    "href",
    "/dashboard/admin/money/refunds?door=issue&paymentId=p1",
  );
});

it("Set outcome posts the picked outcome and reason, and says once what the session is now marked as", async () => {
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Set outcome" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog).toHaveTextContent("Set this session's outcome");
  fireEvent.change(within(dialog).getByLabelText("Outcome"), {
    target: { value: "HELD" },
  });
  typeReason("Both joined by phone");
  fireEvent.click(within(dialog).getByRole("button", { name: "Set outcome" }));

  const sent = await posted("/api/admin/sessions/s1/outcome");
  expect(sent.method).toBe("POST");
  expect(sent.body).toEqual({
    outcome: "HELD",
    reason: "Both joined by phone",
  });
  expect(opsReasonSchema.safeParse(sent.body.reason).success).toBe(true);
  await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
  expect(mockToast).toHaveBeenCalledWith({ title: "Session marked as held" });
  // The booking is read again, and the page's header follows it.
  await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
});

it("words a toast for every outcome a session can be given", () => {
  expect(Object.keys(OUTCOME_SET_TOAST).sort()).toEqual(
    Object.keys(SESSION_OUTCOME_LABEL).sort(),
  );
  for (const words of Object.values(OUTCOME_SET_TOAST)) {
    expect(words).toMatch(/^Session /);
  }
});

it("Ask for a new time opens the dialog and posts the session and reason to the reschedule route", async () => {
  renderPage();
  fireEvent.click(
    await screen.findByRole("button", { name: "Ask for a new time" }),
  );
  const dialog = await screen.findByRole("dialog");
  expect(dialog).toHaveTextContent("Ask for a new time for session #2");
  expect(dialog).toHaveTextContent("Nothing is refunded, and");
  typeReason("Expert asked to move it");
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Ask for a new time" }),
  );

  const sent = await posted(`/api/staff/appointments/${ID}/reschedule`);
  expect(sent.body).toEqual({
    slotIds: ["s2"],
    reason: "Expert asked to move it",
  });
  await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
  expect(mockToast).toHaveBeenCalledWith({
    title: "The expert was asked for a new time",
  });
});

it("for a whole booking, Ask for a new time posts no session list", async () => {
  fetchMock.mockImplementation(async (_input, init?: RequestInit) => ({
    ok: true,
    json: async () =>
      init?.method
        ? {}
        : { ...opsView, type: "CONSULTATION", mentorshipId: null },
  }));
  renderPage();
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Ask for a new time",
    }),
  );
  typeReason("Expert is away all week");
  fireEvent.click(screen.getByRole("button", { name: "Ask for a new time" }));
  const sent = await posted(`/api/staff/appointments/${ID}/reschedule`);
  expect(sent.body).toEqual({ reason: "Expert is away all week" });
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith({
      title: "The expert was asked for a new time",
    }),
  );
});

it("the plan's expire-and-refund action says what it does, posts the plan, and words the route's answer", async () => {
  answers["/sweeps/unallocated"] = {
    result: { expired: true, issued: 1, failures: 0 },
  };
  renderPage();
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Expire and refund if no session was booked",
    }),
  );
  const dialog = await screen.findByRole("dialog");
  expect(dialog).toHaveTextContent("Expire this plan and refund it in full");
  expect(dialog).toHaveTextContent(
    "This applies only to a paid plan with no session booked 48 hours after payment",
  );
  expect(document.body.textContent).not.toMatch(/sweep/i);
  typeReason("Learner asked for the refund early");
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Expire and refund" }),
  );

  const sent = await posted("/api/admin/class-series/sweeps/unallocated");
  expect(sent.body).toEqual({
    mentorshipId: "plan-1",
    reason: "Learner asked for the refund early",
  });
  await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
  expect(mockToast).toHaveBeenCalledWith({
    title: "Plan expired and refunded in full",
  });
});

it("words the two settlement answers from the route's own figures", () => {
  const expiry = (expired: boolean, issued: number, failures = 0) =>
    planExpiryToast({ result: { expired, issued, failures } });
  expect(expiry(false, 0)).toMatch(/^Nothing changed/);
  expect(expiry(true, 0)).toBe("Plan expired; its refund will follow");
  expect(expiry(false, 1)).toBe("Refund sent for the expired plan");
  expect(expiry(true, 0, 1)).toMatch(/refund did not go through/);

  const refund = (scanned: number, stamped: number, refunded: number) =>
    missedSessionRefundToast({ result: { scanned, stamped, refunded } });
  expect(refund(0, 0, 0)).toMatch(/^Nothing changed: the 14 days are not over/);
  expect(refund(1, 1, 3)).toBe("Missed session refunded to 3 seats");
  expect(refund(1, 1, 1)).toBe("Missed session refunded to 1 seat");
  expect(refund(1, 1, 0)).toBe("Session settled; no refund was due");
  expect(refund(1, 0, 2)).toMatch(/^2 seats refunded; the rest/);
  // An answer in another shape still closes with a plain word.
  expect(planExpiryToast({})).toBe("Done");
  expect(missedSessionRefundToast({})).toBe("Done");
});

it("a class booking links to its series page and keeps the series actions off this page", async () => {
  fetchMock.mockImplementation(async function () {
    return {
      ok: true,
      json: async () => ({
        ...opsView,
        type: "CLASS",
        classId: "class-9",
        mentorshipId: null,
      }),
    };
  });
  renderPage({ ...booking, type: "class", seriesId: "class-9" });
  await screen.findByText(/#1 ·/);
  fireEvent.keyDown(screen.getByRole("button", { name: "More actions" }), {
    key: "Enter",
  });
  expect(
    screen.getByRole("menuitem", { name: "All sessions of this class" }),
  ).toHaveAttribute("href", "/dashboard/admin/appointments/series/class-9");
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(
    fetchMock.mock.calls.some(([url]) =>
      String(url).includes("/api/admin/class-series/"),
    ),
  ).toBe(false);
  expect(
    screen.queryByRole("button", {
      name: "Expire and refund if no session was booked",
    }),
  ).toBeNull();
});
