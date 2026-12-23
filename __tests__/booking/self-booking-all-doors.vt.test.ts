/**
 * @vitest-environment node
 */

/**
 * Nobody books, requests, trials or waits on their own plan: every buyer door
 * refuses with 409 SELF_BOOKING through the one `assertNotSelfBooking` rule,
 * and request-for-approval tags an org only through a LEARNER membership.
 * Collaborators are boundary-mocked as in consultant-request-gate.vt.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../fixtures/host-time-locks-free.vt";
import { requestDoorProfile } from "../fixtures/request-door-db.vt";

vi.mock("../../lib/auth-server", () => ({
  getSession: vi.fn(async function () {
    return { user: mockSessionUser };
  }),
}));
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn(async () => null),
  requestApprovalLimiter: {},
}));
vi.mock("../../lib/profiles/ensure-consultee-profile", () => ({
  ensureConsulteeProfile: vi.fn(async () => undefined),
}));
const mockLockSlotBooking = vi.hoisted(() =>
  vi.fn(async function () {
    return { key: "slot" };
  }),
);
const mockLockRequestCap = vi.hoisted(() =>
  vi.fn(async function () {
    return { key: "request-cap" };
  }),
);
vi.mock("../../utils/appointmentlock", async () => ({
  ...(
    await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
      "../fixtures/lock-mocks.vt",
    )
  ).lockDoubles(),
  lockSlotBatch: (...a: unknown[]) => mockLockSlotBooking(...(a as [])),
  unlockSlotInterval: vi.fn(async () => undefined),
  lockConsulteeBooking: vi.fn(async function () {
    return { key: "consultee" };
  }),
  unlockConsulteeBooking: vi.fn(async () => undefined),
  lockRequestCap: (...a: unknown[]) => mockLockRequestCap(...(a as [])),
  unlockRequestCap: vi.fn(async () => undefined),
  BookingLockUnavailableError: class extends Error {},
  LockContentionError: class extends Error {},
  RequestCapBusyError: class extends Error {},
}));
const mockCheckSlotAvailability = vi.hoisted(() =>
  vi.fn(async function () {
    return {
      isValid: true,
      errors: [] as string[],
      warnings: [] as string[],
      conflicts: [] as { otherParty: { userId: string } | null }[],
    };
  }),
);
vi.mock("../../utils/scheduling-engine/ScheduleValidationService", () => ({
  ScheduleValidationService: class {
    checkSlotAvailability = (...a: unknown[]) =>
      mockCheckSlotAvailability(...(a as []));
  },
}));
// The expert's notices are pinned in consultant-request-gate.vt.test.ts.
vi.mock("../../lib/booking/request-notices", () => ({
  prepareNewRequestNotices: vi.fn(async function () {
    return {};
  }),
  stageNewRequestNotices: vi.fn(async function () {
    return { bells: [], emails: [] };
  }),
}));
vi.mock("../../lib/novu", () => ({}));
vi.mock("../../lib/novu/workflows", async () => ({
  ...(await vi.importActual<typeof import("../../lib/novu/workflows")>(
    "../../lib/novu/workflows",
  )),
  notificationScope: () => ({ organizationId: null, scope: "personal" }),
}));
// The route imports the stale-request sweep for its window constant, and the
// sweep's nudge pass (#1703) pulls the Novu service and outbox.
vi.mock("../../lib/novu/service", () => ({}));
vi.mock("../../lib/novu/outbox", () => ({ deriveTransactionId: vi.fn() }));
vi.mock("../../lib/novu/resolve-href", () => ({ scopedHref: () => "/x" }));
vi.mock("../../lib/email", () => ({
  EMAIL_BUDGET_MS: { REQUEST: 1 },
  sendNewBookingRequestEmail: vi.fn(async function () {
    return { success: true };
  }),
}));
vi.mock("../../lib/booking/transitions", () => ({
  RESCHEDULE_OPEN_STATUSES: undefined,
  appendCreationHistory: vi.fn(async () => undefined),
}));
vi.mock("../../lib/booking/participants", () => ({
  PAID_PARTICIPANT_STATUSES: undefined,
  recordParticipants: vi.fn(async () => undefined),
}));
// The expiry sweep the route's module imports ends Stream access; no door here reaches it.
vi.mock("../../lib/stream/access-revocation", () => ({
  revokeEndedSeatAccess: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

const mockSessionUser: { id: string; expertProfileId?: string } = vi.hoisted(
  () => ({
    id: "user_consultee",
  }),
);
const mockOrgMembership: { status: string; persona: string | null } =
  vi.hoisted(() => ({
    status: "ACTIVE",
    persona: "LEARNER",
  }));
const mockConsultationCount = vi.hoisted(() => vi.fn(async () => 0));
const mockSubscriptionCount = vi.hoisted(() => vi.fn(async () => 0));
const mockTrialCount = vi.hoisted(() => vi.fn(async () => 0));
const mockProfile = await vi.hoisted(async () => {
  const { requestDoorProfile } = await import("../fixtures/request-door-db.vt");
  return requestDoorProfile();
});
vi.mock(
  "../../lib/booking/allocation/coverage",
  async () =>
    await vi.importActual<typeof import("../fixtures/request-door-hours.vt")>(
      "../fixtures/request-door-hours.vt",
    ),
);
vi.mock("../../lib/prisma", async () => ({
  __esModule: true,
  default: (
    await vi.importActual<typeof import("../fixtures/request-door-db.vt")>(
      "../fixtures/request-door-db.vt",
    )
  ).requestDoorDb(
    () => mockProfile,
    {
      consultation: (...a: unknown[]) => mockConsultationCount(...(a as [])),
      subscription: (...a: unknown[]) => mockSubscriptionCount(...(a as [])),
      trial: (...a: unknown[]) => mockTrialCount(...(a as [])),
    },
    {
      organization: {
        findUnique: vi.fn(async function () {
          return {
            canSponsor: true,
            status: "ACTIVE",
          };
        }),
      },
      orgMembership: { findUnique: vi.fn(async () => mockOrgMembership) },
    },
  ),
}));

import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { POST } from "../../app/api/scheduling/request-for-approval/route";
import { assertNotSelfBooking } from "../../lib/booking/self-booking";
import { isRefusal } from "../../lib/errors/refusal";
import { freezeDateAt } from "../fixtures/frozen-date.vt";

function request(extra: Record<string, unknown> = {}) {
  return new NextRequest("https://x.test/api/scheduling/request-for-approval", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      expertProfileId: "cp_1",
      consultationPlanId: "plan_1",
      startsAt: "2030-01-01T10:00:00.000Z",
      endsAt: "2030-01-01T11:00:00.000Z",
      availabilityWindowWeeklyId: "aw_1",
      ...extra,
    }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // The 2030 fixtures sit a few weeks ahead, inside the booking horizon.
  freezeDateAt("2029-12-10T00:00:00.000Z");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mockSessionUser.expertProfileId = undefined;
  mockOrgMembership.persona = "LEARNER";
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("assertNotSelfBooking", () => {
  const refusalOf = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      return error;
    }
    return null;
  };

  it("refuses the plan owner and an ACCEPTED co-host", () => {
    for (const plan of [
      { expertProfileId: "cp_me" },
      { expertProfileId: "cp_other", collaboratorProfileIds: ["cp_me"] },
    ]) {
      const error = refusalOf(() => assertNotSelfBooking("cp_me", plan));
      expect(isRefusal(error) && error.code).toBe("SELF_BOOKING");
      expect(isRefusal(error) && error.httpStatus).toBe(409);
    }
  });

  it("lets a learner without a consultant profile, or another expert, through", () => {
    expect(() =>
      assertNotSelfBooking(null, { expertProfileId: "cp_1" }),
    ).not.toThrow();
    expect(() =>
      assertNotSelfBooking("cp_me", { expertProfileId: "cp_1" }),
    ).not.toThrow();
  });
});

describe("request-for-approval", () => {
  it("an expert requesting their own plan gets 409 SELF_BOOKING before any lock", async () => {
    mockSessionUser.expertProfileId = "cp_1";
    const res = await POST(request());
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("SELF_BOOKING");
    expect(mockLockRequestCap).not.toHaveBeenCalled();
    expect(mockLockSlotBooking).not.toHaveBeenCalled();
  });

  it("an expert requesting another expert's plan proceeds", async () => {
    mockSessionUser.expertProfileId = "cp_other";
    const res = await POST(request());
    expect(res.status).toBe(201);
    // The note is the learner's own field: a new request leaves it empty.
    const [{ data }] = vi.mocked(prisma.consultation.create, { deep: true })
      .mock.calls[0];
    expect(data.requestNotes).toBeUndefined();
  });

  it.each([["EXPERT"], [null]])(
    "a membership with persona %s cannot tag the request to the org: 409 SPONSOR_SEAT_ROLE",
    async (persona) => {
      mockOrgMembership.persona = persona;
      const res = await POST(request({ organizationId: "org_b" }));
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("SPONSOR_SEAT_ROLE");
      expect(mockLockRequestCap).not.toHaveBeenCalled();
    },
  );

  it("a membership with persona LEARNER tags the request, on any rung", async () => {
    const res = await POST(request({ organizationId: "org_b" }));
    expect(res.status).toBe(201);
  });
});

describe("the other doors call the same rule", async () => {
  const { readFileSync } = await vi.importActual<typeof import("fs")>("fs");
  it.each([
    "lib/payments/checkout/revalidate.ts",
    "app/api/trials/route.ts",
    "app/api/scheduling/backup-interest/route.ts",
    "app/api/scheduling/request-for-approval/route.ts",
  ])("%s", (rel) => {
    expect(readFileSync(rel, "utf8")).toMatch(/assertNotSelfBooking\(/);
  });
});
