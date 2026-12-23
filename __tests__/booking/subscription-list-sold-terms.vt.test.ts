/**
 * @vitest-environment node
 */

/**
 * The Requests list sizes a sold plan off its plan block, so that block must
 * carry the weekly cap and session length the buyer bought, not the plan's
 * current values.
 */
import { expect, it, vi } from "vitest";
const findMany = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    mentorship: {
      findMany: (...a: unknown[]) => findMany(...a),
      count: vi.fn(async () => 2),
    },
  },
}));
vi.mock("../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../lib/auth-helpers")>(
    "../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({
    session: { user: { id: "u-1", role: "ADMIN" } },
  }),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest } from "next/server";
import { GET } from "@/app/api/bookings/subscriptions/route";

const plan = {
  id: "plan-1",
  title: "Coaching",
  sessionsPerWeek: 5,
  sessionDurationInHours: 2,
  durationInMonths: 2,
  totalSessions: 40,
};

it("returns the frozen cadence and length for sold plans, the plan's for older rows", async () => {
  findMany.mockResolvedValue([
    {
      id: "sub-frozen",
      sessionsTotal: 24,
      sessionsPerWeek: 3,
      sessionMinutes: 60,
      sessionsRefunded: 4,
      mentorshipPlan: plan,
    },
    {
      id: "sub-legacy",
      sessionsTotal: null,
      sessionsPerWeek: null,
      sessionMinutes: null,
      sessionsRefunded: 0,
      mentorshipPlan: plan,
    },
  ]);
  const res = await GET(
    new NextRequest("http://localhost/api/bookings/subscriptions"),
  );
  expect(res.status).toBe(200);
  const { data } = await res.json();
  expect(data[0]).toMatchObject({
    sessionsRefunded: 4,
    mentorshipPlan: { sessionsPerWeek: 3, sessionDurationInHours: 1 },
  });
  expect(data[1].mentorshipPlan).toMatchObject({
    sessionsPerWeek: 5,
    sessionDurationInHours: 2,
  });
  expect(findMany.mock.calls[0][0].select).toMatchObject({
    sessionsPerWeek: true,
    sessionMinutes: true,
    sessionsRefunded: true,
  });
});
