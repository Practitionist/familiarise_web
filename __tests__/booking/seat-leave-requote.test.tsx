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
  learnerRouter,
  learnerRows,
  learnerToast,
} from "../fixtures/learner-adapter-mocks";
import { NoLongerRegistered } from "@/app/dashboard/learner/[learnerId]/(features)/appointments/[appointmentId]/NoLongerRegistered";

vi.mock("@/hooks/use-toast", async () =>
  (
    await vi.importActual<typeof import("../fixtures/learner-adapter-mocks")>(
      "../fixtures/learner-adapter-mocks",
    )
  ).learnerToastModule(),
);
vi.mock("next/navigation", async () =>
  (
    await vi.importActual<typeof import("../fixtures/learner-adapter-mocks")>(
      "../fixtures/learner-adapter-mocks",
    )
  ).learnerNavigationModule(),
);
vi.mock("@/components/appointments/learner/useEventActions", async () =>
  (
    await vi.importActual<typeof import("../fixtures/learner-adapter-mocks")>(
      "../fixtures/learner-adapter-mocks",
    )
  ).noEventActionsModule(),
);
vi.mock("@/lib/auth-client", async () =>
  (
    await vi.importActual<typeof import("../fixtures/learner-adapter-mocks")>(
      "../fixtures/learner-adapter-mocks",
    )
  ).learnerSessionModule(),
);
vi.mock("@/lib/prisma", async () =>
  (
    await vi.importActual<typeof import("../fixtures/learner-adapter-mocks")>(
      "../fixtures/learner-adapter-mocks",
    )
  ).learnerListPrismaModule(),
);
vi.mock("@/hooks/scheduling/useLazyJoinMeeting", async () =>
  (
    await vi.importActual<typeof import("../fixtures/learner-adapter-mocks")>(
      "../fixtures/learner-adapter-mocks",
    )
  ).lazyJoinModule(),
);
vi.mock("@/lib/appointments/report-anomalies", async () =>
  (
    await vi.importActual<typeof import("../fixtures/learner-adapter-mocks")>(
      "../fixtures/learner-adapter-mocks",
    )
  ).noAnomaliesModule(),
);

import { readLearnerEvents } from "@/lib/data/learner-events-read";
import { mapLearnerEvents } from "@/lib/appointments/map-learner";
import type { AppointmentVM } from "@/lib/appointments/view-model";
import { useLearnerAppointmentsAdapter } from "@/components/appointments/learner/LearnerAppointmentsAdapter";
import { useAppointmentDetailQuery } from "@/components/appointments/detail/use-appointment-detail-query";
import {
  confirmClassExit,
  openClassExit,
} from "../fixtures/class-exit-callout";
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
  leaveRule: null,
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
  const fetchMock = vi.fn((url: string, init?: RequestInit) =>
    Promise.resolve(
      init?.method === "DELETE"
        ? deletes.shift()
        : {
            ok: true,
            status: 200,
            json: async () =>
              url.includes("/cancel/preview") ? preview : { data: null },
          },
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

function Harness({
  vm,
  useRead = () => undefined,
}: {
  vm: AppointmentVM;
  /** A read the screen makes beside the adapter. */
  useRead?: () => unknown;
}) {
  useRead();
  const adapter = useLearnerAppointmentsAdapter();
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

beforeEach(() => {
  learnerToast.mockReset();
  learnerRouter.push.mockReset();
  learnerRouter.refresh.mockReset();
});

it("a re-quoted leave stays open on the new amount and the second click commits it", async () => {
  learnerRows.webinar = [storedSeat("paid")];
  const [vm] = mapLearnerEvents(
    await readLearnerEvents("cee-1", { kind: "personal" }),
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

it("leaving from the booking page never reads that booking again, and Back shows the seat given back", async () => {
  learnerRows.webinar = [storedSeat("paid")];
  const [vm] = mapLearnerEvents(
    await readLearnerEvents("cee-1", { kind: "personal" }),
    NOW,
  );
  const appointmentId = vm.appointmentId;
  if (!appointmentId) throw new Error("the seat has no booking");
  serve(seatQuote(50_000), [left]);
  const queryClient = new QueryClient();
  // The page stays mounted, and keeps its read, until the list it goes to has loaded.
  const useRead = () =>
    useAppointmentDetailQuery(appointmentId, "learner", "u-l");
  // The router keeps the page it rendered for Back, until a refresh empties what it keeps.
  let kept: React.ReactNode = <Harness vm={vm} useRead={useRead} />;
  const order: string[] = [];
  learnerRouter.push.mockImplementation((href: string) => order.push(href));
  learnerRouter.refresh.mockImplementation(() => {
    order.push("refresh");
    kept = null;
  });
  const shown = (page: React.ReactNode) => (
    <QueryClientProvider client={queryClient}>{page}</QueryClientProvider>
  );
  const screenNow = render(shown(kept));
  const reads = () =>
    vi
      .mocked(globalThis.fetch)
      .mock.calls.filter(
        ([url]) => url === `/api/appointments/${appointmentId}`,
      ).length;
  await waitFor(() => expect(reads()).toBe(1));
  fireEvent.click(screen.getByRole("button", { name: "open leave" }));
  await screen.findByText("₹500.00");
  fireEvent.click(screen.getByRole("button", { name: "Yes, Leave" }));
  await waitFor(() =>
    expect(learnerToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Left event" }),
    ),
  );
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "Yes, Leave" }),
    ).not.toBeInTheDocument(),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(reads()).toBe(1);
  // The list is opened first, so the refresh is the list's own.
  expect(order).toEqual([
    "/dashboard/learner/cee-1/appointments?tab=cancelled",
    "refresh",
  ]);

  screenNow.rerender(shown(null));
  // Back: the page still kept, else the server's, which knows the seat is released.
  screenNow.rerender(
    shown(kept ?? <NoLongerRegistered learnerId="cee-1" canRegisterAgain />),
  );
  expect(
    screen.getByText("You are no longer registered for this event"),
  ).toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(reads()).toBe(1);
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
