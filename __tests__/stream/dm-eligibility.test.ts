/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { DM_ELIGIBLE_STATUSES } from "../../lib/stream/dm-eligibility-statuses";

const mockUserFindUnique = vi.hoisted(() => vi.fn());
const mockConsultationFindFirst = vi.hoisted(() => vi.fn());
const mockSubscriptionFindFirst = vi.hoisted(() => vi.fn());
const mockWebinarFindFirst = vi.hoisted(() => vi.fn());
const mockClassFindFirst = vi.hoisted(() => vi.fn());
const mockCollaboratorFindFirst = vi.hoisted(() => vi.fn());

const mockConsultationFindMany = vi.hoisted(() => vi.fn());
const mockSubscriptionFindMany = vi.hoisted(() => vi.fn());
const mockWebinarFindMany = vi.hoisted(() => vi.fn());
const mockClassFindMany = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
    },
    consultation: {
      findFirst: (...args: unknown[]) => mockConsultationFindFirst(...args),
      findMany: (...args: unknown[]) => mockConsultationFindMany(...args),
    },
    mentorship: {
      findFirst: (...args: unknown[]) => mockSubscriptionFindFirst(...args),
      findMany: (...args: unknown[]) => mockSubscriptionFindMany(...args),
    },
    webinar: {
      findFirst: (...args: unknown[]) => mockWebinarFindFirst(...args),
      findMany: (...args: unknown[]) => mockWebinarFindMany(...args),
    },
    class: {
      findFirst: (...args: unknown[]) => mockClassFindFirst(...args),
      findMany: (...args: unknown[]) => mockClassFindMany(...args),
    },
    collaborator: {
      findFirst: (...args: unknown[]) => mockCollaboratorFindFirst(...args),
    },
  },
}));

describe("DM eligibility rules", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUserFindUnique.mockImplementation(
      ({ where }: { where: { id: string } }) =>
        Promise.resolve(
          where.id === "consultant-u1"
            ? { expertProfile: { id: "cp-1" }, learnerProfile: null }
            : { expertProfile: null, learnerProfile: { id: "ce-2" } },
        ),
    );
    mockConsultationFindFirst.mockResolvedValue(null);
    mockSubscriptionFindFirst.mockResolvedValue(null);
    mockWebinarFindFirst.mockResolvedValue(null);
    mockClassFindFirst.mockResolvedValue(null);
    mockCollaboratorFindFirst.mockResolvedValue(null);
    mockConsultationFindMany.mockResolvedValue([]);
    mockSubscriptionFindMany.mockResolvedValue([]);
    mockWebinarFindMany.mockResolvedValue([]);
    mockClassFindMany.mockResolvedValue([]);
  });

  it("excludes APPROVED_PENDING_PAYMENT from DM_ELIGIBLE_STATUSES", () => {
    expect(DM_ELIGIBLE_STATUSES).not.toContain("APPROVED_PENDING_PAYMENT");
    expect(DM_ELIGIBLE_STATUSES).toEqual(["APPROVED", "COMPLETED"]);
  });

  it("grants DM eligibility for confirmed webinar and class bookings", async () => {
    const { canDirectMessage } =
      await import("../../lib/stream/dm-eligibility");
    mockWebinarFindFirst.mockResolvedValueOnce({ id: "web-1" });

    const allowed = await canDirectMessage("consultant-u1", "attendee-u2");
    expect(allowed).toBe(true);
    expect(mockWebinarFindFirst).toHaveBeenCalledTimes(1);
    expect(mockClassFindFirst).toHaveBeenCalledTimes(1);
  });

  it("maps WEBINAR and CLASS bookings in pairBookingContexts", async () => {
    const { pairBookingContexts } =
      await import("../../lib/stream/dm-eligibility");
    mockWebinarFindMany.mockResolvedValueOnce([
      {
        webinarPlan: { organizationId: "org-web-1" },
        appointment: {
          organizationId: null,
          participants: [{ organizationId: null }],
        },
      },
    ]);
    mockClassFindMany.mockResolvedValueOnce([
      {
        classPlan: { organizationId: null },
        appointment: {
          organizationId: null,
          participants: [{ organizationId: null }],
        },
      },
    ]);

    const contexts = await pairBookingContexts("consultant-u1", "attendee-u2");
    expect(contexts).toEqual({
      personalAllowed: true,
      organizations: ["org-web-1"],
    });
  });

  it("scopes a seat an organisation paid for on a personal webinar to that organisation", async () => {
    const { pairBookingContexts } =
      await import("../../lib/stream/dm-eligibility");
    mockWebinarFindMany.mockResolvedValueOnce([
      {
        webinarPlan: { organizationId: null },
        appointment: {
          organizationId: null,
          participants: [{ organizationId: "org-sponsor" }],
        },
      },
    ]);
    mockClassFindMany.mockResolvedValueOnce([]);

    const contexts = await pairBookingContexts("consultant-u1", "attendee-u2");
    expect(contexts).toEqual({
      personalAllowed: false,
      organizations: ["org-sponsor"],
    });
  });

  it("never lets a trial-backed booking grant a DM", async () => {
    const { canDirectMessage } =
      await import("../../lib/stream/dm-eligibility");
    // The store holds only a trial-backed booking for the pair.
    mockConsultationFindFirst.mockImplementation(
      async ({ where }: { where: { NOT?: unknown } }) =>
        JSON.stringify(where.NOT ?? null).includes('"TRIAL"')
          ? null
          : { id: "consultation-from-trial" },
    );

    await expect(
      canDirectMessage("consultant-u1", "consultee-u2"),
    ).resolves.toBe(false);
  });

  it("never lets a booking whose client seat was refunded keep a DM open", async () => {
    const { pairBookingContexts } =
      await import("../../lib/stream/dm-eligibility");
    // The store holds only a still-SCHEDULED booking whose seat was refunded.
    const refundedOnly = async ({ where }: { where: { NOT?: unknown } }) =>
      JSON.stringify(where.NOT ?? null).includes('"REFUNDED"')
        ? []
        : [
            {
              consultationPlan: { organizationId: null },
              mentorshipPlan: { organizationId: null },
              appointment: { organizationId: null },
            },
          ];
    mockConsultationFindMany.mockImplementation(refundedOnly);
    mockSubscriptionFindMany.mockImplementation(refundedOnly);

    await expect(
      pairBookingContexts("consultant-u1", "consultee-u2"),
    ).resolves.toEqual({ personalAllowed: false, organizations: [] });
    expect(mockConsultationFindMany).toHaveBeenCalled();
  });

  it("links a webinar host and attendee only through a paid seat, never an unpaid hold", async () => {
    const { canDirectMessage } =
      await import("../../lib/stream/dm-eligibility");
    const { paidParticipant } = await import("../../lib/booking/participants");

    await canDirectMessage("consultant-u1", "attendee-u2");

    const where = mockWebinarFindFirst.mock.calls[0][0].where;
    expect(where.OR[0].appointment.participants.some).toEqual({
      ...paidParticipant("attendee-u2"),
      role: "LEARNER",
    });
  });
});
