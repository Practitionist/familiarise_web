/**
 * @vitest-environment node
 */

/**
 * A host-org operator's cancel is expert-initiated (full refund) but is
 * not the expert's act, so it records no reliability strike; the expert's own
 * cancel still does, and an operator who bought the booking is held to the
 * buyer's tier. On an organisation's plan the named expert is a party only
 * while its active expert, and is never taken for the learner.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const membership = vi.hoisted(() => ({ role: "MANAGER", status: "ACTIVE" }));
const activeExpertCount = vi.hoisted(() => vi.fn(async (_args: unknown) => 0));
// Who is tied to the booking is proven on Postgres (`stranger-answers.db.test.ts`); here everyone is.
vi.mock("../../lib/booking/knows-booking", () => ({
  knowsBooking: vi.fn(async () => true),
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    orgMembership: {
      count: (args: unknown) => activeExpertCount(args),
      findUnique: vi.fn(async function () {
        return {
          ...membership,
          organization: { status: "ACTIVE" },
        };
      }),
    },
  },
}));
const payerOrgActor = vi.hoisted(() =>
  vi.fn(
    async (): Promise<{
      organizationId: string;
      orgMembershipId: string;
    } | null> => null,
  ),
);
vi.mock("@/lib/booking/org-actor", () => ({
  resolveOrgActor: () => payerOrgActor(),
  isOrgFundedByOrg: async () => false,
}));

import { resolveCancelActor } from "@/lib/booking/cancel-actor";

const appointment = {
  id: "appt-1",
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

it("a host-org operator cancels at the expert tier without striking the expert", async () => {
  const actor = await resolveCancelActor(appointment, {
    id: "u-operator",
    role: "LEARNER",
  });
  expect(actor.isHostOrgOperator).toBe(true);
  expect(actor.isExpertInitiated).toBe(true);
  expect(actor.isExpertSideCancel).toBe(false);
  expect(actor.forOrganisation).toBe(true);
  // A host operator's notice reads as the host's, so no paying organisation is named.
  expect(actor.sponsorOrganizationId).toBeNull();
});

it("the expert's own cancel still earns the strike", async () => {
  activeExpertCount.mockResolvedValue(1);
  const actor = await resolveCancelActor(appointment, {
    id: "u-expert",
    role: "EXPERT",
    expertProfileId: "cp-expert",
  });
  expect(actor.isExpertSideCancel).toBe(true);
  expect(actor.isExpertInitiated).toBe(true);
});

it("an operator who is also the buyer cancels as the buyer: no strike, buyer tier", async () => {
  const actor = await resolveCancelActor(appointment, {
    id: "u-buyer",
    role: "LEARNER",
    learnerProfileId: "cee-buyer",
  });
  expect(actor.isExpertInitiated).toBe(false);
  expect(actor.isExpertSideCancel).toBe(false);
  expect(actor.forOrganisation).toBe(false);
});

describe("the expert named on a plan", () => {
  const expert = { id: "u-expert", role: "USER", expertProfileId: "cp-expert" };
  const KINDS = ["consultation", "mentorship", "webinar", "class"] as const;
  const eventOf = (
    kind: (typeof KINDS)[number],
    organizationId: string | null,
  ) => {
    const plan = {
      expertProfileId: "cp-expert",
      organizationId,
      expertProfile: { user: { id: "u-expert" } },
    };
    const request = {
      requestedById: "cee-buyer",
      requestedBy: { user: { id: "u-buyer" } },
    };
    return {
      id: `appt-${kind}`,
      organizationId,
      consultationId: kind === "consultation" ? "con-1" : null,
      mentorshipId: kind === "mentorship" ? "men-1" : null,
      consultation:
        kind === "consultation" ? { ...request, consultationPlan: plan } : null,
      mentorship:
        kind === "mentorship" ? { ...request, mentorshipPlan: plan } : null,
      webinar: kind === "webinar" ? { webinarPlan: plan } : null,
      class: kind === "class" ? { classPlan: plan } : null,
    };
  };

  beforeEach(() => {
    membership.status = "REMOVED";
    activeExpertCount.mockResolvedValue(0);
    payerOrgActor.mockResolvedValue(null);
  });
  afterEach(() => {
    membership.status = "ACTIVE";
  });

  describe.each(KINDS)("%s", (kind) => {
    it("is not a party to an organisation's event once no longer its active expert", async () => {
      const actor = await resolveCancelActor(eventOf(kind, "org-host"), expert);
      expect(actor.isParticipant).toBe(false);
      expect(actor.authorized).toBe(false);
      expect(actor.isLearner).toBe(false);
    });

    it("cancels an organisation's event as its expert while an active expert, on one count", async () => {
      activeExpertCount.mockResolvedValue(1);
      const actor = await resolveCancelActor(eventOf(kind, "org-host"), expert);
      expect(actor).toMatchObject({
        authorized: true,
        isParticipant: true,
        isHostOrgOperator: false,
        isExpertInitiated: true,
        isExpertSideCancel: true,
        forOrganisation: false,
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

    it("still cancels as a host-org operator when no longer its active expert, without a strike", async () => {
      membership.status = "ACTIVE";
      const actor = await resolveCancelActor(eventOf(kind, "org-host"), expert);
      expect(actor).toMatchObject({
        authorized: true,
        isHostOrgOperator: true,
        isExpertInitiated: true,
        isExpertSideCancel: false,
        forOrganisation: true,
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

  it.each(["consultation", "mentorship"] as const)(
    "a former expert who holds the paying organisation's cancel grant cancels a %s through that grant, at the expert's tier, without a strike and never as the learner",
    async (kind) => {
      payerOrgActor.mockResolvedValue({
        organizationId: "org-host",
        orgMembershipId: "mem-1",
      });
      const actor = await resolveCancelActor(eventOf(kind, "org-host"), expert);
      expect(actor).toMatchObject({
        authorized: true,
        isParticipant: false,
        orgActor: { organizationId: "org-host", orgMembershipId: "mem-1" },
        isLearner: false,
        isExpertInitiated: true,
        isExpertSideCancel: false,
        forOrganisation: true,
        sponsorOrganizationId: "org-host",
      });
    },
  );
});
