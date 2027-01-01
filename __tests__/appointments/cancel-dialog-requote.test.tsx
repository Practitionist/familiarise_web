import { describe, expect, it, vi, type Mock } from "vitest";
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { CancelConfirmationDialog } from "../../components/appointments/learner/CancelConfirmationDialog";
import {
  applyRefundRequote,
  cancelPreviewQueryKey,
  cancelPreviewUrl,
  readRefundQuoteChanged,
  refundChangedToast,
  shownQuoteBody,
} from "../../lib/appointments/cancel-requote";
import { awaitingResultLine } from "../../lib/appointments/payment-display";
import {
  CancelAppointmentSchema,
  type CancelRefundPreview,
} from "../../schemas/appointments";
import {
  SeatLeaveBodySchema,
  seatLeaveRequest,
} from "../../schemas/seat-leave";

const QUOTE = {
  refundPct: 100,
  estimatedRefundPaise: 150_000,
  currency: "INR",
  hoursUntilNextSession: 48,
  prorated: false,
  fundingRail: "GATEWAY",
  creditRestoresInFull: false,
  expectedPaid: true,
};

function renderDialog(queryClient: QueryClient, onConfirm: Mock) {
  const onCancel = vi.fn();
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => QUOTE,
  }) as unknown as typeof fetch;
  render(
    <QueryClientProvider client={queryClient}>
      <CancelConfirmationDialog
        isOpen
        onConfirm={onConfirm}
        onCancel={onCancel}
        title="Intro call"
        expert="Priya"
        appointmentType="Consultation"
        appointmentId="apt-1"
      />
    </QueryClientProvider>,
  );
  return { onCancel };
}

describe("a re-quoted cancel keeps the dialog open on the new amount", () => {
  it("confirming does not close the dialog before the answer returns", async () => {
    const onConfirm = vi.fn();
    const { onCancel } = renderDialog(new QueryClient(), onConfirm);
    const confirm = await screen.findByRole("button", {
      name: "Cancel booking",
    });
    await screen.findByText(/₹1,500/);
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ estimatedRefundPaise: 150_000 }),
    );
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("names the new refund once the server re-quotes it", async () => {
    const queryClient = new QueryClient();
    renderDialog(queryClient, vi.fn());
    await screen.findByText(/₹1,500/);
    act(() => {
      applyRefundRequote(queryClient, cancelPreviewUrl("apt-1"), {
        code: "REFUND_QUOTE_CHANGED",
        refundPaise: 75_000,
        refundPct: 50,
        creditRestoresInFull: false,
      });
    });
    expect(
      await screen.findByText(
        /The refund changed while this was open\. It is now ₹750\.00\./,
      ),
    ).toBeInTheDocument();
  });

  it("counts the sessions that wait for their result as the server does now", async () => {
    const queryClient = new QueryClient();
    renderDialog(queryClient, vi.fn());
    await screen.findByText(/₹1,500/);
    act(() => {
      applyRefundRequote(queryClient, cancelPreviewUrl("apt-1"), {
        code: "REFUND_QUOTE_CHANGED",
        refundPaise: 75_000,
        refundPct: 100,
        creditRestoresInFull: false,
        sessionsAwaitingResult: 1,
      });
    });
    expect(
      await screen.findByText(/1 session has ended and waits for its result/),
    ).toBeInTheDocument();
  });

  it("names the part of the new figure that a problem on our side is owed", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(cancelPreviewQueryKey(cancelPreviewUrl("apt-1")), {
      ...QUOTE,
      outageSessions: 1,
      outageRefundPaise: 150_000,
    });
    applyRefundRequote(queryClient, cancelPreviewUrl("apt-1"), {
      code: "REFUND_QUOTE_CHANGED",
      refundPaise: 300_000,
      refundPct: 100,
      creditRestoresInFull: false,
      outageSessions: 2,
      outageRefundPaise: 300_000,
    });
    expect(
      queryClient.getQueryData(
        cancelPreviewQueryKey(cancelPreviewUrl("apt-1")),
      ),
    ).toMatchObject({ outageSessions: 2, outageRefundPaise: 300_000 });
  });

  it.each([
    ["GATEWAY", /it is refunded then/],
    ["CREDITS", /our team reviews the credit return for it/],
  ])(
    "promises a refund of a waiting session only for money: %s",
    (fundingRail, says) => {
      const line = awaitingResultLine({
        sessionsAwaitingResult: 1,
        fundingRail,
      });
      expect(line).toMatch(says);
      expect(line.includes("it is refunded then")).toBe(
        fundingRail !== "CREDITS",
      );
    },
  );

  it("says earlier refunds were taken off, with no percentage, once the server re-quotes it so", async () => {
    const queryClient = new QueryClient();
    renderDialog(queryClient, vi.fn());
    await screen.findByText(/₹1,500/);
    // A trial's preview names what was paid, too.
    queryClient.setQueryData<CancelRefundPreview>(
      cancelPreviewQueryKey(cancelPreviewUrl("apt-1")),
      (prior) =>
        prior && prior.paid !== false
          ? { ...prior, grossPaise: 150_000 }
          : prior,
    );
    expect(await screen.findByText(/policy returns 100% of it/)).toBeVisible();
    act(() => {
      applyRefundRequote(queryClient, cancelPreviewUrl("apt-1"), {
        code: "REFUND_QUOTE_CHANGED",
        refundPaise: 75_000,
        refundPct: 100,
        lessEarlierRefunds: true,
        creditRestoresInFull: false,
      });
    });
    const line = await screen.findByText(
      /~₹750\.00 after taking off earlier refunds and disputes on this payment\./,
    );
    expect(line.textContent).not.toContain("%");
    expect(screen.getByText(/^You paid/).textContent).toBe(
      "You paid ₹1,500.00.",
    );
  });
});

describe("the re-quote reader and toast", () => {
  it("reads the trial door's body, which nests the quote", () => {
    expect(
      readRefundQuoteChanged({
        code: "REFUND_QUOTE_CHANGED",
        error: "The refund for this trial has changed.",
        quote: {
          estimatedRefundPaise: 40_000,
          refundPct: 50,
          creditRestoresInFull: false,
          currency: "INR",
        },
      }),
    ).toEqual({
      code: "REFUND_QUOTE_CHANGED",
      refundPaise: 40_000,
      refundPct: 50,
      creditRestoresInFull: false,
    });
  });

  it("puts the new amount in the toast", () => {
    expect(
      refundChangedToast(
        {
          code: "REFUND_QUOTE_CHANGED",
          refundPaise: 75_000,
          refundPct: 50,
          creditRestoresInFull: false,
        },
        "INR",
      ),
    ).toEqual({
      title: "The refund has changed",
      description:
        "It is now ₹750.00. Check it in the dialog and confirm again.",
    });
  });
});

it("a cancel click carries what goes back to the member, in every body the server reads", () => {
  const sent = shownQuoteBody({
    estimatedRefundPaise: 0,
    memberRefundPaise: 167_700,
    memberCancelledPaise: 0,
  });
  expect(CancelAppointmentSchema.parse(sent)).toMatchObject({
    expectedRefundPaise: 0,
    expectedMemberRefundPaise: 167_700,
    expectedMemberCancelledPaise: 0,
  });
  // A quote that named no member's part confirms none.
  expect(shownQuoteBody({ estimatedRefundPaise: 0 })).toEqual({
    expectedRefundPaise: 0,
  });
});

describe("leaving a seat binds the click to the seat quote", () => {
  const SEAT_QUOTE = {
    seated: true,
    refused: false,
    message: null,
    estimatedRefundPaise: 750_000,
    memberRefundPaise: 335_400,
    memberCancelledPaise: 0,
    remainingSessions: 7,
    currency: "INR",
    freeBooking: false,
    paid: true,
    creditRestoresInFull: false,
    supportDecides: false,
    leaveRule: null,
  };

  it("confirms with the amount, credit answer and paid state it showed", async () => {
    const onConfirm = vi.fn();
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => SEAT_QUOTE,
    }) as unknown as typeof fetch;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CancelConfirmationDialog
          isOpen
          onConfirm={onConfirm}
          onCancel={vi.fn()}
          title="Spanish B1"
          expert="Priya"
          appointmentType="Class"
          appointmentId="apt-1"
          mode="leave"
        />
      </QueryClientProvider>,
    );
    // The sponsor's part, and what the learner paid themselves past their limit.
    await screen.findByText(/₹7,500/);
    screen.getByText(/₹3,354\.00 you paid .* goes back to your card/);
    fireEvent.click(screen.getByRole("button", { name: "Yes, Leave" }));
    expect(onConfirm).toHaveBeenCalledWith({
      estimatedRefundPaise: 750_000,
      memberRefundPaise: 335_400,
      memberCancelledPaise: 0,
      creditRestoresInFull: false,
      expectedPaid: true,
      freeBooking: false,
      supportDecides: false,
    });
    const { body } = seatLeaveRequest({
      kind: "class",
      eventId: "class-1",
      userId: "learner-1",
      quote: onConfirm.mock.lastCall?.[0],
    });
    expect(SeatLeaveBodySchema.parse(body)).toMatchObject({
      expectedRefundPaise: 750_000,
      expectedMemberRefundPaise: 335_400,
      expectedMemberCancelledPaise: 0,
    });
  });
});

describe("a leave with no quote loaded confirms nothing", () => {
  it("keeps the confirm disabled and offers to load the quote again", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({}),
    }) as unknown as typeof fetch;
    const onConfirm = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CancelConfirmationDialog
          isOpen
          onConfirm={onConfirm}
          onCancel={vi.fn()}
          title="Spanish B1"
          expert="Priya"
          appointmentType="Class"
          appointmentId="apt-1"
          mode="leave"
        />
      </QueryClientProvider>,
    );
    expect(
      await screen.findByRole("button", { name: "Load it again" }),
    ).toBeInTheDocument();
    const confirm = screen.getByRole("button", { name: "Yes, Leave" });
    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

describe("a cancel with no quote loaded", () => {
  const answers = (...bodies: { status: number; body: unknown }[]) => {
    const fetchMock = vi.fn();
    for (const { status, body } of bodies) {
      fetchMock.mockResolvedValueOnce({
        ok: status < 400,
        status,
        json: async () => body,
      });
    }
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  };
  const open = (
    onConfirm: Mock,
    props: Partial<React.ComponentProps<typeof CancelConfirmationDialog>> = {},
  ) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CancelConfirmationDialog
          isOpen
          onConfirm={onConfirm}
          onCancel={vi.fn()}
          title="Intro call"
          expert="Priya"
          appointmentType="Consultation"
          appointmentId="apt-1"
          {...props}
        />
      </QueryClientProvider>,
    );

  it.each([
    ["the learner", "learner"],
    ["the expert", "expert"],
  ] as const)(
    "gives %s nothing to confirm until Try again loads the figure",
    async (_who, viewerRole) => {
      answers({ status: 503, body: {} }, { status: 200, body: QUOTE });
      const onConfirm = vi.fn();
      open(onConfirm, { viewerRole });

      const again = await screen.findByRole("button", { name: "Try again" });
      const blocked = screen.getByRole("button", { name: /^Cancel / });
      expect(blocked).toBeDisabled();
      fireEvent.click(blocked);
      expect(onConfirm).not.toHaveBeenCalled();

      fireEvent.click(again);
      await screen.findByText(/₹1,500/);
      fireEvent.click(screen.getByRole("button", { name: /^Cancel / }));
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ estimatedRefundPaise: 150_000 }),
      );
    },
  );

  it.each(["Webinar", "Class"])(
    "still lets a host cancel a %s, which binds no figure",
    async (appointmentType) => {
      answers({ status: 503, body: {} });
      const onConfirm = vi.fn();
      open(onConfirm, {
        appointmentType,
        expert: null,
        viewerRole: "expert",
      });
      await screen.findByText(/Everyone who paid is refunded/);
      fireEvent.click(screen.getByRole("button", { name: /^Cancel / }));
      expect(onConfirm).toHaveBeenCalledWith(undefined);
    },
  );

  it("reads the server's demand for a figure as a re-quote that asks to check it", () => {
    const requote = readRefundQuoteChanged({
      error: "Check the refund for this booking, then confirm again.",
      code: "REFUND_QUOTE_REQUIRED",
      refundPaise: 75_000,
      refundPct: 50,
      creditRestoresInFull: false,
    });
    expect(requote).toMatchObject({ refundPaise: 75_000 });
    expect(refundChangedToast(requote!, "INR")).toEqual({
      title: "Check the refund first",
      description:
        "It is now ₹750.00. Check it in the dialog and confirm again.",
    });
  });
});
