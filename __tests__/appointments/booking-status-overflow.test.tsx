/**
 * A row that reads Cancelled offers nothing live. Stored lapsed bookings go
 * through the real list readers' query shape and mappers, then through the
 * learner's and the expert's real adapters; their menus and primary actions
 * may hold only neutral items.
 */

import { describe, expect, it, vi } from "vitest";
import * as React from "react";
import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  NOW,
  expert,
  later,
  occurrence,
  storedConsultation,
  storedSeat,
  storedTrial,
} from "../fixtures/stored-bookings";

vi.mock("next/navigation", async () =>
  (
    await vi.importActual<typeof import("../fixtures/learner-adapter-mocks")>(
      "../fixtures/learner-adapter-mocks",
    )
  ).learnerNavigationModule(),
);
vi.mock("@/lib/auth-client", async () =>
  (
    await vi.importActual<typeof import("../fixtures/learner-adapter-mocks")>(
      "../fixtures/learner-adapter-mocks",
    )
  ).learnerSessionModule(),
);
vi.mock("@/hooks/scheduling/useLazyJoinMeeting", async () =>
  (
    await vi.importActual<typeof import("../fixtures/learner-adapter-mocks")>(
      "../fixtures/learner-adapter-mocks",
    )
  ).lazyJoinModule(),
);
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/components/appointments/learner/useEventActions", () => ({
  useEventActions: () => ({ handleCancelConfirm: vi.fn(), isLoading: false }),
}));
vi.mock(
  "@/app/dashboard/expert/[expertId]/(features)/appointments/components/useExpertEventActions",
  () => ({
    useExpertEventActions: () => ({
      handleCancelConfirm: vi.fn(),
      handleRetime: vi.fn(),
      isLoading: false,
    }),
  }),
);
vi.mock("@/components/appointments/learner/CancelConfirmationDialog", () => ({
  CancelConfirmationDialog: () => null,
}));
vi.mock("@/components/appointments/RetimeDialog", () => ({
  RetimeDialog: () => null,
}));

type Row = Record<string, unknown>;
const mockRows: Record<string, Row[]> = vi.hoisted(() => ({}));
const mockFind = await vi.hoisted(async () => {
  const { projectRow } = await import("../fixtures/prisma-projection");
  return (model: string) => (args: Row) =>
    Promise.resolve((mockRows[model] ?? []).map((r) => projectRow(r, args)));
});
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findMany: (a: Row) => mockFind("appointment")(a),
      findUnique: async (a: Row) => (await mockFind("appointment")(a))[0],
    },
    learnerProfile: { findUnique: () => Promise.resolve({ userId: "u-l" }) },
    consultation: { findMany: (a: Row) => mockFind("consultation")(a) },
    mentorship: { findMany: () => Promise.resolve([]) },
    webinar: { findMany: (a: Row) => mockFind("webinar")(a) },
    class: { findMany: () => Promise.resolve([]) },
    trial: { findMany: (a: Row) => mockFind("trial")(a) },
  },
}));
vi.mock("@/lib/appointments/report-anomalies", () => ({
  bookingAnomalies: () => [],
  scheduleAnomalyReport: () => undefined,
}));

import { readLearnerEvents } from "@/lib/data/learner-events-read";
import { readExpertAppointmentsPage } from "@/lib/data/expert-appointments";
import { readAppointmentDetail } from "@/lib/data/appointment-detail";
import { mapAppointmentDetail } from "@/lib/appointments/map-detail";
import { mapLearnerEvents } from "@/lib/appointments/map-learner";
import { mapExpertAppointments } from "@/lib/appointments/map-expert";
import { appointmentStatusChip } from "@/lib/appointments/occurrences";
import type { AppointmentActionAdapter } from "@/lib/appointments/adapter";
import type { AppointmentVM } from "@/lib/appointments/view-model";
import { useLearnerAppointmentsAdapter } from "@/components/appointments/learner/LearnerAppointmentsAdapter";
import { useExpertAppointmentsAdapter } from "@/app/dashboard/expert/[expertId]/(features)/appointments/ExpertAppointmentsAdapter";

/** Items that change nothing: reading the booking or asking for help. */
const NEUTRAL = new Set(["report", "documents"]);

function reset() {
  for (const key of Object.keys(mockRows)) delete mockRows[key];
}

function wrapper({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      {children}
    </QueryClientProvider>
  );
}

function offered(adapter: AppointmentActionAdapter, vm: AppointmentVM) {
  return {
    word: appointmentStatusChip(vm, adapter.role).label,
    bucket: vm.bucket,
    primary: adapter.primaryAction(vm).kind,
    menu: adapter.overflowItems(vm).map((i) => i.key),
  };
}

async function learnerRow(seed: () => void) {
  reset();
  seed();
  const events = await readLearnerEvents("cee-1", { kind: "personal" });
  const [vm] = mapLearnerEvents(events, NOW);
  const { result } = renderHook(() => useLearnerAppointmentsAdapter(), {
    wrapper,
  });
  return offered(result.current, vm);
}

async function expertRow(seed: () => { rows?: Row[]; trials?: Row[] }) {
  reset();
  const { rows = [], trials = [] } = seed();
  mockRows.appointment = rows;
  const page = await readExpertAppointmentsPage({
    expertProfileId: "cp-1",
    scope: { kind: "personal" },
    now: NOW,
  } as Parameters<typeof readExpertAppointmentsPage>[0]);
  const [vm] = mapExpertAppointments(
    {
      expertId: "cp-1",
      appointments: page.rows.slice(0, 1),
      scheduledTrials: trials,
    } as unknown as Parameters<typeof mapExpertAppointments>[0],
    NOW,
  );
  const { result } = renderHook(() => useExpertAppointmentsAdapter("cp-1"), {
    wrapper,
  });
  return offered(result.current, vm);
}

const lapsed1to1 = () => {
  const { consultation, appointment } = storedConsultation("PENDING", "lapsed");
  return { consultation, appointment };
};

describe("a row that reads Cancelled offers only neutral actions", () => {
  it.each([
    [
      "learner · lapsed 1:1 hold",
      () =>
        learnerRow(() => {
          const { consultation, appointment } = lapsed1to1();
          mockRows.consultation = [{ ...consultation, appointment }];
        }),
    ],
    [
      "learner · lapsed webinar seat",
      () =>
        learnerRow(() => {
          mockRows.webinar = [storedSeat("lapsed")];
        }),
    ],
    [
      "learner · lapsed trial",
      () =>
        learnerRow(() => {
          mockRows.trial = [storedTrial(false)];
        }),
    ],
    [
      "expert · lapsed 1:1 hold",
      () =>
        expertRow(() => {
          const { consultation, appointment } = lapsed1to1();
          return { rows: [{ ...appointment, consultation }] };
        }),
    ],
    [
      "expert · lapsed trial",
      () => expertRow(() => ({ trials: [storedTrial(false)] })),
    ],
  ])("%s", async (_row, read) => {
    const row = await read();
    expect(row.word).toBe("Cancelled");
    expect(row.bucket).toBe("cancelled");
    expect(row.primary).toBe("view");
    expect(row.menu.filter((key) => !NEUTRAL.has(key))).toEqual([]);
  });
});

describe("the booking page offers one move at a time", () => {
  const DAY = 86_400_000;
  /** The menu of the page of a paid 1:1 four days out, with or without a move someone opened. */
  async function pageMenu(role: "learner" | "expert", moving: boolean) {
    reset();
    const { consultation, appointment } = storedConsultation(
      "APPROVED",
      "paid",
    );
    mockRows.appointment = [
      {
        ...appointment,
        appointmentType: "CONSULTATION",
        consultationId: "c-1",
        consultation,
        participants: [],
        occurrences: [
          {
            ...occurrence(false),
            startsAt: later(4 * DAY),
            endsAt: later(4 * DAY + 3_600_000),
            isTentative: false,
            completionStatus: "SCHEDULED",
          },
        ],
        rescheduleRequests: moving
          ? [
              {
                id: "rr-1",
                status: "PENDING_REVIEW",
                expiresAt: later(DAY),
                initiatorRole: "EXPERT",
                initiatedById: expert.userId,
                releasedOccurrenceIds: ["occ-1"],
                proposedTimes: [],
              },
            ]
          : [],
      },
    ];
    const detail = await readAppointmentDetail("appt-1");
    const { vm } = mapAppointmentDetail(detail!, role);
    const { result } = renderHook(
      () => ({
        learner: useLearnerAppointmentsAdapter(),
        expert: useExpertAppointmentsAdapter("cp-1"),
      }),
      { wrapper },
    );
    return offered(result.current[role], vm).menu;
  }

  it.each(["learner", "expert"] as const)("the %s", async (role) => {
    expect(await pageMenu(role, false)).toContain("reschedule");
    expect(await pageMenu(role, true)).not.toContain("reschedule");
  });
});

describe("the roster is offered only to someone who may open it", () => {
  /** A paid webinar on the expert's list, by who owns the plan and who is on its team. */
  const webinarRow = (ownerId: string, collaborators: Row[]) =>
    expertRow(() => {
      const { appointment, ...webinar } = storedSeat("paid");
      const webinarPlan = {
        ...webinar.webinarPlan,
        expertProfileId: ownerId,
        collaborators,
      };
      return {
        rows: [{ ...appointment, webinar: { ...webinar, webinarPlan } }],
      };
    });
  const onTeamAs = (role: string) => [
    { id: "collab-1", expertProfileId: "cp-1", role, status: "ACCEPTED" },
  ];

  it.each([
    ["the plan's host", () => webinarRow("cp-1", []), true],
    ["a co-host", () => webinarRow("cp-host", onTeamAs("CO_HOST")), true],
    [
      "technical support",
      () => webinarRow("cp-host", onTeamAs("TECHNICAL_SUPPORT")),
      false,
    ],
    ["a moderator", () => webinarRow("cp-host", onTeamAs("MODERATOR")), false],
  ])("%s", async (_viewer, read, offeredRoster) => {
    const row = await read();
    expect(row.menu.includes("participants")).toBe(offeredRoster);
  });
});
