/**
 * @vitest-environment node
 */

/**
 * The remaining read-only booking GET reads (trials,
 * consultation lists and detail, the trial checkout page and the
 * availability grid) load their relation trees in one statement. Each case
 * runs the real handler against a recording Prisma stub and asserts the
 * strategy on every call to the target model and method.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { callsTo, resetRecording, rows } from "../fixtures/recording-prisma";

type Caller = {
  id: string;
  role: string;
  expertProfileId?: string;
  learnerProfileId?: string;
};
let mockCaller: Caller;
let mockSessionUser: Caller | null = vi.hoisted(() => null);

vi.mock(
  "@/lib/prisma",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/recording-prisma")>(
        "../fixtures/recording-prisma",
      )
    ).recordingPrismaModule,
);
vi.mock("@/lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("../fixtures/route-auth-mock")>(
      "../fixtures/route-auth-mock",
    )
  ).routeAuthMock(() => mockCaller),
);
vi.mock("@/lib/auth-server", () => ({
  getSession: vi.fn(async () =>
    mockSessionUser ? { user: mockSessionUser } : null,
  ),
}));
vi.mock("@/lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: async () => null,
  calendarLimiter: {},
  eventMutationLimiter: {},
  getClientIp: () => "203.0.113.7",
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  getCurrentScope: () => ({ captureMessage: vi.fn() }),
  getClient: () => null,
}));

import { GET as trialDetail } from "@/app/api/trials/[trialId]/route";
import { GET as trialList } from "@/app/api/trials/route";
import { GET as consultationList } from "@/app/api/bookings/consultations/route";
import { GET as consultationDetail } from "@/app/api/bookings/consultations/[consultationId]/route";
import { GET as availability } from "@/app/api/scheduling/availability-with-allocation/[expertId]/route";
import TrialCheckoutPage from "@/app/checkout/plans/trial/[trialId]/page";

const ID = "11111111-1111-4111-8111-111111111111";
const EXPERT_ID = "22222222-2222-4222-8222-222222222222";
const req = (path: string) => new NextRequest(`http://localhost${path}`);
const params = <K extends string>(key: K) => ({
  params: Promise.resolve({ [key]: ID } as Record<K, string>),
});
const gridParams = (extra = "") =>
  `?startDateInUtc=2026-01-05T00:00:00.000Z&endDateInUtc=2026-01-12T00:00:00.000Z${extra}`;

const learner: Caller = {
  id: "u1",
  role: "LEARNER",
  learnerProfileId: "ce1",
};
const expert: Caller = {
  id: "u2",
  role: "EXPERT",
  expertProfileId: "cp1",
};
const admin: Caller = { id: "u3", role: "ADMIN" };

const expertRow = {
  id: EXPERT_ID,
  deletedAt: null,
  scheduleType: "WEEKLY",
  firstName: "Test",
  availabilityWindowsWeekly: [],
  availabilityWindowsCustom: [],
};

function expectJoinedCalls(model: string, method: string): number {
  const matching = callsTo(model, method);
  expect(matching.length).toBeGreaterThan(0);
  for (const call of matching) {
    expect(call.args).toEqual(
      expect.objectContaining({ relationLoadStrategy: "join" }),
    );
  }
  return matching.length;
}

beforeEach(() => {
  resetRecording();
  mockSessionUser = null;
});

it("trial detail GET reads in one joined statement", async () => {
  mockCaller = learner;
  rows["trial.findUnique"] = {
    id: ID,
    status: "REQUESTED",
    pendingPaymentUrl: null,
    paymentDueAt: null,
    learnerProfileId: "ce1",
    expertProfileId: "cp9",
    learnerProfile: { userId: "u1", user: { id: "u1" } },
    expertProfile: { user: { id: "u2" } },
    mentorshipPlan: {},
    appointment: null,
    convertedToMentorship: null,
  };
  await trialDetail(req("/x"), params("trialId"));
  expect(expectJoinedCalls("trial", "findUnique")).toBeGreaterThan(0);
});

it("trial list GET reads in one joined statement", async () => {
  mockCaller = admin;
  await trialList(req("/api/trials"));
  expect(expectJoinedCalls("trial", "findMany")).toBeGreaterThan(0);
});

it("consultation list GET reads in one joined statement", async () => {
  mockCaller = admin;
  await consultationList(req("/api/bookings/consultations"));
  expect(expectJoinedCalls("consultation", "findMany")).toBeGreaterThan(0);
});

it("consultation detail GET reads in one joined statement", async () => {
  mockCaller = expert;
  rows["consultation.findUniqueOrThrow"] = {
    requestedBy: { id: "ce9" },
    consultationPlan: { expertProfile: { id: "cp1" } },
  };
  await consultationDetail(req("/x"), params("consultationId"));
  expect(
    expectJoinedCalls("consultation", "findUniqueOrThrow"),
  ).toBeGreaterThan(0);
});

it("trial checkout page reads the trial in one joined statement", async () => {
  mockCaller = learner;
  mockSessionUser = null;
  await expect(TrialCheckoutPage(params("trialId"))).rejects.toThrow(
    /NEXT_HTTP_ERROR_FALLBACK;404/,
  );
  expect(expectJoinedCalls("trial", "findUnique")).toBeGreaterThan(0);
});

it("availability grid (host, webinar) reads in joined statements", async () => {
  mockCaller = expert;
  mockSessionUser = {
    id: "owner-1",
    role: "EXPERT",
    expertProfileId: EXPERT_ID,
  };
  rows["expertProfile.findUnique"] = expertRow;
  rows["webinar.findFirst"] = {
    appointment: { id: "appt-1" },
    webinarPlan: { collaborators: [] },
  };
  await availability(
    req(
      `/api/scheduling/availability-with-allocation/${EXPERT_ID}${gridParams(
        `&webinarId=${ID}`,
      )}`,
    ),
    { params: Promise.resolve({ expertId: EXPERT_ID }) },
  );
  expect(expectJoinedCalls("webinar", "findFirst")).toBeGreaterThan(0);
  expect(expectJoinedCalls("appointment", "findMany")).toBeGreaterThan(0);
});

it("availability grid (detail + learner) reads in joined statements", async () => {
  mockCaller = expert;
  mockSessionUser = {
    id: "owner-1",
    role: "EXPERT",
    expertProfileId: EXPERT_ID,
  };
  rows["expertProfile.findUnique"] = expertRow;
  await availability(
    req(
      `/api/scheduling/availability-with-allocation/${EXPERT_ID}${gridParams(
        `&includeAppointmentDetails=true&learnerUserId=owner-1`,
      )}`,
    ),
    { params: Promise.resolve({ expertId: EXPERT_ID }) },
  );
  const matching = callsTo("appointment", "findMany");
  expect(matching.length).toBeGreaterThan(1);
  for (const call of matching) {
    expect(call.args).toEqual(
      expect.objectContaining({ relationLoadStrategy: "join" }),
    );
  }
  return matching.length;
});
