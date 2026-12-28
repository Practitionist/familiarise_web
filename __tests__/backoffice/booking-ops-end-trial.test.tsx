import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import type { BookingOpsView } from "../../lib/backoffice/booking-ops-types";

const granted = vi.hoisted(() => new Set<string>());
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/staff",
      can: (key: string) => granted.has(key),
    }),
  }),
);
vi.mock(
  "../../components/dashboard/backoffice/money/BookingDocumentsOps",
  () => ({ BookingDocumentsOps: () => null }),
);
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("../../lib/auth/reauth-client", () => ({ fetchWithReauth: vi.fn() }));

import { BookingOpsPanel } from "../../components/dashboard/backoffice/money/BookingOpsPanel";

const APPT = "8b2f6c1e-1d2a-4f3b-9c4d-5e6f7a8b9c0d";
const START = Date.now() + 86_400_000;
type Session = BookingOpsView["sessions"][number];

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});
beforeEach(() => {
  granted.clear();
  granted.add("appointments.cancelForPlatform");
});

async function open(
  over: Partial<BookingOpsView> = {},
  session: Partial<Session> = {},
) {
  const view: BookingOpsView = {
    appointmentId: APPT,
    type: "TRIAL",
    classId: null,
    mentorshipId: null,
    cancellable: false,
    sessions: [
      {
        id: "s-1",
        ordinal: 1,
        startsAt: new Date(START).toISOString(),
        endsAt: new Date(START + 1_800_000).toISOString(),
        completionStatus: "SCHEDULED",
        outcome: null,
        parked: false,
        ...session,
      },
    ],
    payments: [
      {
        id: "pay-1",
        status: "SUCCEEDED",
        amountPaise: 59_000,
        currency: "INR",
        refundedPaise: 0,
        pendingRefundPaise: 0,
        refundable: true,
      },
    ],
    removedSeats: [],
    ...over,
  };
  global.fetch = vi
    .fn()
    .mockResolvedValue({ ok: true, json: async () => view });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BookingOpsPanel appointmentId={APPT} />
    </QueryClientProvider>,
  );
  await screen.findByText(/#1/);
}
const endTrial = () => screen.queryByRole("button", { name: "End trial" });

describe("End trial", () => {
  it("is off but reachable by keyboard, with its reason in view and read out, and does nothing", async () => {
    await open();
    const button = endTrial()!;
    expect(button).toHaveAttribute("aria-disabled", "true");
    // The native attribute would take it out of the tab order, reason and all.
    expect(button).not.toHaveAttribute("disabled");
    button.focus();
    expect(button).toHaveFocus();
    const reason = "Not available yet. Use the incident refund for this trial.";
    expect(button).toHaveAccessibleDescription(reason);
    expect(screen.getByText(reason)).toBeVisible();

    fireEvent.click(button);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("stands on a trial parked for a decision", async () => {
    await open({}, { completionStatus: "UNVERIFIED", parked: true });
    expect(endTrial()).toBeInTheDocument();
  });

  it.each<[string, Partial<BookingOpsView>, Partial<Session>]>([
    ["a free trial", { payments: [] }, {}],
    ["another booking", { type: "CONSULTATION" }, {}],
    ["a trial that was held", {}, { completionStatus: "COMPLETED" }],
  ])("is not on %s", async (_name, over, session) => {
    await open(over, session);
    expect(endTrial()).toBeNull();
  });

  it("is not shown to staff who may not end a booking", async () => {
    granted.clear();
    await open();
    expect(endTrial()).toBeNull();
  });
});
