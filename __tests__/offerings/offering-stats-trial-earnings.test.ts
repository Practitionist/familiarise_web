/**
 * @jest-environment node
 */

/** A paid trial's earnings count toward the subscription plan it trials. */
jest.mock("server-only", () => ({}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertEarnings: { groupBy: jest.fn() },
    payment: { findMany: jest.fn() },
    consultationPlan: { findMany: jest.fn(async () => []) },
    mentorshipPlan: { findMany: jest.fn(async () => []) },
    webinarPlan: { findMany: jest.fn(async () => []) },
    classPlan: { findMany: jest.fn(async () => []) },
    consultation: { groupBy: jest.fn(async () => []) },
    mentorship: { groupBy: jest.fn(async () => []) },
    webinar: { findMany: jest.fn(async () => []) },
    class: { findMany: jest.fn(async () => []) },
    appointmentWaitlist: { groupBy: jest.fn(async () => []) },
    appointment: { findMany: jest.fn(async () => []) },
  },
}));

import prisma from "@/lib/prisma";
import { readOfferingStats } from "@/lib/data/offering-stats";

const db = prisma as unknown as {
  expertEarnings: { groupBy: jest.Mock };
  payment: { findMany: jest.Mock };
  mentorshipPlan: { findMany: jest.Mock };
};

// The payment read's select shape: every event kind, null when absent.
const appointmentOf = (link: Record<string, unknown>) => ({
  consultation: null,
  mentorship: null,
  webinar: null,
  class: null,
  trial: null,
  ...link,
});

it("counts a paid trial toward the plan it trials, so the rows add up to lifetime", async () => {
  db.expertEarnings.groupBy.mockResolvedValue([
    {
      paymentId: "pay-sub",
      _sum: { expertSharePaise: 6_505_115, refundedSharePaise: 0 },
    },
    {
      paymentId: "pay-trial",
      _sum: { expertSharePaise: 9_040, refundedSharePaise: null },
    },
  ]);
  db.payment.findMany.mockResolvedValue([
    {
      id: "pay-sub",
      appointment: appointmentOf({ mentorship: { mentorshipPlanId: "mp-1" } }),
    },
    {
      id: "pay-trial",
      appointment: appointmentOf({ trial: { mentorshipPlanId: "mp-1" } }),
    },
  ]);
  db.mentorshipPlan.findMany.mockResolvedValueOnce([
    {
      id: "mp-1",
      title: "Weekly plan",
      expertProfileId: "cp-1",
      organizationId: null,
      archivedAt: null,
    },
  ]);

  const stats = await readOfferingStats("cp-1");

  const sum = stats.rows.reduce((total, row) => total + row.earningsPaise, 0);
  expect(stats.lifetimePaise).toBe(6_514_155);
  expect(sum).toBe(stats.lifetimePaise);
  expect(stats.rows).toContainEqual(
    expect.objectContaining({ planId: "mp-1", earningsPaise: 6_514_155 }),
  );
  expect(db.payment.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ relationLoadStrategy: "join" }),
  );
});
