/**
 * @vitest-environment node
 */

/**
 * Pins the expert-Home read regressions that produce quietly-wrong
 * numbers rather than errors: the slot-time ranking anchored at the
 * expert's own today, the empty-id guard on the display read, and the
 * Available tile from one grouped earnings read.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import prisma from "@/lib/prisma";
import { getExpertDashboard } from "@/lib/data/expert-dashboard";
import { expertHomeStatus } from "@/lib/appointments/map-expert";

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: { findUnique: vi.fn() },
    appointmentOccurrence: { findMany: vi.fn(), count: vi.fn() },
    appointment: { findMany: vi.fn() },
    consultation: { count: vi.fn() },
    mentorship: { count: vi.fn() },
    trial: { count: vi.fn() },
    expertEarnings: { count: vi.fn(), groupBy: vi.fn() },
    rescheduleRequest: { findMany: vi.fn() },
    appointmentDocument: { count: vi.fn() },
    bookingStatusHistory: { findMany: vi.fn() },
    collaborator: { count: vi.fn() },
    expertReview: { count: vi.fn() },
  },
}));

const m = prisma as unknown as Record<string, Record<string, Mock>>;
const slotFindMany = m.appointmentOccurrence.findMany;
const apptFindMany = m.appointment.findMany;
/** Reads that load named bookings to show; the bounded minimum-group read names none. */
const displayReads = () =>
  apptFindMany.mock.calls.flatMap(([args]) => (args.where.id ? [args] : []));

// 2026-10-31 20:00 UTC is already 1 Nov 01:30 in Kolkata.
const NOW = new Date("2026-10-31T20:00:00Z");

describe("expert Home read shape", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.expertProfile.findUnique.mockResolvedValue({
      publishedRating: 4.8,
      ratedReviewerCount: 12,
      description: null,
      headline: null,
      experience: null,
      verificationStatus: "PENDING_VERIFICATION",
      scheduleType: "WEEKLY",
      taxInfo: null,
      payoutAccounts: [],
      _count: {
        subDomains: 0,
        tags: 0,
        availabilityWindowsWeekly: 0,
        availabilityWindowsCustom: 0,
        consultationPlans: 0,
        mentorshipPlans: 0,
        webinarPlans: 0,
        classPlans: 0,
        digitalProducts: 0,
      },
      user: {
        timezone: "Asia/Kolkata",
        image: null,
        profileDisplayImage: null,
        _count: { workExperiences: 0 },
      },
    });
    m.collaborator.count.mockResolvedValue(0);
    m.expertReview.count.mockResolvedValue(0);
    slotFindMany.mockResolvedValue([]);
    apptFindMany.mockResolvedValue([]);
    m.appointmentOccurrence.count.mockResolvedValue(0);
    for (const model of ["consultation", "mentorship", "trial"]) {
      m[model].count.mockResolvedValue(0);
    }
    m.expertEarnings.count.mockResolvedValue(0);
    m.expertEarnings.groupBy.mockResolvedValue([]);
    m.rescheduleRequest.findMany.mockResolvedValue([]);
    m.appointmentDocument.count.mockResolvedValue(0);
    m.bookingStatusHistory.findMany.mockResolvedValue([]);
  });

  it("ranks Home appointments by slot time, anchored at the expert's start of today", async () => {
    await getExpertDashboard("cp-1", NOW);

    // The ranking read (plans no org hosts), then the org-sessions strip
    // (org-hosted plans), labelled with the host org.
    const [args] = slotFindMany.mock.calls[0];
    const [orgArgs] = slotFindMany.mock.calls[1];
    expect(JSON.stringify(args.where.appointment)).toContain(
      '"consultationPlan":{"expertProfileId":"cp-1","organizationId":null}',
    );
    expect(JSON.stringify(orgArgs.where.appointment)).toContain(
      '"consultationPlan":{"expertProfileId":"cp-1","organizationId":{"not":null},"organization":{"is":{"status"',
    );
    expect(
      orgArgs.select.appointment.select.consultation.select.consultationPlan,
    ).toEqual({
      select: { organization: { select: { id: true, name: true } } },
    });

    // Ordering keys off the slot clock, never createdAt.
    expect(args.orderBy).toEqual({ startsAt: "asc" });
    // Anchored at midnight 1 Nov in Kolkata, so a session running today survives.
    expect(args.where.endsAt.gte).toEqual(new Date("2026-10-31T18:30:00Z"));
    expect(args.where.startsAt).toBeUndefined();
    expect(args.where.deletedAt).toBeNull();
  });

  it("issues no display read at all when there is nothing upcoming", async () => {
    await getExpertDashboard("cp-1", NOW);
    expect(displayReads()).toEqual([]);
  });

  it("still issues the display read when there IS something upcoming", async () => {
    slotFindMany.mockImplementation((args: { select: { id?: boolean } }) =>
      Promise.resolve(args.select.id ? [] : [{ appointmentId: "appt-1" }]),
    );

    await getExpertDashboard("cp-1", NOW);

    expect(displayReads()).toHaveLength(1);
    const [display] = displayReads();
    expect(display.where.id.in).toEqual(["appt-1"]);
    expect(display.relationLoadStrategy).toBe("join");
  });

  it("carries the open move, so a booking being moved reads Being moved on Home", async () => {
    slotFindMany.mockImplementation((args: { select: { id?: boolean } }) =>
      Promise.resolve(args.select.id ? [] : [{ appointmentId: "appt-1" }]),
    );
    const move = {
      id: "rr-1",
      status: "PENDING_REVIEW",
      reason: null,
      // Live against the real clock: a lapsed move is no longer open.
      expiresAt: new Date(Date.now() + 2 * 86_400_000),
      initiatorRole: "LEARNER",
      initiatedById: "u-learner",
      proposedTimes: [
        {
          startsAt: new Date("2026-11-03T10:00:00Z"),
          endsAt: new Date("2026-11-03T11:00:00Z"),
        },
      ],
    };
    apptFindMany.mockResolvedValue([
      {
        id: "appt-1",
        appointmentType: "CONSULTATION",
        organizationId: null,
        _count: { occurrences: 0 },
        occurrences: [],
        consultation: {
          id: "c-1",
          status: "PENDING",
          consultationPlan: {
            id: "p-1",
            title: "Call",
            expertProfile: null,
          },
          requestedBy: { id: "ce-1", user: { name: "Lee", image: null } },
        },
        mentorship: null,
        webinar: null,
        class: null,
        trial: null,
        rescheduleRequests: [move],
      },
    ]);

    const { appointments } = await getExpertDashboard("cp-1", NOW);

    const [display] = displayReads();
    expect(display.select.rescheduleRequests.select).toMatchObject({
      initiatorRole: true,
      initiatedById: true,
      expiresAt: true,
    });
    expect(expertHomeStatus(appointments[0]).label).toBe("Being moved");
  });

  it("marks a session parked for ops, so Home's progress does not count it completed", async () => {
    slotFindMany.mockImplementation(
      (args: { select: { id?: boolean }; where: { AND?: unknown } }) =>
        Promise.resolve(
          args.where.AND
            ? [{ id: "occ-parked" }]
            : args.select.id
              ? []
              : [{ appointmentId: "appt-1" }],
        ),
    );
    const slot = (id: string) => ({
      id,
      startsAt: new Date("2026-10-30T10:00:00Z"),
      endsAt: new Date("2026-10-30T11:00:00Z"),
      isTentative: false,
      completionStatus: "UNVERIFIED",
      meeting: null,
    });
    apptFindMany.mockResolvedValue([
      {
        id: "appt-1",
        appointmentType: "MENTORSHIP",
        organizationId: null,
        _count: { occurrences: 1 },
        occurrences: [slot("occ-parked"), slot("occ-unverified")],
        consultation: null,
        mentorship: null,
        webinar: null,
        class: null,
        trial: null,
        rescheduleRequests: [],
      },
    ]);

    const { appointments } = await getExpertDashboard("cp-1", NOW);

    const [display] = displayReads();
    expect(display.select._count).toBeDefined();
    expect(
      appointments[0].occurrences.map(
        (o) => (o as { parked?: boolean }).parked,
      ),
    ).toEqual([true, undefined]);
  });

  it("derives Available from one grouped earnings read of READY and BATCHED", async () => {
    const group = (status: string, share: bigint, refunded: bigint) => ({
      status,
      _sum: { expertSharePaise: share, refundedSharePaise: refunded },
    });
    m.expertEarnings.groupBy.mockResolvedValue([
      group("READY", BigInt(50_000), BigInt(5_000)),
      group("BATCHED", BigInt(20_000), BigInt(0)),
    ]);

    const { financialSummary, performanceSnapshot } = await getExpertDashboard(
      "cp-1",
      NOW,
    );

    expect(financialSummary).toEqual({ availableEarnings: 65_000 });
    expect(m.expertEarnings.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ["status"],
        where: {
          expertProfileId: "cp-1",
          status: { in: ["READY", "BATCHED"] },
        },
      }),
    );
    expect(performanceSnapshot).toEqual({
      publishedRating: 4.8,
      ratedReviewerCount: 12,
    });
  });

  it("derives the setup checklist from the one profile read, not extra reads", async () => {
    const { firstRun } = await getExpertDashboard("cp-1", NOW);

    expect(m.expertProfile.findUnique).toHaveBeenCalledTimes(1);
    expect(firstRun?.steps.map((step) => step.key)).toEqual([
      "verify",
      "profile",
      "hours",
      "offering",
      "payout",
    ]);
    expect(firstRun?.steps.some((step) => step.done)).toBe(false);
  });

  it("keeps the hours step open for a custom schedule whose every date has ended", async () => {
    const customEnds = [
      new Date("2026-10-30T11:00:00Z"),
      new Date(NOW.getTime()),
    ];
    const profile = await m.expertProfile.findUnique();
    m.expertProfile.findUnique.mockImplementation(
      async ({
        select,
      }: {
        select: {
          _count: {
            select: {
              availabilityWindowsCustom:
                true | { where: { endsAt: { gt: Date } } };
            };
          };
        };
      }) => {
        const counted = select._count.select.availabilityWindowsCustom;
        return {
          ...profile,
          scheduleType: "CUSTOM",
          _count: {
            ...profile._count,
            availabilityWindowsCustom:
              counted === true
                ? customEnds.length
                : customEnds.filter(
                    (endsAt) => endsAt > counted.where.endsAt.gt,
                  ).length,
          },
        };
      },
    );
    const hoursDone = async () =>
      (await getExpertDashboard("cp-1", NOW)).firstRun?.steps.find(
        (step) => step.key === "hours",
      )?.done;

    expect(await hoursDone()).toBe(false);

    customEnds.push(new Date("2026-11-02T11:00:00Z"));
    expect(await hoursDone()).toBe(true);
  });
});
