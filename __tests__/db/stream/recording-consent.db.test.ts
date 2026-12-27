/**
 * Nobody is recorded without their own standing yes, on real Postgres rows: the start
 * route, the consent route, the join route and the stage route read the rows the app
 * reads, and the fake Stream answers who can be heard and whether a recording runs.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { provisionAppointmentMeeting } from "../../../actions/stream/meetings/meeting.action";
import { POST as joinRoute } from "../../../app/api/meetings/[meetingId]/join/route";
import {
  GET as noticeRoute,
  POST as decideRoute,
} from "../../../app/api/meetings/[meetingId]/recording-consent/route";
import { POST as stageRoute } from "../../../app/api/meetings/[meetingId]/stage/route";
import { POST as startRoute } from "../../../app/api/stream/recordings/start/route";
import { GET as infoRoute } from "../../../app/api/stream/meetings/[streamCallId]/recording-info/route";
import { POST as stopRoute } from "../../../app/api/stream/recordings/stop/route";
import {
  redriveAccessRevocation,
  revokeCollaboratorAccess,
} from "../../../lib/stream/access-revocation";
import {
  learnerRefusal,
  meetingHostIds,
} from "../../../lib/stream/recording-consent";
import { recordingDiscardReason } from "../../../lib/stream/recording-decline";
import { handleRecordingStarted } from "../../../lib/stream/recording-handlers";
import { getMockRedis } from "../../../lib/redis-mock";
import { clearAllStreamCaches } from "../../../lib/stream-cache";
import {
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
} from "../booking/harness";
import { seedClassUnderWay } from "../booking/harness-class-series";
import { seedWebinar } from "../booking/harness-seats";
import { seedUser } from "../seed";
import { seedOrgWithExpert } from "../enterprise/harness-org";
import { fakeRooms } from "./harness-call-roles";

vi.mock(
  "../../../lib/stream-client",
  async () =>
    (
      await vi.importActual<typeof import("./harness-call-roles")>(
        "./harness-call-roles",
      )
    ).fakeRoomsClient,
);
const mockCaller: { user: Record<string, unknown> | null } = vi.hoisted(() => ({
  user: null,
}));
vi.mock("../../../lib/auth-server", () => ({
  getSession: async () => (mockCaller.user ? { user: mockCaller.user } : null),
}));
vi.mock("../../../lib/auth-helpers", () => ({
  isPrivileged: () => false,
  requireApiAuth: async () => ({ session: { user: mockCaller.user } }),
}));
vi.mock("../../../lib/rate-limit", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/rate-limit")>(
    "../../../lib/rate-limit",
  )),
  applyRateLimit: async () => null,
}));
vi.mock("../../../lib/maintenance", () => ({
  getMaintenanceState: async () => ({ phase: "OFF" }),
}));
vi.mock("../../../lib/compliance/dpdp", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/compliance/dpdp")>(
    "../../../lib/compliance/dpdp",
  )),
  checkConsent: async () => true,
}));
vi.mock("../../../actions/stream/chat/user.action", () => ({
  upsertUsersToStream: async () => ({ users: {}, droppedIds: [] }),
}));

beforeEach(() => {
  fakeRooms.reset();
  clearAllStreamCaches();
});

const inFiveMinutes = () => new Date(Date.now() + 5 * 60_000);

async function actAs(userId: string) {
  const profile = await prisma.expertProfile.findUnique({
    where: { userId },
    select: { id: true },
  });
  mockCaller.user = {
    id: userId,
    role: "USER",
    banned: false,
    expertProfileId: profile?.id ?? null,
  };
}

const request = (body?: unknown) =>
  new NextRequest("http://localhost/api", {
    method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** A provisioned room of the appointment, and what each person can do in it. */
async function openRoom(appointmentId: string, hostId: string) {
  await actAs(hostId);
  const { id: occurrenceId } =
    await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId },
      select: { id: true },
    });
  const provisioned = await provisionAppointmentMeeting({ id: occurrenceId });
  if (!provisioned.ok) throw new Error(provisioned.refusal);
  const callId = provisioned.streamCallId;
  const { id: meetingId } = await prisma.meeting.findUniqueOrThrow({
    where: { streamCallId: callId },
    select: { id: true },
  });
  const params = { params: Promise.resolve({ meetingId: callId }) };
  const answer = async (response: Response) => ({
    status: response.status,
    ...(await response.json()),
  });
  return {
    meetingId,
    call: fakeRooms.call(callId),
    join: async (userId: string) => {
      await actAs(userId);
      return (await joinRoute(request(), params)).status;
    },
    /** Joins, and is then in the room by Stream's word. */
    enter: async (userId: string) => {
      await actAs(userId);
      const { status } = await joinRoute(request(), params);
      fakeRooms.call(callId).connected.add(userId);
      return status;
    },
    notice: async (userId: string) => {
      await actAs(userId);
      return answer(await noticeRoute(request(), params));
    },
    /** Answers the notice the page shows today, unless the test says which one it showed. */
    decide: async (
      userId: string,
      decision: "GRANTED" | "DECLINED",
      shown: { noticeVersion?: number } = { noticeVersion: 2 },
    ) => {
      await actAs(userId);
      return answer(await decideRoute(request({ decision, ...shown }), params));
    },
    stop: async () => {
      await actAs(hostId);
      return answer(await stopRoute(request({ meetingId })));
    },
    facts: async (userId: string) => {
      await actAs(userId);
      return answer(
        await infoRoute(request(), {
          params: Promise.resolve({ streamCallId: callId }),
        }),
      );
    },
    isRecording: async () =>
      (
        await prisma.meeting.findUniqueOrThrow({
          where: { id: meetingId },
          select: { isRecording: true },
        })
      ).isRecording,
    /** The sweep's turn at every order the room still owes, whatever its due time. */
    sweep: async () => {
      const rows = await prisma.streamRevocationOutbox.findMany({
        where: { planId: meetingId, status: { in: ["PENDING", "RETRY"] } },
      });
      const errors: (string | null)[] = [];
      for (const { kind, userId, planId, planType, createdAt } of rows) {
        if (kind === "ERASURE_REVOKE" || !userId) throw new Error(kind);
        errors.push(
          await redriveAccessRevocation({
            kind,
            userId,
            planId,
            planType,
            createdAt,
          }),
        );
      }
      return errors;
    },
    stage: async (targetUserId: string, action: "grant" | "revoke") => {
      await actAs(hostId);
      return answer(
        await stageRoute(request({ targetUserId, action }), params),
      );
    },
    record: async (userId = hostId) => {
      await actAs(userId);
      return answer(await startRoute(request({ meetingId })));
    },
    standing: (userId: string) =>
      prisma.recordingConsent.findUnique({
        where: { meetingId_userId: { meetingId, userId } },
        select: { decision: true, noticeVersion: true },
      }),
  };
}

type TeamRole = "CO_HOST" | "GUEST_SPEAKER" | "MODERATOR";
async function teamMember(planId: string, role: TeamRole) {
  const member = await seedHost();
  const { id } = await prisma.collaborator.create({
    data: {
      expertProfileId: member.expertProfileId,
      collaboratorType: "WEBINAR",
      webinarPlanId: planId,
      role,
      tier: role === "CO_HOST" ? "PRESENTER" : "CREW",
      revenueShareBps: 1000,
    },
  });
  await prisma.collaborator.update({
    where: { id },
    data: { status: "ACCEPTED" },
  });
  return member.userId;
}

async function learnerOn(appointmentId: string, organizationId?: string) {
  const { userId } = await seedLearner();
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId,
      userId,
      organizationId,
      role: "LEARNER",
      status: "CONFIRMED",
    },
  });
  return userId;
}

const seedOrg = () =>
  prisma.organization.create({
    data: {
      name: "Recording consent org",
      slug: `recording-consent-${crypto.randomUUID()}`,
      status: "ACTIVE",
    },
  });

async function recordableWebinar() {
  const webinar = await seedWebinar({
    capacity: 10,
    startsAt: inFiveMinutes(),
  });
  await prisma.webinarPlan.update({
    where: { id: webinar.planId },
    data: { recordingEnabled: true },
  });
  return webinar;
}

it("a 1:1 is recorded only on the organisation-funded learner's own yes to the current notice, and a no stops it", async () => {
  const org = await seedOrg();
  const host = await seedHost();
  const client = await seedLearner();
  const startsAt = inFiveMinutes();
  const booking = await seedOneToOne(
    "consultation",
    host,
    client,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "APPROVED", isTentative: false },
  );
  await prisma.appointment.update({
    where: { id: booking.appointmentId },
    data: { organizationId: org.id },
  });
  await prisma.consultationPlan.update({
    where: { id: booking.planId },
    data: { recordingEnabled: true },
  });
  const owner = await seedUser("USER", "owner");
  await prisma.orgMembership.create({
    data: { userId: owner.userId, organizationId: org.id, role: "OWNER" },
  });
  const room = await openRoom(booking.appointmentId, host.userId);

  // Nobody answered: the old rule recorded here.
  expect(await room.record()).toMatchObject({
    status: 409,
    code: "RECORDING_CONSENT_MISSING",
    waiting: 1,
  });
  // A yes given to the opt-out notice was a different promise.
  await prisma.recordingConsent.create({
    data: {
      meetingId: room.meetingId,
      userId: client.userId,
      decision: "GRANTED",
      decidedAt: new Date(),
      noticeVersion: 1,
    },
  });
  expect(await room.notice(client.userId)).toMatchObject({
    required: true,
    audience: "LEARNER",
    decision: null,
  });
  expect((await room.record()).code).toBe("RECORDING_CONSENT_MISSING");
  expect(room.call.recording).toBe(false);

  // The organisation's owner answers for nobody.
  expect((await room.decide(owner.userId, "GRANTED")).status).toBe(403);
  expect((await room.decide(client.userId, "GRANTED")).status).toBe(200);
  expect((await room.record()).status).toBe(200);
  expect(room.call.recording).toBe(true);
  // Pressing Record is the host's own yes.
  expect(await room.standing(host.userId)).toEqual({
    decision: "GRANTED",
    noticeVersion: 2,
  });

  expect(await room.decide(client.userId, "DECLINED")).toMatchObject({
    status: 200,
    recordingStopped: true,
  });
  expect(room.call.recording).toBe(false);
  expect((await room.record()).code).toBe("RECORDING_DECLINED");
  // The no discards what was captured, so a later yes may not replace it.
  expect((await room.decide(client.userId, "GRANTED")).status).toBe(409);
  expect((await room.standing(client.userId))?.decision).toBe("DECLINED");
});

it("a webinar waits for everyone in the room who can be heard, and never for a silent learner", async () => {
  const org = await seedOrg();
  const { appointmentId, planId, host } = await recordableWebinar();
  const room = await openRoom(appointmentId, host.userId);
  // Alone on the team, the host is never asked: only they can press Record.
  expect((await room.notice(host.userId)).required).toBe(false);

  const coHost = await teamMember(planId, "CO_HOST");
  const speaker = await teamMember(planId, "GUEST_SPEAKER");
  const moderator = await teamMember(planId, "MODERATOR");
  const silent = await learnerOn(appointmentId, org.id);
  const refuser = await learnerOn(appointmentId);

  for (const id of [host.userId, coHost, speaker]) {
    expect(await room.notice(id)).toMatchObject({
      required: true,
      audience: "SPEAKER",
      decision: null,
    });
  }
  for (const id of [moderator, silent]) {
    expect((await room.notice(id)).audience).toBe("VIEWER");
  }
  // A learner may say no and stay; it changes nothing for the recording.
  expect((await room.decide(refuser, "DECLINED")).status).toBe(200);

  for (const id of [host.userId, coHost, speaker, moderator, silent, refuser]) {
    await room.enter(id);
  }
  expect(await room.record()).toMatchObject({ status: 409, waiting: 2 });
  await room.decide(coHost, "GRANTED");
  await room.decide(speaker, "DECLINED");
  // The answer never says who refused, or that anyone did.
  expect(await room.record()).toEqual({
    status: 409,
    code: "RECORDING_CONSENT_MISSING",
    message: expect.any(String),
    waiting: 1,
  });
  await room.decide(speaker, "GRANTED");
  expect((await room.record()).status).toBe(200);
  expect(room.call.recording).toBe(true);
});

it("a co-host who presses Record says yes for themselves only", async () => {
  const { appointmentId, planId, host } = await recordableWebinar();
  const coHost = await teamMember(planId, "CO_HOST");
  const room = await openRoom(appointmentId, host.userId);

  for (const id of [host.userId, coHost]) await room.enter(id);
  expect(await room.record(coHost)).toMatchObject({ status: 409, waiting: 1 });
  await room.decide(host.userId, "GRANTED");
  expect((await room.record(coHost)).status).toBe(200);
});

it("a speaker who withdraws goes silent, the recording goes on, and a new yes gives the voice back", async () => {
  const { appointmentId, planId, host } = await recordableWebinar();
  const speaker = await teamMember(planId, "GUEST_SPEAKER");
  const room = await openRoom(appointmentId, host.userId);
  for (const id of [host.userId, speaker]) await room.join(id);
  await room.decide(speaker, "GRANTED");
  expect((await room.record()).status).toBe(200);

  expect(await room.decide(speaker, "DECLINED")).toMatchObject({
    status: 200,
    recordingStopped: false,
  });
  expect(room.call.recording).toBe(true);
  expect(room.call.publishes(speaker)).toBe(false);
  // Coming back does not undo the no, and the person who pressed Record is untouched.
  expect(await room.join(speaker)).toBe(200);
  expect(room.call.publishes(speaker)).toBe(false);
  expect(await room.join(host.userId)).toBe(200);
  expect(room.call.publishes(host.userId)).toBe(true);

  expect((await room.decide(speaker, "GRANTED")).status).toBe(200);
  expect(room.call.publishes(speaker)).toBe(true);
});

it("someone who joins the team while a recording runs is silent until they say yes", async () => {
  const { appointmentId, planId, host } = await recordableWebinar();
  const room = await openRoom(appointmentId, host.userId);
  expect((await room.record()).status).toBe(200);

  const latecomer = await teamMember(planId, "GUEST_SPEAKER");
  expect(await room.join(latecomer)).toBe(200);
  expect(room.call.roles.get(latecomer)).toBe("call_member");
  expect(room.call.publishes(latecomer)).toBe(false);

  await room.decide(latecomer, "GRANTED");
  expect(room.call.publishes(latecomer)).toBe(true);
});

it("a learner comes on stage in a recordable room only with a yes, and leaves it with a no", async () => {
  const { appointmentId, planId, host } = await recordableWebinar();
  const room = await openRoom(appointmentId, host.userId);
  const learner = await learnerOn(appointmentId);
  await room.enter(learner);

  // The host hears that it can't be done now, never that an answer is missing.
  const refused = await room.stage(learner, "grant");
  expect(refused).toMatchObject({ status: 409, reason: "target_not_ready" });
  expect(JSON.stringify(refused)).not.toMatch(/record|consent|allow/i);
  expect(room.call.publishes(learner)).toBe(false);

  await room.decide(learner, "GRANTED");
  expect((await room.stage(learner, "grant")).status).toBe(200);
  expect((await room.record()).status).toBe(200);

  expect((await room.decide(learner, "DECLINED")).status).toBe(200);
  expect(room.call.publishes(learner)).toBe(false);
  expect(room.call.recording).toBe(true);

  // Where the plan records nothing there is nothing to agree to.
  await prisma.webinarPlan.update({
    where: { id: planId },
    data: { recordingEnabled: false },
  });
  expect((await room.stage(learner, "grant")).status).toBe(200);
  // Turning recording on with that learner still on stage counts them again.
  await prisma.webinarPlan.update({
    where: { id: planId },
    data: { recordingEnabled: true },
  });
  await prisma.meeting.update({
    where: { id: room.meetingId },
    data: { isRecording: false },
  });
  expect(await room.record()).toMatchObject({ status: 409, waiting: 1 });
});

it("an answer from the lobby is saved even when Stream does not know the person yet", async () => {
  const { appointmentId, planId, host } = await recordableWebinar();
  const speaker = await teamMember(planId, "GUEST_SPEAKER");
  const learner = await learnerOn(appointmentId);
  const room = await openRoom(appointmentId, host.userId);
  room.call.roles.delete(speaker);
  room.call.refusesStrangers = true;

  for (const id of [speaker, learner]) {
    expect((await room.decide(id, "GRANTED")).status).toBe(200);
    expect((await room.decide(id, "DECLINED")).status).toBe(200);
  }
  await room.decide(speaker, "GRANTED");
  await room.join(speaker);
  expect((await room.record()).status).toBe(200);
  // Someone Stream does not hold can enter only through the join, so their no stops nobody's recording.
  room.call.roles.delete(speaker);
  expect(await room.decide(speaker, "DECLINED")).toMatchObject({
    status: 200,
    stopPending: false,
  });
  expect(room.call.recording).toBe(true);
});

/** A webinar with a co-host who may record, both sides' own room handles, and nobody's answer yet. */
async function webinarWithCoHost() {
  const { appointmentId, planId, host } = await recordableWebinar();
  const coHost = await teamMember(planId, "CO_HOST");
  const room = await openRoom(appointmentId, host.userId);
  await room.enter(host.userId);
  return { room, host: host.userId, coHost, planId };
}

it("a co-host who is not in the room holds up nothing, and is silent when they arrive without a yes", async () => {
  const { room, coHost, planId } = await webinarWithCoHost();
  const neverMember = await teamMember(planId, "GUEST_SPEAKER");
  // They had joined earlier and left, so their publish rights are still written at Stream.
  await room.join(coHost);
  expect(room.call.publishes(coHost)).toBe(true);

  expect((await room.record()).status).toBe(200);
  expect(room.call.heardAtStart).not.toContain(coHost);
  // Stream refuses nobody's reconnect, so the silence is already there before they knock.
  expect(room.call.publishes(coHost)).toBe(false);

  for (const late of [coHost, neverMember]) {
    expect(await room.enter(late)).toBe(200);
    expect(room.call.publishes(late)).toBe(false);
    await room.decide(late, "GRANTED");
    expect(room.call.publishes(late)).toBe(true);
  }
});

it("a co-host who arrives while the room is being claimed is never captured without a yes", async () => {
  const { room, coHost } = await webinarWithCoHost();
  await room.join(coHost);

  // Between the first look at the room and the claim: the second look finds them.
  room.call.afterPresenceRead = () => {
    room.call.afterPresenceRead = null;
    room.call.connected.add(coHost);
  };
  expect(await room.record()).toMatchObject({
    status: 409,
    code: "RECORDING_CONSENT_MISSING",
    waiting: 1,
  });
  expect(room.call.recording).toBe(false);
  expect(room.call.publishes(coHost)).toBe(true);
  await expect(
    prisma.meeting.findUnique({
      where: { id: room.meetingId },
      select: { isRecording: true },
    }),
  ).resolves.toEqual({ isRecording: false });

  // After the second look: they lose their voice before Stream begins to record.
  room.call.connected.delete(coHost);
  let looks = 0;
  room.call.afterPresenceRead = () => {
    if (++looks === 2) room.call.connected.add(coHost);
  };
  expect((await room.record()).status).toBe(200);
  expect(looks).toBe(2);
  expect(room.call.heardAtStart).not.toContain(coHost);
});

it("a join in flight while the recording starts does not bring a voice into it", async () => {
  const { room, host, coHost } = await webinarWithCoHost();
  // The join found no recording; the host records just before Stream applies its grant.
  room.call.beforeGrant = async () => {
    expect((await room.record(host)).status).toBe(200);
  };
  expect(await room.enter(coHost)).toBe(200);
  expect(room.call.recording).toBe(true);
  expect(room.call.publishes(coHost)).toBe(false);
});

it("a start is refused when Stream cannot say who is in the room", async () => {
  const { room } = await webinarWithCoHost();
  room.call.presenceUnreadable = true;
  expect(await room.record()).toMatchObject({
    status: 502,
    code: "VENDOR_UNAVAILABLE",
  });
  expect(room.call.recording).toBe(false);
});

it("the second host of a 1:1 is asked, and their no mutes them without discarding the learner's recording", async () => {
  const org = await seedOrg();
  const owner = await seedHost();
  const assigned = await seedHost();
  const client = await seedLearner();
  const startsAt = inFiveMinutes();
  const booking = await seedOneToOne(
    "consultation",
    owner,
    client,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "APPROVED", isTentative: false },
  );
  await prisma.appointment.update({
    where: { id: booking.appointmentId },
    data: { organizationId: org.id },
  });
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: booking.appointmentId },
    data: { expertProfileId: assigned.expertProfileId },
  });
  await prisma.consultationPlan.update({
    where: { id: booking.planId },
    data: { recordingEnabled: true },
  });
  const room = await openRoom(booking.appointmentId, assigned.userId);
  for (const id of [assigned.userId, client.userId]) await room.enter(id);
  await room.decide(client.userId, "GRANTED");
  expect(await room.notice(owner.userId)).toMatchObject({
    required: true,
    regime: "ONE_TO_ONE",
    audience: "HOST",
    canChange: true,
  });

  // In the room without an answer, the owner is waited for.
  await room.enter(owner.userId);
  expect(await room.record()).toMatchObject({
    status: 409,
    code: "RECORDING_CONSENT_MISSING",
    waiting: 1,
  });
  // Out of it, they are not, and they come back silent.
  room.call.connected.delete(owner.userId);
  expect((await room.record()).status).toBe(200);
  expect(room.call.heardAtStart).not.toContain(owner.userId);
  await room.enter(owner.userId);
  expect(room.call.publishes(owner.userId)).toBe(false);

  await room.decide(owner.userId, "GRANTED");
  expect(room.call.publishes(owner.userId)).toBe(true);
  expect(await room.decide(owner.userId, "DECLINED")).toMatchObject({
    status: 200,
    recordingStopped: false,
    canChange: true,
  });
  expect(room.call.recording).toBe(true);
  expect(room.call.publishes(owner.userId)).toBe(false);
  // The recording stays when it lands, and a learner's no still discards it.
  const appointment = { consultation: {} };
  const landed = () =>
    recordingDiscardReason(room.meetingId, appointment, new Date());
  await expect(landed()).resolves.toBeNull();
  await room.decide(client.userId, "DECLINED");
  await expect(landed()).resolves.toBe("DECLINED");
});

/** An extra session of a sold class or mentorship that starts in five minutes; it copies no seat. */
async function extraOf(parentAppointmentId: string, expertProfileId: string) {
  const startsAt = inFiveMinutes();
  const { id } = await prisma.appointment.create({
    data: {
      appointmentType: "EXTRA_SESSION",
      extraOfAppointmentId: parentAppointmentId,
      occurrences: {
        create: {
          ordinal: 1,
          startsAt,
          endsAt: new Date(startsAt.getTime() + HOUR_MS),
          isTentative: false,
          expertProfileId,
        },
      },
    },
    select: { id: true },
  });
  return id;
}

it("an extra session of a class is recorded by the class's setting, and only on the yes of whoever can be heard", async () => {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: 8_000,
    sessions: 4,
    delivered: 2,
  });
  const recorded = (recordingEnabled: boolean) =>
    prisma.class.update({
      where: { id: cls.classId },
      data: { classPlan: { update: { recordingEnabled } } },
    });
  const learner = await learnerOn(cls.appointmentId);
  const extraId = await extraOf(cls.appointmentId, host.expertProfileId);
  const room = await openRoom(extraId, host.userId);
  await room.enter(host.userId);
  await room.enter(learner);

  await recorded(false);
  expect((await room.notice(learner)).required).toBe(false);
  expect(await room.record()).toMatchObject({ code: "RECORDING_NOT_ENABLED" });

  await recorded(true);
  expect(await room.notice(learner)).toMatchObject({
    required: true,
    audience: "VIEWER",
    decision: null,
  });
  // On stage they would be heard, so their own yes comes first.
  expect((await room.stage(learner, "grant")).status).toBe(409);
  expect(room.call.publishes(learner)).toBe(false);
  expect((await room.decide(learner, "GRANTED")).status).toBe(200);
  expect((await room.stage(learner, "grant")).status).toBe(200);
  expect((await room.record()).status).toBe(200);
  expect(room.call.recording).toBe(true);
  // The learner's seat is on the class, and the room still tells them.
  expect(await room.facts(learner)).toMatchObject({
    status: 200,
    recordingEnabled: true,
    isRecording: true,
  });

  // A later no silences them, and the class goes on being recorded without them.
  expect((await room.decide(learner, "DECLINED")).status).toBe(200);
  expect(room.call.publishes(learner)).toBe(false);
  expect(room.call.recording).toBe(true);
  expect((await room.stage(learner, "grant")).status).toBe(409);
  expect((await room.stop()).status).toBe(200);
  expect(room.call.recording).toBe(false);
});

it("whose yes an extra session of a mentorship would need is read from the mentorship", async () => {
  const [host, client] = [await seedHost(), await seedLearner()];
  const startsAt = new Date(Date.now() + 48 * HOUR_MS);
  const { appointmentId } = await seedOneToOne(
    "mentorship",
    host,
    client,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "APPROVED", isTentative: false },
  );
  const second = await seedHost();
  const extraId = await extraOf(appointmentId, second.expertProfileId);
  const { meetingId } = await openRoom(extraId, host.userId);

  expect(await meetingHostIds(meetingId)).toEqual(
    new Set([host.userId, second.userId]),
  );
  expect(await learnerRefusal(meetingId)).toEqual({
    code: "RECORDING_CONSENT_MISSING",
    waiting: 1,
  });
  await prisma.recordingConsent.create({
    data: {
      meetingId,
      userId: client.userId,
      decision: "GRANTED",
      decidedAt: new Date(),
      noticeVersion: 2,
    },
  });
  expect(await learnerRefusal(meetingId)).toBeNull();
});

it("a co-host or speaker the organisation has suspended holds up no recording, is never heard in it, and starts none", async () => {
  const { appointmentId, planId, host } = await recordableWebinar();
  const { orgId } = await seedOrgWithExpert(host);
  await prisma.webinarPlan.update({
    where: { id: planId },
    data: { organizationId: orgId },
  });
  const coHost = await teamMember(planId, "CO_HOST");
  const speaker = await teamMember(planId, "GUEST_SPEAKER");
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId,
      userId: speaker,
      role: "LEARNER",
      status: "CONFIRMED",
    },
  });
  for (const userId of [coHost, speaker]) {
    const { id: expertProfileId } =
      await prisma.expertProfile.findUniqueOrThrow({
        where: { userId },
        select: { id: true },
      });
    await prisma.orgMembership.create({
      data: {
        userId,
        organizationId: orgId,
        role: "MEMBER",
        persona: "EXPERT",
        expertProfileId,
        status: "SUSPENDED",
      },
    });
  }
  const room = await openRoom(appointmentId, host.userId);
  await room.enter(host.userId);

  expect(await room.enter(coHost)).toBe(403);
  expect((await room.record(coHost)).status).toBe(403);
  // On their paid seat the speaker watches, like any learner.
  expect(await room.enter(speaker)).toBe(200);
  expect((await room.notice(speaker)).audience).toBe("VIEWER");

  expect((await room.record()).status).toBe(200);
  expect(room.call.publishes(speaker)).toBe(false);
});

/** A 1:1 whose learner has allowed the recording that now runs. */
async function recordedOneToOne({ record = true } = {}) {
  const host = await seedHost();
  const client = await seedLearner();
  const startsAt = inFiveMinutes();
  const booking = await seedOneToOne(
    "consultation",
    host,
    client,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "APPROVED", isTentative: false },
  );
  await prisma.consultationPlan.update({
    where: { id: booking.planId },
    data: { recordingEnabled: true },
  });
  const room = await openRoom(booking.appointmentId, host.userId);
  for (const id of [host.userId, client.userId]) await room.enter(id);
  await room.decide(client.userId, "GRANTED");
  if (record) expect((await room.record()).status).toBe(200);
  const landed = (end: Date) =>
    recordingDiscardReason(room.meetingId, { consultation: {} }, end);
  return { room, host: host.userId, learner: client.userId, landed };
}

/** A webinar recording with a co-host who said yes, both in the room. */
async function recordedWebinar() {
  const { room, host, coHost, planId } = await webinarWithCoHost();
  await room.enter(coHost);
  await room.decide(coHost, "GRANTED");
  expect((await room.record()).status).toBe(200);
  return { room, host, coHost, planId };
}

describe("a recording goes on only while everyone in it is confirmed to agree", () => {
  it.each([{}, { noticeVersion: 1 }])(
    "a yes to an older notice (%j) is not a yes, and the answer carries the current one; a no always counts",
    async (shown) => {
      const { room, learner } = await recordedOneToOne({ record: false });
      await prisma.recordingConsent.deleteMany({
        where: { meetingId: room.meetingId },
      });

      expect(await room.decide(learner, "GRANTED", shown)).toMatchObject({
        status: 409,
        code: "RECORDING_NOTICE_CHANGED",
        notice: { noticeVersion: 2, decision: null, required: true },
      });
      expect(await room.standing(learner)).toBeNull();
      expect((await room.decide(learner, "DECLINED", shown)).status).toBe(200);
      expect((await room.standing(learner))?.decision).toBe("DECLINED");
    },
  );

  it("a no that Stream handles before the start it answers still ends in no recording", async () => {
    const { room, learner } = await recordedOneToOne({ record: false });
    fakeRooms.during("startRecording", () => room.decide(learner, "DECLINED"));

    expect(await room.record()).toMatchObject({
      status: 409,
      code: "RECORDING_DECLINED",
    });
    expect(room.call.recording).toBe(false);
    expect(await room.isRecording()).toBe(false);
    expect(await room.sweep()).toEqual([]);
  });

  it("a start whose answer is lost is stopped, and the voices it took are given back", async () => {
    const { room, coHost } = await webinarWithCoHost();
    await room.join(coHost);
    room.call.startAnswerLost = true;

    expect(await room.record()).toMatchObject({
      status: 502,
      code: "VENDOR_UNAVAILABLE",
    });
    expect(room.call.recording).toBe(false);
    expect(await room.isRecording()).toBe(false);
    expect(room.call.publishes(coHost)).toBe(true);
  });

  it("a start refused after its claim leaves the room as the earlier recording left it", async () => {
    const { room, coHost, host } = await webinarWithCoHost();
    const earlier = {
      recordingStartedAt: new Date("2026-10-03T09:00:00.000Z"),
      recordingStartedBy: coHost,
    };
    await prisma.meeting.update({
      where: { id: room.meetingId },
      data: earlier,
    });
    // The co-host walks in between the two looks at the room.
    room.call.afterPresenceRead = () => {
      room.call.afterPresenceRead = null;
      room.call.connected.add(coHost);
    };
    expect((await room.record(host)).status).toBe(409);
    await expect(
      prisma.meeting.findUnique({
        where: { id: room.meetingId },
        select: {
          isRecording: true,
          recordingStartedAt: true,
          recordingStartedBy: true,
        },
      }),
    ).resolves.toEqual({ isRecording: false, ...earlier });
    expect(await room.sweep()).toEqual([]);

    // An ended or settled room is not claimed at all.
    room.call.connected.delete(coHost);
    await prisma.appointmentOccurrence.updateMany({
      where: { meeting: { id: room.meetingId } },
      data: { completionStatus: "COMPLETED" },
    });
    expect((await room.record(host)).code).toBe("APPOINTMENT_TERMINAL");
  });

  it("while a host's stop is on its way, or refused, nobody without a yes is given a voice", async () => {
    const { room, planId } = await recordedWebinar();
    const speaker = await teamMember(planId, "GUEST_SPEAKER");
    fakeRooms.during("stopRecording", () => room.enter(speaker));
    room.call.stopsDown = true;

    expect((await room.stop()).status).toBe(502);
    expect(await room.isRecording()).toBe(true);
    expect(room.call.publishes(speaker)).toBe(false);

    room.call.stopsDown = false;
    expect((await room.stop()).status).toBe(200);
    expect(await room.isRecording()).toBe(false);
    expect(await room.join(speaker)).toBe(200);
    expect(room.call.publishes(speaker)).toBe(true);
  });

  it("a learner's no that Stream does not take stays pending, with the room still held as recording", async () => {
    const { room, learner } = await recordedOneToOne();
    room.call.stopsDown = true;
    expect(await room.decide(learner, "DECLINED")).toMatchObject({
      status: 200,
      stopPending: true,
      recordingStopped: false,
    });
    expect(await room.isRecording()).toBe(true);
    expect((await room.notice(learner)).stopPending).toBe(true);
    expect((await room.sweep())[0]).toMatch(/not confirmed/);

    // The page asks again, and Stream answers this time.
    room.call.stopsDown = false;
    expect(await room.decide(learner, "DECLINED")).toMatchObject({
      stopPending: false,
      recordingStopped: true,
    });
    expect(room.call.recording).toBe(false);
    expect(await room.isRecording()).toBe(false);
  }, 60_000);

  it("the sweep finishes a pending no for someone who has left the page", async () => {
    const { room, learner } = await recordedOneToOne();
    room.call.stopsDown = true;
    await room.decide(learner, "DECLINED");
    room.call.stopsDown = false;

    expect(await room.sweep()).toEqual([null]);
    expect(room.call.recording).toBe(false);
    expect(await room.isRecording()).toBe(false);
    expect((await room.notice(learner)).stopPending).toBe(false);
    expect(await room.sweep()).toEqual([]);
  }, 60_000);

  it("a speaker's no stops the recording only when Stream does not confirm that they are silent", async () => {
    const { room, coHost } = await recordedWebinar();
    room.call.permissionsDown = true;

    expect(await room.decide(coHost, "DECLINED")).toMatchObject({
      status: 200,
      recordingStopped: true,
      stopPending: false,
    });
    expect(room.call.recording).toBe(false);
    expect(await room.isRecording()).toBe(false);
  });

  it("someone Stream lets be heard whom no record expects is silenced before the start, or there is no start", async () => {
    const { appointmentId, host } = await recordableWebinar();
    const room = await openRoom(appointmentId, host.userId);
    await room.enter(host.userId);
    const learner = await learnerOn(appointmentId);
    // A learner of a room opened under the earlier roles.
    room.call.roles.set(learner, "call_member");
    room.call.connected.add(learner);

    room.call.permissionsDown = true;
    expect((await room.record()).status).toBe(502);
    expect(room.call.recording).toBe(false);
    expect(await room.isRecording()).toBe(false);

    room.call.permissionsDown = false;
    expect((await room.record()).status).toBe(200);
    expect(room.call.heardAtStart).not.toContain(learner);
  });

  it("nobody is brought on stage unlisted", async () => {
    const { appointmentId, host } = await recordableWebinar();
    const room = await openRoom(appointmentId, host.userId);
    const learner = await learnerOn(appointmentId);
    await room.enter(learner);
    await room.decide(learner, "GRANTED");

    const list = vi
      .spyOn(getMockRedis(), "eval")
      .mockRejectedValue(new Error("redis is away"));
    expect((await room.stage(learner, "grant")).status).toBe(500);
    list.mockRestore();
    expect(room.call.publishes(learner)).toBe(false);
  });

  it("the first no to a recording is the one that counts, whatever is answered later or was asked before", async () => {
    const { room, learner, landed } = await recordedOneToOne();
    expect((await room.decide(learner, "DECLINED")).status).toBe(200);
    const end = new Date();
    await expect(landed(end)).resolves.toBe("DECLINED");
    // Saying no again does not move the moment it was decided.
    await room.decide(learner, "DECLINED");
    await expect(landed(end)).resolves.toBe("DECLINED");

    const earlier = await recordedOneToOne();
    await prisma.recordingConsent.updateMany({
      where: { meetingId: earlier.room.meetingId, userId: earlier.learner },
      data: { decision: "DECLINED", noticeVersion: 1, decidedAt: new Date() },
    });
    expect(await earlier.room.notice(earlier.learner)).toMatchObject({
      decision: "DECLINED",
      canChange: false,
    });
    expect((await earlier.room.decide(earlier.learner, "GRANTED")).status).toBe(
      409,
    );
    await expect(earlier.landed(new Date())).resolves.toBe("DECLINED");
  });

  it("a yes that waited behind a no never replaces it", async () => {
    const { room, learner, landed } = await recordedOneToOne();
    let yes: ReturnType<typeof room.decide> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "Meeting" WHERE "id" = ${room.meetingId}::uuid FOR UPDATE`;
        await tx.recordingConsent.updateMany({
          where: { meetingId: room.meetingId, userId: learner },
          data: { decision: "DECLINED", decidedAt: new Date() },
        });
        yes = room.decide(learner, "GRANTED");
        await new Promise((resolve) => setTimeout(resolve, 1_500));
      },
      { timeout: 10_000 },
    );

    expect((await yes)?.status).toBe(409);
    expect((await room.standing(learner))?.decision).toBe("DECLINED");
    await expect(landed(new Date())).resolves.toBe("DECLINED");
  });

  it("a recording nobody claimed is stopped as soon as Stream reports it", async () => {
    const { room } = await recordedOneToOne({ record: false });
    room.call.recording = true;

    await handleRecordingStarted({
      call_cid: `default:${
        (
          await prisma.meeting.findUniqueOrThrow({
            where: { id: room.meetingId },
            select: { streamCallId: true },
          })
        ).streamCallId
      }`,
      type: "call.recording_started",
      created_at: new Date().toISOString(),
    });

    expect(room.call.recording).toBe(false);
    expect(await room.isRecording()).toBe(false);
    expect(await room.sweep()).toEqual([]);
  });

  it("a start whose request died is checked by the sweep: a recording everyone allows goes on, any other stops", async () => {
    const orphan = async (room: Awaited<ReturnType<typeof openRoom>>) => {
      // The request died after Stream began and before it could confirm.
      await prisma.streamRevocationOutbox.updateMany({
        where: { planId: room.meetingId, kind: "RECORDING_START_CHECK" },
        data: { status: "PENDING", completedAt: null },
      });
    };
    const healthy = await recordedWebinar();
    const due = await prisma.streamRevocationOutbox.findFirstOrThrow({
      where: { planId: healthy.room.meetingId, kind: "RECORDING_START_CHECK" },
    });
    // Never due while the start itself can still be running.
    expect(due.nextRetryAt?.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
    const late = await teamMember(healthy.planId, "GUEST_SPEAKER");
    await healthy.room.enter(late);
    await orphan(healthy.room);
    expect(await healthy.room.sweep()).toEqual([null]);
    expect(healthy.room.call.recording).toBe(true);
    expect(await healthy.room.isRecording()).toBe(true);
    expect(healthy.room.call.publishes(healthy.coHost)).toBe(true);
    expect(healthy.room.call.publishes(late)).toBe(false);

    const withdrawn = await recordedOneToOne();
    await orphan(withdrawn.room);
    await prisma.recordingConsent.updateMany({
      where: { meetingId: withdrawn.room.meetingId, userId: withdrawn.learner },
      data: { decision: "DECLINED" },
    });
    expect(await withdrawn.room.sweep()).toEqual([null]);
    expect(withdrawn.room.call.recording).toBe(false);

    const neverBegan = await recordedOneToOne();
    await orphan(neverBegan.room);
    neverBegan.room.call.recording = false;
    await neverBegan.room.sweep();
    expect(await neverBegan.room.isRecording()).toBe(false);
  });

  it("a team role given back during a recording comes without a voice until its holder says yes", async () => {
    const { room, host, planId } = await recordedWebinar();
    const speaker = await teamMember(planId, "GUEST_SPEAKER");
    const ref = { planType: "webinar", planId } as const;

    await revokeCollaboratorAccess(ref, speaker);
    expect(room.call.roles.get(speaker)).toBe("call_member");
    expect(room.call.publishes(speaker)).toBe(false);

    await room.decide(speaker, "GRANTED");
    await revokeCollaboratorAccess(ref, speaker);
    expect(room.call.publishes(speaker)).toBe(true);
    expect(room.call.publishes(host)).toBe(true);
  });
});
