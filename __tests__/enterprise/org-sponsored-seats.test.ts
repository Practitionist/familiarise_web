/**
 * @vitest-environment node
 */

/**
 * #1852 decision 3 — the sponsor view exposes a sponsoring org's own seats on
 * its own money and nothing about anyone else on the session.
 */

import { expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointmentParticipant: { count: vi.fn(), findMany: vi.fn() },
    meetingPresence: { findMany: vi.fn() },
    // No session's verdict is open; the waiting states are in payer-final-attendance.db.test.ts.
    appointmentOccurrence: { findMany: vi.fn(async () => []) },
    supportCase: { findMany: vi.fn(async () => []) },
    $transaction: vi.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  },
}));

import prisma from "../../lib/prisma";
import {
  getOrgSponsoredGroupSeats,
  seatPayerOrganizationId,
  sponsoredSeatsWhere,
} from "../../lib/data/org-sponsored-seats";
import { isOrgFundedLegs } from "../../lib/payments/org-funded";

const m = prisma as unknown as {
  appointmentParticipant: { count: Mock; findMany: Mock };
  meetingPresence: { findMany: Mock };
};

it("lists only the sponsor's own funded seats, with member, title, date and attended, and no other attendee", async () => {
  const where = sponsoredSeatsWhere("sponsor-org");
  expect(where).toMatchObject({
    organizationId: "sponsor-org",
    role: "LEARNER",
    payment: { organizationId: "sponsor-org" },
    user: { orgMemberships: { some: { organizationId: "sponsor-org" } } },
  });

  m.appointmentParticipant.count.mockResolvedValue(1);
  m.appointmentParticipant.findMany.mockResolvedValue([
    {
      id: "seat-1",
      userId: "u-1",
      appointmentId: "appt-1",
      status: "CONFIRMED",
      user: { name: "Asha", email: "asha@sponsor.test" },
      appointment: {
        webinar: { webinarPlan: { title: "Negotiation 101" } },
        class: null,
        occurrences: [
          {
            id: "occ-1",
            startsAt: new Date("2026-10-01T10:00:00Z"),
            endsAt: new Date("2026-10-01T11:00:00Z"),
            completionStatus: "COMPLETED",
          },
        ],
      },
    },
  ]);
  m.meetingPresence.findMany.mockResolvedValue([
    { userId: "u-1", appointmentOccurrenceId: "occ-1" },
  ]);

  const { items } = await getOrgSponsoredGroupSeats("sponsor-org");
  // "Attended" is read only from Stream's settled record of the call.
  expect(m.meetingPresence.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        meeting: { attendanceSettledAt: { not: null } },
      }),
    }),
  );
  expect(m.appointmentParticipant.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where }),
  );
  // The whole row, so any field added later (another attendee, the host,
  // the payment) fails this pin.
  expect(items).toEqual([
    {
      id: "seat-1",
      member: { name: "Asha", email: "asha@sponsor.test" },
      sessionTitle: "Negotiation 101",
      startsAt: "2026-10-01T10:00:00.000Z",
      attendance: "ATTENDED",
    },
  ]);
});

// #1854 (ADR 19) — a member's personal purchase carries no org; the org's
// own money tags the seat.
it("tags a seat with the org only when the org's money paid for it", () => {
  const seat = (source: string) =>
    seatPayerOrganizationId("org-1", isOrgFundedLegs([{ source }]));
  expect(seat("CARD")).toBeNull();
  expect(seat("REFERRAL_CREDIT")).toBeNull();
  expect(seat("WALLET")).toBe("org-1");
  expect(seat("LICENSE")).toBe("org-1");
});
