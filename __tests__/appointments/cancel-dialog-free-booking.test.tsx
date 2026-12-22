import * as React from "react";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { CancelConfirmationDialog } from "../../components/appointments/consultee/CancelConfirmationDialog";

const QUOTE = {
  refundPct: 100,
  estimatedRefundPaise: 0,
  currency: "INR",
  hoursUntilNextSession: 48,
  prorated: false,
  fundingRail: "CREDITS",
  creditRestoresInFull: true,
  expectedPaid: true,
};

function open(quote: unknown) {
  globalThis.fetch = jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => quote,
  }) as unknown as typeof fetch;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CancelConfirmationDialog
        isOpen
        onConfirm={jest.fn()}
        onCancel={jest.fn()}
        title="Intro call"
        consultant="Priya"
        appointmentType="Consultation"
        appointmentId="apt-1"
      />
    </QueryClientProvider>,
  );
}

it("describes a free booking as free, with no credit or payer sentence", async () => {
  open({ ...QUOTE, freeBooking: true });
  await screen.findByText(/there is nothing to refund/);
  expect(screen.queryByText(/referral credit/i)).toBeNull();
  expect(screen.queryByText(/Paid by you/)).toBeNull();
});

it("keeps the credit wording when referral credit paid for the booking", async () => {
  open({ ...QUOTE, freeBooking: false });
  await screen.findByText(/You paid with referral credits/);
  expect(screen.getByText(/Paid by you/)).toBeInTheDocument();
});

it("names a trial awaiting payment as a held trial, never a request", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CancelConfirmationDialog
        isOpen
        isPendingPayment
        onConfirm={jest.fn()}
        onCancel={jest.fn()}
        title="Trial call"
        consultant="Priya"
        appointmentType="Trial"
        appointmentId="apt-2"
      />
    </QueryClientProvider>,
  );
  expect(screen.getByText("Cancel this trial?")).toBeInTheDocument();
  expect(screen.getByText(/cancels the held trial/)).toBeInTheDocument();
  expect(screen.queryByText(/request/i)).toBeNull();
});

it("says a part-delivered plan's percentage is of the sessions not held yet", async () => {
  open({
    ...QUOTE,
    refundPct: 33.33,
    estimatedRefundPaise: 100_000,
    grossPaise: 400_000,
    prorated: true,
    fundingRail: "GATEWAY",
    creditRestoresInFull: false,
  });
  await screen.findByText(/33.33% of the price of the sessions not held yet/);
  expect(screen.queryByText(/% of it/)).toBeNull();
});
