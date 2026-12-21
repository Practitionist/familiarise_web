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

/** Rachel's paid plan with Ethan: two sessions a week, eight sold, `hoursOut` placed. */
function mentorshipDetail(
  sessions: Array<{ hoursOut: number; status: string }>,
): TAppointmentDetail {
  return {
    rosterVisible: true,
    paymentsVisible: true,
    appointment: {
      id: "appt-1",
      appointmentType: "MENTORSHIP",
      organizationId: null,
      organization: null,
      deletedAt: null,
      consultation: null,
      webinar: null,
      class: null,
      trial: null,
      mentorshipId: "sub-1",
      mentorship: {
        id: "sub-1",
        status: "APPROVED",
        requestedAt: new Date(NOW - 30 * HOUR),
        bookingSource: "DIRECT_CHECKOUT",
        pendingPaymentUrl: null,
        schedulingPeriodStartsAt: new Date(NOW - 26 * HOUR),
        schedulingTimezone: "Asia/Kolkata",
        planEndsAt: new Date(NOW + 27 * 24 * HOUR),
        sessionsTotal: 8,
        sessionsPerWeek: 2,
        sessionsRefunded: 0,
        mentorshipPlan: {
          id: "plan-1",
          title: "Mentorship",
          pricePaise: 800_000,
          priceCurrency: "INR",
          totalSessions: 8,
          sessionsPerWeek: 2,
          durationInMonths: 1,
          expertProfile: {
            id: "cp-1",
            userId: "u-ethan",
            user: user("u-ethan", "Ethan"),
          },
        },
        requestedBy: {
          id: "ce-1",
          userId: "u-rachel",
          user: user("u-rachel", "Rachel Anderson"),
        },
      },
      payments: [
        {
          id: "pay-1",
          userId: "u-rachel",
          amountPaise: 800_000,
          taxAmountPaise: 0,
          currency: "INR",
          paymentStatus: "SUCCEEDED",
          paymentMethod: "CARD",
          paymentGateway: "RAZORPAY",
          receiptUrl: null,
          createdAt: new Date(NOW - 28 * HOUR),
          capturedAt: new Date(NOW - 28 * HOUR),
          expiresAt: null,
          organizationId: null,
          consumerInvoice: null,
          legs: [],
          refunds: [],
          disputes: [],
          childPayments: [],
        },
      ],
      rescheduleRequests: [],
      occurrences: sessions.map((s, i) => ({
        id: `occ-${i}`,
        appointmentId: "appt-1",
        ordinal: i + 1,
        startsAt: new Date(NOW + s.hoursOut * HOUR),
        endsAt: new Date(NOW + (s.hoursOut + 1) * HOUR),
        isTentative: false,
        completionStatus: s.status,
        deletedAt: null,
        meeting: null,
      })),
      participants: [],
      statusHistory: [],
    },
  } as unknown as TAppointmentDetail;
}

describe("a mentorship's Schedule remaining sessions", () => {
  const item: OverflowItem = {
    key: "place-remaining",
    label: "Schedule remaining sessions",
    href: "/allocate",
    onClick: () => undefined,
  };

  it("sits with the sessions while one is upcoming, and the booking still reads Confirmed", () => {
    overflowItems = [item];
    currentDetail = mentorshipDetail([{ hoursOut: 20, status: "SCHEDULED" }]);
    const html = render();
    expect(html.includes("Confirmed")).toBe(true);
    expect(html.includes("Awaiting scheduling")).toBe(false);
    // Beside the sessions, never in the Manage booking row at the foot of the page.
    const at = html.indexOf("Schedule remaining sessions");
    expect(at).toBeGreaterThan(-1);
    const manageRow = html.indexOf('aria-label="Manage booking"');
    expect(manageRow === -1 || at < manageRow).toBe(true);
    expect(html.split("Schedule remaining sessions")).toHaveLength(2);
  });

  it("gives way to the banner's own Schedule the next N once nothing is upcoming", () => {
    overflowItems = [item];
    currentDetail = mentorshipDetail([{ hoursOut: -20, status: "COMPLETED" }]);
    const html = render();
    expect(html.includes("Schedule the next 1")).toBe(true);
    expect(html.includes("Schedule remaining sessions")).toBe(false);
  });
});
