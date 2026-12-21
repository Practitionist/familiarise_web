/**
 * The schedule entries on an expert's booking, as the appointments list and the
 * booking page both get them from the consultant adapter: which entry a kind
 * and state is offered, and where it leads.
 */
import * as React from "react";
import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: jest.fn() }),
  useParams: () => ({}),
}));
jest.mock("../../lib/auth-client", () => ({
  useSession: () => ({
    data: {
      user: { id: "u-expert", role: "USER", expertProfileId: "ca-expert" },
    },
  }),
}));
jest.mock("../../hooks/scheduling/useLazyJoinMeeting", () => ({
  useLazyJoinMeeting: () => jest.fn(),
}));
jest.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("../../components/appointments/consultee/useEventActions", () => ({
  useEventActions: () => ({ handleCancelConfirm: jest.fn(), isLoading: false }),
}));
jest.mock(
  "../../app/dashboard/consultant/[consultantId]/(features)/appointments/components/useConsultantEventActions",
  () => ({
    useConsultantEventActions: () => ({
      handleCancelConfirm: jest.fn(),
      handleRetime: jest.fn(),
      isLoading: false,
    }),
  }),
);
jest.mock(
  "../../components/appointments/consultee/CancelConfirmationDialog",
  () => ({ CancelConfirmationDialog: () => null }),
);
jest.mock("../../components/appointments/RetimeDialog", () => ({
  RetimeDialog: () => null,
}));

import type {
  AppointmentVM,
  OccurrenceLike,
} from "../../lib/appointments/view-model";
import type { TAppointment } from "../../types/appointment";
import { useConsultantAppointmentsAdapter } from "../../app/dashboard/consultant/[consultantId]/(features)/appointments/ConsultantAppointmentsAdapter";

const APPT = "8b2f6c1e-1d2a-4f3b-9c4d-5e6f7a8b9c0d";
const HOUR = 3_600_000;

function row(
  hoursOut: number,
  completionStatus: string,
  isTentative = false,
): OccurrenceLike {
  const startsAt = new Date(Date.now() + hoursOut * HOUR);
  return {
    id: `occ-${hoursOut}-${completionStatus}`,
    appointmentId: APPT,
    startsAt,
    endsAt: new Date(startsAt.getTime() + HOUR),
    isTentative,
    completionStatus,
  };
}

/** A booking row as either mapper hands it over; `rows` are its upcoming sessions. */
function vm(
  kind: AppointmentVM["kind"],
  rows: OccurrenceLike[],
  overrides: Partial<AppointmentVM> = {},
  appointment: Record<string, unknown> = {},
): AppointmentVM {
  return {
    id: `appointment-${APPT}`,
    appointmentId: APPT,
    kind,
    title: "Career chat",
    counterpart: { name: "Priya", image: null },
    expertProfileId: "ca-expert",
    status: "APPROVED",
    bucket: "upcoming",
    needsActionReason: null,
    nextAt: null,
    occurrences: [],
    group: null,
    meta: null,
    organizationId: null,
    pendingPaymentUrl: null,
    collaborators: [],
    collaboratorRole: null,
    raw: {
      appointment: {
        id: APPT,
        occurrences: rows,
        ...appointment,
      } as unknown as TAppointment,
      rawOccurrences: rows,
    },
    ...overrides,
  };
}

function wrapper({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      {children}
    </QueryClientProvider>
  );
}

const overflow = (row: AppointmentVM) =>
  renderHook(() => useConsultantAppointmentsAdapter("ca-expert"), {
    wrapper,
  }).result.current.overflowItems(row);
const keys = (items: { key: string }[]) => items.map((item) => item.key);

beforeEach(() => {
  jest.clearAllMocks();
});

describe("Timings on a trial", () => {
  it("is not offered while a paid trial's time is held awaiting payment", () => {
    const items = overflow(
      vm("TRIAL", [row(72, "SCHEDULED", true)], {
        status: "AWAITING_PAYMENT",
        bucket: "inRequests",
        needsActionReason: "PAY_NOW",
        trialId: "trial-1",
      }),
    );
    expect(keys(items)).not.toContain("timings");
  });
});
