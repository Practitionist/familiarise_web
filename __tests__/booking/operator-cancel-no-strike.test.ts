/**
 * @jest-environment node
 */

/**
 * A host-org operator's cancel is consultant-initiated (full refund) but is
 * not the expert's act, so it records no reliability strike; the expert's own
 * cancel still does, and an operator who bought the booking is held to the
 * buyer's tier.
 */

const membership = { role: "MANAGER", status: "ACTIVE" };
const activeExpertCount = jest.fn(async (_args: unknown) => 0);
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    orgMembership: {
      count: (args: unknown) => activeExpertCount(args),
      findUnique: jest.fn(async () => ({
        ...membership,
        organization: { status: "ACTIVE" },
      })),
    },
  },
}));
jest.mock("@/lib/booking/org-actor", () => ({
  resolveOrgActor: jest.fn(async () => null),
}));

import { resolveCancelActor } from "@/lib/booking/cancel-actor";

const appointment = {
  organizationId: "org-host",
  consultation: {
    requestedById: "cee-buyer",
    requestedBy: { user: { id: "u-buyer" } },
    consultationPlan: {
      expertProfileId: "cp-expert",
      organizationId: "org-host",
      expertProfile: { user: { id: "u-expert" } },
    },
  },
  mentorship: null,
  webinar: null,
  class: null,
};

it("a host-org operator cancels at the consultant tier without striking the expert", async () => {
  const actor = await resolveCancelActor(appointment, {
    id: "u-operator",
    role: "LEARNER",
  });
  expect(actor.isHostOrgOperator).toBe(true);
  expect(actor.isConsultantInitiated).toBe(true);
  expect(actor.isExpertSideCancel).toBe(false);
});

it("the expert's own cancel still earns the strike", async () => {
  const actor = await resolveCancelActor(appointment, {
    id: "u-expert",
    role: "CONSULTANT",
    expertProfileId: "cp-expert",
  });
  expect(actor.isExpertSideCancel).toBe(true);
  expect(actor.isConsultantInitiated).toBe(true);
  // A 1:1 booking's expert is judged by the plan alone.
  expect(activeExpertCount).not.toHaveBeenCalled();
});

it("an operator who is also the buyer cancels as the buyer: no strike, buyer tier", async () => {
  const actor = await resolveCancelActor(appointment, {
    id: "u-buyer",
    role: "LEARNER",
    learnerProfileId: "cee-buyer",
  });
  expect(actor.isConsultantInitiated).toBe(false);
  expect(actor.isExpertSideCancel).toBe(false);
});

describe("the expert named on a webinar or class plan", () => {
  const expert = { id: "u-expert", role: "USER", expertProfileId: "cp-expert" };
  const eventOf = (
    kind: "webinar" | "class",
    organizationId: string | null,
  ) => {
    const plan = {
      expertProfileId: "cp-expert",
      organizationId,
      expertProfile: { user: { id: "u-expert" } },
    };
    return {
      organizationId,
      consultation: null,
      mentorship: null,
      webinar: kind === "webinar" ? { webinarPlan: plan } : null,
      class: kind === "class" ? { classPlan: plan } : null,
    };
  };

  beforeEach(() => {
    membership.status = "REMOVED";
    activeExpertCount.mockResolvedValue(0);
  });
  afterEach(() => {
    membership.status = "ACTIVE";
  });

  describe.each(["webinar", "class"] as const)("%s", (kind) => {
    it("is not a party to an organisation's event once no longer its active expert", async () => {
      const actor = await resolveCancelActor(eventOf(kind, "org-host"), expert);
      expect(actor.isParticipant).toBe(false);
      expect(actor.authorized).toBe(false);
    });

    it("cancels an organisation's event as its expert while an active expert, on one count", async () => {
      activeExpertCount.mockResolvedValue(1);
      const actor = await resolveCancelActor(eventOf(kind, "org-host"), expert);
      expect(actor).toMatchObject({
        authorized: true,
        isParticipant: true,
        isHostOrgOperator: false,
        isConsultantInitiated: true,
        isExpertSideCancel: true,
      });
      expect(activeExpertCount).toHaveBeenCalledTimes(1);
      expect(activeExpertCount).toHaveBeenCalledWith({
        where: {
          organizationId: "org-host",
          expertProfileId: "cp-expert",
          status: "ACTIVE",
          persona: "EXPERT",
        },
      });
    });

    it("still cancels as a host-org operator when no longer its active expert", async () => {
      membership.status = "ACTIVE";
      const actor = await resolveCancelActor(eventOf(kind, "org-host"), expert);
      expect(actor).toMatchObject({
        authorized: true,
        isHostOrgOperator: true,
        isConsultantInitiated: true,
      });
    });

    it("cancels their own event with no membership read", async () => {
      const actor = await resolveCancelActor(eventOf(kind, null), expert);
      expect(actor).toMatchObject({
        authorized: true,
        isParticipant: true,
        isExpertSideCancel: true,
      });
      expect(activeExpertCount).not.toHaveBeenCalled();
    });
  });
});
