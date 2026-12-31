/**
 * @vitest-environment node
 */

// Invariant: the expert Home read fetches only what Home renders, keeps at
// most poolLimit() reads in flight (1 on a one-connection pool), and draws
// "this month" on the expert's own clock.

import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: { findUnique: vi.fn() },
    appointmentOccurrence: {
      findMany: vi.fn(),
      count: vi.fn(),
      groupBy: vi.fn(),
    },
    appointment: { findMany: vi.fn() },
    consultation: { findMany: vi.fn(), count: vi.fn() },
    mentorship: { findMany: vi.fn(), count: vi.fn() },
    trial: { count: vi.fn(), groupBy: vi.fn() },
    expertEarnings: {
      count: vi.fn(),
      groupBy: vi.fn(),
      aggregate: vi.fn(),
    },
    expertReview: { aggregate: vi.fn(), count: vi.fn() },
    collaborator: { count: vi.fn() },
    rescheduleRequest: { findMany: vi.fn() },
    appointmentDocument: { count: vi.fn() },
    bookingStatusHistory: { findMany: vi.fn() },
    systemEvent: { findMany: vi.fn() },
  },
}));

import prisma from "@/lib/prisma";
import { getExpertDashboard } from "@/lib/data/expert-dashboard";

const m = prisma as unknown as Record<string, Record<string, Mock>>;
const NOW = new Date("2026-10-31T20:00:00Z"); // 1 Nov 01:30 in Kolkata

let inFlight = 0;
let peak = 0;
/** Every mocked read takes a tick and records how many overlap. */
function slow<T>(value: T) {
  return vi.fn(async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return value;
  });
}

/** A verified, fully configured expert: the setup checklist has nothing left. */
const SET_UP_PROFILE = {
  description: "A".repeat(40),
  headline: "Senior engineer and mentor",
  experience: 8,
  verificationStatus: "VERIFIED",
  scheduleType: "WEEKLY",
  taxInfo: {
    panLast4: "1234",
    panHolderName: "Asha Rao",
    gstin: null,
    taxEntityType: "INDIVIDUAL",
    isIndianResident: true,
  },
  payoutAccounts: [{ isVerified: true, nameCheck: "MATCHED" }],
  _count: {
    subDomains: 1,
    tags: 0,
    availabilityWindowsWeekly: 3,
    availabilityWindowsCustom: 0,
    consultationPlans: 1,
    mentorshipPlans: 0,
    webinarPlans: 0,
    classPlans: 0,
    digitalProducts: 0,
  },
};
const SET_UP_USER = {
  image: "x.png",
  profileDisplayImage: null,
  _count: { workExperiences: 1 },
};

const ORIGINAL_POOL = process.env.PG_POOL_MAX;
beforeEach(() => {
  inFlight = 0;
  peak = 0;
  process.env.PG_POOL_MAX = "1";
  const values: Record<string, Record<string, unknown>> = {
    expertProfile: {
      findUnique: {
        publishedRating: null,
        ratedReviewerCount: 0,
        ...SET_UP_PROFILE,
        user: { timezone: "Asia/Kolkata", ...SET_UP_USER },
      },
    },
    appointmentOccurrence: { findMany: [], count: 3, groupBy: [] },
    appointment: { findMany: [] },
    consultation: { findMany: [], count: 1 },
    mentorship: { findMany: [], count: 0 },
    trial: { count: 0, groupBy: [] },
    expertEarnings: { count: 0, groupBy: [], aggregate: {} },
    expertReview: { aggregate: {}, count: 2 },
    collaborator: { count: 1 },
    rescheduleRequest: { findMany: [] },
    appointmentDocument: { count: 0 },
    bookingStatusHistory: { findMany: [] },
    systemEvent: { findMany: [] },
  };
  for (const [model, methods] of Object.entries(values)) {
    for (const [method, value] of Object.entries(methods)) {
      m[model][method] = slow(value);
    }
  }
});
afterAll(() => {
  process.env.PG_POOL_MAX = ORIGINAL_POOL;
});

describe("expert Home loader", () => {
  it("returns exactly the fields Home renders", async () => {
    const payload = await getExpertDashboard("cp-1", NOW);
    expect(Object.keys(payload).sort()).toEqual([
      "appointments",
      "clientBookings",
      "financialSummary",
      "needsYou",
      "orgSessions",
      "payoutSetup",
      "performanceSnapshot",
      "responseRate",
      "sessionsDelivered",
    ]);
    // The requests number rides NeedsYou: the badge's own count.
    expect(payload.needsYou?.requestsToAnswer).toBe(1);
    expect(payload.needsYou?.collabInvites).toBe(1);
    expect(payload.needsYou?.reviewsToReply).toBe(2);
  });

  it("adds the setup checklist only while a step is open", async () => {
    const incomplete = {
      ...SET_UP_PROFILE,
      verificationStatus: "UNDER_REVIEW",
    };
    m.expertProfile.findUnique = slow({
      ...incomplete,
      user: { timezone: "Asia/Kolkata", ...SET_UP_USER },
    });
    const payload = await getExpertDashboard("cp-1", NOW);
    expect(
      payload.firstRun?.steps.filter((s) => !s.done).map((s) => s.key),
    ).toEqual(["verify"]);
  });

  it("never runs the reads nobody renders", async () => {
    await getExpertDashboard("cp-1", NOW);
    expect(m.expertReview.aggregate).not.toHaveBeenCalled();
    expect(m.expertEarnings.aggregate).not.toHaveBeenCalled();
    expect(m.trial.groupBy).not.toHaveBeenCalled();
    expect(m.appointmentOccurrence.groupBy).not.toHaveBeenCalled();
    expect(m.consultation.findMany).not.toHaveBeenCalled();
    expect(m.mentorship.findMany).not.toHaveBeenCalled();
    // One bounded read finds events below their minimum group; no booking is loaded for display.
    expect(
      m.appointment.findMany.mock.calls.filter(([args]) => !args.take),
    ).toEqual([]);
  });

  it("keeps one read in flight on a one-connection pool", async () => {
    await getExpertDashboard("cp-1", NOW);
    expect(peak).toBe(1);
  });

  it("counts this month's sessions from the 1st in the expert's zone", async () => {
    const payload = await getExpertDashboard("cp-1", NOW);
    const monthCall = m.appointmentOccurrence.count.mock.calls.find(
      ([args]) => args.where.startsAt,
    );
    expect(monthCall?.[0].where.startsAt.gte).toEqual(
      new Date("2026-10-31T18:30:00Z"),
    );
    expect(payload.sessionsDelivered).toEqual({ thisMonth: 3, lifetime: 3 });
  });
});
