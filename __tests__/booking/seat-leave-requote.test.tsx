/**
 * A learner's seat leave sends the seat quote its dialog showed, in the body
 * the participant DELETE parses; the door's re-quote keeps the dialog open on
 * the new amount and a second click confirms it. The webinar seat goes through
 * the real list reader, mapper, adapter and dialog; the class exit through the
 * callout's own confirm.
 */

import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { projectRow } from "../fixtures/prisma-projection";
import { NOW, storedSeat } from "../fixtures/stored-bookings";

const mockToast = jest.fn();
jest.mock("next/navigation", () =>
  jest
    .requireActual("../fixtures/learner-adapter-mocks")
    .learnerNavigationModule(),
);
jest.mock("@/lib/auth-client", () =>
  jest
    .requireActual("../fixtures/learner-adapter-mocks")
    .learnerSessionModule(),
);
jest.mock("@/hooks/scheduling/useLazyJoinMeeting", () =>
  jest.requireActual("../fixtures/learner-adapter-mocks").lazyJoinModule(),
);
jest.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/components/appointments/consultee/useEventActions", () => ({
  useEventActions: () => ({ handleCancelConfirm: jest.fn(), isLoading: false }),
}));

type Row = Record<string, unknown>;
const mockRows: Record<string, Row[]> = {};
const mockFind = (model: string) => (args: Row) =>
  Promise.resolve((mockRows[model] ?? []).map((r) => projectRow(r, args)));
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findMany: () => Promise.resolve([]) },
    consulteeProfile: { findUnique: () => Promise.resolve({ userId: "u-l" }) },
    consultation: { findMany: () => Promise.resolve([]) },
    subscription: { findMany: () => Promise.resolve([]) },
    webinar: { findMany: (a: Row) => mockFind("webinar")(a) },
    class: { findMany: () => Promise.resolve([]) },
    trial: { findMany: () => Promise.resolve([]) },
  },
}));
jest.mock("@/lib/appointments/report-anomalies", () => ({
  bookingAnomalies: () => [],
  scheduleAnomalyReport: () => undefined,
}));

import { readConsulteeEvents } from "@/lib/data/consultee-events-read";
import { mapConsulteeEvents } from "@/lib/appointments/map-consultee";
import type { AppointmentVM } from "@/lib/appointments/view-model";
import { useConsulteeAppointmentsAdapter } from "@/components/appointments/consultee/ConsulteeAppointmentsAdapter";
import { NeedsYouCallout } from "@/components/appointments/detail/NeedsYouCallout";
import { sendSeatLeave } from "@/lib/appointments/seat-leave-requote";
import type { BookingPresentation } from "@/lib/dashboard/money-state";
import { SeatLeaveBodySchema } from "@/schemas/seat-leave";

const seatQuote = (estimatedRefundPaise: number) => ({
  seated: true,
  refused: false,
  message: null,
  estimatedRefundPaise,
  remainingSessions: null,
  currency: "INR",
  freeBooking: false,
  paid: true,
  creditRestoresInFull: false,
  supportDecides: false,
});

/** The participant DELETE's 409 when the commit would refund another amount. */
const requoted = (refundPaise: number) => ({
  ok: false,
  status: 409,
  json: async () => ({
    error: "The refund for leaving this seat has changed since you saw it.",
    code: "REFUND_QUOTE_CHANGED",
    refundPaise,
    refundPct: 50,
    creditRestoresInFull: false,
    paid: true,
    supportDecides: false,
  }),
});
const left = { ok: true, status: 200, json: async () => ({ removed: true }) };

/** GETs answer the preview; DELETEs answer in turn. */
function serve(preview: unknown, deletes: unknown[]) {
  const fetchMock = jest.fn((_url: string, init?: RequestInit) =>
    Promise.resolve(
      init?.method === "DELETE"
        ? deletes.shift()
        : { ok: true, status: 200, json: async () => preview },
    ),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return () =>
    fetchMock.mock.calls
      .filter(([, init]) => init?.method === "DELETE")
      .map(([url, init]) => ({
        url,
        body: SeatLeaveBodySchema.parse(JSON.parse(String(init?.body))),
      }));
}

function Harness({ vm }: { vm: AppointmentVM }) {
  const adapter = useConsulteeAppointmentsAdapter();
  const leave = adapter.overflowItems(vm).find((i) => i.key === "leave");
  return (
    <>
      <button type="button" onClick={leave?.onClick}>
        open leave
      </button>
      {adapter.renderDialogs()}
    </>
  );
}

beforeEach(() => mockToast.mockReset());

it("a re-quoted leave stays open on the new amount and the second click commits it", async () => {
  mockRows.webinar = [storedSeat("paid")];
  const [vm] = mapConsulteeEvents(
    await readConsulteeEvents("cee-1", { kind: "personal" }),
    NOW,
  );
  const sent = serve(seatQuote(50_000), [requoted(25_000), left]);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness vm={vm} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "open leave" }));
  await screen.findByText("₹500.00");
  fireEvent.click(screen.getByRole("button", { name: "Yes, Leave" }));

  await screen.findByText("₹250.00");
  expect(
    screen.getByText(/The refund changed while this was open/),
  ).toBeInTheDocument();
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "The refund has changed" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Yes, Leave" }));
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Left event" }),
    ),
  );

  const shown = {
    expectedCreditRestoresInFull: false,
    expectedPaid: true,
    expectedSupportDecides: false,
  };
  expect(sent()).toEqual([
    {
      url: "/api/participants/webinar/w-1?userId=u-l",
      body: { expectedRefundPaise: 50_000, ...shown },
    },
    {
      url: "/api/participants/webinar/w-1?userId=u-l",
      body: { expectedRefundPaise: 25_000, ...shown },
    },
  ]);
});

it("the class exit shows its refund and sends it on the exit door", async () => {
  const sent = serve({ ...seatQuote(70_000), remainingSessions: 7 }, [left]);
  const queryClient = new QueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <NeedsYouCallout
        presentation={
          {
            nextAction: {
              kind: "EXIT_SERIES",
              label: "Leave the series with a full refund",
            },
            bookingState: { state: "CONFIRMED" },
          } as unknown as BookingPresentation
        }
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
              toast: mockToast,
            }),
        }}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Leave with a full refund" }),
  );
  await screen.findByText("₹700.00");
  fireEvent.click(screen.getByRole("button", { name: "Leave and refund" }));
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()).toEqual([
    {
      url: "/api/participants/class/c-1?userId=u-l&mode=exit",
      body: {
        expectedRefundPaise: 70_000,
        expectedCreditRestoresInFull: false,
        expectedPaid: true,
        expectedSupportDecides: false,
      },
    },
  ]);
  const previewUrls = (globalThis.fetch as unknown as jest.Mock).mock.calls.map(
    ([url]) => url,
  );
  expect(previewUrls).toContain(
    "/api/appointments/appt-c/cancel/preview?scope=seat&mode=exit",
  );
});
