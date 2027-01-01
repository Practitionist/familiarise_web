import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import type { BookingOpsView } from "../../lib/backoffice/booking-ops-types";

const mockSurfaces = vi.hoisted(() => new Set<string>(["appointments.manage"]));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/staff",
      can: (surface: string) => mockSurfaces.has(surface),
    }),
  }),
);
vi.mock(
  "../../components/dashboard/backoffice/money/BookingDocumentsOps",
  () => ({ BookingDocumentsOps: () => null }),
);
vi.mock("../../components/dashboard/backoffice/money/ClassSeriesDoors", () => ({
  ClassSeriesDoors: () => null,
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
const mockFetchWithReauth = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth/reauth-client", () => ({
  fetchWithReauth: (...args: unknown[]) => mockFetchWithReauth(...args),
}));

import { BookingOpsPanel } from "../../components/dashboard/backoffice/money/BookingOpsPanel";

const APPT = "8b2f6c1e-1d2a-4f3b-9c4d-5e6f7a8b9c0d";
const DAY = 24 * 60 * 60 * 1000;

function session(
  id: string,
  ordinal: number,
  offsetMs: number,
  completionStatus: BookingOpsView["sessions"][number]["completionStatus"] = "SCHEDULED",
) {
  const startsAt = new Date(Date.now() + offsetMs);
  return {
    id,
    ordinal,
    startsAt: startsAt.toISOString(),
    endsAt: new Date(startsAt.getTime() + 30 * 60 * 1000).toISOString(),
    completionStatus,
    outcome: null,
    parked: false,
  };
}

function view(overrides: Partial<BookingOpsView> = {}): BookingOpsView {
  return {
    appointmentId: APPT,
    type: "MENTORSHIP",
    classId: null,
    mentorshipId: "sub-1",
    cancellable: true,
    sessions: [
      session("past-1", 1, -2 * DAY, "COMPLETED"),
      session("next-2", 2, 3 * DAY),
    ],
    payments: [],
    removedSeats: [],
    ...overrides,
  };
}

const originalFetch = global.fetch;
function serve(v: BookingOpsView) {
  global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => v });
}

function renderPanel() {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <BookingOpsPanel appointmentId={APPT} />
    </QueryClientProvider>,
  );
}

async function confirmWithReason() {
  fireEvent.change(
    await screen.findByLabelText("Reason (kept in the activity log)"),
    {
      target: { value: "Expert asked to move it" },
    },
  );
  fireEvent.click(screen.getByRole("button", { name: "Release" }));
  await waitFor(() => expect(mockFetchWithReauth).toHaveBeenCalled());
  const [url, init] = mockFetchWithReauth.mock.calls[0] as [
    string,
    { body: string },
  ];
  return { url, body: JSON.parse(init.body) as Record<string, unknown> };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSurfaces.clear();
  mockSurfaces.add("appointments.manage");
  mockFetchWithReauth.mockResolvedValue({
    ok: true,
    json: async () => ({ data: { success: true } }),
  });
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("BookingOpsPanel offers no release the server refuses", () => {
  const releases = () => screen.queryAllByRole("button", { name: /^Release/ });

  it("offers none on an extra session, and names it", async () => {
    serve(view({ type: "EXTRA_SESSION", mentorshipId: null }));
    renderPanel();
    expect(
      await screen.findByText(
        "This extra session can't be released from here.",
      ),
    ).toBeInTheDocument();
    expect(releases()).toHaveLength(0);
  });

  it.each(["WEBINAR", "CLASS", "TRIAL"] as const)(
    "offers none on a %s, and says who moves it",
    async (type) => {
      serve(view({ type, mentorshipId: null }));
      renderPanel();
      expect(
        await screen.findByText(/can't be released from here/),
      ).toBeTruthy();
      expect(releases()).toHaveLength(0);
    },
  );

  it("offers a mentorship's sessions one by one, never the whole plan", async () => {
    serve(
      view({ sessions: [session("a", 1, 3 * DAY), session("b", 2, 10 * DAY)] }),
    );
    renderPanel();
    await screen.findAllByRole("button", { name: "Release for rescheduling" });
    expect(releases()).toHaveLength(2);
  });

  it.each(["CONSULTATION", "MENTORSHIP"] as const)(
    "greys the release of a %s session inside 24 hours, with the reason",
    async (type) => {
      serve(view({ type, sessions: [session("soon", 1, DAY / 2)] }));
      renderPanel();
      expect(
        await screen.findByText("Starts in less than 24 hours."),
      ).toBeTruthy();
      releases().forEach((button) => expect(button).toBeDisabled());
    },
  );
});

describe("BookingOpsPanel reschedule door", () => {
  it("releases a consultation through the staff door with a reason", async () => {
    serve(view({ type: "CONSULTATION", mentorshipId: null }));
    renderPanel();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Release booking for rescheduling",
      }),
    );
    const { url, body } = await confirmWithReason();
    expect(url).toBe(`/api/staff/appointments/${APPT}/reschedule`);
    expect(body).toEqual({ reason: "Expert asked to move it" });
  });

  it("releases one live session of a mentorship, and offers none for a past one", async () => {
    serve(view());
    renderPanel();
    const perSession = await screen.findAllByRole("button", {
      name: "Release for rescheduling",
    });
    expect(perSession).toHaveLength(1);
    fireEvent.click(perSession[0]);
    const { url, body } = await confirmWithReason();
    expect(url).toBe(`/api/staff/appointments/${APPT}/reschedule`);
    expect(body).toEqual({
      slotIds: ["next-2"],
      reason: "Expert asked to move it",
    });
  });

  it("offers no per-session release on a consultation", async () => {
    serve(view({ type: "CONSULTATION", mentorshipId: null }));
    renderPanel();
    expect(
      await screen.findByRole("button", {
        name: "Release booking for rescheduling",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Release for rescheduling" }),
    ).toBeNull();
  });

  it("hides the door when no session still holds a future time", async () => {
    serve(view({ sessions: [session("past-1", 1, -2 * DAY, "COMPLETED")] }));
    renderPanel();
    await screen.findByText("Sessions");
    expect(screen.queryByRole("button", { name: /rescheduling/ })).toBeNull();
  });

  it("hides the door from a viewer without appointments.manage", async () => {
    mockSurfaces.clear();
    serve(view());
    renderPanel();
    await screen.findByText("Sessions");
    expect(screen.queryByRole("button", { name: /rescheduling/ })).toBeNull();
  });

  it("says the expert places the new time after a release, and when the old one comes back", async () => {
    serve(view({ type: "CONSULTATION", mentorshipId: null }));
    renderPanel();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Release booking for rescheduling",
      }),
    );
    const copy = await screen.findByText(/Releases every live session/);
    expect(copy).toHaveTextContent(
      "This only releases the time: the expert places the new time",
    );
    expect(copy).toHaveTextContent(
      "If no new time is placed within 72 hours, or before the session if that is sooner, the original time is put back",
    );
    expect(copy.textContent).not.toMatch(/customer picks/i);
  });
});
