/**
 * @vitest-environment node
 */

// Invariant: on an organisation's 1:1 or mentorship plan the named expert acts
// for the expert side of a move only while its active expert, and a former
// expert is never taken for the learner side.

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockPlan = vi.hoisted(
  () =>
    ({ expertProfileId: "cp-host", organizationId: "org-x" }) as {
      expertProfileId: string;
      organizationId: string | null;
    },
);
const mockActiveExpertCount = vi.hoisted(() => vi.fn());
const mockMembershipOf = vi.hoisted(() => vi.fn());
const mockFundingPayment = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    consultation: {
      findUnique: async () => ({ consultationPlan: mockPlan }),
    },
    mentorship: { findUnique: async () => ({ mentorshipPlan: mockPlan }) },
    orgMembership: {
      count: (...a: unknown[]) => mockActiveExpertCount(...a),
      findUnique: (...a: unknown[]) => mockMembershipOf(...a),
    },
    payment: { findFirst: (...a: unknown[]) => mockFundingPayment(...a) },
  },
}));
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));

import type { Session } from "@/lib/auth";
import { actsForRescheduleSide } from "@/lib/booking/reschedule-side";

const sessionOf = (user: Record<string, unknown>) =>
  ({ user: { role: "USER", ...user } }) as unknown as Session;
const NAMED_EXPERT = sessionOf({ id: "u-expert", expertProfileId: "cp-host" });
const LEARNER = sessionOf({ id: "u-learner", learnerProfileId: "lp-1" });

const bookingOf = (kind: "consultation" | "mentorship") => {
  const request = { requestedBy: { userId: "u-learner" } };
  return {
    consultationId: kind === "consultation" ? "con-1" : null,
    mentorshipId: kind === "mentorship" ? "men-1" : null,
    organizationId: "org-x",
    consultation: kind === "consultation" ? request : null,
    mentorship: kind === "mentorship" ? request : null,
    trial: null,
  };
};

const sidesOf = async (
  kind: "consultation" | "mentorship",
  session: Session,
) => ({
  expert: await actsForRescheduleSide("EXPERT", bookingOf(kind), session),
  learner: await actsForRescheduleSide("LEARNER", bookingOf(kind), session),
});

beforeEach(() => {
  mockPlan.organizationId = "org-x";
  mockActiveExpertCount.mockResolvedValue(0);
  mockMembershipOf.mockResolvedValue(null);
  mockFundingPayment.mockResolvedValue(null);
});

describe.each(["consultation", "mentorship"] as const)(
  "a move on an organisation's %s",
  (kind) => {
    it.each(["SUSPENDED", "REMOVED"])(
      "a named expert whose membership is %s acts for neither side",
      async (status) => {
        mockMembershipOf.mockResolvedValue({
          id: "mem-1",
          status,
          role: "MEMBER",
          persona: "EXPERT",
          organization: { status: "ACTIVE" },
        });

        expect(await sidesOf(kind, NAMED_EXPERT)).toEqual({
          expert: false,
          learner: false,
        });
      },
    );

    it("the named expert acts for the expert side only, while its active expert", async () => {
      mockActiveExpertCount.mockResolvedValue(1);

      expect(await sidesOf(kind, NAMED_EXPERT)).toEqual({
        expert: true,
        learner: false,
      });
      expect(mockActiveExpertCount).toHaveBeenCalledWith({
        where: {
          organizationId: "org-x",
          expertProfileId: "cp-host",
          status: "ACTIVE",
          persona: "EXPERT",
        },
      });
    });

    it("a former expert who operates the host organisation acts for the expert side as its operator", async () => {
      mockMembershipOf.mockResolvedValue({
        id: "mem-1",
        status: "ACTIVE",
        role: "OWNER",
        persona: null,
        organization: { status: "ACTIVE" },
      });

      expect(
        await actsForRescheduleSide("EXPERT", bookingOf(kind), NAMED_EXPERT),
      ).toBe(true);
    });

    it("an independent expert acts for the expert side with no membership read", async () => {
      mockPlan.organizationId = null;

      expect(
        await actsForRescheduleSide("EXPERT", bookingOf(kind), NAMED_EXPERT),
      ).toBe(true);
      expect(mockActiveExpertCount).not.toHaveBeenCalled();
      expect(mockMembershipOf).not.toHaveBeenCalled();
    });

    it("the learner acts for the learner side only", async () => {
      expect(await sidesOf(kind, LEARNER)).toEqual({
        expert: false,
        learner: true,
      });
    });
  },
);
