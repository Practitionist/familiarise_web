/**
 * @vitest-environment jsdom
 */

/**
 * QA round 1 on the money pages, as an operator reads them: links land on
 * pages that exist, the trace lists a payment once, and no enum reaches the
 * screen as its code.
 */

import { afterEach, expect, it, vi } from "vitest";
import * as React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockCapability = vi.hoisted(() => ({
  tree: "admin",
  basePath: "/dashboard/admin",
  role: "ADMIN",
  can: () => true,
  viewerId: "admin-1",
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({ useBackofficeCapability: () => mockCapability }),
);
vi.mock("../../components/dashboard/backoffice/money/BookingOpsPanel", () => ({
  BookingOpsPanel: () => null,
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
let mockSearch = vi.hoisted(() => new URLSearchParams());
vi.mock("next/navigation", () => ({
  useSearchParams: () => mockSearch,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/dashboard/admin/compliance",
}));

import { MentorshipsTab } from "../../components/dashboard/backoffice/payments/MentorshipsTab";
import { DisputeDetailPage } from "../../components/dashboard/shared/DisputeDetailPage";
import { EntityTraceView } from "../../components/dashboard/backoffice/EntityTraceView";
import { PayoutsList } from "../../components/dashboard/backoffice/payouts/PayoutsList";
import type { EntityTrace } from "../../lib/backoffice/entity-trace-types";

const APPT = "8b2f6c1e-1d2a-4f3b-9c4d-5e6f7a8b9c0d";

// The compliance page's dialogs read the viewport.
Object.defineProperty(window, "matchMedia", {
  value: (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }),
});
const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
  mockSearch = new URLSearchParams();
});

function serve(body: (url: string) => unknown) {
  global.fetch = vi.fn(async function (input: RequestInfo | URL) {
    return {
      ok: true,
      json: async () => body(String(input)),
    };
  }) as unknown as typeof fetch;
}

function withQuery(ui: React.ReactElement) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {ui}
    </QueryClientProvider>,
  );
}

it("Mentorships opens the booking on Appointments, never the missing /bookings page", async () => {
  serve(() => ({
    subscriptions: [
      {
        id: "pay-1",
        paymentId: "pay-1",
        amountPaise: 500_000,
        currency: "INR",
        gateway: "RAZORPAY",
        userName: "Priya Anderson",
        userEmail: "priya@example.test",
        userId: "user-1",
        consultantUserId: "user-2",
        consultantName: "Aarav Anderson",
        planTitle: "Career coaching, monthly",
        startDate: null,
        endDate: null,
        status: "active",
        createdAt: "2026-10-01T00:00:00Z",
        mentorshipId: "sub-1",
        appointmentId: APPT,
      },
    ],
    stats: { activeCount: 1, expiringCount: 0, expiredCount: 0 },
    pagination: { total: 1, limit: 20, offset: 0, hasMore: false },
  }));
  withQuery(<MentorshipsTab />);
  const ops = await screen.findAllByRole("link", { name: "Open booking" });
  for (const link of ops) {
    expect(link).toHaveAttribute(
      "href",
      `/dashboard/admin/appointments/${APPT}`,
    );
  }
  expect(document.querySelector('a[href*="/bookings"]')).toBeNull();
});

function disputeDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: "d1",
    disputeId: "disp_1",
    amountPaise: 150_000,
    currency: "INR",
    status: "UNDER_REVIEW",
    reason: "fraudulent",
    paymentGateway: "RAZORPAY",
    paymentId: "pay-1",
    dueAt: null,
    isChargeRefundable: false,
    evidenceSubmittedAt: null,
    assignedToUserId: null,
    assignedTo: null,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
    payment: {
      id: "pay-1",
      paymentIntent: "order_1",
      paymentStatus: "SUCCEEDED",
      amountPaise: 150_000,
      currency: "INR",
      paymentMethod: "CARD",
      createdAt: "2026-11-01T00:00:00Z",
      user: { id: "user-1", name: "Priya Anderson" },
      booking: { id: APPT, type: "CONSULTATION", title: "Career coaching" },
    },
    evidencePack: {
      booking: {
        appointmentId: APPT,
        appointmentType: "CONSULTATION",
        createdAt: "2026-11-01T00:00:00Z",
      },
      occurrences: { total: 0, completedCount: 0, outcomes: [] },
      attendance: {
        presentCount: 0,
        recordsFound: false,
        pendingSessions: 0,
        summary: "None.",
      },
      supportHistory: { ticketCount: 0, openCount: 0, threads: [] },
    },
    ...overrides,
  };
}

it("Dispute detail names the method and the booking in words, and goes back to the Money tab", async () => {
  serve(() => disputeDetail());
  withQuery(<DisputeDetailPage disputeId="d1" />);
  await screen.findAllByText("Career coaching");
  expect(screen.getByText("Card")).toBeTruthy();
  expect(screen.queryByText("RAZORPAY")).toBeNull();
  expect(screen.queryByText("UNDER_REVIEW")).toBeNull();
  expect(screen.queryByText(/CONSULTATION \(/)).toBeNull();
  expect(screen.getByRole("link", { name: "Disputes" })).toHaveAttribute(
    "href",
    "/dashboard/admin/money/disputes",
  );
});

it.each([
  ["opens evidence on an open dispute before its deadline", 2, true],
  ["offers no evidence once the deadline has passed", -1, false],
])("Dispute detail %s", async (_, dueInDays, offered) => {
  serve(() =>
    disputeDetail({
      status: "NEEDS_RESPONSE",
      dueAt: new Date(Date.now() + dueInDays * 86_400_000).toISOString(),
    }),
  );
  withQuery(<DisputeDetailPage disputeId="d1" />);
  await screen.findAllByText("Career coaching");
  expect(
    screen.queryByRole("button", { name: "Submit evidence" }) !== null,
  ).toBe(offered);
});

const paymentTrace = (paymentIds: string[]): EntityTrace => ({
  kind: "payment",
  id: "pay_1",
  paymentIds,
  appointmentId: null,
  userId: "user_1",
  customer: { id: "user_1", name: "Priya Anderson", email: null },
  sentryHref: null,
  rows: [],
  sources: [],
});

it("a payment trace lists the traced payment once", () => {
  render(<EntityTraceView mode="trace" trace={paymentTrace(["pay_1"])} />);
  expect(screen.getAllByText("pay_1")).toHaveLength(1);
  expect(screen.queryByText("Side charges")).toBeNull();
});

it("a payment trace lists its side charges under their own label", () => {
  render(
    <EntityTraceView mode="trace" trace={paymentTrace(["pay_1", "pay_2"])} />,
  );
  expect(screen.getAllByText("pay_1")).toHaveLength(1);
  expect(screen.getByText("Side charges")).toBeTruthy();
  expect(screen.getByText("pay_2")).toBeTruthy();
});

it("a payout waiting for approval counts one earning in the singular", async () => {
  serve(() => ({
    payouts: [
      {
        id: "cm9pendpayout3344ccdd",
        expertProfileId: "cp-1",
        consultantUserId: "user-2",
        consultantName: "Aarav Anderson",
        consultantEmail: "aarav@example.test",
        amountPaise: 75_000,
        currency: "INR",
        status: "PENDING",
        method: "BANK_TRANSFER",
        provider: "RAZORPAY",
        isInstant: false,
        earningsCount: 1,
        approvedAt: null,
        processedAt: null,
        failureReason: null,
        gatewayUtr: null,
        createdAt: "2026-11-01T00:00:00.000Z",
        mustPayByAt: null,
      },
    ],
    pagination: { total: 1, limit: 20, offset: 0, hasMore: false },
  }));
  withQuery(<PayoutsList livePayoutsEnabled />);
  await waitFor(() =>
    expect(
      screen.getAllByText("1 earning · Bank transfer").length,
    ).toBeGreaterThan(0),
  );
  expect(screen.queryByText(/1 earnings/)).toBeNull();
});
