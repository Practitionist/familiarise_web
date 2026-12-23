/**
 * @vitest-environment node
 */

/** A paid trial's earnings count toward the subscription plan it trials. */
import { expect, it, vi, type Mock } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertEarnings: { groupBy: vi.fn() },
    payment: { findMany: vi.fn() },
    consultationPlan: { findMany: vi.fn(async () => []) },
    mentorshipPlan: { findMany: vi.fn(async () => []) },
    webinarPlan: { findMany: vi.fn(async () => []) },
    classPlan: { findMany: vi.fn(async () => []) },
    consultation: { groupBy: vi.fn(async () => []) },
    mentorship: { groupBy: vi.fn(async () => []) },
    webinar: { findMany: vi.fn(async () => []) },
    class: { findMany: vi.fn(async () => []) },
    appointmentWaitlist: { groupBy: vi.fn(async () => []) },
    appointment: { findMany: vi.fn(async () => []) },
  },
}));

import prisma from "@/lib/prisma";
import { readOfferingStats } from "@/lib/data/offering-stats";

const db = prisma as unknown as {
  expertEarnings: { groupBy: Mock };
  payment: { findMany: Mock };
  mentorshipPlan: { findMany: Mock };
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
