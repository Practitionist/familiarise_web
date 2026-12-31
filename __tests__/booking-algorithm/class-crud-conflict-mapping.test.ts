/**
 * @vitest-environment node
 */

/**
 * The class crud-with-plan arms must answer 409 for a slot overlap and 400 for
 * a frozen schedule — not 500.
 *
 * The webinar arms have mapped 23P01 (`occurrence_no_confirmed_overlap`) to a 409
 * since #784, but the class arms fell through to the generic catch, so a
 * expert who double-booked themselves got "An error occurred" and a Sentry
 * page. The class POST was also the last crud-with-plan transaction still
 * running at Read Committed, which is what let the overlapping write reach the
 * constraint at all.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const mockTx = {
  chatChannelDirtyMark: { createMany: vi.fn() },
  classPlan: { create: vi.fn(), update: vi.fn() },
  class: { create: vi.fn(), update: vi.fn(), findUnique: vi.fn() },
  classContent: { deleteMany: vi.fn() },
  appointment: {
    findMany: vi.fn().mockResolvedValue([]),
    findUnique: vi.fn().mockResolvedValue({ id: "apt-1" }),
  },
  appointmentParticipant: { count: vi.fn().mockResolvedValue(0) },
  collaborator: { findMany: vi.fn().mockResolvedValue([]) },
  appointmentOccurrence: {
    findFirst: vi.fn().mockResolvedValue(null),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
};

const transaction = vi.hoisted(() => vi.fn());

// The purge helpers revalidate the programs tag, which needs a Next request scope.
vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (...args: unknown[]) => transaction(...args),
    expertProfile: { findFirst: vi.fn(), findUnique: vi.fn() },
    classPlan: { findUnique: vi.fn() },
    class: { findFirst: vi.fn() },
    payment: { count: vi.fn() },
    // The PATCH's slot batch reads the live sessions and the accepted co-hosts.
    appointmentOccurrence: { findMany: vi.fn().mockResolvedValue([]) },
    collaborator: { findMany: vi.fn().mockResolvedValue([]) },
    orgMembership: { count: vi.fn().mockResolvedValue(0) },
  },
}));

vi.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: vi.fn().mockResolvedValue({ user: { id: "user-1" } }),
}));

vi.mock("../../lib/verification", () => ({
  __esModule: true,
  checkExpertVerification: vi
    .fn()
    .mockResolvedValue({ isVerified: true, status: "VERIFIED" }),
}));

// schemas/plans pulls `bad-words` (ESM-only) in through utils/contentValidation
// at import time; the profanity/gibberish refinements are not what this test
// pins, so boundary-mock them rather than transform node_modules.
vi.mock("../../utils/contentValidation", () => ({
  __esModule: true,
  hasDuplicates: () => false,
  containsGibberish: () => false,
  containsProfanity: () => false,
  isProfanityFree: () => true,
  isMeaningfulText: () => true,
  validateSensibleContent: () => true,
  cleanProfanity: (text: string) => text,
}));

vi.mock("../../lib/topics", () => ({
  __esModule: true,
  findOrCreateTopics: vi.fn().mockResolvedValue(["topic-1"]),
  transformNestedPlanTopics: vi.fn((row: unknown) => row),
}));

import "../fixtures/host-time-locks-free";
import { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { POST, PATCH } from "@/app/api/bookings/classes/crud-with-plan/route";

const base = prisma as unknown as Record<string, Record<string, Mock>>;

/** Prisma's unmodelled-constraint shape: no `.code`, SQLSTATE in the message. */
function exclusionViolation(): Error {
  return new Error(
    'ERROR: conflicting key value violates exclusion constraint "occurrence_no_confirmed_overlap" (23P01)',
  );
}

const VALID_POST_BODY = {
  expertProfileId: "cp-1",
  title: "Advanced Pottery",
  description: "A long enough description to satisfy the plan schema rules.",
  durationInMonths: 1,
  pricePaise: 200_000,
  priceCurrency: "INR",
  maxParticipants: 10,
  language: "English",
  level: "BEGINNER",
  sessionsPerWeek: 1,
  sessionDurationInHours: 1,
  topics: ["pottery"],
  learningOutcomes: ["Throw a bowl"],
  // Far enough ahead to clear the one-hour lead whenever the suite runs.
  startDate: "2031-03-03T10:00:00.000Z",
  classContents: [
    { title: "Week one", description: "Wedging clay", hoursAllotted: 1 },
  ],
};

function request(body: unknown) {
  return {
    json: async () => body,
  } as unknown as Parameters<typeof POST>[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  mockTx.appointmentParticipant.count.mockReset().mockResolvedValue(0);
  mockTx.collaborator.findMany.mockReset().mockResolvedValue([]);
  mockTx.appointment.findMany.mockReset().mockResolvedValue([]);
  transaction.mockReset();
  transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
    callback(mockTx),
  );
  base.expertProfile.findFirst.mockResolvedValue({
    id: "cp-1",
    userId: "user-1",
    user: { timezone: "Asia/Kolkata" },
  });
  mockTx.classPlan.create.mockResolvedValue({
    id: "plan-1",
    title: "Advanced Pottery",
    topics: [],
    classContents: [],
    expertProfile: { id: "cp-1" },
    faqs: [],
  });
});

describe("#784 — class POST maps an overlap to 409", () => {
  it("returns 409 when the session write trips occurrence_no_confirmed_overlap", async () => {
    mockTx.class.create.mockRejectedValue(exclusionViolation());

    const response = await POST(request(VALID_POST_BODY));

    expect(response.status).toBe(409);
    const payload = await response.json();
    expect(payload.error).toMatch(/conflicts with another confirmed session/i);
  });

  it("runs the create transaction at Serializable", async () => {
    mockTx.class.create.mockResolvedValue({
      id: "class-1",
      classPlan: { topics: [], classContents: [] },
      appointments: [],
    });

    await POST(request(VALID_POST_BODY));

    expect(transaction).toHaveBeenCalled();
    const options = transaction.mock.calls[0][1];
    expect(options.isolationLevel).toBe("Serializable");
  });

  it("retries the transaction on a P2034 serialization abort", async () => {
    const abort = new Prisma.PrismaClientKnownRequestError("write conflict", {
      code: "P2034",
      clientVersion: "7.7.0",
    });
    transaction
      .mockRejectedValueOnce(abort)
      .mockImplementation(async (callback: (tx: unknown) => unknown) =>
        callback(mockTx),
      );
    mockTx.class.create.mockResolvedValue({
      id: "class-1",
      classPlan: { topics: [], classContents: [] },
      appointments: [],
    });

    const response = await POST(request(VALID_POST_BODY));

    expect(response.status).toBe(201);
    expect(transaction).toHaveBeenCalledTimes(2);
  });
});

describe("class POST stores the first session the expert picked", () => {
  it("saves the second of London's two 01:30s as picked", async () => {
    base.expertProfile.findFirst.mockResolvedValue({
      id: "cp-1",
      userId: "user-1",
      user: { timezone: "Europe/London" },
    });
    mockTx.class.create.mockResolvedValue({
      id: "class-1",
      classPlan: { topics: [], classContents: [] },
      appointment: null,
    });
    // London repeats 01:00–02:00 on Sun 26 Oct 2031; 01:30Z is the second 01:30 (GMT).
    const picked = "2031-10-26T01:30:00.000Z";

    const response = await POST(
      request({ ...VALID_POST_BODY, startDate: picked }),
    );

    expect(response.status).toBe(201);
    const { data } = mockTx.class.create.mock.calls[0][0];
    const starts = data.appointment.create.occurrences.create.map(
      (o: { startsAt: Date }) => o.startsAt.toISOString(),
    );
    expect(data.schedulingPeriodStartsAt.toISOString()).toBe(picked);
    expect(starts[0]).toBe(picked);
    expect(starts).toHaveLength(4);
  });
});

describe("#627/#784 — class PATCH maps its two rejections", () => {
  const patchBody = {
    id: "plan-1",
    classId: "class-1",
    startDate: "2026-04-06T10:00:00.000Z",
  };

  beforeEach(() => {
    base.classPlan.findUnique.mockResolvedValue({
      id: "plan-1",
      expertProfileId: "cp-1",
      expertProfile: { id: "cp-1", userId: "user-1" },
      topics: [],
      classContents: [],
      classes: [],
      sessionsPerWeek: 1,
      durationInMonths: 1,
      sessionDurationInHours: 1,
      pricePaise: 200_000,
      totalSessions: 4,
      screenShare: "P720",
    });
    base.class.findFirst.mockResolvedValue({
      id: "class-1",
      schedulingPeriodStartsAt: new Date("2026-03-02T10:00:00.000Z"),
      schedulingPeriodEndsAt: new Date("2026-04-02T10:00:00.000Z"),
    });
    mockTx.classPlan.update.mockResolvedValue({
      id: "plan-1",
      topics: [],
      classContents: [],
      classes: [],
      expertProfile: { id: "cp-1", userId: "user-1" },
    });
    mockTx.class.findUnique.mockResolvedValue({
      id: "class-1",
      schedulingPeriodStartsAt: new Date("2026-03-02T10:00:00.000Z"),
      schedulingPeriodEndsAt: new Date("2026-04-02T10:00:00.000Z"),
    });
    mockTx.class.update.mockResolvedValue({
      id: "class-1",
      classPlan: { topics: [], classContents: [] },
      appointments: [],
    });
  });

  it("returns 400 when a sold class's scheduling period is moved", async () => {
    // Read inside the transaction, so a seat cannot land between.
    mockTx.appointmentParticipant.count.mockResolvedValue(1);

    const response = await PATCH(request(patchBody));

    expect(response.status).toBe(400);
    const payload = await response.json();
    expect(payload.error).toMatch(/Use Move on the booking page/);
    // The move never reached the class row.
    expect(mockTx.class.update).not.toHaveBeenCalled();
  });

  it("returns 409 when the update trips occurrence_no_confirmed_overlap", async () => {
    mockTx.class.update.mockRejectedValue(exclusionViolation());

    const response = await PATCH(request(patchBody));

    expect(response.status).toBe(409);
    const payload = await response.json();
    expect(payload.error).toMatch(/conflicts with another confirmed session/i);
  });

  it("loads the classId only within the edited plan and 404s otherwise", async () => {
    base.class.findFirst.mockResolvedValue(null);

    const response = await PATCH(request(patchBody));

    expect(response.status).toBe(404);
    expect(base.class.findFirst).toHaveBeenCalledWith({
      where: { id: "class-1", classPlanId: "plan-1" },
    });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("403s a move to a profile owned by another user without writing", async () => {
    base.expertProfile.findUnique.mockResolvedValue({ userId: "user-2" });

    const response = await PATCH(
      request({ ...patchBody, expertProfileId: "cp-other" }),
    );

    expect(response.status).toBe(403);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("allows a move to another profile the caller owns", async () => {
    base.expertProfile.findUnique.mockResolvedValue({ userId: "user-1" });

    const response = await PATCH(
      request({ ...patchBody, expertProfileId: "cp-2" }),
    );

    expect(response.status).not.toBe(403);
    expect(transaction).toHaveBeenCalled();
  });

  it("skips the ownership lookup when the profile is unchanged", async () => {
    base.expertProfile.findUnique.mockClear();

    const response = await PATCH(
      request({ ...patchBody, expertProfileId: "cp-1" }),
    );

    expect(response.status).not.toBe(403);
    expect(base.expertProfile.findUnique).not.toHaveBeenCalled();
  });
});

describe("class POST start time", () => {
  it("answers 400 for a start off the half-hour grid and creates nothing", async () => {
    const res = await POST(
      request({ ...VALID_POST_BODY, startDate: "2031-03-03T10:10:00.000Z" }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "EVENT_TIME_INVALID" });
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe("class PATCH on an organisation's plan", () => {
  it("refuses a named expert who is no longer an active member", async () => {
    base.classPlan.findUnique.mockResolvedValue({
      id: "plan-1",
      organizationId: "org-1",
      expertProfileId: "cp-1",
      expertProfile: { id: "cp-1", userId: "user-1" },
    });

    const response = await PATCH(request({ id: "plan-1", title: "Renamed" }));

    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("NOT_ACTIVE_ORG_EXPERT");
    expect(base.orgMembership.count).toHaveBeenCalledWith({
      where: {
        organizationId: "org-1",
        expertProfileId: "cp-1",
        status: "ACTIVE",
        persona: "EXPERT",
      },
    });
    expect(transaction).not.toHaveBeenCalled();
  });
});
