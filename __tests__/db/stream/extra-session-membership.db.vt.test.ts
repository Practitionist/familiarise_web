/**
 * The rooms of extra sessions follow the class's or mentorship's membership, on real Postgres through the real
 * doors: who leaves an extra's open room, who stays in it, and what the extension of an extra checks.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
  type SeededHost,
} from "../booking/harness";
import {
  acceptedCoInstructor,
  seatClassBuyer,
  seedClassUnderWay,
} from "../booking/harness-class-series.vt";
import {
  duringGrant,
  inRoom,
  openExtra,
  openRooms,
} from "./harness-open-rooms.vt";

vi.mock("../../../lib/stream-client", async () =>
  (
    await vi.importActual<typeof import("./harness-open-rooms.vt")>(
      "./harness-open-rooms.vt",
    )
  ).openRoomsClient(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges.vt")>(
      "../booking/harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/backoffice/maintenance-gate", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/backoffice/maintenance-gate")
  >("../../../lib/backoffice/maintenance-gate")),
  assertMoneyDoorsOpen: async () => undefined,
}));
vi.mock("../../../lib/maintenance-money-gate", () => ({
  moneyEffectRefusal: async () => null,
}));
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges.vt")>(
      "../booking/harness-edges.vt",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/compliance/dpdp")>(
    "../../../lib/compliance/dpdp",
  )),
  checkConsent: async () => true,
}));
vi.mock("../../../actions/stream/chat/user.action", () => ({
  upsertUsersToStream: async () => ({ users: {}, droppedIds: [] }),
}));
const mockCaller = vi.hoisted(() => ({ id: "" }));
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: { id: mockCaller.id } } }),
}));
const mockHostSession: { user: object | null } = vi.hoisted(() => ({
  user: null,
}));
vi.mock("../../../lib/auth-server", () => ({
  getSession: async () => mockHostSession,
}));
vi.mock("../../../lib/maintenance", () => ({
  getMaintenanceState: async () => ({ phase: "OFF" }),
}));

import { provisionAppointmentMeeting } from "../../../actions/stream/meetings/meeting.action";
import { POST as join } from "../../../app/api/meetings/[meetingId]/join/route";
import { POST as extend } from "../../../app/api/meetings/[meetingId]/extend/route";
import { removeAttendeeForConduct } from "../../../lib/booking/conduct-removal";
import { leaveEventSeat } from "../../../lib/booking/seat-leave";
import {
  afterCollaborationEnded,
  endCollaboration,
} from "../../../lib/collaborators/ending";
import { scrubUser } from "../../../lib/compliance/erasure/scrub-user";
import { addPaidSeatsToOpenCalls } from "../../../lib/meetings/seat-call-members";
import { cancelFutureEngagementsForUser } from "../../../lib/moderation/cancel-user-engagements";
import {
  redriveAccessRevocation,
  revokeEndedSeatAccess,
  revokeRefundedSeatAccess,
} from "../../../lib/stream/access-revocation";
import { revokeMemberStreamAccess } from "../../../lib/stream/org-access-revocation";
import { seedOrgWithExpert } from "../enterprise/harness-org";

const SHAPE = { price: 8_000, sessions: 4, delivered: 2 };

beforeEach(() => {
  openRooms.clear();
  duringGrant.run = null;
});

/** A learner on a price-free seat of the class. */
async function seatLearner(appointmentId: string) {
  const { userId } = await seedConsultee();
  await prisma.appointmentParticipant.create({
    data: { appointmentId, userId, role: "LEARNER", status: "CONFIRMED" },
  });
  return userId;
}

/** A class with two learners, all of them in the open room of its extra. */
async function classInExtra({ over = false } = {}) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    ...SHAPE,
    ...(over && { delivered: SHAPE.sessions }),
  });
  if (over) {
    await prisma.class.update({
      where: { id: cls.classId },
      data: { status: "COMPLETED" },
    });
  }
  const leaver = await seatLearner(cls.appointmentId);
  const other = await seatLearner(cls.appointmentId);
  const extra = await openExtra(cls.appointmentId, host, [leaver, other]);
  return { host, cls, leaver, other, extra };
}

const seatStatus = async (appointmentId: string, userId: string) =>
  (
    await prisma.appointmentParticipant.findUniqueOrThrow({
      where: { appointmentId_userId: { appointmentId, userId } },
      select: { status: true },
    })
  ).status;

async function joinAs(userId: string, callId: string) {
  mockCaller.id = userId;
  const res = await join(
    new NextRequest(`http://localhost/api/meetings/${callId}/join`, {
      method: "POST",
    }),
    { params: Promise.resolve({ meetingId: callId }) },
  );
  return { status: res.status, body: await res.json() };
}

describe("a learner whose place in the class ends", () => {
  it("leaves the open extra when the host removes them; the other learner and the host stay", async () => {
    const { host, cls, leaver, other, extra } = await classInExtra();
    await leaveEventSeat({
      kind: "class",
      eventId: cls.classId,
      userId: leaver,
      actorUserId: host.userId,
      isSelfLeave: false,
    });
    // The extra has begun, so its copy of the seat is history and decides nothing.
    expect(await seatStatus(extra.id, leaver)).toBe("CONFIRMED");
    expect(inRoom(extra.callId)).toEqual([host.userId, other].sort());
    expect(
      await prisma.streamRevocationOutbox.findFirst({
        where: { planId: cls.appointmentId, userId: leaver },
        select: { kind: true, status: true },
      }),
    ).toEqual({ kind: "SEAT_ACCESS_REVOKE", status: "SENT" });
  });

  it("is blocked from the open extra by a conduct removal", async () => {
    const { host, cls, leaver, other, extra } = await classInExtra();
    await removeAttendeeForConduct({
      appointmentId: cls.appointmentId,
      targetUserId: leaver,
      actorUserId: host.userId,
      reason: "HARASSMENT",
      authorizeTx: async () => true,
    });
    expect([...openRooms.get(extra.callId)!.blocked]).toEqual([leaver]);
    expect(inRoom(extra.callId)).toEqual([host.userId, other].sort());
  });

  it("leaves the open extra when a refund ended the seat", async () => {
    const { host, cls, other, extra } = await classInExtra();
    const buyer = await seatClassBuyer(cls, SHAPE);
    openRooms.get(extra.callId)!.members.add(buyer.userId);
    const refund = await prisma.refund.create({
      data: {
        paymentId: buyer.paymentId,
        refundId: `rfnd_dbtier_${extra.id}`,
        amountPaise: SHAPE.price,
        status: "SUCCEEDED",
        paymentGateway: "RAZORPAY",
      },
    });
    await prisma.appointmentParticipant.updateMany({
      where: { paymentId: buyer.paymentId },
      data: { status: "REFUNDED" },
    });
    await revokeRefundedSeatAccess({
      refundId: refund.id,
      payerUserId: buyer.userId,
    });
    expect(inRoom(extra.callId)).not.toContain(buyer.userId);
    expect(inRoom(extra.callId)).toContain(other);
    expect(inRoom(extra.callId)).toContain(host.userId);
  });

  it("keeps the room while the seat on the class is held, whatever the extra's copy says", async () => {
    const { cls, leaver, extra } = await classInExtra();
    await prisma.appointmentParticipant.updateMany({
      where: { appointmentId: extra.id },
      data: { status: "CANCELLED" },
    });
    await revokeEndedSeatAccess(cls.appointmentId, [leaver]);
    expect(inRoom(extra.callId)).toContain(leaver);
    expect(await joinAs(leaver, extra.callId)).toMatchObject({ status: 200 });
    expect(inRoom(extra.callId)).toContain(leaver);
  });

  it("is not let into the extra when the seat ends while the join is under way", async () => {
    const { cls, leaver, other, extra } = await classInExtra();
    duringGrant.run = () =>
      prisma.appointmentParticipant.updateMany({
        where: { appointmentId: cls.appointmentId, userId: leaver },
        data: { status: "CANCELLED" },
      });
    expect(await joinAs(leaver, extra.callId)).toMatchObject({
      status: 403,
      body: { code: "BOOKING_ENDED" },
    });
    expect(inRoom(extra.callId)).not.toContain(leaver);
    expect(inRoom(extra.callId)).toContain(other);
  });

  it("is a member of the open extra from the moment their seat is confirmed", async () => {
    const { cls, extra } = await classInExtra();
    const joiner = await seatLearner(cls.appointmentId);
    await addPaidSeatsToOpenCalls(cls.appointmentId);
    expect(inRoom(extra.callId)).toContain(joiner);
  });
});

describe("a co-host whose place on the class's team ends", () => {
  async function removeCohost(classId: string, cohost: SeededHost) {
    const row = await prisma.collaborator.findFirstOrThrow({
      where: { expertProfileId: cohost.expertProfileId },
      select: { id: true },
    });
    const ended = await prisma.$transaction((tx) =>
      endCollaboration(tx, {
        collaboratorId: row.id,
        to: "REMOVED",
        endedByUserId: null,
      }),
    );
    if (!ended) throw new Error(`No co-host to end on class ${classId}`);
    await afterCollaborationEnded(ended, "test");
  }

  it("leaves the open extra", async () => {
    const { host, cls, leaver, other, extra } = await classInExtra();
    const cohost = await acceptedCoInstructor(cls.classId);
    openRooms.get(extra.callId)!.members.add(cohost.userId);
    await removeCohost(cls.classId, cohost);
    expect(inRoom(extra.callId)).toEqual([host.userId, leaver, other].sort());
  });

  it("stays as a learner when they also hold a seat on the class", async () => {
    const { cls, extra } = await classInExtra();
    const cohost = await acceptedCoInstructor(cls.classId);
    await prisma.appointmentParticipant.create({
      data: {
        appointmentId: cls.appointmentId,
        userId: cohost.userId,
        role: "LEARNER",
        status: "CONFIRMED",
      },
    });
    openRooms.get(extra.callId)!.members.add(cohost.userId);
    await removeCohost(cls.classId, cohost);
    expect(inRoom(extra.callId)).toContain(cohost.userId);
  });
});

/** A mentorship and the extra its learner is in; an extra of a mentorship copies no seat. */
async function mentorshipInExtra(room: { closed?: boolean } = {}) {
  const host = await seedHost();
  const learner = await seedConsultee();
  const startsAt = new Date(Date.now() + 48 * HOUR_MS);
  const mentorship = await seedOneToOne(
    "subscription",
    host,
    learner,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "APPROVED", isTentative: false },
  );
  const extra = await openExtra(
    mentorship.appointmentId,
    host,
    [learner.userId],
    { copies: [], ...room },
  );
  return { host, learner, mentorship, extra };
}

it("an extra's room keeps no learner whose mentorship ended while it was being made", async () => {
  const { host, mentorship, extra } = await mentorshipInExtra({ closed: true });
  mockHostSession.user = {
    id: host.userId,
    role: "USER",
    banned: false,
    expertProfileId: host.expertProfileId,
  };
  duringGrant.run = () =>
    prisma.mentorship.update({
      where: { id: mentorship.mentorshipId! },
      data: { status: "CANCELLED" },
    });
  await expect(
    provisionAppointmentMeeting({ id: extra.occurrenceId }),
  ).resolves.toMatchObject({ ok: true });
  expect(inRoom(extra.callId)).toEqual([host.userId]);
});

it("the learner of a cancelled mentorship leaves the open room of its extra", async () => {
  const { host, learner, mentorship, extra } = await mentorshipInExtra();
  await revokeEndedSeatAccess(mentorship.appointmentId, [learner.userId]);
  expect(inRoom(extra.callId)).toContain(learner.userId);

  await prisma.mentorship.update({
    where: { id: mentorship.mentorshipId! },
    data: { status: "CANCELLED" },
  });
  // As the sweep finds it when the instance that cancelled died before its drive.
  await expect(
    redriveAccessRevocation({
      kind: "SEAT_ACCESS_REVOKE",
      userId: learner.userId,
      planId: mentorship.appointmentId,
      planType: null,
      createdAt: new Date(),
    }),
  ).resolves.toBeNull();
  expect(inRoom(extra.callId)).toEqual([host.userId]);
});

describe("an account that loses its standing", () => {
  const suspend = (userId: string, banExpires: Date | null) =>
    prisma.user.update({
      where: { id: userId },
      data: { banned: true, banExpires },
    });
  const endEngagements = (userId: string, actorUserId: string) =>
    cancelFutureEngagementsForUser(userId, { initiatedByUserId: actorUserId });

  it("leaves the open extra of a class still under way", async () => {
    const { host, leaver, other, extra } = await classInExtra();
    await suspend(leaver, null);
    await endEngagements(leaver, host.userId);
    expect(inRoom(extra.callId)).toEqual([host.userId, other].sort());
  });

  it("leaves the open extra of a class that is over, and keeps the seat it was delivered on", async () => {
    const { host, cls, leaver, other, extra } = await classInExtra({
      over: true,
    });
    await suspend(leaver, new Date(Date.now() + 24 * HOUR_MS));
    await endEngagements(leaver, host.userId);
    expect(inRoom(extra.callId)).toEqual([host.userId, other].sort());
    expect(await seatStatus(cls.appointmentId, leaver)).toBe("CONFIRMED");
  });

  it("is admitted again once the suspension has run out", async () => {
    const { leaver, extra } = await classInExtra({ over: true });
    await suspend(leaver, new Date(Date.now() - HOUR_MS));
    expect(await joinAs(leaver, extra.callId)).toMatchObject({ status: 200 });
    expect(inRoom(extra.callId)).toContain(leaver);
  });

  it("leaves the open extra when it is erased", async () => {
    const { host, leaver, other, extra } = await classInExtra({ over: true });
    await scrubUser(prisma, leaver);
    expect(inRoom(extra.callId)).toEqual([host.userId, other].sort());
  });
});

it("an expert out of the organisation leaves the open extra of its class", async () => {
  const org = await seedOrgWithExpert();
  const cls = await seedClassUnderWay(org.host, {
    ...SHAPE,
    delivered: SHAPE.sessions,
  });
  await prisma.class.update({
    where: { id: cls.classId },
    data: { classPlan: { update: { organizationId: org.orgId } } },
  });
  const learner = await seatLearner(cls.appointmentId);
  const extra = await openExtra(cls.appointmentId, org.host, [learner]);
  await revokeMemberStreamAccess({ userId: org.host.userId, orgId: org.orgId });
  expect(inRoom(extra.callId)).toEqual([learner]);
});

describe("fifteen more minutes for an extra", () => {
  /** The person holds a seat on someone else's session that begins as the extra ends. */
  async function busyAfter(userId: string, occurrenceId: string) {
    const { endsAt } = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: occurrenceId },
      select: { endsAt: true },
    });
    const elsewhere = await seedHost();
    const booking = await seedOneToOne(
      "consultation",
      elsewhere,
      await seedConsultee(),
      { startsAt: endsAt, endsAt: new Date(endsAt.getTime() + HOUR_MS) },
      { status: "APPROVED", isTentative: false },
    );
    await prisma.appointmentParticipant.create({
      data: {
        appointmentId: booking.appointmentId,
        userId,
        role: "LEARNER",
        status: "CONFIRMED",
      },
    });
  }
  async function extendAs(host: SeededHost, callId: string) {
    mockCaller.id = host.userId;
    const res = await extend(
      new NextRequest(`http://localhost/api/meetings/${callId}/extend`, {
        method: "POST",
      }),
      { params: Promise.resolve({ meetingId: callId }) },
    );
    return { status: res.status, body: await res.json() };
  }

  it("is granted while a learner of the class is busy next", async () => {
    const { host, leaver, extra } = await classInExtra();
    await busyAfter(leaver, extra.occurrenceId);
    expect(await extendAs(host, extra.callId)).toMatchObject({
      status: 200,
      body: { extended: true },
    });
  });

  it("is refused while a co-host of the class is busy next", async () => {
    const { host, cls, extra } = await classInExtra();
    const cohost = await acceptedCoInstructor(cls.classId);
    await busyAfter(cohost.userId, extra.occurrenceId);
    expect(await extendAs(host, extra.callId)).toMatchObject({
      status: 409,
      body: { hasConflictingNextBooking: true },
    });
  });

  it("is refused while the learner of the mentorship is busy next", async () => {
    const { host, learner, extra } = await mentorshipInExtra();
    await busyAfter(learner.userId, extra.occurrenceId);
    expect(await extendAs(host, extra.callId)).toMatchObject({
      status: 409,
      body: { hasConflictingNextBooking: true },
    });
  });
});
