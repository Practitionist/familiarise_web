/**
 * An expert whose organisation holds them exclusively joins only that
 * organisation's teams. Real Postgres, disposable CI database only.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { seedHost } from "../booking/harness";
import { seedWebinar } from "../booking/harness-seats";

vi.mock("../../../lib/collaborators/notifications", () => ({
  stageCollaboratorNotifications: vi.fn(async function () {
    return {};
  }),
  sendOwedCohostEmails: vi.fn(),
}));
vi.mock("../../../lib/data/public-cache", () => ({
  purgeProgramSurfaces: vi.fn(),
}));
vi.mock("../../../lib/stream/chat-channel/after-commit", () => ({
  scheduleChatPass: vi.fn(),
}));

import {
  inviteCollaborator,
  respondToInvitation,
} from "../../../lib/collaborators/service";
import type { PlanRef } from "../../../lib/collaborators/team";

const EXPERT_SENTENCE =
  "Your organisation has you working only on its own plans, so you can't join this plan's team. Ask your organisation if you want to change that.";

async function seedOrganisation() {
  const organisation = await prisma.organization.create({
    data: {
      name: "Database tier host",
      slug: `db-tier-${randomUUID()}`,
      canHost: true,
      status: "ACTIVE",
    },
  });
  return organisation.id;
}

const join = (
  organizationId: string,
  expert: { userId: string; expertProfileId: string },
  over: { isExclusive?: boolean; status?: "ACTIVE" | "REMOVED" } = {},
) =>
  prisma.orgMembership.create({
    data: {
      organizationId,
      userId: expert.userId,
      role: "MEMBER",
      persona: "EXPERT",
      expertProfileId: expert.expertProfileId,
      isExclusive: true,
      status: "ACTIVE",
      ...over,
    },
  });

/** A webinar plan, owned by `organizationId` when one is given, and an expert to invite onto it. */
async function seedPlanAndGuest(organizationId?: string) {
  const { planId, host } = await seedWebinar();
  if (organizationId) {
    await prisma.webinarPlan.update({
      where: { id: planId },
      data: { organizationId },
    });
  }
  const guest = await seedHost();
  const ref: PlanRef = { planType: "webinar", planId };
  return { ref, host, guest };
}
type Seeded = Awaited<ReturnType<typeof seedPlanAndGuest>>;

const invite = ({ ref, host, guest }: Seeded) =>
  inviteCollaborator({
    ref,
    expertProfileId: guest.expertProfileId,
    role: "GUEST_SPEAKER",
    sharePercent: 20,
    invitedByProfileId: host.expertProfileId,
  });
const respond = ({ guest }: Seeded, id: string, accept: boolean) =>
  respondToInvitation({
    collaboratorId: id,
    expertProfileId: guest.expertProfileId,
    userId: guest.userId,
    ...(accept
      ? {
          response: "ACCEPTED" as const,
          seenTerms: { role: "GUEST_SPEAKER" as const, sharePercent: 20 },
        }
      : { response: "DECLINED" as const }),
  });
const statusOf = async (id: string) =>
  (await prisma.collaborator.findUniqueOrThrow({ where: { id } })).status;

describe("an expert held exclusively by an organisation", () => {
  it("cannot be invited onto an outside plan, and the inviter is not told why", async () => {
    const seeded = await seedPlanAndGuest();
    await join(await seedOrganisation(), seeded.guest);

    await expect(invite(seeded)).rejects.toMatchObject({
      code: "INVITEE_INELIGIBLE",
      message: "This expert cannot be invited right now.",
      detail: undefined,
    });
    expect(
      await prisma.collaborator.count({
        where: { webinarPlanId: seeded.ref.planId },
      }),
    ).toBe(0);
  });

  it("cannot be invited onto another organisation's plan, even one they also teach for", async () => {
    const other = await seedOrganisation();
    const seeded = await seedPlanAndGuest(other);
    await join(await seedOrganisation(), seeded.guest);
    await join(other, seeded.guest, { isExclusive: false });

    await expect(invite(seeded)).rejects.toMatchObject({
      code: "INVITEE_INELIGIBLE",
    });
  });

  it("joins a team on their own organisation's plan", async () => {
    const own = await seedOrganisation();
    const seeded = await seedPlanAndGuest(own);
    await join(own, seeded.guest);

    const { id } = await invite(seeded);
    await expect(respond(seeded, id, true)).resolves.toMatchObject({
      status: "ACCEPTED",
    });
  });

  it("cannot accept an outside invitation sent before the membership became exclusive, and can decline it", async () => {
    const seeded = await seedPlanAndGuest();
    const { id } = await invite(seeded);
    await join(await seedOrganisation(), seeded.guest);

    await expect(respond(seeded, id, true)).rejects.toMatchObject({
      code: "INVITEE_INELIGIBLE",
      message: EXPERT_SENTENCE,
    });
    expect(await statusOf(id)).toBe("PENDING");

    await respond(seeded, id, false);
    expect(await statusOf(id)).toBe("DECLINED");
  });

  it("keeps the co-hosting they accepted before", async () => {
    const seeded = await seedPlanAndGuest();
    const { id } = await invite(seeded);
    await respond(seeded, id, true);
    await join(await seedOrganisation(), seeded.guest);
    expect(await statusOf(id)).toBe("ACCEPTED");
  });

  it("is free again once the membership is no longer active, and a membership that is not exclusive never refuses", async () => {
    const left = await seedPlanAndGuest();
    await join(await seedOrganisation(), left.guest, { status: "REMOVED" });
    await expect(invite(left)).resolves.toMatchObject({ status: "PENDING" });

    const shared = await seedPlanAndGuest();
    await join(await seedOrganisation(), shared.guest, { isExclusive: false });
    await expect(invite(shared)).resolves.toMatchObject({ status: "PENDING" });
  });
});
