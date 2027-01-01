/**
 * A learner cancelling or leaving a paid booking is told that a full refund
 * ends their access to its recordings; a free booking, an unpaid request, a
 * refused leave and the expert's cancel say nothing of it.
 */
import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps } from "react";

import { CancelConfirmationDialog } from "@/components/appointments/learner/CancelConfirmationDialog";

const LINE =
  "If this booking is refunded in full, you can no longer watch its recordings.";

const QUOTE = {
  refundPct: 50,
  estimatedRefundPaise: 250_000,
  currency: "INR",
  hoursUntilNextSession: 12,
  prorated: true,
  fundingRail: "GATEWAY",
  expectedPaid: true,
};

type Props = Partial<ComponentProps<typeof CancelConfirmationDialog>>;

function open(answer: unknown, props: Props = {}) {
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => answer,
  }) as unknown as typeof fetch;
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <CancelConfirmationDialog
        isOpen
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
        title="Spoken Hindi"
        expert="Priya"
        appointmentType="Mentorship"
        appointmentId="apt-1"
        {...props}
      />
    </QueryClientProvider>,
  );
}

it("tells a learner cancelling a paid booking, beside the quote it does not contradict", async () => {
  open(QUOTE);
  await screen.findByText(/You'll be refunded ~₹2,500/);
  expect(screen.getByText(LINE)).toBeInTheDocument();
});

const SEAT_LADDER =
  "Leave any time: each remaining session is refunded in full with 48 hours' notice, half from 2 to 48 hours, and not within 2 hours.";

it("tells a learner leaving a paid seat, and not a seat that cannot be left or was free", async () => {
  const seat = {
    seated: true,
    refused: false,
    message: null,
    estimatedRefundPaise: 120_000,
    remainingSessions: 3,
    currency: "INR",
    freeBooking: false,
    paid: true,
    creditRestoresInFull: false,
    supportDecides: false,
    leaveRule: SEAT_LADDER,
  };
  const paid = open(seat, { mode: "leave", appointmentType: "Class" });
  await screen.findByText(/Leaving now refunds/);
  expect(screen.getByText(LINE)).toBeInTheDocument();
  // The seat's own ladder, not today's platform sentence.
  expect(screen.getByText(SEAT_LADDER)).toBeInTheDocument();
  paid.unmount();

  const free = open(
    { ...seat, freeBooking: true },
    { mode: "leave", appointmentType: "Class" },
  );
  await screen.findByText(/there is nothing to refund/);
  expect(screen.queryByText(LINE)).toBeNull();
  free.unmount();

  open(
    { ...seat, refused: true, message: "You can no longer leave this class." },
    { mode: "leave", appointmentType: "Class" },
  );
  await screen.findByText("You can no longer leave this class.");
  expect(screen.queryByText(LINE)).toBeNull();
});

it("says nothing of recordings for a free booking, an unpaid request or the expert's cancel", async () => {
  const free = open({ ...QUOTE, freeBooking: true, fundingRail: "CREDITS" });
  await screen.findByText(/there is nothing to refund/);
  expect(screen.queryByText(LINE)).toBeNull();
  free.unmount();

  const unpaid = open(QUOTE, { isPendingPayment: true });
  expect(screen.getByText(/You haven't been charged/)).toBeInTheDocument();
  expect(screen.queryByText(LINE)).toBeNull();
  unpaid.unmount();

  open(QUOTE, { viewerRole: "expert" });
  await screen.findByText(/gets a full refund/);
  expect(screen.queryByText(LINE)).toBeNull();
});
