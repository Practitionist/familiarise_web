/**
 * @vitest-environment node
 */

/**
 * STAFF who are not a party read a learner in the public shape on the learner
 * list, the trial read and the consultant appointment rows; ADMIN, the owner
 * and a party read it in full. The consultation read is covered beside its
 * status refusals.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const caller = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const LEARNER_ONLY = {
  aboutMe: "Private",
  goals: "Private",
  careerStage: "STUDENT",
  skillsToDevelop: ["x"],
  budgetPreference: "BUDGET",
  billingStateCode: "29",
};
const requester = () => ({
  id: "cee-1",
  userId: "u-learner",
  ...LEARNER_ONLY,
  user: {
    id: "u-learner",
    name: "Priya",
    email: "priya@x.test",
    image: null,
  },
});
const mockFindMany = vi.hoisted(() => vi.fn());
const mockTrial = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    learnerProfile: { findMany: (...a: unknown[]) => mockFindMany(...a) },
    trial: { findUnique: (...a: unknown[]) => mockTrial(...a) },
  },
}));
vi.mock("../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("../fixtures/route-auth-mock.vt")>(
      "../fixtures/route-auth-mock.vt",
    )
  ).routeAuthMock(() => caller.current),
);
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/novu", () => ({}));
vi.mock("../../lib/email/senders/booking", () => ({}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({}));

import { GET as listLearners } from "../../app/api/user/consultees/route";
import { GET as readTrial } from "../../app/api/trials/[trialId]/route";
import { withPublicRequesterForStaff } from "../../lib/data/consultant-appointments";
import { publicProfileUserSelect } from "../../lib/data/consultant-public";
import type { ConsultantListAppointment } from "../../lib/data/consultant-appointments";

const PUBLIC_REQUESTER = {
  id: "cee-1",
  userId: "u-learner",
  user: { id: "u-learner", name: "Priya", image: null },
};
const as = (role: string, profiles: Record<string, string | null> = {}) => {
  caller.current = {
    id: "u-caller",
    role,
    expertProfileId: null,
    learnerProfileId: null,
    ...profiles,
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  mockFindMany.mockResolvedValue([]);
  mockTrial.mockResolvedValue({
    id: "trial-1",
    learnerProfileId: "cee-1",
    expertProfileId: "cp-1",
    learnerProfile: requester(),
  });
});

describe("the learner list", () => {
  const list = () =>
    listLearners(new NextRequest("http://localhost/api/user/consultees"));

  it("gives STAFF the public profile shape only", async () => {
    as("STAFF");
    await list();
    expect(mockFindMany.mock.calls[0][0]).toMatchObject({
      select: {
        id: true,
        userId: true,
        user: { select: publicProfileUserSelect },
      },
    });
  });

  it("gives ADMIN the whole record", async () => {
    as("ADMIN");
    await list();
    expect(mockFindMany.mock.calls[0][0]).toHaveProperty("include");
  });
});

describe("the trial detail read", () => {
  const trial = async () =>
    (
      await (
        await readTrial(
          new NextRequest("http://localhost/api/trials/trial-1"),
          {
            params: Promise.resolve({ trialId: "trial-1" }),
          },
        )
      ).json()
    ).data.learnerProfile;

  it("shows a non-party STAFF user the public shape", async () => {
    as("STAFF");
    expect(await trial()).toEqual(PUBLIC_REQUESTER);
  });

  it.each([
    ["ADMIN", () => as("ADMIN")],
    [
      "STAFF who is the learner",
      () => as("STAFF", { learnerProfileId: "cee-1" }),
    ],
    ["the expert", () => as("CONSULTANT", { expertProfileId: "cp-1" })],
  ])("shows %s the whole requester", async (_who, become) => {
    become();
    expect(await trial()).toMatchObject(LEARNER_ONLY);
  });
});

describe("the consultant appointments rows", () => {
  const row = {
    consultation: {
      consultationPlan: { expertProfile: { id: "cp-1" } },
      requestedBy: requester(),
    },
    mentorship: null,
  } as unknown as ConsultantListAppointment;

  it("narrow the requester for STAFF who are not a party", () => {
    const seen = withPublicRequesterForStaff(row, { role: "STAFF" });
    expect(seen.consultation?.requestedBy).toEqual(PUBLIC_REQUESTER);
  });

  it("leave a party and ADMIN unchanged", () => {
    expect(
      withPublicRequesterForStaff(row, {
        role: "STAFF",
        expertProfileId: "cp-1",
      }),
    ).toBe(row);
    expect(withPublicRequesterForStaff(row, { role: "ADMIN" })).toBe(row);
  });
});
