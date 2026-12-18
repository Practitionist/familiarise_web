/**
 * The chat reconciler's Postgres half against real rows: who each channel
 * requires (every seat shape), what dates its read-only and deletion deadlines,
 * the organisation and collaborator rules, the fold of marks into rows, and the
 * backfill that seeds the marks. Stream is never called here.
 */
import { randomUUID } from "node:crypto";
import type { ParticipantStatus, PaymentStatus } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { newId } from "../../../lib/ids/new-id";
import {
  desiredChatChannelStates,
  type ChatChannelRecord,
} from "../../../lib/stream/chat-channel/desired-state";
import {
  directSeed,
  eventSeed,
  foldChatDirtyMarks,
  planTeamSeed,
} from "../../../lib/stream/chat-channel/marks";
import { markChatDirty } from "../../../lib/stream/chat-channel/dirty-mark";
import { openChatChannel } from "../../../lib/stream/chat-channel/reconcile";
import { getDmChannelId } from "../../../lib/stream-utils";
import { backfillChatChannelMarks } from "../../../scripts/stream/backfill-chat-channel-marks";
import {
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
  type SeededConsultee,
  type SeededHost,
} from "../booking/harness";
import { seedSeatBuyer, seedWebinar } from "../booking/harness-seats";

jest.mock("../../../actions/stream/chat/user.action", () => ({
  upsertUsersToStream: jest.fn(async () => ({ droppedIds: [] })),
}));
jest.mock("../../../lib/stream-client", () => ({
  ...jest.requireActual("../../../lib/stream-client"),
  isStreamConfigured: () => false,
}));

const DAY_MS = 24 * HOUR_MS;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY_MS);

function record(
  extra: Partial<ChatChannelRecord> & Pick<ChatChannelRecord, "kind">,
): ChatChannelRecord {
  return {
    id: newId(),
    streamChannelId: `test-${randomUUID()}`,
    webinarId: null,
    classId: null,
    webinarPlanId: null,
    classPlanId: null,
    userLowId: null,
    userHighId: null,
    organizationId: null,
    revision: 0,
    dirtyAt: null,
    attempts: 0,
    lastSessionEndsAt: null,
    frozenAt: null,
    frozenReason: null,
    purgedAt: null,
    streamCreatedAt: null,
    createdAt: new Date(),
    ...extra,
  };
}

async function stateOf(row: ChatChannelRecord) {
  const states = await desiredChatChannelStates([row], new Date());
  return states.get(row.id)!;
}

const pairRow = (
  a: string,
  b: string,
  organizationId: string | null = null,
) => {
  const [low, high] = a < b ? [a, b] : [b, a];
  return record({
    kind: "DIRECT",
    userLowId: low,
    userHighId: high,
    organizationId,
  });
};

async function seedOrg(status: "ACTIVE" | "DEACTIVATED" = "ACTIVE") {
  return prisma.organization.create({
    data: {
      name: "Database tier org",
      slug: `db-tier-${randomUUID()}`,
      status,
    },
    select: { id: true },
  });
}

/** A past consultation whose one session ended `endedDaysAgo` ago, optionally in an organisation. */
async function pastConsultation(
  host: SeededHost,
  learner: SeededConsultee,
  endedDaysAgo: number,
  organizationId: string | null = null,
) {
  const endsAt = daysAgo(endedDaysAgo);
  const seeded = await seedOneToOne(
    "consultation",
    host,
    learner,
    { startsAt: new Date(endsAt.getTime() - HOUR_MS), endsAt },
    { status: "COMPLETED", isTentative: false, completionStatus: "COMPLETED" },
  );
  if (organizationId) {
    await prisma.consultationPlan.update({
      where: { id: seeded.planId },
      data: { organizationId },
    });
  }
  return seeded;
}

async function seat(
  webinar: Awaited<ReturnType<typeof seedWebinar>>,
  status: ParticipantStatus,
  payment?: { status: PaymentStatus; refundOwed?: boolean },
  sponsorOrganizationId: string | null = null,
) {
  const buyer = await seedSeatBuyer();
  const paid = payment
    ? await prisma.payment.create({
        data: {
          amountPaise: 50_000,
          originalAmountPaise: 50_000,
          paymentMethod: "CARD",
          paymentIntent: `order_dbtier_${randomUUID()}`,
          paymentGateway: "RAZORPAY",
          paymentStatus: payment.status,
          userId: buyer.userId,
          appointmentId: webinar.appointmentId,
          isMockPayment: true,
          refundOwedKey: payment.refundOwed ? `owed-${randomUUID()}` : null,
          legs: { create: [{ source: "CARD", amountPaise: 50_000 }] },
        },
      })
    : null;
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId: buyer.userId,
      role: "LEARNER",
      status,
      paymentId: paid?.id ?? null,
      organizationId: sponsorOrganizationId,
    },
  });
  return buyer.userId;
}

describe("an event chat requires paid seats only", () => {
  it("decides every seat shape", async () => {
    const webinar = await seedWebinar({ capacity: 20 });
    const required = {
      heldSucceeded: await seat(webinar, "HELD", { status: "SUCCEEDED" }),
      confirmedFree: await seat(webinar, "CONFIRMED"),
      confirmedPaid: await seat(webinar, "CONFIRMED", { status: "SUCCEEDED" }),
    };
    const refused = {
      heldUnpaid: await seat(webinar, "HELD"),
      heldPending: await seat(webinar, "HELD", { status: "PENDING" }),
      heldRefundOwed: await seat(webinar, "HELD", {
        status: "SUCCEEDED",
        refundOwed: true,
      }),
      cancelled: await seat(webinar, "CANCELLED", { status: "SUCCEEDED" }),
      refunded: await seat(webinar, "REFUNDED", { status: "SUCCEEDED" }),
    };

    const state = await stateOf(
      record({ kind: "EVENT", webinarId: webinar.webinarId }),
    );

    for (const userId of Object.values(required)) {
      expect(state.required.get(userId)).toBe("member");
    }
    for (const userId of Object.values(refused)) {
      expect(state.required.has(userId)).toBe(false);
    }
    expect(state.required.get(webinar.host.userId)).toBe("moderator");
  });
});

describe("a direct message's last session", () => {
  it("ignores deleted and moved sessions, keeps scopes apart, and counts a paid subscription's period", async () => {
    const [host, learner] = await Promise.all([seedHost(), seedConsultee()]);
    const org = await seedOrg();
    const live = await pastConsultation(host, learner, 40);
    for (const [ago, change] of [
      [2, { deletedAt: new Date() }],
      [3, { completionStatus: "RESCHEDULED" as const }],
    ] as const) {
      await prisma.appointmentOccurrence.create({
        data: {
          appointmentId: live.appointmentId,
          ordinal: ago,
          startsAt: new Date(daysAgo(ago).getTime() - HOUR_MS),
          endsAt: daysAgo(ago),
          isTentative: false,
          expertProfileId: host.expertProfileId,
          ...change,
        },
      });
    }
    await pastConsultation(host, learner, 1, org.id);

    const personal = await stateOf(pairRow(host.userId, learner.userId));
    expect(personal.lastSessionEndsAt?.getTime()).toBeCloseTo(
      daysAgo(40).getTime(),
      -5,
    );
    expect(personal.frozen).toBe("DORMANT");
    const scoped = await stateOf(pairRow(host.userId, learner.userId, org.id));
    expect(scoped.frozen).toBeNull();

    const subscriber = await seedConsultee();
    const sub = await seedOneToOne(
      "subscription",
      host,
      subscriber,
      {
        startsAt: daysAgo(60),
        endsAt: new Date(daysAgo(60).getTime() + HOUR_MS),
      },
      { status: "APPROVED", isTentative: false, completionStatus: "COMPLETED" },
    );
    const planEndsAt = new Date(Date.now() + 10 * DAY_MS);
    await prisma.mentorship.update({
      where: { id: sub.mentorshipId! },
      data: { planEndsAt },
    });
    const paidPeriod = await stateOf(pairRow(host.userId, subscriber.userId));
    expect(paidPeriod.frozen).toBeNull();
    expect(paidPeriod.lastSessionEndsAt).toEqual(planEndsAt);
  });
});

describe("organisation and collaborator rules", () => {
  it("makes an organisation DM read-only on deactivation; a personal booking does not reopen it", async () => {
    const [host, learner] = await Promise.all([seedHost(), seedConsultee()]);
    const org = await seedOrg("DEACTIVATED");
    await pastConsultation(host, learner, 3, org.id);
    await pastConsultation(host, learner, 1);

    const scoped = await stateOf(pairRow(host.userId, learner.userId, org.id));
    expect(scoped.frozen).toBe("ORG_DEACTIVATED");
    const personal = await stateOf(pairRow(host.userId, learner.userId));
    expect(personal.frozen).toBeNull();
  });

  it("refuses a removed organisation member who tries to reopen its DM", async () => {
    const [host, learner] = await Promise.all([seedHost(), seedConsultee()]);
    const org = await seedOrg();
    await pastConsultation(host, learner, 1, org.id);
    await prisma.orgMembership.create({
      data: {
        organizationId: org.id,
        userId: learner.userId,
        role: "MEMBER",
        persona: "LEARNER",
        learnerProfileId: learner.learnerProfileId,
        status: "REMOVED",
      },
    });

    await expect(
      openChatChannel(learner.userId, "USER", {
        kind: "dm",
        counterpartyUserId: host.userId,
        organizationId: org.id,
      }),
    ).resolves.toEqual({ ok: false, status: 403, code: "FORBIDDEN" });
    await expect(
      prisma.chatChannel.findUnique({
        where: {
          streamChannelId: getDmChannelId(host.userId, learner.userId, org.id),
        },
      }),
    ).resolves.toBeNull();
  });

  it("keeps a removed co-host who still manages the organisation in its team chat", async () => {
    const [host, coHost] = await Promise.all([seedHost(), seedHost()]);
    const org = await seedOrg();
    const plan = await prisma.webinarPlan.create({
      data: {
        title: "Database tier team plan",
        pricePaise: 100,
        expertProfileId: host.expertProfileId,
        organizationId: org.id,
      },
    });
    const collaborator = await prisma.collaborator.create({
      data: {
        expertProfileId: coHost.expertProfileId,
        collaboratorType: "WEBINAR",
        webinarPlanId: plan.id,
        role: "CO_HOST",
        tier: "PRESENTER",
        revenueShareBps: 1000,
      },
    });
    for (const status of ["ACCEPTED", "REMOVED"] as const) {
      await prisma.collaborator.update({
        where: { id: collaborator.id },
        data: {
          status,
          ...(status === "REMOVED" ? { endedByUserId: host.userId } : {}),
        },
      });
    }
    await prisma.orgMembership.create({
      data: {
        organizationId: org.id,
        userId: coHost.userId,
        role: "MANAGER",
        status: "ACTIVE",
      },
    });

    const state = await stateOf(
      record({
        kind: "PLAN_TEAM",
        webinarPlanId: plan.id,
        organizationId: org.id,
      }),
    );
    expect(state.required.has(coHost.userId)).toBe(false);
    expect(state.permitted.has(coHost.userId)).toBe(true);
  });
});

describe("a seat an organisation paid for", () => {
  async function sponsoredSeat(hostOrganizationId: string | null) {
    const webinar = await seedWebinar({ capacity: 20 });
    const sponsor = await seedOrg();
    if (hostOrganizationId) {
      await prisma.webinarPlan.update({
        where: { id: webinar.planId },
        data: { organizationId: hostOrganizationId },
      });
    }
    const buyer = await seat(
      webinar,
      "CONFIRMED",
      { status: "SUCCEEDED" },
      sponsor.id,
    );
    const learner = await prisma.learnerProfile.findUniqueOrThrow({
      where: { userId: buyer },
      select: { id: true },
    });
    const membership = await prisma.orgMembership.create({
      data: {
        organizationId: sponsor.id,
        userId: buyer,
        role: "MEMBER",
        persona: "LEARNER",
        learnerProfileId: learner.id,
        status: "ACTIVE",
      },
      select: { id: true },
    });
    const leave = () =>
      prisma.orgMembership.update({
        where: { id: membership.id },
        data: { status: "REMOVED" },
      });
    return { webinar, sponsor, buyer, leave };
  }

  it("on another organisation's webinar, counts in its chat and host DM only while the buyer stays in the sponsor", async () => {
    const hostOrg = await seedOrg();
    const { webinar, sponsor, buyer, leave } = await sponsoredSeat(hostOrg.id);
    const event = eventSeed("webinar", webinar.webinarId, hostOrg.id);
    const dm = directSeed(webinar.host.userId, buyer, hostOrg.id);
    await prisma.chatChannel.createMany({
      data: [event, dm].map((seed) => ({ ...seed, id: newId() })),
    });
    const rows = await prisma.chatChannel.findMany({
      where: {
        streamChannelId: { in: [event.streamChannelId, dm.streamChannelId] },
      },
    });
    const eventRow = rows.find((r) => r.kind === "EVENT")!;
    const dmRow = rows.find((r) => r.kind === "DIRECT")!;

    expect((await stateOf(eventRow)).required.has(buyer)).toBe(true);
    expect((await stateOf(dmRow)).required.has(buyer)).toBe(true);

    await leave();
    expect((await stateOf(eventRow)).required.has(buyer)).toBe(false);
    expect((await stateOf(dmRow)).required.has(buyer)).toBe(false);

    // The departure's mark reaches both chats, whose scope is the host's organisation.
    await prisma.$transaction((tx) =>
      markChatDirty(tx, [
        { scope: "ORGANIZATION", scopeId: sponsor.id, userId: buyer },
      ]),
    );
    const fold = await foldChatDirtyMarks({
      only: { scope: "ORGANIZATION", scopeId: sponsor.id },
    });
    expect(fold.dirtied).toEqual(
      expect.arrayContaining([event.streamChannelId, dm.streamChannelId]),
    );
  });

  it("on a personal webinar, gives the host DM the sponsor's scope, not the personal one", async () => {
    const { webinar, sponsor, buyer, leave } = await sponsoredSeat(null);
    const scoped = pairRow(webinar.host.userId, buyer, sponsor.id);
    const personal = pairRow(webinar.host.userId, buyer);

    expect((await stateOf(scoped)).required.has(buyer)).toBe(true);
    expect((await stateOf(personal)).required.has(buyer)).toBe(false);

    await leave();
    expect((await stateOf(scoped)).required.has(buyer)).toBe(false);
  });
});

describe("a host or co-presenter leaving the organisation", () => {
  it("dirties the organisation's event and team chats they host or present, with no seat of their own", async () => {
    const webinar = await seedWebinar({ capacity: 20 });
    const coHost = await seedHost();
    const org = await seedOrg();
    await prisma.webinarPlan.update({
      where: { id: webinar.planId },
      data: { organizationId: org.id },
    });
    const collaborator = await prisma.collaborator.create({
      data: {
        expertProfileId: coHost.expertProfileId,
        collaboratorType: "WEBINAR",
        webinarPlanId: webinar.planId,
        role: "CO_HOST",
        tier: "PRESENTER",
        revenueShareBps: 1000,
      },
    });
    await prisma.collaborator.update({
      where: { id: collaborator.id },
      data: { status: "ACCEPTED" },
    });
    const event = eventSeed("webinar", webinar.webinarId, org.id);
    const team = planTeamSeed("webinar", webinar.planId, org.id);
    await prisma.chatChannel.createMany({
      data: [event, team].map((seed) => ({ ...seed, id: newId() })),
    });

    for (const userId of [webinar.host.userId, coHost.userId]) {
      await prisma.$transaction((tx) =>
        markChatDirty(tx, [{ scope: "ORGANIZATION", scopeId: org.id, userId }]),
      );
      const fold = await foldChatDirtyMarks({
        only: { scope: "ORGANIZATION", scopeId: org.id },
      });
      expect(fold.dirtied).toEqual(
        expect.arrayContaining([event.streamChannelId, team.streamChannelId]),
      );
    }
  });
});

describe("folding marks into rows", () => {
  it("creates the pair's row, bumps its revision, and deletes exactly the marks it read", async () => {
    const [host, learner] = await Promise.all([seedHost(), seedConsultee()]);
    const { appointmentId } = await pastConsultation(host, learner, 1);
    await prisma.chatChannelDirtyMark.deleteMany({
      where: { scope: "APPOINTMENT", scopeId: appointmentId },
    });
    await prisma.$transaction((tx) =>
      markChatDirty(tx, [
        { scope: "APPOINTMENT", scopeId: appointmentId },
        { scope: "APPOINTMENT", scopeId: appointmentId },
      ]),
    );

    const folded = await foldChatDirtyMarks({
      limit: 1,
      only: { scope: "APPOINTMENT", scopeId: appointmentId },
    });

    const streamChannelId = getDmChannelId(host.userId, learner.userId);
    expect(folded.marksFolded).toBe(1);
    expect(folded.dirtied).toContain(streamChannelId);
    const row = await prisma.chatChannel.findUniqueOrThrow({
      where: { streamChannelId },
    });
    expect(row).toMatchObject({ kind: "DIRECT", revision: 1 });
    expect(row.dirtyAt).not.toBeNull();
    await expect(
      prisma.chatChannelDirtyMark.count({
        where: { scope: "APPOINTMENT", scopeId: appointmentId },
      }),
    ).resolves.toBe(1);

    await foldChatDirtyMarks({
      only: { scope: "APPOINTMENT", scopeId: appointmentId },
    });
    await expect(
      prisma.chatChannel.findUniqueOrThrow({ where: { streamChannelId } }),
    ).resolves.toMatchObject({ revision: 2 });
  });

  it("is seeded by the backfill, which writes nothing on a dry run", async () => {
    const [host, learner] = await Promise.all([seedHost(), seedConsultee()]);
    const { appointmentId } = await pastConsultation(host, learner, 1);
    await prisma.chatChannelDirtyMark.deleteMany({
      where: { scope: "APPOINTMENT", scopeId: appointmentId },
    });
    const count = () =>
      prisma.chatChannelDirtyMark.count({
        where: { scope: "APPOINTMENT", scopeId: appointmentId },
      });

    const dry = await backfillChatChannelMarks({ apply: false });
    expect(dry.appointmentMarks).toBeGreaterThan(0);
    await expect(count()).resolves.toBe(0);

    await backfillChatChannelMarks({ apply: true });
    await expect(count()).resolves.toBe(1);
  });
});
