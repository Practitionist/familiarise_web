/**
 * A booking bell carries one link for every recipient. Through the go page's
 * own read of a real booking, each recipient lands on their view of it: the
 * host and the team on the hosted side, members of the booking's organisation
 * in it, and anyone no longer on the booking on a page that refuses them.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { resolveGoHref, type GoViewer } from "../../lib/dashboard/go";
import { readGoParticipation } from "../../lib/dashboard/go-participation";
import {
  SESSION_PROFILES_AND_MEMBERSHIPS_SELECT,
  sessionProfilesAndMemberships,
} from "../../lib/auth/session-profiles";
import { toWire } from "../../lib/novu/templates";
import { seedUser } from "./seed";
import {
  futureAt,
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "./booking/harness";
import { seedHeldSeat, seedWebinar } from "./booking/harness-seats";
import { getEventAttendeeIds } from "../../lib/stream/recording-utils";
import { loadRecordingView } from "../../lib/stream/recording-slots";

/** The viewer as the session gives it, through the session's own reader. */
async function viewerOf(userId: string): Promise<GoViewer> {
  const row = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { role: true, ...SESSION_PROFILES_AND_MEMBERSHIPS_SELECT },
  });
  const { profiles, organizationMemberships } =
    sessionProfilesAndMemberships(row);
  return {
    role: row.role,
    expertProfileId: profiles.expertProfileId,
    learnerProfileId: profiles.learnerProfileId,
    organizationIds: organizationMemberships.map((m) => m.organizationId),
  };
}

/** Where the bell's link sends `userId`, by the go page's read. */
async function landing(
  userId: string,
  appointmentId: string,
  event: "appointment-booked" | "recording-available" = "appointment-booked",
) {
  const { payload } = toWire(event, {
    appointmentId,
    organizationId: null,
    scope: "personal",
    appointmentType: "Consultation",
    consultantName: "Host",
    consulteeName: "Learner",
    planTitle: "Plan",
    dashboardUrl: "https://app.example/dashboard/go/auto/appointments",
  });
  const [, , , facet, ...path] = new URL(payload.href).pathname.split("/");
  return resolveGoHref(
    facet,
    path,
    await viewerOf(userId),
    await readGoParticipation(userId, appointmentId),
  );
}

async function seedOrg() {
  return prisma.organization.create({
    data: {
      name: "Database tier buyer",
      slug: `db-tier-${randomUUID()}`,
      status: "ACTIVE",
    },
    select: { id: true },
  });
}

describe("a booking bell's link on an organisation-funded booking", () => {
  it("sends the outside host to their hosted view and the buying organisation's members to its view", async () => {
    const host = await seedHost();
    const learner = await seedConsultee();
    const startsAt = futureAt(5, 10);
    const { appointmentId } = await seedOneToOne(
      "consultation",
      host,
      learner,
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      { status: "APPROVED", isTentative: false },
    );
    const org = await seedOrg();
    await prisma.appointment.update({
      where: { id: appointmentId },
      data: { organizationId: org.id },
    });
    await prisma.orgMembership.create({
      data: {
        userId: learner.userId,
        organizationId: org.id,
        role: "MEMBER",
        persona: "LEARNER",
        learnerProfileId: learner.learnerProfileId,
      },
    });
    const owner = await seedUser("USER", "owner");
    await prisma.orgMembership.create({
      data: { userId: owner.userId, organizationId: org.id, role: "OWNER" },
    });
    const removed = await seedConsultee();
    await prisma.orgMembership.create({
      data: {
        userId: removed.userId,
        organizationId: org.id,
        role: "MAINTAINER",
        status: "REMOVED",
      },
    });

    const orgView = `/dashboard/organization/${org.id}/appointments/${appointmentId}`;
    expect(await landing(host.userId, appointmentId)).toBe(
      `/dashboard/consultant/${host.expertProfileId}/appointments/${appointmentId}`,
    );
    expect(await landing(learner.userId, appointmentId)).toBe(orgView);
    expect(await landing(owner.userId, appointmentId)).toBe(orgView);
    // Not a party and no longer a member: the consultee page's party check refuses it.
    expect(await landing(removed.userId, appointmentId)).toBe(
      `/dashboard/consultee/${removed.learnerProfileId}/appointments/${appointmentId}`,
    );
  });
});

describe("a booking bell's link for the plan's team", () => {
  it("sends co-hosts and moderators to the hosted view and a removed collaborator to a page that refuses them", async () => {
    const { host, planId, appointmentId } = await seedWebinar();
    const team = async (
      role: "CO_HOST" | "MODERATOR",
      tier: "PRESENTER" | "CREW",
      status: "ACCEPTED" | "REMOVED",
    ) => {
      const member = await seedHost();
      // A collaboration starts as an invitation; the accept and the ending follow.
      const { id } = await prisma.collaborator.create({
        data: {
          expertProfileId: member.expertProfileId,
          collaboratorType: "WEBINAR",
          webinarPlanId: planId,
          role,
          tier,
          revenueShareBps: 1000,
        },
      });
      await prisma.collaborator.update({
        where: { id },
        data: { status: "ACCEPTED" },
      });
      if (status === "REMOVED") {
        await prisma.collaborator.update({
          where: { id },
          data: { status: "REMOVED" },
        });
      }
      return member;
    };
    const cohost = await team("CO_HOST", "PRESENTER", "ACCEPTED");
    const moderator = await team("MODERATOR", "CREW", "ACCEPTED");
    // A webinar holds one presenter, so the departed member was crew.
    const gone = await team("MODERATOR", "CREW", "REMOVED");

    const hosted = (expertProfileId: string) =>
      `/dashboard/consultant/${expertProfileId}/appointments/${appointmentId}`;
    expect(await landing(host.userId, appointmentId)).toBe(
      hosted(host.expertProfileId),
    );
    expect(await landing(cohost.userId, appointmentId)).toBe(
      hosted(cohost.expertProfileId),
    );
    expect(await landing(moderator.userId, appointmentId)).toBe(
      hosted(moderator.expertProfileId),
    );
    // The same URL shape, but the consultant page admits only the plan's
    // owner and ACCEPTED collaborators, so it answers 404.
    expect(await readGoParticipation(gone.userId, appointmentId)).toMatchObject(
      { asConsultant: false, asConsultee: false },
    );
    expect(await landing(gone.userId, appointmentId)).toBe(
      hosted(gone.expertProfileId),
    );
  });
});

describe("a recording-ready bell on an organisation-hosted webinar", () => {
  it("opens, for every recipient, a recordings page that admits them", async () => {
    const webinar = await seedWebinar();
    const { appointmentId, planId } = webinar;
    const org = await seedOrg();
    await prisma.appointment.update({
      where: { id: appointmentId },
      data: { organizationId: org.id },
    });
    const paid = { status: "SUCCEEDED" as const, expiresAt: null };
    const individual = (await seedHeldSeat(webinar, paid)).buyer;
    const member = (await seedHeldSeat(webinar, paid)).buyer;
    const { id: learnerProfileId } =
      await prisma.learnerProfile.findUniqueOrThrow({
        where: { userId: member.userId },
        select: { id: true },
      });
    await prisma.orgMembership.create({
      data: {
        userId: member.userId,
        organizationId: org.id,
        role: "MEMBER",
        persona: "LEARNER",
        learnerProfileId,
      },
    });
    await prisma.appointmentParticipant.updateMany({
      where: { appointmentId, userId: member.userId },
      data: { organizationId: org.id },
    });
    const owner = await seedUser("USER", "owner");
    await prisma.orgMembership.create({
      data: { userId: owner.userId, organizationId: org.id, role: "OWNER" },
    });
    const cohost = await seedHost();
    const { id: collaboratorId } = await prisma.collaborator.create({
      data: {
        expertProfileId: cohost.expertProfileId,
        collaboratorType: "WEBINAR",
        webinarPlanId: planId,
        role: "CO_HOST",
        tier: "PRESENTER",
        revenueShareBps: 1000,
      },
    });
    await prisma.collaborator.update({
      where: { id: collaboratorId },
      data: { status: "ACCEPTED" },
    });

    const recipients = await getEventAttendeeIds({
      id: appointmentId,
      webinar: { id: webinar.webinarId },
    });
    // The seat holders and the host's own row; never the team or a seatless member.
    expect(recipients.toSorted()).toEqual(
      [webinar.host.userId, individual.userId, member.userId].toSorted(),
    );

    const recordings = `/appointments/${appointmentId}/recordings`;
    const expected = new Map<string, [string, string]>([
      [webinar.host.userId, ["consultant", "host"]],
      [individual.userId, ["consultee", "learner"]],
      [member.userId, ["organization", "learner"]],
    ]);
    for (const userId of recipients) {
      const [tree, role] = expected.get(userId) ?? [];
      const href = await landing(userId, appointmentId, "recording-available");
      expect(href).toMatch(
        new RegExp(`^/dashboard/${tree}/[^/]+${recordings}$`),
      );
      // The recordings pages admit exactly the viewer this read names.
      expect(await loadRecordingView(appointmentId, userId)).toMatchObject({
        viewerRole: role,
      });
    }
    expect(
      await landing(member.userId, appointmentId, "recording-available"),
    ).toBe(`/dashboard/organization/${org.id}${recordings}`);
  });
});

describe("a bell's link for a seat another organisation paid for", () => {
  it("sends the holder to their own side, whatever their memberships, and opens no organisation view", async () => {
    const webinar = await seedWebinar();
    const { appointmentId } = webinar;
    const host = await seedOrg();
    const payer = await seedOrg();
    await prisma.appointment.update({
      where: { id: appointmentId },
      data: { organizationId: host.id },
    });
    const paid = { status: "SUCCEEDED" as const, expiresAt: null };
    const join = async (orgIds: string[]) => {
      const { buyer } = await seedHeldSeat(webinar, paid);
      await prisma.appointmentParticipant.updateMany({
        where: { appointmentId, userId: buyer.userId },
        data: { organizationId: payer.id },
      });
      for (const organizationId of orgIds) {
        await prisma.orgMembership.create({
          data: { userId: buyer.userId, organizationId, role: "MANAGER" },
        });
      }
      const { id } = await prisma.learnerProfile.findUniqueOrThrow({
        where: { userId: buyer.userId },
        select: { id: true },
      });
      return { userId: buyer.userId, learnerProfileId: id };
    };
    const payerOnly = await join([payer.id]);
    const both = await join([payer.id, host.id]);

    for (const seat of [payerOnly, both]) {
      // Their own seat is what they could always open; no organisation page is offered.
      expect(await readGoParticipation(seat.userId, appointmentId)).toEqual({
        asConsultant: false,
        asConsultee: true,
        organizationId: null,
      });
      expect(await landing(seat.userId, appointmentId)).toBe(
        `/dashboard/consultee/${seat.learnerProfileId}/appointments/${appointmentId}`,
      );
    }
  });
});
