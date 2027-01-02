import { expect, it, vi } from "vitest";
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import {
  CancelConfirmationDialog,
  SeatRefundLine,
} from "../../components/appointments/learner/CancelConfirmationDialog";
import {
  applyRefundRequote,
  cancelPreviewUrl,
  shownQuoteBody,
} from "../../lib/appointments/cancel-requote";
import { shownSeatQuote } from "../../lib/appointments/seat-leave-requote";
import { CancelAppointmentSchema } from "../../schemas/appointments";
import {
  SeatLeaveBodySchema,
  SeatLeavePreviewSchema,
  seatLeaveRequest,
} from "../../schemas/seat-leave";

/** A consultation whose learner paid ₹1,319.24 for it past their programme's limit: its organisation paid nothing. */
const QUOTE = {
  refundPct: 100,
  estimatedRefundPaise: 0,
  paidByMember: true,
  memberRefundPaise: 131_924,
  memberCancelledPaise: 0,
  currency: "INR",
  hoursUntilNextSession: 48,
  prorated: false,
  fundingRail: "INTERNAL",
  creditRestoresInFull: false,
  expectedPaid: true,
};
const UNPAID = {
  ...QUOTE,
  memberRefundPaise: 0,
  memberCancelledPaise: 131_924,
};

function open(quote: object, viewerRole?: "expert") {
  const queryClient = new QueryClient();
  const onConfirm = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => quote,
    }),
  );
  render(
    <QueryClientProvider client={queryClient}>
      <CancelConfirmationDialog
        isOpen
        onConfirm={onConfirm}
        onCancel={vi.fn()}
        title="Intro call"
        expert="Priya"
        appointmentType="Consultation"
        appointmentId="apt-1"
        viewerRole={viewerRole}
      />
    </QueryClientProvider>,
  );
  const confirmed = () => {
    fireEvent.click(screen.getByRole("button", { name: /Cancel booking/ }));
    return CancelAppointmentSchema.parse(
      shownQuoteBody(onConfirm.mock.lastCall?.[0]),
    );
  };
  return { queryClient, confirmed };
}

it("the learner reads what goes back to their card, and the click confirms exactly that", async () => {
  const { queryClient, confirmed } = open(QUOTE);
  await screen.findByText(
    /Your organisation paid nothing for this, so nothing goes back to it\. ₹1,319\.24 you paid .* goes back to your card\./,
  );
  expect(confirmed()).toMatchObject({
    expectedRefundPaise: 0,
    expectedMemberRefundPaise: 131_924,
    expectedMemberCancelledPaise: 0,
  });
  act(() => {
    applyRefundRequote(queryClient, cancelPreviewUrl("apt-1"), {
      code: "REFUND_QUOTE_CHANGED",
      refundPaise: 0,
      refundPct: 50,
      creditRestoresInFull: false,
      memberRefundPaise: 65_962,
      memberCancelledPaise: 0,
    });
  });
  await screen.findByText(/It is now ₹659\.62\./);
  expect(confirmed()).toMatchObject({ expectedMemberRefundPaise: 65_962 });
});

it("one who has not paid reads that they no longer have to", async () => {
  const { confirmed } = open(UNPAID);
  await screen.findByText(/You no longer have to pay ₹1,319\.24/);
  expect(confirmed()).toMatchObject({
    expectedMemberRefundPaise: 0,
    expectedMemberCancelledPaise: 131_924,
  });
});

it("the expert reads what their learner gets back, not ₹0", async () => {
  open(QUOTE, "expert");
  await screen.findByText(
    /₹1,319\.24 the learner paid .* goes back to their card\./,
  );
  expect(screen.queryByText(/₹0\.00/)).toBeNull();
});

it.each([
  [{ back: 131_924, cancelled: 0 }, "Leaving now refunds ₹1,319.24."],
  [{ back: 0, cancelled: 131_924 }, "You no longer have to pay ₹1,319.24"],
])(
  "a seat names the learner's money (%o), and the leave confirms it",
  (member, text) => {
    const preview = SeatLeavePreviewSchema.parse({
      seated: true,
      refused: false,
      message: null,
      estimatedRefundPaise: 0,
      paidByMember: true,
      memberRefundPaise: member.back,
      memberCancelledPaise: member.cancelled,
      remainingSessions: null,
      currency: "INR",
      freeBooking: false,
      paid: true,
      creditRestoresInFull: false,
      supportDecides: false,
      leaveRule: null,
    });
    if (!preview.seated) throw new Error("not seated");
    const { container } = render(<SeatRefundLine preview={preview} />);
    expect(container.textContent).toContain(text);
    const { body } = seatLeaveRequest({
      kind: "webinar",
      eventId: "w-1",
      userId: "u-1",
      quote: shownSeatQuote(preview),
    });
    expect(SeatLeaveBodySchema.parse(body)).toMatchObject({
      expectedRefundPaise: 0,
      expectedMemberRefundPaise: member.back,
      expectedMemberCancelledPaise: member.cancelled,
    });
  },
);
