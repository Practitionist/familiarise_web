import { expect, it, vi } from "vitest";
import * as React from "react";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { CancelConfirmationDialog } from "../../components/appointments/learner/CancelConfirmationDialog";
import { EXPERT_CANCEL_RELIABILITY_LINE } from "../../lib/booking/expert-reliability-rules";
import { FREE_BOOKING_REFUND_LINE } from "../../lib/appointments/payment-display";

const QUOTE = {
  refundPct: 100,
  estimatedRefundPaise: 120_000,
  grossPaise: 150_000,
  currency: "INR",
  hoursUntilNextSession: 48,
  prorated: true,
  fundingRail: "GATEWAY",
  expectedPaid: true,
};

function openAsExpert(appointmentType = "Mentorship") {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CancelConfirmationDialog
        isOpen
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
        title="Cancel mentorship?"
        expert="Priya"
        appointmentType={appointmentType}
        appointmentId="apt-1"
        viewerRole="expert"
      />
    </QueryClientProvider>,
  );
}

const respond = (status: number, body: unknown) => {
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: status < 400,
    status,
    json: async () => body,
  }) as unknown as typeof fetch;
};

it("names the refund the click will pay, not the original charge", async () => {
  respond(200, QUOTE);
  openAsExpert();
  const line = await screen.findByText(/gets a full refund of/);
  expect(line).toHaveTextContent("1,200");
  expect(line).not.toHaveTextContent("1,500");
  expect(screen.getByText(EXPERT_CANCEL_RELIABILITY_LINE)).toBeTruthy();
});

it("keeps the reliability warning when the quote cannot be loaded", async () => {
  respond(500, {});
  openAsExpert();
  await screen.findByRole("button", { name: "Try again" });
  expect(screen.getByText(EXPERT_CANCEL_RELIABILITY_LINE)).toBeTruthy();
});

function openAsLearner(previewUrl?: string) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CancelConfirmationDialog
        isOpen
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
        title="Plan"
        expert="Priya"
        appointmentType={previewUrl ? "Trial" : "Consultation"}
        appointmentId="apt-1"
        previewUrl={previewUrl}
      />
    </QueryClientProvider>,
  );
}

it("tells a learner cancelling an unpaid hold that nothing was paid, never 'Paid by you'", async () => {
  respond(200, {
    ...QUOTE,
    estimatedRefundPaise: 0,
    grossPaise: undefined,
    expectedPaid: false,
  });
  openAsLearner();
  await screen.findByText(FREE_BOOKING_REFUND_LINE);
  expect(screen.queryByText(/Paid by you/)).toBeNull();
});

it("reads a free trial's answer as nothing to refund", async () => {
  respond(200, { paid: false });
  openAsLearner("/api/trials/t-1/cancel/preview");
  expect(await screen.findByText(FREE_BOOKING_REFUND_LINE)).toBeTruthy();
  expect(screen.queryByText(/couldn't load the refund estimate/)).toBeNull();
});

it("names the plan, not a placeholder audience, when a host cancels a group session", async () => {
  respond(500, {});
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CancelConfirmationDialog
        isOpen
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
        title="System Design Cohort"
        expert={null}
        appointmentType="Class"
        appointmentId="apt-1"
        viewerRole="expert"
      />
    </QueryClientProvider>,
  );
  const refundLine = await screen.findByText(
    /Everyone who paid is refunded what they're owed/,
  );
  expect(refundLine).toHaveTextContent(
    "Everyone who paid is refunded what they're owed. Anyone who already had sessions is settled by our team.",
  );
  expect(screen.queryByText(/gets a full refund/)).toBeNull();
  const question = screen.getByText(/Are you sure you want to cancel/);
  expect(question).toHaveTextContent(
    'Are you sure you want to cancel "System Design Cohort"?',
  );
  expect(screen.queryByText(/Enrolled learners/)).toBeNull();
});

it("tells the host which seats our support team decides when the whole event is cancelled", async () => {
  respond(200, {
    ...QUOTE,
    estimatedRefundPaise: 1_200_000,
    prorated: false,
    fundingRail: null,
    hoursUntilNextSession: null,
    wholeEvent: true,
    attendeeCount: 2,
    supportSeatCount: 1,
  });
  openAsExpert("Class");
  const line = await screen.findByText(/Cancelling this event refunds all/);
  expect(line).toHaveTextContent("2 attendees");
  expect(line).toHaveTextContent("12,000");
  expect(line).toHaveTextContent("for the sessions not yet held");
  expect(line).toHaveTextContent(
    "Our support team decides the refund for 1 more attendee",
  );
});

it("with nobody else refunded, support decides the refund for the one seat, with no 'more'", async () => {
  respond(200, {
    ...QUOTE,
    estimatedRefundPaise: 0,
    prorated: false,
    fundingRail: null,
    hoursUntilNextSession: null,
    wholeEvent: true,
    attendeeCount: 0,
    supportSeatCount: 1,
  });
  openAsExpert();
  const line = await screen.findByText(/Our support team decides the refund/);
  expect(line).toHaveTextContent(
    "Our support team decides the refund for 1 attendee,",
  );
  expect(line).not.toHaveTextContent("more");
});

it.each([
  ["the expert", () => openAsExpert()],
  ["the learner", () => openAsLearner()],
])(
  "tells %s in one sentence that an ended session waits for its result and is not in the amount",
  async (_who, open) => {
    respond(200, { ...QUOTE, sessionsAwaitingResult: 1 });
    open();
    expect(
      await screen.findByText(
        "1 session has ended and waits for its result, so it isn't in this refund. If it turns out it wasn't held, it is refunded then.",
      ),
    ).toBeInTheDocument();
  },
);

it("says nothing of a waiting session when there is none, or when nothing was paid", async () => {
  respond(200, {
    ...QUOTE,
    sessionsAwaitingResult: 1,
    freeBooking: true,
  });
  openAsExpert();
  await screen.findByText(FREE_BOOKING_REFUND_LINE);
  expect(screen.queryByText(/waits for its result/)).toBeNull();
});
