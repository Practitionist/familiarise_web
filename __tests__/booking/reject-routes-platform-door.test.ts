/**
 * @vitest-environment node
 */

/**
 * The request status routes refuse an operator who is not a party with
 * PLATFORM_CANCEL_DOOR_REQUIRED, on every status, before anything is written;
 * an operator who is the expert still acts as the expert. The expert named on
 * an organisation's plan answers requests only while its active expert. The
 * detail GET shows a non-party STAFF user the requester in the public shape only.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import "../fixtures/booking-patch-edges";
import { NextRequest } from "next/server";

const ID = vi.hoisted(() => "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d");
const user = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const mockTransaction = vi.hoisted(() =>
  vi.fn(async () => {
    throw new Error("stop after the door");
  }),
);
const LEARNER_ONLY = vi.hoisted(() => ({
  aboutMe: "Private",
  goals: "Private",
}));
// The organisation that owns the plan, and whether its named expert is still active there.
const planOwner = vi.hoisted(() => ({
  organizationId: null as string | null,
  activeExperts: 0,
}));
const mockActiveExpertCount = vi.hoisted(() =>
  vi.fn(async () => planOwner.activeExperts),
);
const party = vi.hoisted(() => () => ({
  organizationId: planOwner.organizationId,
  expertProfile: { id: "cp-1", user: { id: "u-expert" } },
}));
const requestRow = vi.hoisted(() => () => ({
  id: ID,
  requestedById: "cee-1",
  requestedBy: {
    id: "cee-1",
    userId: "u-learner",
    ...LEARNER_ONLY,
    user: { id: "u-learner", name: "Priya", email: "p@x.test", image: null },
  },
  consultationPlan: party(),
  mentorshipPlan: party(),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    consultation: {
      findUnique: vi.fn(async () => requestRow()),
      findUniqueOrThrow: vi.fn(async () => requestRow()),
      // Everyone here is tied to the request; a stranger is in stranger-requests.db.test.ts.
      findFirst: async () => ({ id: "tied" }),
    },
    mentorship: {
      findUnique: vi.fn(async () => requestRow()),
      findFirst: async () => ({ id: "tied" }),
    },
    orgMembership: { count: () => mockActiveExpertCount() },
    $transaction: (...a: unknown[]) => mockTransaction(...(a as [])),
  },
}));
vi.mock("../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("../fixtures/route-auth-mock")>(
      "../fixtures/route-auth-mock",
    )
  ).routeAuthMock(() => user.current),
);
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import {
  GET as readConsultation,
  PATCH as patchConsultation,
} from "../../app/api/bookings/consultations/[consultationId]/route";
import { PATCH as patchConsultationList } from "../../app/api/bookings/consultations/route";
import { PATCH as patchMentorship } from "../../app/api/bookings/mentorships/[mentorshipId]/route";
import { PATCH as patchMentorshipList } from "../../app/api/bookings/mentorships/route";

const patch = (url: string, body: unknown) =>
  new NextRequest(url, { method: "PATCH", body: JSON.stringify(body) });
const params = (key: string) => ({ params: Promise.resolve({ [key]: ID }) });

const routes = (status: "REJECTED" | "APPROVED") => ({
  "consultation detail": () =>
    patchConsultation(
      patch(`http://localhost/api/bookings/consultations/${ID}`, { status }),
      params("consultationId") as never,
    ),
  "mentorship detail": () =>
    patchMentorship(
      patch(`http://localhost/api/bookings/mentorships/${ID}`, { status }),
      params("mentorshipId") as never,
    ),
  ...(status === "REJECTED"
    ? {
        "consultation list": () =>
          patchConsultationList(
            patch("http://localhost/api/bookings/consultations", {
              id: ID,
              status,
            }),
          ),
        "mentorship list": () =>
          patchMentorshipList(
            patch("http://localhost/api/bookings/mentorships", {
              id: ID,
              status,
            }),
          ),
      }
    : {}),
});

const operator = (role: string, expertProfileId: string | null = null) => ({
  id: "u-ops",
  role,
  expertProfileId,
  learnerProfileId: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  planOwner.organizationId = null;
  planOwner.activeExperts = 0;
});

describe.each(["REJECTED", "APPROVED"] as const)("status %s", (status) => {
  describe.each(Object.entries(routes(status)))("on the %s", (_name, run) => {
    it.each(["ADMIN", "STAFF"])(
      "refuses %s who is not a party, before any write",
      async (role) => {
        user.current = operator(role);
        const res = await run();
        expect(res.status).toBe(403);
        expect((await res.json()).code).toBe("PLATFORM_CANCEL_DOOR_REQUIRED");
        expect(mockTransaction).not.toHaveBeenCalled();
      },
    );

    it("lets staff who are the expert act as the expert", async () => {
      user.current = operator("STAFF", "cp-1");
      const res = await run();
      expect(res.status).not.toBe(403);
      expect(mockActiveExpertCount).not.toHaveBeenCalled();
    });

    it("refuses the expert named on an organisation's plan once no longer its active expert, before any write", async () => {
      planOwner.organizationId = "org-1";
      user.current = operator("EXPERT", "cp-1");
      const res = await run();
      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/you are a participant in$/);
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it("lets the expert named on an organisation's plan act while its active expert", async () => {
      planOwner.organizationId = "org-1";
      planOwner.activeExperts = 1;
      user.current = operator("EXPERT", "cp-1");
      const res = await run();
      expect(res.status).not.toBe(403);
      expect(mockActiveExpertCount).toHaveBeenCalledTimes(1);
    });
  });
});

describe("the consultation detail read", () => {
  const requester = async () =>
    (
      await (
        await readConsultation(
          new NextRequest(`http://localhost/api/bookings/consultations/${ID}`),
          params("consultationId") as never,
        )
      ).json()
    ).data.requestedBy;

  it("shows a non-party STAFF user the public shape", async () => {
    user.current = operator("STAFF");
    expect(await requester()).toEqual({
      id: "cee-1",
      userId: "u-learner",
      user: { id: "u-learner", name: "Priya", image: null },
    });
  });

  it.each([
    ["ADMIN", operator("ADMIN")],
    ["staff who are the expert", operator("STAFF", "cp-1")],
  ])("shows %s the whole requester", async (_who, caller) => {
    user.current = caller;
    expect(await requester()).toMatchObject(LEARNER_ONLY);
  });
});
