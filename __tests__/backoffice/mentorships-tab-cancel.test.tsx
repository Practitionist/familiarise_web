import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/admin",
      can: () => true,
    }),
  }),
);
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/dashboard/admin/money/payments",
  useSearchParams: () => new URLSearchParams("tab=mentorships"),
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
const mockFetchWithReauth = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth/reauth-client", () => ({
  fetchWithReauth: (...args: unknown[]) => mockFetchWithReauth(...args),
}));

import { MentorshipsTab } from "../../components/dashboard/backoffice/payments/MentorshipsTab";

const APPT = "8b2f6c1e-1d2a-4f3b-9c4d-5e6f7a8b9c0d";

function row(appointmentId: string | null) {
  return {
    id: "pay-1",
    paymentId: "pay-1",
    amountPaise: 500_000,
    currency: "INR",
    gateway: "RAZORPAY",
    userId: "user-1",
    userName: "Asha Rao",
    userEmail: "learner@example.com",
    consultantUserId: "user-2",
    consultantName: "Vikram Shah",
    planTitle: "Career coaching, monthly",
    startDate: null,
    endDate: null,
    status: "active",
    createdAt: "2026-10-01T00:00:00Z",
    mentorshipId: "sub-1",
    appointmentId,
  };
}

const QUOTE = {
  refundPct: 100,
  estimatedRefundPaise: 400_000,
  currency: "INR",
  hoursUntilNextSession: 72,
  prorated: true,
  fundingRail: "GATEWAY",
};

const originalFetch = global.fetch;
function serve(appointmentId: string | null) {
  global.fetch = vi.fn().mockImplementation(async function (url: string) {
    return {
      ok: true,
      json: async () =>
        url.endsWith("/cancel/preview")
          ? QUOTE
          : {
              subscriptions: [row(appointmentId)],
              stats: { activeCount: 1, expiringCount: 0, expiredCount: 0 },
              pagination: { total: 1, limit: 20, offset: 0, hasMore: false },
            },
    };
  });
}

async function cancelWithReason(confirm: string) {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <MentorshipsTab />
    </QueryClientProvider>,
  );
  fireEvent.click(
    (await screen.findAllByRole("button", { name: "Cancel mentorship" }))[0],
  );
  fireEvent.change(
    await screen.findByLabelText("Reason (kept in the audit log)"),
    { target: { value: "Learner asked for it" } },
  );
  // The platform cancel asks for CANCEL; the no-booking cancel asks for no word.
  const word = screen.queryByLabelText(/to confirm/);
  if (word) fireEvent.change(word, { target: { value: "CANCEL" } });
  const button = await screen.findByRole("button", { name: confirm });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() => expect(mockFetchWithReauth).toHaveBeenCalled());
  const [url, init] = mockFetchWithReauth.mock.calls[0] as [
    string,
    { body: string },
  ];
  return { url, body: JSON.parse(init.body) as Record<string, unknown> };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFetchWithReauth.mockResolvedValue({ ok: true, json: async () => ({}) });
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("Mentorships tab operator cancel", () => {
  it("cancels a booked mentorship through the staff cancel door, with the quote and a reason", async () => {
    serve(APPT);
    const { url, body } = await cancelWithReason("Cancel booking");
    expect(url).toBe(`/api/staff/appointments/${APPT}/cancel`);
    expect(body).toEqual({
      cancellationReason: "OTHER",
      expectedRefundPaise: 400_000,
      confirm: "CANCEL",
      reason: "Learner asked for it",
    });
    const plainCalls = (global.fetch as Mock).mock.calls.map(
      ([u]) => u as string,
    );
    expect(plainCalls).not.toContain(`/api/appointments/${APPT}/cancel`);
  });

  it("marks a mentorship with no booking cancelled through the audited admin door", async () => {
    serve(null);
    const { url, body } = await cancelWithReason("Cancel mentorship");
    expect(url).toBe("/api/admin/subscriptions");
    expect(body).toEqual({
      mentorshipId: "sub-1",
      action: "CANCEL",
      reason: "Learner asked for it",
    });
  });
});

it("names the people Learner and Expert, shows no total tile and no audit wording", async () => {
  serve(APPT);
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <MentorshipsTab />
    </QueryClientProvider>,
  );
  await screen.findAllByText("Asha Rao");
  const text = document.body.textContent ?? "";
  expect(text).toContain("Learner");
  expect(text).toContain("Expert");
  expect(text).toContain("Career coaching, monthly");
  for (const gone of ["Consultee", "Consultant", "Subscription", "Audited"]) {
    expect(text).not.toContain(gone);
  }
  expect(text).not.toMatch(/Total/);
  // The link to the payment that bought the plan.
  expect(
    screen.getAllByRole("link", { name: "Open payment" })[0],
  ).toHaveAttribute("href", "/dashboard/admin/payments/pay-1");
});
