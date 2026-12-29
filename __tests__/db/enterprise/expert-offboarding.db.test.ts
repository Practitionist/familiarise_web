/**
 * An organisation deals with an expert's sessions on its plans before that
 * expert is removed, suspended or loses the Expert persona, on real Postgres:
 * the refusal names the bookings, a booking made at the same moment cannot
 * slip past it, and afterwards the expert hosts nothing there and the plans
 * are off sale.
 */
import { describe, expect, it, vi } from "vitest";
import "../booking/harness-request-doors";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  HOUR_MS,
  futureAt,
  gate,
  seedLearner,
  seedHost,
  seedPaidMentorship,
  untilLockWaiter,
} from "../booking/harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "../booking/harness-host";
import { orgOperator, sessionUser } from "../booking/harness-edges";
import {
  membershipOf,
  seedBookedOneToOne,
  seedBookedTrial,
  seedClassOfFour,
  seedOrgWithExpert,
  type SeededOrg,
} from "./harness-org";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/stream/org-access-revocation", () => ({
  revokeMemberStreamAccess: vi.fn(async function () {
    return {
      complete: true,
      failures: [],
    };
  }),
}));
vi.mock("../../../lib/api/after-safe", () => ({
  scheduleAfter: async () => undefined,
}));

// The room doors run up to their first Stream call, which nothing here reaches.
vi.mock("../../../lib/stream-client", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/stream-client")>(
    "../../../lib/stream-client",
  )),
  isStreamConfigured: () => true,
}));
vi.mock("../../../actions/stream/chat/user.action", () => ({
  upsertUsersToStream: vi.fn(async function () {
    return { droppedIds: [] };
  }),
}));

/** Parks a request door inside its write transaction, once it has judged the expert. */
const afterJudged: { current: (() => Promise<void>) | null } = vi.hoisted(
  () => ({
    current: null,
  }),
);
vi.mock("../../../lib/booking/request-caps", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/booking/request-caps")
  >("../../../lib/booking/request-caps");
  return {
    ...actual,
    capacityRefusal: async (
      ...args: Parameters<typeof actual.capacityRefusal>
    ) => {
      const refusal = await actual.capacityRefusal(...args);
      const park = afterJudged.current;
      afterJudged.current = null;
      await park?.();
      return refusal;
    },
  };
});

/** Parks a checkout inside its commit, once the booking is written. */
const afterBooked: { current: (() => Promise<void>) | null } = vi.hoisted(
  () => ({
    current: null,
  }),
);
vi.mock("../../../lib/payments/checkout/commit/payment-row", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/checkout/commit/payment-row")
  >("../../../lib/payments/checkout/commit/payment-row");
  return {
    ...actual,
    writeCheckoutPayment: async (
      ...args: Parameters<typeof actual.writeCheckoutPayment>
    ) => {
      const row = await actual.writeCheckoutPayment(...args);
      const park = afterBooked.current;
      afterBooked.current = null;
      await park?.();
      return row;
    },
  };
});

import { POST as requestTrial } from "../../../app/api/trials/route";
import { DELETE as cancelTrial } from "../../../app/api/trials/[trialId]/route";
import { GET as readObligations } from "../../../app/api/organizations/[orgId]/members/[memberId]/obligations/route";
import { POST as reopenRoom } from "../../../app/api/meetings/[meetingId]/reopen/route";
import { POST as startRecording } from "../../../app/api/stream/recordings/start/route";
import {
  buildRoomCallPlan,
  readSlotForCaller,
} from "../../../lib/meetings/call-provisioning";
import { POST as requestForApproval } from "../../../app/api/scheduling/request-for-approval/route";
import { PATCH as patchMember } from "../../../app/api/organizations/[orgId]/members/[memberId]/route";
import {
  DELETE as catalogArchive,
  GET as listCatalog,
} from "../../../app/api/organizations/[orgId]/catalog/route";
import { handleCheckout } from "../../../lib/payments/checkout";
import { removeMember } from "../../../lib/enterprise/member-removal";
import { resolveMeetingAccess } from "../../../lib/meetings/access";

const remove = (org: SeededOrg, force = true) =>
  removeMember({
    orgId: org.orgId,
    memberId: org.memberId,
    actor: { orgMembershipId: org.ownerMembershipId, role: "OWNER" },
    actorUserId: org.ownerUserId,
    force,
  });

/** The organisation's Owner is the operator every organisation route sees. */
function actAsOwner(org: SeededOrg, signedInMinutesAgo = 0) {
  orgOperator.current = {
    member: { id: org.ownerMembershipId, role: "OWNER" },
    org: { canHost: true, canSponsor: false, name: "Host org" },
    session: {
      user: { id: org.ownerUserId, name: "Operator" },
      session: {
        createdAt: new Date(Date.now() - signedInMinutesAgo * 60_000),
      },
    },
  };
}

async function patch(org: SeededOrg, body: object, signedInMinutesAgo = 0) {
  actAsOwner(org, signedInMinutesAgo);
  const res = await patchMember(
    new NextRequest("https://app.test/api/members", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ orgId: org.orgId, memberId: org.memberId }) },
  );
  return { status: res.status, body: await res.json() };
}

const hostedBy = (appointmentId: string) => ({
  code: "EXPERT_HOSTS_SESSIONS",
  httpStatus: 409,
  sessions: [expect.objectContaining({ appointmentId })],
});

const planOf = (id: string) =>
  prisma.consultationPlan.findUniqueOrThrow({
    where: { id },
    select: { archivedAt: true },
  });

describe("an expert who still hosts a session of the organisation", () => {
  it("is not removed, not even by an Owner who forces it, and the refusal names the booking", async () => {
    const org = await seedOrgWithExpert();
    const booked = await seedBookedOneToOne(org.host, org.orgId);

    await expect(remove(org)).rejects.toMatchObject(
      hostedBy(booked.appointmentId),
    );

    // The expert's own exit is refused in words said to them.
    await expect(
      removeMember({
        orgId: org.orgId,
        memberId: org.memberId,
        actor: {
          kind: "self",
          orgMembershipId: org.memberId,
          role: "MEMBER",
        },
        actorUserId: org.host.userId,
        force: false,
      }),
    ).rejects.toMatchObject({
      ...hostedBy(booked.appointmentId),
      message: expect.stringMatching(/^You still host sessions /),
    });

    expect((await membershipOf(org.memberId)).status).toBe("ACTIVE");
    actAsOwner(org);
    const listed = await readObligations(
      new NextRequest("https://app.test/api/obligations"),
      { params: Promise.resolve({ orgId: org.orgId, memberId: org.memberId }) },
    );
    expect(await listed.json()).toMatchObject({
      sessions: [
        {
          appointmentId: booked.appointmentId,
          kind: "CONSULTATION",
          title: "Database tier consultation",
          startsAt: futureAt(5, 9).toISOString(),
        },
      ],
    });
  });

  it("is not suspended, and does not lose the Expert persona", async () => {
    const org = await seedOrgWithExpert();
    const booked = await seedBookedOneToOne(org.host, org.orgId);
    const refused = {
      status: 409,
      body: {
        code: "EXPERT_HOSTS_SESSIONS",
        sessions: [
          expect.objectContaining({ appointmentId: booked.appointmentId }),
        ],
      },
    };

    expect(await patch(org, { status: "SUSPENDED" })).toMatchObject(refused);
    expect(await patch(org, { role: "MANAGER", persona: null })).toMatchObject(
      refused,
    );

    expect(await membershipOf(org.memberId)).toMatchObject({
      status: "ACTIVE",
      persona: "EXPERT",
    });
  });

  it("is held by a session in progress, a booked trial and a paid plan with sessions left", async () => {
    const running = await seedOrgWithExpert();
    const live = await seedBookedOneToOne(running.host, running.orgId, {
      startsAt: new Date(Date.now() - 10 * 60_000),
    });
    await expect(remove(running)).rejects.toMatchObject(
      hostedBy(live.appointmentId),
    );

    const withTrial = await seedOrgWithExpert();
    const trial = await seedBookedTrial(withTrial.host, withTrial.orgId);
    await expect(remove(withTrial)).rejects.toMatchObject(
      hostedBy(trial.appointmentId),
    );

    const withPlan = await seedOrgWithExpert();
    const plan = await seedPaidMentorship(
      withPlan.host,
      await seedLearner(),
      new Date(Date.now() - 24 * HOUR_MS),
    );
    const { mentorshipPlanId } = await prisma.mentorship.update({
      where: { id: plan.mentorshipId },
      data: { status: "APPROVED" },
    });
    await prisma.mentorshipPlan.update({
      where: { id: mentorshipPlanId },
      data: { organizationId: withPlan.orgId },
    });
    await expect(remove(withPlan)).rejects.toMatchObject(
      hostedBy(plan.appointmentId),
    );
  });

  it("is held by a class between batches until its sessions are placed or its period is over", async () => {
    const between = await seedOrgWithExpert();
    const { id } = await seedClassOfFour(between, { held: 2, periodDays: 20 });
    await expect(remove(between)).rejects.toMatchObject(hostedBy(id));

    const complete = await seedOrgWithExpert();
    await seedClassOfFour(complete, { held: 4, periodDays: 20 });
    expect(await remove(complete)).toEqual({ removed: true });

    const over = await seedOrgWithExpert();
    await seedClassOfFour(over, { held: 2, periodDays: -1 });
    expect(await remove(over)).toEqual({ removed: true });
  });

  it("is held until the room ends, the host's extension included", async () => {
    /** An hour-long session booked to end `minutes` ago, in a room extended by a quarter of an hour. */
    const extendedRoom = async (minutes: number) => {
      const org = await seedOrgWithExpert();
      const { appointmentId, occurrenceId } = await seedBookedOneToOne(
        org.host,
        org.orgId,
        { startsAt: new Date(Date.now() - (60 + minutes) * 60_000) },
      );
      await prisma.meeting.create({
        data: {
          streamCallId: `occurrence-${occurrenceId}`,
          appointmentOccurrenceId: occurrenceId,
          extendedSeconds: 900,
          extensionsUsed: 1,
        },
      });
      return { org, appointmentId };
    };

    const running = await extendedRoom(5);
    await expect(remove(running.org)).rejects.toMatchObject(
      hostedBy(running.appointmentId),
    );
    const over = await extendedRoom(20);
    expect(await remove(over.org)).toEqual({ removed: true });
  });

  it("is held by a trial whose move is still open after the time it moved from", async () => {
    const org = await seedOrgWithExpert();
    const trial = await seedBookedTrial(
      org.host,
      org.orgId,
      new Date(Date.now() - 3 * HOUR_MS),
    );
    await prisma.appointmentOccurrence.update({
      where: { id: trial.occurrenceId },
      data: { isTentative: true, completionStatus: "RESCHEDULED" },
    });

    await expect(remove(org)).rejects.toMatchObject(
      hostedBy(trial.appointmentId),
    );
  });

  it("is free to go once the booking is cancelled, whatever they host outside the organisation", async () => {
    const org = await seedOrgWithExpert();
    const other = await seedOrgWithExpert(org.host);
    await seedBookedOneToOne(org.host, null, { startsAt: futureAt(7, 9) });
    await seedBookedOneToOne(org.host, other.orgId, {
      startsAt: futureAt(8, 9),
    });
    const booked = await seedBookedOneToOne(org.host, org.orgId);
    await prisma.consultation.update({
      where: { id: booked.consultationId as string },
      data: { status: "CANCELLED" },
    });

    expect(await remove(org, true)).toEqual({ removed: true });
    expect((await membershipOf(org.memberId)).status).toBe("REMOVED");
    expect((await membershipOf(other.memberId)).status).toBe("ACTIVE");
  });
});

/** The organisation's published consultation, taking requests or direct checkouts. */
async function sellableOrg(bookingMode: "REQUEST" | "INSTANT") {
  const org = await seedOrgWithExpert();
  await publishEveryHour(org.host);
  await prisma.expertProfile.update({
    where: { id: org.host.expertProfileId },
    data: { isAcceptingRequests: true, bookingMode },
  });
  const plan = await seedConsultationPlan(
    org.host,
    "Organisation consultation",
  );
  await prisma.consultationPlan.update({
    where: { id: plan.id },
    data: { organizationId: org.orgId },
  });
  return { ...org, planId: plan.id };
}
type Sellable = Awaited<ReturnType<typeof sellableOrg>>;

async function postJson(
  handler: (req: NextRequest) => Promise<Response>,
  body: object,
) {
  const res = await handler(
    new NextRequest("https://x.test/api", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, code: (await res.json()).code };
}

async function askForTime(org: Sellable) {
  const learner = await seedLearner();
  const { id: windowId } =
    await prisma.availabilityWindowCustom.findFirstOrThrow({
      where: { expertProfileId: org.host.expertProfileId },
      select: { id: true },
    });
  const startsAt = futureAt(6, 10);
  sessionUser.current = { id: learner.userId };
  return postJson(requestForApproval, {
    expertProfileId: org.host.expertProfileId,
    consultationPlanId: org.planId,
    availabilityWindowCustomId: windowId,
    startsAt: startsAt.toISOString(),
    endsAt: new Date(startsAt.getTime() + HOUR_MS).toISOString(),
  });
}

const buy = async (org: Sellable) => {
  const buyer = await seedBuyer();
  return handleCheckout(
    consultationCheckout(org.planId, futureAt(6, 10), `org-${randomUUID()}`),
    buyer.userId,
  );
};

/** Bookings on the plan that the expert, as they stand now, may not host. */
async function hostless(org: Sellable): Promise<number> {
  const { status } = await membershipOf(org.memberId);
  return status === "ACTIVE"
    ? 0
    : prisma.consultation.count({ where: { consultationPlanId: org.planId } });
}

describe("a removal or suspension and a new booking at the same moment", () => {
  it("a request already past its checks commits, and the removal waits for it and is refused", async () => {
    const org = await sellableOrg("REQUEST");
    const judged = gate();
    afterJudged.current = () => judged.park();

    const request = askForTime(org);
    await judged.arrived;
    const removal = remove(org).then(
      () => "removed",
      (error: { code?: string }) => error.code,
    );
    await Promise.race([removal, untilLockWaiter().catch(() => undefined)]);
    judged.open();

    expect(await request).toMatchObject({ status: 201 });
    expect(await removal).toBe("EXPERT_HOSTS_SESSIONS");
    expect(await hostless(org)).toBe(0);
  }, 40_000);

  it("a checkout already written and a suspension never both commit", async () => {
    const org = await sellableOrg("INSTANT");
    const booked = gate();
    afterBooked.current = () => booked.park();

    const checkout = buy(org).then(
      () => "booked",
      (error: { code?: string }) => error.code,
    );
    await booked.arrived;
    const suspension = patch(org, { status: "SUSPENDED" });
    await Promise.race([suspension, untilLockWaiter().catch(() => undefined)]);
    booked.open();

    const outcome = await checkout;
    const { status } = await suspension;
    expect([
      ["booked", 409],
      ["PLAN_ARCHIVED", 200],
    ]).toContainEqual([outcome, status]);
    expect(await hostless(org)).toBe(0);
  }, 40_000);
});

describe("the organisation's plan once its expert is out", () => {
  it("is off sale at every door, comes back with the expert, and is not restored by hand before that", async () => {
    const org = await sellableOrg("INSTANT");
    const heldBack = await seedConsultationPlan(org.host, "Withdrawn earlier");
    const earlier = new Date("2026-01-05T00:00:00.000Z");
    await prisma.consultationPlan.update({
      where: { id: heldBack.id },
      data: { organizationId: org.orgId, archivedAt: earlier },
    });
    const own = await seedConsultationPlan(org.host, "Personal consultation");
    const webinarPlan = await prisma.webinarPlan.create({
      data: {
        title: "Organisation webinar",
        pricePaise: BigInt(50_000),
        durationInHours: 1,
        expertProfileId: org.host.expertProfileId,
        organizationId: org.orgId,
      },
    });

    expect((await patch(org, { status: "SUSPENDED" })).status).toBe(200);

    expect((await planOf(org.planId)).archivedAt).not.toBeNull();
    expect((await planOf(own.id)).archivedAt).toBeNull();
    await expect(buy(org)).rejects.toMatchObject({ code: "PLAN_ARCHIVED" });
    const restore = await catalogArchive(
      new NextRequest("https://app.test/api/catalog?restore=true", {
        method: "DELETE",
        body: JSON.stringify({ kind: "WEBINAR", planIds: [webinarPlan.id] }),
      }),
      { params: Promise.resolve({ orgId: org.orgId }) },
    );
    expect(restore.status).toBe(409);

    expect((await patch(org, { status: "ACTIVE" })).status).toBe(200);
    expect((await planOf(org.planId)).archivedAt).toBeNull();
    expect((await planOf(heldBack.id)).archivedAt).toEqual(earlier);
  });

  it("a rejoined expert's 1:1 and mentorship plans go back on sale from the catalog, by an operator's hand", async () => {
    const org = await sellableOrg("INSTANT");
    const mentorship = await prisma.mentorshipPlan.create({
      data: {
        title: "Organisation mentorship",
        pricePaise: BigInt(400_000),
        expertProfileId: org.host.expertProfileId,
        organizationId: org.orgId,
      },
    });
    const restore = async (kind: string, planId: string) => {
      actAsOwner(org);
      const res = await catalogArchive(
        new NextRequest("https://app.test/api/catalog?restore=true", {
          method: "DELETE",
          body: JSON.stringify({ kind, planIds: [planId] }),
        }),
        { params: Promise.resolve({ orgId: org.orgId }) },
      );
      return res.status;
    };
    const mentorshipArchived = async () =>
      (
        await prisma.mentorshipPlan.findUniqueOrThrow({
          where: { id: mentorship.id },
          select: { archivedAt: true },
        })
      ).archivedAt !== null;

    await remove(org);
    expect(await restore("CONSULTATION", org.planId)).toBe(409);

    await prisma.orgMembership.update({
      where: { id: org.memberId },
      data: { status: "ACTIVE" },
    });
    expect((await planOf(org.planId)).archivedAt).not.toBeNull();
    expect(await mentorshipArchived()).toBe(true);
    const listed = await listCatalog(
      new NextRequest("https://app.test/api/catalog?includeArchived=true"),
      { params: Promise.resolve({ orgId: org.orgId }) },
    );
    expect(await listed.json()).toMatchObject({
      consultations: [{ id: org.planId, pricePaise: "100000" }],
      mentorships: [{ id: mentorship.id, pricePaise: "400000" }],
    });

    expect(await restore("CONSULTATION", org.planId)).toBe(200);
    expect(await restore("MENTORSHIP", mentorship.id)).toBe(200);
    expect((await planOf(org.planId)).archivedAt).toBeNull();
    expect(await mentorshipArchived()).toBe(false);
  });

  /** The expert is out, but the plan was never taken off sale: only the write can refuse. */
  const stillListed = async (mode: "REQUEST" | "INSTANT") => {
    const org = await sellableOrg(mode);
    await prisma.orgMembership.update({
      where: { id: org.memberId },
      data: { status: "SUSPENDED" },
    });
    return org;
  };

  it("a request for a plan still listed is refused by its own write", async () => {
    const org = await stillListed("REQUEST");
    expect(await askForTime(org)).toEqual({
      status: 409,
      code: "PLAN_ARCHIVED",
    });
    expect(await hostless(org)).toBe(0);
  });

  it("a checkout of a plan still listed is refused by its own write", async () => {
    const org = await stillListed("INSTANT");
    await expect(buy(org)).rejects.toMatchObject({ code: "PLAN_ARCHIVED" });
    expect(await hostless(org)).toBe(0);
  });

  it("a trial on it is refused the same way", async () => {
    const org = await seedOrgWithExpert();
    await publishEveryHour(org.host);
    const plan = await prisma.mentorshipPlan.create({
      data: {
        title: "Organisation mentorship",
        pricePaise: BigInt(400_000),
        trialEnabled: true,
        expertProfileId: org.host.expertProfileId,
        organizationId: org.orgId,
      },
    });
    await prisma.orgMembership.update({
      where: { id: org.memberId },
      data: { status: "SUSPENDED" },
    });
    const learner = await seedLearner();
    sessionUser.current = {
      id: learner.userId,
      role: "USER",
      learnerProfileId: learner.learnerProfileId,
    };
    const startsAt = futureAt(6, 11);

    expect(
      await postJson(requestTrial, {
        expertProfileId: org.host.expertProfileId,
        mentorshipPlanId: plan.id,
        slot: {
          startsAt: startsAt.toISOString(),
          endsAt: new Date(startsAt.getTime() + HOUR_MS / 2).toISOString(),
        },
      }),
    ).toEqual({ status: 409, code: "PLAN_ARCHIVED" });
    expect(
      await prisma.trial.count({ where: { mentorshipPlanId: plan.id } }),
    ).toBe(0);
  });
});

describe("the room of a session that is on now", () => {
  const now = () => new Date(Date.now() - 10 * 60_000);
  async function roomOf(occurrenceId: string) {
    const streamCallId = `occurrence-${occurrenceId}`;
    await prisma.meeting.create({
      data: { streamCallId, appointmentOccurrenceId: occurrenceId },
    });
    return streamCallId;
  }
  const suspend = (memberId: string) =>
    prisma.orgMembership.update({
      where: { id: memberId },
      data: { status: "SUSPENDED" },
    });

  it("admits the expert as host while active, and refuses them once suspended; the learner still joins", async () => {
    const org = await seedOrgWithExpert();
    const booked = await seedBookedOneToOne(org.host, org.orgId, {
      startsAt: now(),
    });
    const room = await roomOf(booked.occurrenceId);
    expect(await resolveMeetingAccess(room, org.host.userId)).toMatchObject({
      hasAccess: true,
      role: "host",
    });

    await suspend(org.memberId);

    expect(await resolveMeetingAccess(room, org.host.userId)).toMatchObject({
      hasAccess: false,
      role: null,
    });
    expect(
      await resolveMeetingAccess(room, booked.learner.userId),
    ).toMatchObject({ hasAccess: true, role: "participant" });
  });

  it("asks the same at every other door that names a host", async () => {
    const org = await seedOrgWithExpert();
    const booked = await seedBookedOneToOne(org.host, org.orgId, {
      startsAt: now(),
    });
    const room = await roomOf(booked.occurrenceId);
    const { id: meetingId } = await prisma.meeting.findUniqueOrThrow({
      where: { streamCallId: room },
      select: { id: true },
    });
    const asExpert = {
      id: org.host.userId,
      role: "USER",
      expertProfileId: org.host.expertProfileId,
    };
    sessionUser.current = asExpert;
    expect(await readSlotForCaller(booked.occurrenceId)).not.toBeNull();

    await suspend(org.memberId);

    expect(await readSlotForCaller(booked.occurrenceId)).toBeNull();
    const reopened = await reopenRoom(
      new NextRequest("https://x.test/api/reopen", { method: "POST" }),
      { params: Promise.resolve({ meetingId: room }) },
    );
    expect(reopened.status).toBe(403);
    expect(await postJson(startRecording, { meetingId })).toMatchObject({
      status: 403,
    });

    sessionUser.current = { id: booked.learner.userId, role: "USER" };
    const slot = await readSlotForCaller(booked.occurrenceId);
    if (!slot) throw new Error("the learner is on this session");
    const payload = await buildRoomCallPlan(slot, {
      extendedSeconds: 0,
      extensionsUsed: 0,
    });
    expect(payload.data.members?.map((m) => m.user_id)).toEqual([
      booked.learner.userId,
    ]);
  });

  it("follows the same rule for a trial, and leaves the expert's own sessions alone", async () => {
    const org = await seedOrgWithExpert();
    const trial = await seedBookedTrial(org.host, org.orgId, now());
    const trialRoom = await roomOf(trial.occurrenceId);
    await suspend(org.memberId);
    expect(
      await resolveMeetingAccess(trialRoom, org.host.userId),
    ).toMatchObject({ hasAccess: false, role: null });
    sessionUser.current = {
      id: org.host.userId,
      role: "USER",
      expertProfileId: org.host.expertProfileId,
    };
    const cancel = await cancelTrial(
      new NextRequest("https://x.test/api/trials", { method: "DELETE" }),
      { params: Promise.resolve({ trialId: trial.trialId }) },
    );
    expect(cancel.status).toBe(404);

    const own = await seedOrgWithExpert(await seedHost());
    const personal = await seedBookedOneToOne(own.host, null, {
      startsAt: now(),
    });
    await suspend(own.memberId);
    expect(
      await resolveMeetingAccess(
        await roomOf(personal.occurrenceId),
        own.host.userId,
      ),
    ).toMatchObject({ hasAccess: true, role: "host" });
  });

  it("refuses a co-host suspended by the plan's organisation, and admits a guest co-host with no membership", async () => {
    const org = await seedOrgWithExpert();
    const plan = await prisma.webinarPlan.create({
      data: {
        title: "Organisation webinar",
        pricePaise: BigInt(50_000),
        durationInHours: 1,
        expertProfileId: org.host.expertProfileId,
        organizationId: org.orgId,
      },
    });
    const appointment = await prisma.appointment.create({
      data: {
        appointmentType: "WEBINAR",
        webinar: { create: { status: "SCHEDULED", webinarPlanId: plan.id } },
        occurrences: {
          create: {
            ordinal: 1,
            startsAt: now(),
            endsAt: new Date(Date.now() + HOUR_MS),
            expertProfileId: org.host.expertProfileId,
          },
        },
      },
      select: { occurrences: { select: { id: true } } },
    });
    const coHost = await seedHost();
    await prisma.collaborator.create({
      data: {
        collaboratorType: "WEBINAR",
        webinarPlanId: plan.id,
        expertProfileId: coHost.expertProfileId,
        role: "CO_HOST",
        tier: "PRESENTER",
        revenueShareBps: 1_000,
      },
    });
    await prisma.collaborator.updateMany({
      where: { webinarPlanId: plan.id },
      data: { status: "ACCEPTED" },
    });
    const room = await roomOf(appointment.occurrences[0].id);
    expect(await resolveMeetingAccess(room, coHost.userId)).toMatchObject({
      hasAccess: true,
      role: "host",
      coPresenter: true,
    });

    await prisma.orgMembership.create({
      data: {
        userId: coHost.userId,
        organizationId: org.orgId,
        role: "MEMBER",
        persona: "EXPERT",
        expertProfileId: coHost.expertProfileId,
        status: "SUSPENDED",
      },
    });

    expect(await resolveMeetingAccess(room, coHost.userId)).toMatchObject({
      hasAccess: false,
      role: null,
    });
  });
});

describe("moving where an expert is paid", () => {
  const recipientOf = async (org: SeededOrg) =>
    (
      await prisma.orgMembership.findUniqueOrThrow({
        where: { id: org.memberId },
        select: { payoutRecipient: true },
      })
    ).payoutRecipient;

  it.each([
    ["by name", { payoutRecipient: "SELF" }],
    ["by dropping the Expert persona", { role: "MANAGER", persona: null }],
  ])(
    "%s asks for a fresh sign-in and changes nothing without one",
    async (_name, body) => {
      const org = await seedOrgWithExpert();
      await prisma.orgMembership.update({
        where: { id: org.memberId },
        data: { payoutRecipient: "ORGANIZATION" },
      });

      expect(await patch(org, body, 16)).toMatchObject({
        status: 403,
        body: { code: "REAUTH_REQUIRED" },
      });
      expect(await recipientOf(org)).toBe("ORGANIZATION");
      expect((await membershipOf(org.memberId)).status).toBe("ACTIVE");

      // Saving the form with the recipient it already has moves nothing.
      expect(
        (await patch(org, { payoutRecipient: "ORGANIZATION" }, 16)).status,
      ).toBe(200);

      expect((await patch(org, body)).status).toBe(200);
      expect(await recipientOf(org)).toBe("SELF");
    },
  );
});
