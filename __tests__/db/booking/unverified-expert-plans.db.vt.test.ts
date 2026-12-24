/**
 * An expert who is not verified may build and publish plans, but only they see
 * them: the public plan lists, the plan pages, /explore/programs and the
 * organisation member catalog leave them out, each read through its real reader.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { ExpertVerificationStatus } from "@prisma/client";
import { z } from "zod";
import prisma from "../../../lib/prisma";
import { seedConsultee, seedHost, type SeededHost } from "./harness";

const mockSession = vi.hoisted(() => ({
  current: null as null | Record<string, unknown>,
}));
vi.mock("../../../lib/auth-server", () => {
  const viewerSession = async () =>
    mockSession.current ? { user: mockSession.current } : null;
  return { getSession: viewerSession, getOptionalSession: viewerSession };
});
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: mockSession.current } }),
  isPrivileged: () => false,
}));
vi.mock(
  "../../../utils/contentValidation",
  async () =>
    await vi.importActual<
      typeof import("../../fixtures/content-validation-stub.vt")
    >("../../fixtures/content-validation-stub.vt"),
);
// React 18 exports `cache` only in the RSC build; the detail readers are wrapped in it.
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  cache: <T>(fn: T) => fn,
}));
vi.mock("next/cache", () => ({
  unstable_cache: <T>(fn: T) => fn,
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));

import { GET as listConsultationPlans } from "../../../app/api/plans/consultations/route";
import { GET as listSubscriptionPlans } from "../../../app/api/plans/subscriptions/route";
import { GET as listWebinarPlans } from "../../../app/api/plans/webinars/route";
import { GET as listClassPlans } from "../../../app/api/plans/classes/route";
import { GET as getWebinarPlan } from "../../../app/api/plans/webinars/[webinarPlanId]/route";
import { GET as getClassPlan } from "../../../app/api/plans/classes/[classPlanId]/route";
import {
  fetchConsultationPlanDetail,
  fetchSubscriptionPlanDetail,
  fetchWebinarPlanDetail,
} from "../../../lib/data/plan-details";
import { canViewPlanDetail } from "../../../lib/data/plan-viewable";
import {
  getCuratedPrograms,
  getProgramCounts,
} from "../../../lib/data/explore-programs";
import { GET as checkTrialEligibility } from "../../../app/api/trials/check-eligibility/route";
import { GET as checkPlanFeasibility } from "../../../app/api/plans/subscriptions/[subscriptionPlanId]/feasibility/route";
import { listIndexableEventPlanIds } from "../../../lib/data/indexable-plans";
import { seedHeldSeat, seedWebinar } from "./harness-seats";
import { stageSeatOpenedNotices } from "../../../lib/booking/event-waitlist";
import { getOrgMemberCatalog } from "../../../lib/data/org-member-catalog";
import { getOrgMembers } from "../../../lib/data/org-members";
import {
  MembersListResponseSchema,
  membersListQueryFromUrl,
} from "../../../schemas/organizations";

const EligibilitySchema = z.object({
  data: z.object({ isEligible: z.boolean(), planTrialEnabled: z.boolean() }),
});

/** The ids a plan list answers with; parsed, so a contract change fails loudly. */
const ListIdsSchema = z.object({ data: z.array(z.object({ id: z.string() })) });

/** A plan's team as a plan payload carries it. */
const TeamSchema = z.object({
  collaborators: z.array(
    z.object({ expertProfile: z.object({ id: z.string() }) }),
  ),
});

async function seedExpert(status: ExpertVerificationStatus) {
  const host = await seedHost();
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { verificationStatus: status },
  });
  return host;
}

async function seedPlans(host: SeededHost, organizationId: string | null) {
  const owner = { expertProfileId: host.expertProfileId };
  const [consultation, subscription, webinar] = await Promise.all([
    prisma.consultationPlan.create({
      data: {
        title: "1:1",
        pricePaise: BigInt(100_000),
        organizationId,
        ...owner,
      },
    }),
    prisma.mentorshipPlan.create({
      data: {
        title: "Plan",
        pricePaise: BigInt(400_000),
        organizationId,
        ...owner,
      },
    }),
    prisma.webinarPlan.create({
      data: {
        title: `Webinar ${randomUUID().slice(0, 8)}`,
        pricePaise: BigInt(50_000),
        maxParticipants: 20,
        organizationId,
        ...owner,
      },
    }),
  ]);
  return { consultation, mentorship: subscription, webinar };
}

const viewAs = (host: SeededHost | null) => {
  mockSession.current = host
    ? { id: host.userId, expertProfileId: host.expertProfileId }
    : null;
};

async function listedIds(
  list: (req: NextRequest) => Promise<Response>,
  path: string,
  consultantId: string,
): Promise<string[]> {
  const res = await list(
    new NextRequest(`https://x.test${path}?consultantId=${consultantId}`),
  );
  return ListIdsSchema.parse(await res.json()).data.map((p) => p.id);
}

describe("an unverified expert's plans", () => {
  it("are listed by the 1:1 and subscription plan APIs to the expert only", async () => {
    const pending = await seedExpert("PENDING_VERIFICATION");
    const plans = await seedPlans(pending, null);
    const verified = await seedExpert("VERIFIED");
    const shown = await seedPlans(verified, null);

    viewAs(null);
    const id = pending.expertProfileId;
    expect(
      await listedIds(listConsultationPlans, "/api/plans/consultations", id),
    ).toEqual([]);
    expect(
      await listedIds(listSubscriptionPlans, "/api/plans/subscriptions", id),
    ).toEqual([]);
    expect(
      await listedIds(
        listConsultationPlans,
        "/api/plans/consultations",
        verified.expertProfileId,
      ),
    ).toEqual([shown.consultation.id]);

    viewAs(pending);
    expect(
      await listedIds(listConsultationPlans, "/api/plans/consultations", id),
    ).toEqual([plans.consultation.id]);
    expect(
      await listedIds(listSubscriptionPlans, "/api/plans/subscriptions", id),
    ).toEqual([plans.mentorship.id]);
  }, 30_000);

  it("open on the plan pages for the expert only", async () => {
    const rejected = await seedExpert("REJECTED");
    const plans = await seedPlans(rejected, null);
    const details = await Promise.all([
      fetchConsultationPlanDetail(plans.consultation.id),
      fetchSubscriptionPlanDetail(plans.mentorship.id),
      fetchWebinarPlanDetail(plans.webinar.id),
    ]);

    viewAs(null);
    for (const detail of details) {
      expect(await canViewPlanDetail(detail)).toBe(false);
    }
    viewAs(rejected);
    for (const detail of details) {
      expect(await canViewPlanDetail(detail)).toBe(true);
    }
    const verified = await seedPlans(await seedExpert("VERIFIED"), null);
    viewAs(null);
    expect(
      await canViewPlanDetail(
        await fetchConsultationPlanDetail(verified.consultation.id),
      ),
    ).toBe(true);
  }, 30_000);

  it("are left out of /explore/programs", async () => {
    const pendingHost = await seedExpert("PENDING_VERIFICATION");
    const pending = await seedPlans(pendingHost, null);
    const verifiedHost = await seedExpert("VERIFIED");
    const verified = await seedPlans(verifiedHost, null);

    const curated = (await getCuratedPrograms("webinar", "newest", 5)).map(
      (p) => p.id,
    );
    expect(curated).toContain(verified.webinar.id);
    expect(curated).not.toContain(pending.webinar.id);

    viewAs(null);
    const webinars = (host: SeededHost) =>
      listedIds(listWebinarPlans, "/api/plans/webinars", host.expertProfileId);
    expect(await webinars(pendingHost)).toEqual([]);
    expect(await webinars(verifiedHost)).toEqual([verified.webinar.id]);
  }, 30_000);

  it("are left out of the organisation member catalog", async () => {
    const org = await prisma.organization.create({
      data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
    });
    const pending = await seedPlans(
      await seedExpert("PENDING_VERIFICATION"),
      org.id,
    );
    const verified = await seedPlans(await seedExpert("VERIFIED"), org.id);

    const catalog = (await getOrgMemberCatalog(org.id)).map((e) => e.id).sort();

    expect(catalog).toEqual(
      [
        verified.consultation.id,
        verified.mentorship.id,
        verified.webinar.id,
      ].sort(),
    );
    expect(catalog).not.toContain(pending.consultation.id);
  }, 30_000);

  it("show as not verified on the organisation's roster, without the raw status", async () => {
    const org = await prisma.organization.create({
      data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
    });
    const hosts = await Promise.all([
      seedExpert("PENDING_VERIFICATION"),
      seedExpert("VERIFIED"),
    ]);
    await prisma.orgMembership.createMany({
      data: hosts.map((h) => ({
        userId: h.userId,
        organizationId: org.id,
        role: "MEMBER" as const,
        persona: "EXPERT" as const,
        expertProfileId: h.expertProfileId,
      })),
    });

    const roster = await getOrgMembers(
      org.id,
      membersListQueryFromUrl(() => null),
      { canSeePayout: false },
    );

    const verifiedBy = Object.fromEntries(
      roster.members.map((m) => [m.user.id, m.expertProfile?.isVerified]),
    );
    expect(verifiedBy).toEqual({
      [hosts[0].userId]: false,
      [hosts[1].userId]: true,
    });
    expect(JSON.stringify(roster)).not.toContain("verificationStatus");
    expect(
      MembersListResponseSchema.safeParse({ data: roster.members }).success,
    ).toBe(true);
  }, 30_000);

  it("are not offered by the trial eligibility check, with or without the plan", async () => {
    const rejected = await seedExpert("REJECTED");
    const plan = await prisma.mentorshipPlan.create({
      data: {
        title: "Hidden trial plan",
        pricePaise: BigInt(400_000),
        expertProfileId: rejected.expertProfileId,
        trialEnabled: true,
        trialDurationMinutes: 30,
        trialPricePaise: BigInt(20_000),
      },
    });
    const learner = await seedConsultee();
    viewAs(null);
    mockSession.current = {
      id: learner.userId,
      learnerProfileId: learner.learnerProfileId,
      expertProfileId: null,
      role: "LEARNER",
    };
    const check = async (withPlan: boolean, expert = rejected) => {
      const query = new URLSearchParams({
        learnerProfileId: learner.learnerProfileId,
        expertProfileId: expert.expertProfileId,
        ...(withPlan ? { mentorshipPlanId: plan.id } : {}),
      });
      const res = await checkTrialEligibility(
        new NextRequest(`https://x.test/api/trials/check-eligibility?${query}`),
      );
      return { status: res.status, body: JSON.stringify(await res.json()) };
    };

    const listed = await check(false);
    const named = await check(true);

    expect(listed.status).toBe(200);
    expect(listed.body).not.toContain(plan.id);
    expect(listed.body).not.toContain("20000");
    // With every trial plan hidden, the headline flag agrees with the empty list.
    expect(EligibilitySchema.parse(JSON.parse(listed.body)).data).toEqual({
      isEligible: false,
      planTrialEnabled: false,
    });
    expect(named.status).toBe(404);
    expect(named.body).not.toContain(plan.id);

    const verified = await seedExpert("VERIFIED");
    await prisma.mentorshipPlan.create({
      data: {
        title: "Listed trial plan",
        pricePaise: BigInt(400_000),
        expertProfileId: verified.expertProfileId,
        trialEnabled: true,
        trialDurationMinutes: 30,
      },
    });
    const control = await check(false, verified);
    expect(EligibilitySchema.parse(JSON.parse(control.body)).data).toEqual({
      isEligible: true,
      planTrialEnabled: true,
    });
  }, 30_000);

  it("offer an organisation-only trial plan to the organisation's members only", async () => {
    const org = await prisma.organization.create({
      data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
    });
    const expert = await seedExpert("VERIFIED");
    const plan = await prisma.mentorshipPlan.create({
      data: {
        title: "Members' trial plan",
        pricePaise: BigInt(400_000),
        expertProfileId: expert.expertProfileId,
        organizationId: org.id,
        visibility: "ORG_ONLY",
        trialEnabled: true,
        trialDurationMinutes: 30,
      },
    });
    const [member, outsider] = await Promise.all([
      seedConsultee(),
      seedConsultee(),
    ]);
    await prisma.orgMembership.create({
      data: {
        userId: member.userId,
        organizationId: org.id,
        role: "MEMBER",
        persona: "LEARNER",
        learnerProfileId: member.learnerProfileId,
      },
    });
    const checkAs = async (learner: typeof member) => {
      mockSession.current = {
        id: learner.userId,
        learnerProfileId: learner.learnerProfileId,
        expertProfileId: null,
        role: "LEARNER",
      };
      const query = new URLSearchParams({
        learnerProfileId: learner.learnerProfileId,
        expertProfileId: expert.expertProfileId,
        mentorshipPlanId: plan.id,
      });
      return checkTrialEligibility(
        new NextRequest(`https://x.test/api/trials/check-eligibility?${query}`),
      );
    };

    const asMember = await checkAs(member);
    const asOutsider = await checkAs(outsider);

    expect(asMember.status).toBe(200);
    expect(EligibilitySchema.parse(await asMember.json()).data).toEqual({
      isEligible: true,
      planTrialEnabled: true,
    });
    expect(asOutsider.status).toBe(404);
  }, 30_000);

  it("are not assessed for feasibility for anyone but the expert", async () => {
    const hidden = await seedExpert("UNDER_REVIEW");
    const { mentorship: subscription } = await seedPlans(hidden, null);
    const learner = await seedConsultee();
    const feasibility = () =>
      checkPlanFeasibility(
        new NextRequest(
          `https://x.test/api/plans/subscriptions/${subscription.id}/feasibility`,
        ),
        { params: Promise.resolve({ subscriptionPlanId: subscription.id }) },
      );

    mockSession.current = { id: learner.userId, expertProfileId: null };
    const stranger = await feasibility();
    viewAs(hidden);
    const owner = await feasibility();

    expect(stranger.status).toBe(404);
    expect(JSON.stringify(await stranger.json())).not.toContain("zone");
    expect(owner.status).toBe(200);
  }, 30_000);

  it("are left out of the sitemap until the expert is verified", async () => {
    const verified = await seedWebinar({ capacity: 20 });
    const rejected = await seedWebinar({ capacity: 20 });
    await prisma.expertProfile.update({
      where: { id: rejected.host.expertProfileId },
      data: { verificationStatus: "REJECTED" },
    });

    const { webinarPlanIds } = await listIndexableEventPlanIds(new Date());

    expect(webinarPlanIds).toContain(verified.planId);
    expect(webinarPlanIds).not.toContain(rejected.planId);
  }, 30_000);

  it("are left out of the /explore/programs headline counts", async () => {
    const before = await getProgramCounts();
    await seedPlans(await seedExpert("PENDING_VERIFICATION"), null);
    await seedPlans(await seedExpert("VERIFIED"), null);
    const archivedHost = await seedExpert("VERIFIED");
    const archived = await seedPlans(archivedHost, null);
    await prisma.webinarPlan.update({
      where: { id: archived.webinar.id },
      data: { archivedAt: new Date() },
    });

    const after = await getProgramCounts();

    expect(after.publishedWebinarCount - before.publishedWebinarCount).toBe(1);
  }, 30_000);

  it("are listed to their owner by the webinar list too, and never from a shared cache", async () => {
    const pending = await seedExpert("PENDING_VERIFICATION");
    const plans = await seedPlans(pending, null);
    const read = async () =>
      listWebinarPlans(
        new NextRequest(
          `https://x.test/api/plans/webinars?consultantId=${pending.expertProfileId}`,
        ),
      );

    viewAs(pending);
    const own = await read();
    viewAs(null);
    const stranger = await read();

    const ids = async (res: Response) =>
      ListIdsSchema.parse(await res.json()).data.map((p) => p.id);
    expect(await ids(own)).toEqual([plans.webinar.id]);
    expect(await ids(stranger)).toEqual([]);
    expect(own.headers.get("Cache-Control")).toBe("private, no-store");
    expect(stranger.headers.get("Cache-Control")).toBe("private, no-store");
  }, 30_000);

  it("keys the shared 1:1 and subscription lists on every query they read", async () => {
    viewAs(null);
    for (const [list, path] of [
      [listConsultationPlans, "/api/plans/consultations"],
      [listSubscriptionPlans, "/api/plans/subscriptions"],
    ] as const) {
      const res = await list(new NextRequest(`https://x.test${path}?page=2`));
      expect(res.headers.get("Cache-Control")).toMatch(/^public, s-maxage=/);
      expect(res.headers.get("Netlify-Vary")).toBe(
        "query=page|limit|consultantId",
      );
    }
  }, 30_000);

  it("invite no waitlisted learner to buy when a seat opens", async () => {
    const waitingOn = async (rejected: boolean) => {
      const webinar = await seedWebinar({ capacity: 2 });
      await prisma.webinarPlan.update({
        where: { id: webinar.planId },
        data: { waitlistEnabled: true },
      });
      await seedHeldSeat(webinar, { status: "SUCCEEDED", expiresAt: null });
      const waiter = await seedConsultee();
      const row = await prisma.appointmentWaitlist.create({
        data: {
          appointmentId: webinar.appointmentId,
          userId: waiter.userId,
          planKind: "WEBINAR",
          planId: webinar.planId,
        },
      });
      if (rejected) {
        await prisma.expertProfile.update({
          where: { id: webinar.host.expertProfileId },
          data: { verificationStatus: "REJECTED" },
        });
      }
      await prisma.$transaction((tx) =>
        stageSeatOpenedNotices(tx, webinar.appointmentId, new Date()),
      );
      return (
        await prisma.appointmentWaitlist.findUniqueOrThrow({
          where: { id: row.id },
          select: { status: true },
        })
      ).status;
    };

    expect(await waitingOn(false)).toBe("NOTIFIED");
    expect(await waitingOn(true)).toBe("WAITING");
  }, 30_000);

  it("leave the team of another expert's plan for everyone but that plan's people", async () => {
    const owner = await seedExpert("VERIFIED");
    const [shown, hidden] = await Promise.all([
      seedExpert("VERIFIED"),
      seedExpert("PENDING_VERIFICATION"),
    ]);
    const plans = await seedPlans(owner, null);
    const classPlan = await prisma.classPlan.create({
      data: {
        title: `Class ${randomUUID().slice(0, 8)}`,
        pricePaise: BigInt(90_000),
        expertProfileId: owner.expertProfileId,
      },
    });
    const kinds = [
      {
        planId: plans.webinar.id,
        list: listWebinarPlans,
        path: "/api/plans/webinars",
        byId: (id: string) =>
          getWebinarPlan(new NextRequest(`https://x.test/w/${id}`), {
            params: Promise.resolve({ webinarPlanId: id }),
          }),
        collaboratorType: "WEBINAR" as const,
        role: "GUEST_SPEAKER" as const,
        key: "webinarPlanId" as const,
      },
      {
        planId: classPlan.id,
        list: listClassPlans,
        path: "/api/plans/classes",
        byId: (id: string) =>
          getClassPlan(new NextRequest(`https://x.test/c/${id}`), {
            params: Promise.resolve({ classPlanId: id }),
          }),
        collaboratorType: "CLASS" as const,
        role: "GUEST_LECTURER" as const,
        key: "classPlanId" as const,
      },
    ];
    for (const kind of kinds) {
      for (const member of [shown, hidden]) {
        const row = await prisma.collaborator.create({
          data: {
            expertProfileId: member.expertProfileId,
            collaboratorType: kind.collaboratorType,
            [kind.key]: kind.planId,
            role: kind.role,
            tier: "CREW",
            revenueShareBps: 1000,
          },
        });
        await prisma.collaborator.update({
          where: { id: row.id },
          data: { status: "ACCEPTED" },
        });
      }
    }
    const team = (body: unknown) =>
      TeamSchema.parse(body)
        .collaborators.map((c) => c.expertProfile.id)
        .sort();
    const both = [shown.expertProfileId, hidden.expertProfileId].sort();

    for (const kind of kinds) {
      viewAs(null);
      const res = await kind.byId(kind.planId);
      const body = (await res.json()) as { data: unknown };
      expect(team(body.data)).toEqual([shown.expertProfileId]);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      const text = JSON.stringify(body);
      expect(text).not.toContain(hidden.userId);
      expect(text).not.toContain(shown.userId);
      const listed = await kind.list(
        new NextRequest(
          `https://x.test${kind.path}?consultantId=${owner.expertProfileId}`,
        ),
      );
      const [card] = z.array(TeamSchema).parse((await listed.json()).data);
      expect(team(card)).toEqual([shown.expertProfileId]);

      for (const viewer of [owner, hidden]) {
        viewAs(viewer);
        const own = await kind.byId(kind.planId);
        expect(team(((await own.json()) as { data: unknown }).data)).toEqual(
          both,
        );
      }
      const staff = await seedConsultee();
      mockSession.current = { id: staff.userId, role: "STAFF" };
      const asStaff = await kind.byId(kind.planId);
      expect(team(((await asStaff.json()) as { data: unknown }).data)).toEqual(
        both,
      );
    }

    const curated = await getCuratedPrograms("all", "newest", 50);
    for (const kind of kinds) {
      const card = curated.find((p) => p.id === kind.planId);
      expect(card?.collaborators).toHaveLength(1);
    }
  }, 30_000);
});
