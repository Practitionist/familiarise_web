/**
 * A subscription's renew nudge and timings subtitle count held sessions only:
 * sold 4 with A and B held, C voided (owed back) and D parked for ops, all
 * four over, is 2 of 4 with 2 left, so no "1 session left" nudge.
 */

import * as React from "react";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const appointmentFindUnique = jest.fn();
const mentorshipFindMany = jest.fn();
// The readers' second read: the sessions parked for ops.
const parkedFindMany = jest.fn(async () => [{ id: "D" }]);
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findUnique: (...a: unknown[]) => appointmentFindUnique(...a),
    },
    appointmentOccurrence: { findMany: () => parkedFindMany() },
    learnerProfile: { findUnique: async () => ({ userId: "u_l" }) },
    consultation: { findMany: async () => [] },
    mentorship: { findMany: (...a: unknown[]) => mentorshipFindMany(...a) },
    webinar: { findMany: async () => [] },
    class: { findMany: async () => [] },
    trial: { findMany: async () => [] },
  },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
  useParams: () => ({}),
  usePathname: () => "/dashboard/consultee/ce_1/home",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null, isPending: false }),
}));
jest.mock("../../lib/appointments/report-anomalies", () => ({
  bookingAnomalies: () => [],
  scheduleAnomalyReport: () => undefined,
}));

import HomeTab from "@/app/dashboard/consultee/[consulteeId]/(features)/home/HomeTab";
import { ConsulteeExtraActions } from "@/app/dashboard/consultee/[consulteeId]/(features)/appointments/[appointmentId]/DetailPageClient";
import { readConsulteeEvents } from "@/lib/data/consultee-events-read";
import { readAppointmentDetail } from "@/lib/data/appointment-detail";
import { readManageTimingsTarget } from "@/lib/data/manage-timings-target";
import { mapAppointmentDetail } from "@/lib/appointments/map-detail";
import { buildManageTimingsSubject } from "@/lib/scheduling/manage-timings-subject";

const HOUR = 3_600_000;

function session(id: string, endedAgoH: number, completionStatus: string) {
  const endsAt = new Date(Date.now() - endedAgoH * HOUR);
  return {
    id,
    appointmentId: "appt_1",
    startsAt: new Date(endsAt.getTime() - HOUR),
    endsAt,
    isTentative: false,
    completionStatus,
    outcome: null,
    deletedAt: null,
    meeting: null,
  };
}

const user = (id: string, name: string) => ({
  id,
  name,
  image: null,
  email: `${id}@test`,
  timezone: "Asia/Kolkata",
});
const expertProfile = {
  id: "cp_1",
  userId: "u_e",
  user: user("u_e", "Michael Anderson"),
  verificationStatus: "VERIFIED",
  deletedAt: null,
};
const mentorship = {
  id: "s_1",
  status: "APPROVED",
  bookingSource: "DIRECT_CHECKOUT",
  pendingPaymentUrl: null,
  requestNotes: null,
  requestedById: "ce_1",
  mentorshipPlanId: "mp_1",
  requestedAt: new Date(Date.now() - 30 * 24 * HOUR),
  schedulingPeriodStartsAt: new Date(Date.now() - 28 * 24 * HOUR),
  schedulingPeriodEndsAt: null,
  planEndsAt: new Date(Date.now() + 30 * 24 * HOUR),
  schedulingTimezone: "Asia/Kolkata",
  sessionsTotal: 4,
  sessionsPerWeek: 1,
  sessionMinutes: 60,
  sessionsRefunded: 0,
  mentorshipPlan: {
    id: "mp_1",
    title: "Weekly coaching",
    pricePaise: 400_000,
    priceCurrency: "INR",
    sessionsPerWeek: 1,
    durationInMonths: 1,
    sessionDurationInHours: 1,
    totalSessions: 4,
    expertProfileId: "cp_1",
    expertProfile,
    collaborators: [],
  },
  requestedBy: { id: "ce_1", userId: "u_l", user: user("u_l", "Daniel") },
};
const occurrences = [
  session("A", 96, "COMPLETED"),
  session("B", 72, "COMPLETED"),
  session("C", 48, "VOIDED"),
  session("D", 24, "UNVERIFIED"),
];
const appointment = {
  id: "appt_1",
  appointmentType: "MENTORSHIP",
  mentorshipId: "s_1",
  deletedAt: null,
  organizationId: null,
  organization: null,
  webinarId: null,
  classId: null,
  consultation: null,
  webinar: null,
  class: null,
  trial: null,
  payments: [],
  rescheduleRequests: [],
  statusHistory: [],
  participants: [],
  occurrences,
  _count: { occurrences: 1 },
};

beforeEach(() => {
  mentorshipFindMany.mockResolvedValue([{ ...mentorship, appointment }]);
  appointmentFindUnique.mockResolvedValue({ ...appointment, mentorship });
});

it("learner Home offers no low-session renewal with 2 of 4 held", async () => {
  const eventsData = await readConsulteeEvents("ce_1", { kind: "all" });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <HomeTab
        learner={{ userId: "u_l", name: "Daniel", image: null }}
        viewerOwnsProfile
        eventsData={eventsData}
        consulteeId="ce_1"
        viewerZone={{ zone: "Asia/Kolkata", own: true }}
      />
    </QueryClientProvider>,
  );
  expect(
    screen.queryByText(/sessions completed in|session left in/),
  ).toBeNull();
});

it("the learner's booking page keeps the plain Renew button with 2 of 4 held", async () => {
  const detail = await readAppointmentDetail("appt_1");
  if (!detail) throw new Error("no detail");
  const { vm } = mapAppointmentDetail(detail, "consultee");
  expect(vm.group).toEqual({ total: 4, completed: 2 });
  render(
    <ConsulteeExtraActions
      vm={vm}
      consulteeId="ce_1"
      appointmentId="appt_1"
      hasOverflowMessageAction
      openChat={jest.fn()}
    />,
  );
  expect(screen.getByText("Renew Subscription")).toBeInTheDocument();
});

it("the manage-timings subtitle reads 2 of 4", async () => {
  const target = await readManageTimingsTarget("appt_1");
  if (!target) throw new Error("no target");
  const { description } = buildManageTimingsSubject(
    "cp_1",
    target.appointment,
    target.completedSessions,
    target.groupTotalSessions,
  );
  expect(description).toContain(
    "2 of 4 sessions completed — select times for the remaining 2.",
  );
});
