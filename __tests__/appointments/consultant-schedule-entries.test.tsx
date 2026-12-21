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
const EXPERT = { id: "u-expert", role: "USER", expertProfileId: "ca-expert" };
let mockSession: Record<string, unknown> = EXPERT;
jest.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: { user: mockSession } }),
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
  mockSession = EXPERT;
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

describe("Schedule remaining sessions on a mentorship", () => {
  const PLAN = "3c9d1f2a-5b6c-4d7e-8f90-a1b2c3d4e5f6";
  const allocatePage = `/dashboard/consultant/ca-expert/requests/${PLAN}/allocate?type=subscription`;
  /** An approved plan with one confirmed session ahead and room in its open plan week. */
  const plan = (
    overrides: Partial<AppointmentVM> = {},
    rows: OccurrenceLike[] = [row(72, "SCHEDULED")],
  ) =>
    vm(
      "MENTORSHIP",
      rows,
      { sessionsToPlace: 2, ...overrides },
      {
        mentorshipId: PLAN,
      },
    );
  const entry = (target: AppointmentVM) =>
    overflow(target).find((i) => i.key === "place-remaining");

  it("leads to the plan's allocate page while a session is still upcoming", () => {
    const item = entry(plan());
    expect(item).toMatchObject({
      label: "Schedule remaining sessions",
      href: allocatePage,
    });
    item?.onClick();
    expect(mockPush).toHaveBeenCalledWith(allocatePage);
  });

  it("sits beside Reschedule, which still moves the session that has a time", () => {
    expect(keys(overflow(plan()))).toEqual(
      expect.arrayContaining(["reschedule", "place-remaining"]),
    );
    expect(keys(overflow(plan()))).not.toContain("timings");
  });

  it("is offered on a row filed under Past", () => {
    expect(entry(plan({ bucket: "past" }, []))).toBeDefined();
  });

  it.each([
    ["the open plan week has no room", { sessionsToPlace: 0 }],
    ["the row carries no count", { sessionsToPlace: undefined }],
    ["the request is not approved yet", { status: "PENDING" }],
    ["the plan has ended", { status: "COMPLETED", bucket: "past" as const }],
    ["the row is filed under Cancelled", { bucket: "cancelled" as const }],
    ["another expert owns the plan", { expertProfileId: "ca-other" }],
  ])("is not offered when %s", (_, overrides) => {
    expect(entry(plan(overrides))).toBeUndefined();
  });

  it("is not offered beside Timings, which already leads to the allocate page", () => {
    const items = overflow(
      plan({ bucket: "needsAction", needsActionReason: "TENTATIVE" }, [
        row(72, "SCHEDULED", true),
      ]),
    );
    expect(keys(items)).toContain("timings");
    expect(keys(items)).not.toContain("place-remaining");
  });

  it("is not offered beside Place a new time", () => {
    const items = overflow(
      plan(
        { bucket: "needsAction", needsActionReason: "NEEDS_RESCHEDULING" },
        [],
      ),
    );
    expect(keys(items)).toContain("new-time");
    expect(keys(items)).not.toContain("place-remaining");
  });

  it("is not offered to staff looking at the expert's dashboard", () => {
    mockSession = { id: "u-staff", role: "STAFF" };
    expect(entry(plan())).toBeUndefined();
  });

  it("is not offered on a consultation", () => {
    expect(
      overflow(
        vm(
          "CONSULTATION",
          [row(72, "SCHEDULED")],
          { sessionsToPlace: 2 },
          { consultationId: PLAN },
        ),
      ).find((i) => i.key === "place-remaining"),
    ).toBeUndefined();
  });
});
