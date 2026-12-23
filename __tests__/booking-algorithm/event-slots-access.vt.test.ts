/**
 * @vitest-environment node
 */

/**
 * FAMILIARISE_WEB-2V / #1703 B10 — the event-slots read admits the delivering
 * consultant whose session predates their profile (fresh DB read), and the
 * requesting consultee whose picker names the consultant's id, but only when
 * an event id bounds the read; a stranger with the same query is refused.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import prisma from "@/lib/prisma";
import { canReadEventSlots } from "@/lib/booking/event-slots-access";

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { findUnique: vi.fn() },
    consultation: { findUnique: vi.fn() },
    mentorship: { findUnique: vi.fn() },
    webinar: { findUnique: vi.fn() },
    class: { findUnique: vi.fn() },
    orgMembership: { count: vi.fn() },
  },
}));

const userFindUnique = prisma.user.findUnique as Mock;
const subscriptionFindUnique = prisma.mentorship.findUnique as Mock;

const noEvent = {
  consultationId: null,
  mentorshipId: null,
  webinarId: null,
  classId: null,
};

describe("canReadEventSlots", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    subscriptionFindUnique.mockResolvedValue({
      requestedById: "consultee-1",
      mentorshipPlan: { expertProfileId: "consultant-1" },
    });
  });

  it("admits the consultant whose fresh profile id matches the filter", async () => {
    userFindUnique.mockResolvedValue({
      expertProfileId: "consultant-1",
      learnerProfileId: null,
      expertProfile: { id: "consultant-1" },
      learnerProfile: null,
    });
    await expect(
      canReadEventSlots({
        userId: "u1",
        filter: {
          expertProfileId: "consultant-1",
          learnerProfileId: null,
        },
        eventIds: noEvent,
      }),
    ).resolves.toBe(true);
  });

  it("admits the requesting consultee of a named subscription", async () => {
    userFindUnique.mockResolvedValue({
      expertProfileId: null,
      learnerProfileId: "consultee-1",
      expertProfile: null,
      learnerProfile: { id: "consultee-1" },
    });
    await expect(
      canReadEventSlots({
        userId: "u2",
        filter: {
          expertProfileId: "consultant-1",
          learnerProfileId: null,
        },
        eventIds: { ...noEvent, mentorshipId: "sub-1" },
      }),
    ).resolves.toBe(true);
  });

  it("refuses a stranger, and refuses the consultee without an event id", async () => {
    userFindUnique.mockResolvedValue({
      expertProfileId: "consultant-9",
      learnerProfileId: "consultee-9",
      expertProfile: { id: "consultant-9" },
      learnerProfile: { id: "consultee-9" },
    });
    await expect(
      canReadEventSlots({
        userId: "u3",
        filter: {
          expertProfileId: "consultant-1",
          learnerProfileId: null,
        },
        eventIds: { ...noEvent, mentorshipId: "sub-1" },
      }),
    ).resolves.toBe(false);

    userFindUnique.mockResolvedValue({
      expertProfileId: null,
      learnerProfileId: "consultee-1",
      expertProfile: null,
      learnerProfile: { id: "consultee-1" },
    });
    await expect(
      canReadEventSlots({
        userId: "u2",
        filter: {
          expertProfileId: "consultant-1",
          learnerProfileId: null,
        },
        eventIds: noEvent,
      }),
    ).resolves.toBe(false);
  });

  it("admits the named expert of an organisation's webinar only while an active expert of that organisation", async () => {
    userFindUnique.mockResolvedValue({
      expertProfileId: "consultant-1",
      learnerProfileId: null,
      expertProfile: { id: "consultant-1" },
      learnerProfile: null,
    });
    (prisma.webinar.findUnique as Mock).mockResolvedValue({
      webinarPlan: {
        expertProfileId: "consultant-1",
        organizationId: "org-1",
      },
    });
    const membershipCount = prisma.orgMembership.count as Mock;
    const read = () =>
      canReadEventSlots({
        userId: "u1",
        filter: { expertProfileId: null, learnerProfileId: null },
        eventIds: { ...noEvent, webinarId: "web-1" },
      });

    membershipCount.mockResolvedValue(1);
    await expect(read()).resolves.toBe(true);
    expect(membershipCount).toHaveBeenCalledWith({
      where: {
        organizationId: "org-1",
        expertProfileId: "consultant-1",
        status: "ACTIVE",
        persona: "EXPERT",
      },
    });

    membershipCount.mockResolvedValue(0);
    await expect(read()).resolves.toBe(false);
  });

  it("reads no membership for a personal plan's expert", async () => {
    userFindUnique.mockResolvedValue({
      expertProfileId: "consultant-1",
      learnerProfileId: null,
      expertProfile: { id: "consultant-1" },
      learnerProfile: null,
    });
    (prisma.webinar.findUnique as Mock).mockResolvedValue({
      webinarPlan: {
        expertProfileId: "consultant-1",
        organizationId: null,
      },
    });
    await expect(
      canReadEventSlots({
        userId: "u1",
        filter: { expertProfileId: null, learnerProfileId: null },
        eventIds: { ...noEvent, webinarId: "web-1" },
      }),
    ).resolves.toBe(true);
    expect(prisma.orgMembership.count).not.toHaveBeenCalled();
  });
});
