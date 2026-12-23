/**
 * A learner's seat leave sends the seat quote its dialog showed, in the body
 * the participant DELETE parses; the door's re-quote keeps the dialog open on
 * the new amount and a second click confirms it. The webinar seat goes through
 * the real list reader, mapper, adapter and dialog; the class exit through the
 * callout's own confirm.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NOW, storedSeat } from "../fixtures/stored-bookings";
import {
  learnerRows,
  learnerToast,
} from "../fixtures/learner-adapter-mocks.vt";

vi.mock("@/hooks/use-toast", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/learner-adapter-mocks.vt")
    >("../fixtures/learner-adapter-mocks.vt")
  ).learnerToastModule(),
);
vi.mock("next/navigation", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/learner-adapter-mocks.vt")
    >("../fixtures/learner-adapter-mocks.vt")
  ).learnerNavigationModule(),
);
vi.mock("@/components/appointments/consultee/useEventActions", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/learner-adapter-mocks.vt")
    >("../fixtures/learner-adapter-mocks.vt")
  ).noEventActionsModule(),
);
vi.mock("@/lib/auth-client", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/learner-adapter-mocks.vt")
    >("../fixtures/learner-adapter-mocks.vt")
  ).learnerSessionModule(),
);
vi.mock("@/lib/prisma", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/learner-adapter-mocks.vt")
    >("../fixtures/learner-adapter-mocks.vt")
  ).learnerListPrismaModule(),
);
vi.mock("@/hooks/scheduling/useLazyJoinMeeting", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/learner-adapter-mocks.vt")
    >("../fixtures/learner-adapter-mocks.vt")
  ).lazyJoinModule(),
);
vi.mock("@/lib/appointments/report-anomalies", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/learner-adapter-mocks.vt")
    >("../fixtures/learner-adapter-mocks.vt")
  ).noAnomaliesModule(),
);

import { readConsulteeEvents } from "@/lib/data/consultee-events-read";
import { mapConsulteeEvents } from "@/lib/appointments/map-consultee";
import type { AppointmentVM } from "@/lib/appointments/view-model";
import { useConsulteeAppointmentsAdapter } from "@/components/appointments/consultee/ConsulteeAppointmentsAdapter";
import {
  confirmClassExit,
  openClassExit,
} from "../fixtures/class-exit-callout.vt";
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
  const fetchMock = vi.fn((_url: string, init?: RequestInit) =>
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

beforeEach(() => learnerToast.mockReset());

it("a re-quoted leave stays open on the new amount and the second click commits it", async () => {
  learnerRows.webinar = [storedSeat("paid")];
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
  expect(learnerToast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "The refund has changed" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Yes, Leave" }));
  await waitFor(() =>
    expect(learnerToast).toHaveBeenCalledWith(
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
  openClassExit(learnerToast);
  await screen.findByText("₹700.00");
  await confirmClassExit();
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
  const previewUrls = (globalThis.fetch as unknown as Mock).mock.calls.map(
    ([url]) => url,
  );
  expect(previewUrls).toContain(
    "/api/appointments/appt-c/cancel/preview?scope=seat&mode=exit",
  );
});
