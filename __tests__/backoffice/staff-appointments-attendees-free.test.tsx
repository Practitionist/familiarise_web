/**
 * The back-office Appointments list counts learners in a live seat, never the
 * host, and a booking that cost nothing reads "Free", not "₹0 • Paid".
 */

import { expect, it, vi } from "vitest";
import * as React from "react";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockFindMany = vi.hoisted(() =>
  vi.fn(async (_args: unknown): Promise<unknown[]> => []),
);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findMany: (args: unknown) => mockFindMany(args),
      count: async () => 1,
    },
    // No session to order by: the list is read as the undated bookings.
    appointmentOccurrence: { groupBy: async () => [] },
    user: {
      findMany: async () => [
        { id: "u-host", name: "Bela", email: "b@x.test", image: null },
        { id: "u-learner", name: "Ravi", email: "r@x.test", image: null },
      ],
    },
  },
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/backoffice/appointments",
  useSearchParams: () => new URLSearchParams(""),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/lib/navigation/history", () => ({ replaceUrl: vi.fn() }));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/staff",
      can: () => false,
    }),
  }),
);

import { APPOINTMENT_HEADLINE_SELECT } from "../../lib/data/appointment-headline";
import { getStaffAppointments } from "../../lib/data/staff-appointments";
import { OperatorAppointmentsClient } from "../../components/dashboard/shared/OperatorAppointmentsClient";

/** A free consultation settled as a ₹0 payment, as the list's findMany returns it. */
const freeConsultation = {
  id: "apt-free",
  createdAt: new Date("2026-11-10T10:00:00Z"),
  appointmentType: "CONSULTATION",
  deletedAt: null,
  _count: { participants: 1, occurrences: 0 },
  rescheduleRequests: [],
  occurrences: [
    {
      id: "o1",
      startsAt: new Date("2026-11-20T10:00:00Z"),
      endsAt: new Date("2026-11-20T10:30:00Z"),
      isTentative: false,
    },
  ],
  payments: [
    {
      id: "p1",
      amountPaise: 0,
      currency: "INR",
      paymentStatus: "SUCCEEDED",
      paymentGateway: "RAZORPAY",
      expiresAt: null,
      createdAt: new Date("2026-11-10T10:00:00Z"),
    },
  ],
  consultation: {
    id: "c1",
    status: "APPROVED",
    bookingSource: "DIRECT_CHECKOUT",
    consultationPlan: {
      id: "plan-1",
      title: "qa-S-08 free consultation",
      pricePaise: 0,
      priceCurrency: "INR",
      durationInHours: 0.5,
      expertProfile: { userId: "u-host" },
    },
    requestedBy: { userId: "u-learner" },
  },
  mentorship: null,
  trial: null,
  webinar: null,
  class: null,
};

it("counts consultee seats in a live status, never the host's row", async () => {
  const where = APPOINTMENT_HEADLINE_SELECT._count.select.participants.where;
  expect(where).toMatchObject({
    role: "LEARNER",
    status: { in: expect.arrayContaining(["CONFIRMED"]) },
  });
  expect(JSON.stringify(where)).not.toContain("CANCELLED");

  mockFindMany.mockResolvedValue([freeConsultation]);
  await getStaffAppointments({ scope: { kind: "all" } });
  // The second read is the page's rows; the first only finds their ids.
  const args = mockFindMany.mock.calls[1]?.[0] as {
    select: { _count: { select: { participants: { where: unknown } } } };
  };
  expect(args.select._count.select.participants.where).toEqual(where);
});

it("reads a ₹0 booking as Free in the reader and on the row", async () => {
  mockFindMany.mockResolvedValue([freeConsultation]);
  const payload = await getStaffAppointments({ scope: { kind: "all" } });
  expect(payload.appointments[0]).toMatchObject({
    free: true,
    hasIssue: false,
  });

  global.fetch = vi.fn(async function () {
    return {
      ok: true,
      json: async () => JSON.parse(JSON.stringify(payload)),
    };
  }) as unknown as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <OperatorAppointmentsClient />
    </QueryClientProvider>,
  );

  // The table and its small-screen cards both render the row.
  expect(
    (await screen.findAllByText("qa-S-08 free consultation")).length,
  ).toBeGreaterThan(0);
  // The row's Amount cell says Free and carries no amount at all.
  const free = screen.getAllByText("Free")[0];
  expect(free.textContent).not.toMatch(/₹/);
});
