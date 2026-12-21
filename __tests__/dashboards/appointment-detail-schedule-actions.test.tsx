/**
 * @jest-environment node
 */

/**
 * The schedule buttons beside a booking's sessions on the expert's booking
 * page: a class's "Move upcoming sessions" only once a seat is sold and a
 * session can still move.
 */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) => ({
    data: queryKey[0] === "appointment-detail" ? currentDetail : undefined,
    isLoading: false,
    isError: false,
    error: null,
    refetch: jest.fn(),
  }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("../../lib/auth-client", () => ({
  useSession: () => ({
    data: {
      user: { id: "u-ethan", name: "Ethan", organizationMemberships: [] },
    },
  }),
}));
jest.mock("../../hooks/useSessionFeedback", () => ({
  useSessionFeedback: () => ({
    ratings: {},
    rateable: new Set<string>(),
    isError: false,
    retry: jest.fn(),
  }),
}));
jest.mock("../../components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => undefined,
}));
jest.mock("../../components/support/AppointmentSupportStatusCard", () => ({
  AppointmentSupportStatusCard: () => null,
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../../components/appointments/detail/ResourceSnapshot", () => ({
  ResourceSnapshot: () => null,
  SessionFiles: () => null,
}));

import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppointmentDetailClient } from "@/components/appointments/detail/AppointmentDetailClient";
import type {
  AppointmentActionAdapter,
  OverflowItem,
} from "@/lib/appointments/adapter";
import type { TAppointmentDetail } from "@/lib/data/appointment-detail";

const NOW = Date.now();
const HOUR = 3_600_000;
let currentDetail: TAppointmentDetail;
let overflowItems: OverflowItem[] = [];

const user = (id: string, name: string) => ({ id, name, image: null });

/** Ethan's published class; `hoursOut` are its confirmed sessions, `buyers` its live seats. */
function classDetail(over: {
  hoursOut: number[];
  buyers: number;
}): TAppointmentDetail {
  return {
    rosterVisible: true,
    paymentsVisible: true,
    appointment: {
      id: "appt-1",
      appointmentType: "CLASS",
      organizationId: null,
      organization: null,
      deletedAt: null,
      consultation: null,
      mentorship: null,
      webinar: null,
      trial: null,
      classId: "class-1",
      class: {
        id: "class-1",
        status: "SCHEDULED",
        schedulingTimezone: "Asia/Kolkata",
        classPlan: {
          id: "plan-1",
          title: "System design cohort",
          pricePaise: 800_000,
          priceCurrency: "INR",
          totalSessions: 8,
          sessionsPerWeek: 2,
          expertProfileId: "cp-1",
          expertProfile: {
            id: "cp-1",
            userId: "u-ethan",
            user: user("u-ethan", "Ethan"),
          },
          collaborators: [],
        },
      },
      payments: [],
      rescheduleRequests: [],
      occurrences: over.hoursOut.map((hours, i) => ({
        id: `occ-${i}`,
        appointmentId: "appt-1",
        ordinal: i + 1,
        startsAt: new Date(NOW + hours * HOUR),
        endsAt: new Date(NOW + (hours + 1) * HOUR),
        isTentative: false,
        completionStatus: "SCHEDULED",
        deletedAt: null,
        meeting: null,
      })),
      participants: [
        {
          userId: "u-ethan",
          role: "EXPERT",
          status: "CONFIRMED",
          user: user("u-ethan", "Ethan"),
        },
        ...Array.from({ length: over.buyers }, (_, i) => ({
          userId: `u-buyer-${i}`,
          role: "LEARNER",
          status: "CONFIRMED",
          user: user(`u-buyer-${i}`, `Buyer ${i}`),
        })),
      ],
      statusHistory: [],
    },
  } as unknown as TAppointmentDetail;
}

const adapter: AppointmentActionAdapter = {
  role: "consultant",
  detailHref: () => null,
  primaryAction: () => ({ kind: "view", label: "View" }),
  overflowItems: () => overflowItems,
  renderDialogs: () => null,
};

function render() {
  return renderToStaticMarkup(
    <AppointmentDetailClient
      appointmentId="appt-1"
      role="consultant"
      adapter={adapter}
      backHref="/back"
      resourceHrefs={{
        documents: "/back/appt-1/documents",
        recordings: "/back/appt-1/recordings",
      }}
      supportRequestsBase="/support/requests"
      consultantId="cp-1"
      operatorView={false}
    />,
  );
}

/** Whether the page draws `label`; a boolean keeps a failure from printing the page. */
const shows = (label: string) => render().includes(label);

beforeEach(() => {
  overflowItems = [];
});

describe("a class's Move upcoming sessions", () => {
  it("shows on a sold class with a session at least 24 hours away", () => {
    currentDetail = classDetail({ hoursOut: [5, 72], buyers: 2 });
    expect(shows("Move upcoming sessions")).toBe(true);
  });

  it("is absent while nobody has bought: the host re-plans with Timings", () => {
    currentDetail = classDetail({ hoursOut: [72, 240], buyers: 0 });
    expect(shows("Move upcoming sessions")).toBe(false);
  });

  it("is absent once every remaining session is inside 24 hours", () => {
    currentDetail = classDetail({ hoursOut: [5, 20], buyers: 2 });
    expect(shows("Move upcoming sessions")).toBe(false);
  });
});
