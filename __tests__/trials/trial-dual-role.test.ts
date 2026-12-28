/**
 * @vitest-environment node
 */

/**
 * Trial create decides the buyer by the learner profile, never the global
 * role; nobody trials their own plan; only LEARNER memberships tag an org;
 * and the expert's open-request cap is counted and written under its lock.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const session = vi.hoisted(() => ({
  user: {
    id: "u-dual",
    role: "EXPERT",
    learnerProfileId: "cee-dual" as string | undefined,
    expertProfileId: "cp-dual",
  },
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session }),
}));
vi.mock("../../lib/rate-limit", () => ({
  trialRequestRefusal: async () => null,
  spendTrialRequest: async () => undefined,
}));
vi.mock("../../lib/booking/participants", () => ({
  recordParticipants: vi.fn(),
}));
vi.mock("../../lib/trials/book-trial", async () =>
  (
    await vi.importActual<typeof import("../fixtures/trial-request-mocks")>(
      "../fixtures/trial-request-mocks",
    )
  ).bookTrialModule(),
);
vi.mock("../../lib/trials/schedule-notices", async () =>
  (
    await vi.importActual<typeof import("../fixtures/trial-request-mocks")>(
      "../fixtures/trial-request-mocks",
    )
  ).scheduleNoticesModule(),
);
vi.mock("../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("../fixtures/trial-request-mocks")>(
      "../fixtures/trial-request-mocks",
    )
  ).flushNotificationsModule(),
);
vi.mock("../../lib/payments/operations/approval-payment", () => ({
  createApprovalPaymentIntent: vi.fn(),
}));
vi.mock("../../lib/trials/pay-link", () => ({
  persistTrialPayLink: vi.fn(),
}));

const lock = vi.hoisted(() => ({
  busy: false,
  events: [] as string[],
}));
vi.mock("../../utils/appointmentlock", () => {
  class RequestCapBusyError extends Error {
    readonly httpStatus = 409 as const;
    readonly retryAfterSeconds = 5;
    readonly code = "REQUEST_CAP_BUSY" as const;
  }
  class BookingLockUnavailableError extends Error {
    readonly httpStatus = 503;
  }
  return {
    RequestCapBusyError,
    BookingLockUnavailableError,
    requestLockBudget: () => ({}),
    renewRequestCap: vi.fn(async () => undefined),
    lockRequestCap: vi.fn(async (cp: string) => {
      if (lock.busy) throw new RequestCapBusyError("busy");
      lock.events.push(`lock:${cp}`);
      return { key: `request-cap:${cp}` };
    }),
    unlockRequestCap: vi.fn(async () => {
      lock.events.push("unlock");
    }),
  };
});

const state = vi.hoisted(() => ({
  planOwner: "cp-other",
  maxOpenRequests: null as number | null,
  /** The expert's row as the share-locked read finds it; null reads as no row. */
  lockedSettings: null as {
    isAcceptingRequests: boolean;
    maxOpenRequests: number | null;
  } | null,
  openRequests: 0,
  learnerMembership: true as boolean,
  /** The caller's learner profile id; null until the first booking creates one. */
  ownLearnerProfile: "cee-dual" as string | null,
}));
const learnerUpsert = vi.hoisted(() =>
  vi.fn(async () => {
    state.ownLearnerProfile = "cee-new";
    return { id: "cee-new" };
  }),
);
const trialCreate = vi.hoisted(() =>
  vi.fn(async () => {
    lock.events.push("create");
    return {
      id: "trial-1",
      status: "PENDING",
      appointmentId: null,
      learnerProfile: { user: { name: "Dual" } },
      expertProfile: { user: { id: "u-other", name: "Other" } },
    };
  }),
);
const membershipFindFirst = vi.hoisted(() =>
  vi.fn(async ({ where }: { where: { role?: string } }) =>
    where.role === "LEARNER" && state.learnerMembership ? { id: "m-1" } : null,
  ),
);
vi.mock("../../lib/prisma", () => {
  const count = vi.fn(async () => state.openRequests);
  const tx = {
    // The expert's request-cap advisory lock.
    $executeRaw: vi.fn(async () => 0),
    // The expert-standing read under a share lock; no row reads as standing.
    $queryRaw: vi.fn(async () =>
      state.lockedSettings
        ? [
            {
              verificationStatus: "VERIFIED",
              deletedAt: null,
              bookingMode: "INSTANT",
              // The same double answers the learner's account read.
              closing: false,
              ...state.lockedSettings,
            },
          ]
        : [],
    ),
    appointment: { create: vi.fn() },
    trial: {
      create: (...a: unknown[]) => trialCreate(...(a as [])),
      count: vi.fn(async () => 0),
    },
    consultation: { count },
    mentorship: { count: vi.fn(async () => 0) },
  };
  return {
    __esModule: true,
    default: {
      trial: { findFirst: vi.fn(async () => null) },
      expertProfile: { findUnique: vi.fn(async () => null) },
      orgMembership: {
        findFirst: (...a: unknown[]) =>
          membershipFindFirst(...(a as [{ where: { role?: string } }])),
      },
      mentorshipPlan: {
        findUnique: vi.fn(async function () {
          return {
            id: "plan-1",
            title: "Mentorship",
            expertProfileId: state.planOwner,
            trialEnabled: true,
            trialDurationMinutes: 30,
            trialPricePaise: 0,
            status: "PUBLISHED",
            visibility: "PUBLIC",
            organizationId: null,
            archivedAt: null,
            expertProfile: {
              id: state.planOwner,
              isAcceptingRequests: true,
              verificationStatus: "VERIFIED",
              deletedAt: null,
              maxOpenRequests: state.maxOpenRequests,
              user: { id: "u-other", name: "Other" },
            },
          };
        }),
      },
      learnerProfile: {
        // By user: ensureLearnerProfile's read; by id: the route's own read.
        findUnique: vi.fn(
          async ({ where }: { where: { userId?: string; id?: string } }) => {
            if (where.userId) {
              return state.ownLearnerProfile
                ? { id: state.ownLearnerProfile }
                : null;
            }
            return { user: { id: "u-dual", name: "Dual", image: null } };
          },
        ),
        upsert: (...a: unknown[]) => learnerUpsert(...(a as [])),
      },
      // The back-office refusal reads the caller's role before a profile write.
      user: {
        findUnique: vi.fn(async function () {
          return { role: "USER" };
        }),
      },
      $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
    },
  };
});

import { NextRequest } from "next/server";
import { POST } from "../../app/api/trials/route";
import { trialCreateBody } from "../../lib/booking/picked-time";

const pickStart = new Date(
  Math.ceil((Date.now() + 3 * 86_400_000) / 3_600_000) * 3_600_000,
);
const pickedSlot = {
  startsAt: pickStart.toISOString(),
  endsAt: new Date(pickStart.getTime() + 30 * 60_000).toISOString(),
};

const post = (body: Record<string, unknown> = {}) =>
  POST(
    new NextRequest("http://localhost/api/trials", {
      method: "POST",
      body: JSON.stringify({
        learnerProfileId: "cee-dual",
        expertProfileId: state.planOwner,
        mentorshipPlanId: "plan-1",
        slot: pickedSlot,
        ...body,
      }),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  session.user.role = "EXPERT";
  session.user.expertProfileId = "cp-dual";
  state.planOwner = "cp-other";
  state.maxOpenRequests = null;
  state.lockedSettings = null;
  state.openRequests = 0;
  state.learnerMembership = true;
  state.ownLearnerProfile = "cee-dual";
  session.user.learnerProfileId = "cee-dual";
  lock.busy = false;
  lock.events = [];
});

it("an EXPERT-role user with a learner profile can request a trial from another expert", async () => {
  const res = await post();
  expect(res.status).toBe(201);
  expect(trialCreate).toHaveBeenCalled();
});

it("an ORG_WORKSPACE-role user is gated on the learner profile too", async () => {
  session.user.role = "ORG_WORKSPACE";
  expect((await post()).status).toBe(201);
});

it("naming someone else's learner profile is still forbidden", async () => {
  const res = await post({ learnerProfileId: "cee-someone-else" });
  expect(res.status).toBe(403);
  expect(trialCreate).not.toHaveBeenCalled();
});

it("a user cannot trial their own plan: 409 SELF_BOOKING, nothing written", async () => {
  state.planOwner = "cp-dual";
  const res = await post();
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("SELF_BOOKING");
  expect(trialCreate).not.toHaveBeenCalled();
  expect(lock.events).toEqual([]);
});

it("tags an org only through a LEARNER membership", async () => {
  state.learnerMembership = false;
  const res = await post({ organizationId: "org-b" });
  expect(res.status).toBe(403);
  expect((await res.json()).code).toBe("ORG_LEARNER_REQUIRED");
  expect(membershipFindFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ persona: "LEARNER", status: "ACTIVE" }),
    }),
  );
  expect(trialCreate).not.toHaveBeenCalled();
});

it("counts and creates under the expert's request-cap lock, then releases it", async () => {
  state.maxOpenRequests = 5;
  state.openRequests = 1;
  expect((await post()).status).toBe(201);
  expect(lock.events).toEqual(["lock:cp-other", "create", "unlock"]);
});

it("refuses at the cap with 409 EXPERT_AT_CAPACITY and still releases the lock", async () => {
  state.maxOpenRequests = 1;
  state.openRequests = 1;
  const res = await post();
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("EXPERT_AT_CAPACITY");
  expect(trialCreate).not.toHaveBeenCalled();
  expect(lock.events).toEqual(["lock:cp-other", "unlock"]);
});

it("decides on the expert's settings as the locked read finds them: a cap lowered or a pause committed while the request waited refuses it", async () => {
  state.maxOpenRequests = 5;
  state.openRequests = 1;
  state.lockedSettings = { isAcceptingRequests: true, maxOpenRequests: 1 };
  const capped = await post();
  expect(capped.status).toBe(409);
  expect((await capped.json()).code).toBe("EXPERT_AT_CAPACITY");

  state.lockedSettings = { isAcceptingRequests: false, maxOpenRequests: null };
  const paused = await post();
  expect(paused.status).toBe(409);
  expect((await paused.json()).code).toBe("NOT_ACCEPTING_BOOKINGS");
  expect(trialCreate).not.toHaveBeenCalled();
});

it("a busy cap lock answers 409 REQUEST_CAP_BUSY with a retry hint", async () => {
  lock.busy = true;
  const res = await post();
  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body.code).toBe("REQUEST_CAP_BUSY");
  expect(body.retryAfter).toBe(5);
  expect(trialCreate).not.toHaveBeenCalled();
});

describe("an expert's first trial, before any learner profile exists", () => {
  // The body MentorshipTrialStep sends when the profile read answers 404.
  const firstTrial = (extra: Record<string, unknown> = {}) => {
    const { learnerProfileId: _omitted, ...body } = trialCreateBody({
      learnerProfileId: "unused",
      expertProfileId: state.planOwner,
      mentorshipPlanId: "plan-1",
      pick: pickedSlot,
    });
    return POST(
      new NextRequest("http://localhost/api/trials", {
        method: "POST",
        body: JSON.stringify({ ...body, ...extra }),
      }),
    );
  };

  beforeEach(() => {
    session.user.learnerProfileId = undefined;
    state.ownLearnerProfile = null;
  });

  it("creates the caller's own learner profile and books the trial on it", async () => {
    const res = await firstTrial();
    expect(res.status).toBe(201);
    expect(learnerUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "u-dual" } }),
    );
    expect(trialCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ learnerProfileId: "cee-new" }),
    });
  });

  it("still refuses the caller's own plan, and creates no profile for it", async () => {
    state.planOwner = "cp-dual";
    const res = await firstTrial();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("SELF_BOOKING");
    expect(learnerUpsert).not.toHaveBeenCalled();
  });

  it("refuses an org tag without a LEARNER membership before creating any profile", async () => {
    state.learnerMembership = false;
    const res = await firstTrial({ organizationId: "org-b" });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("ORG_LEARNER_REQUIRED");
    expect(learnerUpsert).not.toHaveBeenCalled();
    expect(trialCreate).not.toHaveBeenCalled();
  });

  it("refuses a back-office caller that names no learner profile", async () => {
    session.user.role = "STAFF";
    const res = await firstTrial();
    expect(res.status).toBe(400);
    expect(learnerUpsert).not.toHaveBeenCalled();
    expect(trialCreate).not.toHaveBeenCalled();
  });
});
