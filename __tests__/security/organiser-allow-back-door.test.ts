/**
 * @vitest-environment node
 */

/**
 * POST /api/participants/webinar/[webinarId]/allow-back is the organiser's door:
 * platform staff are not admitted through it, so a staff lift takes the step-up
 * staff route and its audit row.
 */

import { beforeEach, expect, it, vi } from "vitest";
const mockAuth = vi.hoisted(() => vi.fn());
const mockLift = vi.hoisted(() =>
  vi.fn(async function (_args: unknown) {
    return {
      rejoinPath: "REGISTER",
      conduct: false,
    };
  }),
);
const mockDb = vi.hoisted(() => ({
  orgMembership: { findMany: vi.fn(async () => []) },
  // An event read narrowed to the caller's own plans finds nothing for staff outside the event.
  webinar: {
    findFirst: vi.fn(async (args: { where: Record<string, unknown> }) =>
      "webinarPlan" in args.where ? null : { id: "web-1" },
    ),
  },
  appointment: {
    findFirst: vi.fn(async function () {
      return { id: "appt-1" };
    }),
  },
}));

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: mockDb }));
vi.mock("../../lib/auth-helpers", async () => {
  const { NextResponse } =
    await vi.importActual<typeof import("next/server")>("next/server");
  return {
    __esModule: true,
    requireApiAuth: () => mockAuth(),
    isPrivileged: (role: string) => role === "ADMIN" || role === "STAFF",
    forbiddenResponse: (message: string) =>
      NextResponse.json({ error: message }, { status: 403 }),
  };
});
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn(async () => null),
  eventMutationLimiter: {},
  participantReadLimiter: {},
}));
vi.mock("../../lib/booking/seat-removal-lift", () => ({
  liftSeatRemovalAsOrganiser: (args: unknown) => mockLift(args),
}));
vi.mock("../../lib/payments/operations/event-refunds", () => ({
  refundRemovedAttendeeSeat: vi.fn(),
}));

// Loaded here so that a cold transform is not counted against the first test.
await import("@/app/api/participants/webinar/[webinarId]/allow-back/route");

// Required after the mocks above exist, since the route reads the client as it loads.
const allowBack = async () => {
  const { POST } =
    await import("@/app/api/participants/webinar/[webinarId]/allow-back/route");
  return POST(
    new Request("https://x.invalid/api/participants/webinar/web-1/allow-back", {
      method: "POST",
      body: JSON.stringify({ userId: "u-1" }),
    }),
    { params: Promise.resolve({ webinarId: "web-1" }) },
  );
};

beforeEach(() => vi.clearAllMocks());

it.each(["STAFF", "ADMIN"])(
  "refuses %s with no part in the event, lifting nothing",
  async (role) => {
    mockAuth.mockReturnValue({
      session: { user: { id: "staff-1", role, expertProfileId: null } },
    });
    const res = await allowBack();
    expect(res.status).toBe(403);
    expect(mockLift).not.toHaveBeenCalled();
  },
);
