/**
 * The learner's class exit as the detail page renders it: the callout's exit
 * confirm on class `c-1` (appointment `appt-c`), sending through the real
 * `sendSeatLeave` with the given toast.
 */
import { expect, type Mock } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { NeedsYouCallout } from "@/components/appointments/detail/NeedsYouCallout";
import { sendSeatLeave } from "@/lib/appointments/seat-leave-requote";
import type { BookingPresentation } from "@/lib/dashboard/money-state";

const EXIT_PRESENTATION = {
  nextAction: {
    kind: "EXIT_SERIES",
    label: "Leave the series with a full refund",
  },
  bookingState: { state: "CONFIRMED" },
} as unknown as BookingPresentation;

/** Renders the callout with its exit confirm and opens the confirm. */
export function openClassExit(toast: Mock): void {
  const queryClient = new QueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <NeedsYouCallout
        presentation={EXIT_PRESENTATION}
        names={{ payer: "Learner", consultant: "Expert" }}
        heldCount={0}
        pending={null}
        onHelp={() => undefined}
        exitSeries={{
          appointmentId: "appt-c",
          exit: (quote) =>
            sendSeatLeave({
              kind: "class",
              eventId: "c-1",
              userId: "u-l",
              appointmentId: "appt-c",
              exit: true,
              quote,
              queryClient,
              toast,
              leftTitle: "You left the series",
            }),
        }}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Leave with a full refund" }),
  );
}

/** Clicks the exit confirm once its quote has loaded. */
export async function confirmClassExit(): Promise<void> {
  const confirm = await screen.findByRole("button", {
    name: "Leave and refund",
  });
  await waitFor(() => expect(confirm).toBeEnabled());
  fireEvent.click(confirm);
}
