/**
 * @vitest-environment node
 */

/**
 * The operator Appointments read loads the
 * page's people in ONE batched user query, not one per relation path.
 */

import { expect, it, vi } from "vitest";
const mockUserFindMany = vi.hoisted(() =>
  vi.fn(async () => [
    { id: "u-expert", name: "Expert", email: "e@x.test", image: null },
    { id: "u-client", name: "Client", email: "c@x.test", image: null },
  ]),
);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findMany: vi.fn(async () => [
        {
          id: "a1",
          appointmentType: "CONSULTATION",
          createdAt: new Date("2026-09-01T00:00:00Z"),
          rescheduleRequests: [],
          occurrences: [],
          _count: { participants: 1 },
          consultation: {
            id: "c1",
            status: "SCHEDULED",
            consultationPlan: {
              title: "Plan",
              durationInHours: 1,
              expertProfile: { userId: "u-expert" },
            },
            requestedBy: { userId: "u-client" },
          },
          mentorship: null,
          webinar: null,
          class: null,
          payments: [],
        },
      ]),
      count: vi.fn(async () => 1),
    },
    // No session to order by: the list is read as the undated bookings.
    appointmentOccurrence: { groupBy: vi.fn(async () => []) },
    user: { findMany: () => mockUserFindMany() },
  },
}));

import { getStaffAppointments } from "../../lib/data/staff-appointments";

it("resolves consultant and consultee from one batched user read", async () => {
  const { appointments } = await getStaffAppointments({
    scope: { kind: "all" },
  });
  expect(mockUserFindMany).toHaveBeenCalledTimes(1);
  expect(appointments[0].consultant?.name).toBe("Expert");
  expect(appointments[0].consultee?.name).toBe("Client");
});
