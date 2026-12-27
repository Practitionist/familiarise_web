/**
 * @vitest-environment node
 */

/**
 * User 360's readers: the header and Overview are one joined statement, a
 * booking row carries its session time and its seat's amount, and the Expert
 * tab's parts fail one at a time.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockDb = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  appointmentParticipant: { findMany: vi.fn() },
  payment: { findMany: vi.fn() },
  supportCase: { findMany: vi.fn() },
  moderationReport: { findMany: vi.fn() },
  expertTaxInfo: { findUnique: vi.fn() },
  expertEarnings: { groupBy: vi.fn() },
  expertPayout: { findMany: vi.fn() },
  expertProfileVerification: { findMany: vi.fn() },
  payoutAccount: { count: vi.fn() },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockDb;
  },
}));
vi.mock("../../lib/appointments/occurrences", () => ({
  liveOccurrenceWhere: { deletedAt: null },
}));
vi.mock("../../lib/booking/participants", () => ({
  liveParticipant: () => ({
    status: { in: ["HELD", "CONFIRMED", "ATTENDED"] },
  }),
}));
const mockStrikes = vi.hoisted(() => vi.fn());
vi.mock("../../lib/booking/expert-reliability", () => ({
  readOwnStrikes: (...args: unknown[]) => mockStrikes(...args),
}));
const mockCollaborations = vi.hoisted(() => vi.fn());
vi.mock("../../lib/backoffice/collaborations-read", () => ({
  readExpertCollaborations: (...args: unknown[]) => mockCollaborations(...args),
}));
vi.mock("../../lib/payments/tax/pan-verification", () => ({
  personNamesMatch: () => true,
  verifiedPayoutHolderName: async () => "Ravi Kumar",
}));
const mockIssues = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/sentry-issues", () => ({
  findUserIssues: (...args: unknown[]) => mockIssues(...args),
}));
const mockReport = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...args: unknown[]) => mockReport(...args),
}));

import { OPEN_ERASURE_WHERE } from "../../lib/backoffice/queue-predicates";
import { readUser360, readUser360Section } from "../../lib/backoffice/user-360";
import {
  user360BookingsSchema,
  user360ExpertSchema,
} from "../../lib/backoffice/user-360-schemas";
import {
  panReviewVersion,
  REVIEW_VERSION,
} from "../../lib/payments/payouts/review-versions";
import { CASE_OPEN_WHERE } from "../../lib/support/inbox-query";

const NOW = new Date("2026-12-10T06:30:00.000Z");
const AT = new Date("2026-11-16T09:15:00.000Z");

const profileRow = (over: Record<string, unknown> = {}) => ({
  id: "u-1",
  name: "Ravi Kumar",
  email: "ravi@example.test",
  phone: "+919876543210",
  image: null,
  role: "USER",
  onboardingCompleted: true,
  createdAt: AT,
  city: null,
  country: null,
  banned: false,
  banReason: null,
  banExpires: null,
  erasedAt: null,
  expertProfile: { id: "ep-1", headline: null, verificationStatus: "VERIFIED" },
  learnerProfile: null,
  staffProfile: null,
  orgMemberships: [],
  erasureRequests: [],
  payments: [],
  _count: { supportCasesRequested: 0, appointmentParticipations: 0 },
  ...over,
});

beforeEach(() => vi.clearAllMocks());

describe("readUser360", () => {
  it("reads the header and the Overview in one joined statement", async () => {
    mockDb.user.findUnique.mockResolvedValue(
      profileRow({
        erasureRequests: [{ id: "er-1" }],
        payments: [
          {
            id: "pay-1",
            amountPaise: 120_000,
            paymentStatus: "SUCCEEDED",
            createdAt: AT,
          },
        ],
        _count: { supportCasesRequested: 2, appointmentParticipations: 3 },
      }),
    );

    const data = await readUser360("u-1", NOW);

    expect(mockDb.user.findUnique).toHaveBeenCalledTimes(1);
    for (const [model, methods] of Object.entries(mockDb)) {
      if (model === "user") continue;
      for (const method of Object.values(methods)) {
        expect(method).not.toHaveBeenCalled();
      }
    }
    expect(mockIssues).not.toHaveBeenCalled();

    const query = mockDb.user.findUnique.mock.calls[0][0];
    expect(query.relationLoadStrategy).toBe("join");
    expect(query.select._count.select.supportCasesRequested).toEqual({
      where: CASE_OPEN_WHERE,
    });
    expect(
      query.select._count.select.appointmentParticipations.where.appointment
        .occurrences.some.startsAt,
    ).toEqual({ gt: NOW });
    expect(query.select.payments).toMatchObject({
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: 1,
    });
    expect(query.select.erasureRequests.where).toEqual(OPEN_ERASURE_WHERE);

    expect(data?.status).toEqual({ state: "ERASURE_PENDING", until: null });
    expect(data?.overview).toMatchObject({
      openCases: 2,
      upcomingBookings: 3,
      lastPayment: { id: "pay-1", amountPaise: 120_000, currency: "INR" },
    });
    expect(data?.profile).not.toHaveProperty("_count");
  });

  it("answers null for nobody", async () => {
    mockDb.user.findUnique.mockResolvedValue(null);
    expect(await readUser360("u-none", NOW)).toBeNull();
  });
});

describe("the Bookings tab", () => {
  it("names each booking and gives its first session's time, not when it was booked", async () => {
    const sessionAt = new Date("2026-12-24T11:30:00.000Z");
    mockDb.appointmentParticipant.findMany.mockResolvedValue([
      {
        id: "seat-1",
        role: "LEARNER",
        status: "CONFIRMED",
        payment: { amountPaise: 150_000 },
        appointment: {
          id: "appt-1",
          appointmentType: "MENTORSHIP",
          consultation: null,
          mentorship: { mentorshipPlan: { title: "Career sprint" } },
          webinar: null,
          class: null,
          trial: null,
          occurrences: [{ startsAt: sessionAt }],
        },
      },
      {
        id: "seat-2",
        role: "EXPERT",
        status: "HELD",
        payment: null,
        appointment: {
          id: "appt-2",
          appointmentType: "WEBINAR",
          consultation: null,
          mentorship: null,
          webinar: { webinarPlan: { title: "Systems" } },
          class: null,
          trial: null,
          occurrences: [],
        },
      },
    ]);

    const body = user360BookingsSchema.parse(
      await readUser360Section("u-1", "bookings"),
    );

    const query = mockDb.appointmentParticipant.findMany.mock.calls[0][0];
    expect(query.relationLoadStrategy).toBe("join");
    expect(query.take).toBe(10);
    expect(query.select.appointment.select.occurrences).toMatchObject({
      where: { deletedAt: null },
      orderBy: [{ startsAt: "asc" }, { id: "asc" }],
      take: 1,
    });
    expect(body.rows).toEqual([
      {
        id: "seat-1",
        appointmentId: "appt-1",
        title: "Career sprint",
        type: "MENTORSHIP",
        role: "LEARNER",
        status: "CONFIRMED",
        sessionAt: sessionAt.toISOString(),
        amountPaise: 150_000,
        currency: "INR",
      },
      {
        id: "seat-2",
        appointmentId: "appt-2",
        title: "Systems",
        type: "WEBINAR",
        role: "EXPERT",
        status: "HELD",
        sessionAt: null,
        amountPaise: null,
        currency: null,
      },
    ]);
  });
});

describe("the Expert tab", () => {
  const arrange = () => {
    mockDb.user.findUnique.mockResolvedValue({
      name: "Ravi Kumar",
      expertProfile: { id: "ep-1" },
    });
    mockDb.expertEarnings.groupBy.mockResolvedValue([
      { status: "PENDING", _sum: { expertSharePaise: 1_000 } },
      { status: "HELD", _sum: { expertSharePaise: 200 } },
      { status: "READY", _sum: { expertSharePaise: 30 } },
      { status: "BATCHED", _sum: { expertSharePaise: 4 } },
      { status: "PAID", _sum: { expertSharePaise: 50_000 } },
      { status: "REFUNDED", _sum: { expertSharePaise: 999 } },
    ]);
    mockDb.expertPayout.findMany.mockResolvedValue([
      {
        id: "po-1",
        amountPaise: 50_000,
        status: "COMPLETED",
        createdAt: AT,
        processedAt: AT,
      },
    ]);
    mockDb.expertProfileVerification.findMany.mockResolvedValue([]);
    mockDb.expertTaxInfo.findUnique.mockResolvedValue(null);
    mockDb.payoutAccount.count.mockResolvedValue(0);
    mockStrikes.mockResolvedValue({ windowDays: 90, count: 1, recent: [] });
    mockCollaborations.mockResolvedValue([]);
  };

  it("sums earnings by status in one grouped read and lists the last five payouts", async () => {
    arrange();
    const body = user360ExpertSchema.parse(
      await readUser360Section("u-1", "expert"),
    );

    expect(mockDb.expertEarnings.groupBy).toHaveBeenCalledTimes(1);
    expect(mockDb.expertEarnings.groupBy).toHaveBeenCalledWith({
      by: ["status"],
      where: { expertProfileId: "ep-1" },
      _sum: { expertSharePaise: true },
    });
    // Refunded earnings are neither pending nor paid.
    expect(body.earnings).toEqual({ pendingPaise: 1_234, paidPaise: 50_000 });
    expect(mockDb.expertPayout.findMany.mock.calls[0][0]).toMatchObject({
      where: { expertProfileId: "ep-1" },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: 5,
    });
    expect(body.payouts).toHaveLength(1);
    expect(body.strikes).toMatchObject({ count: 1, reviewAt: 3 });
    expect(mockCollaborations).toHaveBeenCalledWith("ep-1");
    expect(body.pan).toMatchObject({ state: "NOT_PROVIDED" });
    expect(mockReport).not.toHaveBeenCalled();
  });

  it("carries the name stated on the PAN and the stamp of the record a decision sends back", async () => {
    arrange();
    const taxInfo = {
      panEncrypted: new Uint8Array([1, 2, 3]),
      panLast4: "234F",
      panHolderName: "Ravi Kumar",
      isPanVerified: false,
    };
    mockDb.expertTaxInfo.findUnique.mockResolvedValue(taxInfo);

    const body = user360ExpertSchema.parse(
      await readUser360Section("u-1", "expert"),
    );

    expect(mockDb.expertTaxInfo.findUnique.mock.calls[0][0]).toMatchObject({
      where: { expertProfileId: "ep-1" },
      select: { panHolderName: true, panEncrypted: true },
    });
    expect(body.pan).toEqual({
      state: "PENDING",
      panLast4: "234F",
      panHolderName: "Ravi Kumar",
      reviewVersion: panReviewVersion(taxInfo),
      payoutHolderName: "Ravi Kumar",
      namesMatch: true,
    });
    expect(body.pan?.reviewVersion).toMatch(REVIEW_VERSION);
  });

  it("a person with no tax record has no stated name and no stamp", async () => {
    arrange();
    const body = user360ExpertSchema.parse(
      await readUser360Section("u-1", "expert"),
    );
    expect(body.pan).toMatchObject({
      state: "NOT_PROVIDED",
      panHolderName: null,
      reviewVersion: null,
    });
  });

  it("a part that fails reads as null beside the rest, reported once", async () => {
    arrange();
    mockDb.expertEarnings.groupBy.mockRejectedValue(new Error("earnings down"));
    mockStrikes.mockRejectedValue(new Error("strikes down"));

    const body = user360ExpertSchema.parse(
      await readUser360Section("u-1", "expert"),
    );

    expect(body.earnings).toBeNull();
    expect(body.strikes).toBeNull();
    expect(body.payouts).toHaveLength(1);
    expect(body.collaborations).toEqual([]);
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockReport.mock.calls[0][1]).toMatchObject({
      extra: { failed: ["earnings", "strikes"] },
    });
  });

  it("reads a failed payout account check as unknown, never as not frozen", async () => {
    arrange();
    mockDb.payoutAccount.count.mockRejectedValue(new Error("accounts down"));
    const body = user360ExpertSchema.parse(
      await readUser360Section("u-1", "expert"),
    );
    expect(body.payoutsFrozen).toBeNull();
    expect(mockReport.mock.calls[0][1]).toMatchObject({
      extra: { failed: ["payout account"] },
    });
  });

  it("is absent for an account with no expert profile", async () => {
    mockDb.user.findUnique.mockResolvedValue({
      name: "Asha",
      expertProfile: null,
    });
    expect(await readUser360Section("u-2", "expert")).toBeNull();
    expect(mockDb.expertEarnings.groupBy).not.toHaveBeenCalled();
  });
});

describe("the error lookup", () => {
  it("reads the person's unresolved issues only when asked for", async () => {
    mockIssues.mockResolvedValue({ configured: false, issues: null });
    expect(await readUser360Section("u-1", "errors")).toEqual({
      configured: false,
      issues: [],
    });
    expect(mockIssues).toHaveBeenCalledWith({ userId: "u-1" });
  });
});
