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
import type { TAppointmentDetail } from "../../lib/data/appointment-detail";
import { mapAppointmentDetail } from "../../lib/appointments/map-detail";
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

/** A published class as the booking page's read returns it to its host. */
function classDetail(seats: Array<{ role: string }>): TAppointmentDetail {
  return {
    rosterVisible: true,
    appointment: {
      id: APPT,
      appointmentType: "CLASS",
      classId: "class-1",
      payments: [],
      participants: seats.map((seat, i) => ({
        userId: `u-${i}`,
        role: seat.role,
        status: "CONFIRMED",
        user: { id: `u-${i}`, name: `Person ${i}`, image: null },
      })),
      occurrences: [row(72, "SCHEDULED"), row(240, "SCHEDULED")],
      class: {
        id: "class-1",
        status: "SCHEDULED",
        classPlan: {
          id: "plan-1",
          title: "System design cohort",
          expertProfileId: "ca-expert",
          expertProfile: {
            id: "ca-expert",
            user: { name: "Aarav", image: null },
          },
        },
      },
    },
  } as unknown as TAppointmentDetail;
}

describe("Timings on a class, from the booking page's own row", () => {
  const detailRow = (seats: Array<{ role: string }>) =>
    mapAppointmentDetail(
      classDetail(seats),
      "consultant",
      new Date(),
      "ca-expert",
    ).vm;

  it("carries the live buyer seats, never the host's own row", () => {
    expect(
      detailRow([{ role: "EXPERT" }, { role: "LEARNER" }, { role: "LEARNER" }])
        .raw.liveSeats,
    ).toBe(2);
    expect(detailRow([{ role: "EXPERT" }]).raw.liveSeats).toBe(0);
  });

  it("is not offered once a seat is sold", () => {
    expect(
      keys(overflow(detailRow([{ role: "EXPERT" }, { role: "LEARNER" }]))),
    ).not.toContain("timings");
  });

  it("is offered while nobody has bought", () => {
    expect(keys(overflow(detailRow([{ role: "EXPERT" }])))).toContain(
      "timings",
    );
  });
});

describe("where Timings leads", () => {
  const REQUEST = "3c9d1f2a-5b6c-4d7e-8f90-a1b2c3d4e5f6";
  const timings = (target: AppointmentVM) => {
    const item = overflow(target).find((i) => i.key === "timings");
    item?.onClick();
    return { href: item?.href, pushed: mockPush.mock.calls[0]?.[0] };
  };

  it("a requested consultation goes to the allocate page", () => {
    const href = `/dashboard/consultant/ca-expert/requests/${REQUEST}/allocate?type=consultation`;
    expect(
      timings(
        vm(
          "CONSULTATION",
          [row(72, "SCHEDULED", true)],
          { status: "PENDING", bucket: "inRequests" },
          { consultationId: REQUEST },
        ),
      ),
    ).toEqual({ href, pushed: href });
  });

  it("a paid mentorship with nothing placed goes to the allocate page", () => {
    const href = `/dashboard/consultant/ca-expert/requests/${REQUEST}/allocate?type=subscription`;
    expect(
      timings(
        vm(
          "MENTORSHIP",
          [],
          { bucket: "needsAction", needsActionReason: "AWAITING_SCHEDULING" },
          { mentorshipId: REQUEST },
        ),
      ),
    ).toEqual({ href, pushed: href });
  });

  it("an unsold class keeps the timings page", () => {
    const href = `/dashboard/consultant/ca-expert/appointments/${APPT}/timings`;
    expect(
      timings(vm("CLASS", [row(72, "SCHEDULED")], { status: "SCHEDULED" })),
    ).toEqual({ href, pushed: href });
  });

  it("is not offered on a consultation whose request id the row does not carry", () => {
    expect(
      keys(
        overflow(
          vm("CONSULTATION", [row(72, "SCHEDULED", true)], {
            status: "PENDING",
            bucket: "inRequests",
          }),
        ),
      ),
    ).not.toContain("timings");
  });
});
