/**
 * Nobody is recorded without their own standing yes, on real Postgres rows: the start
 * route, the consent route, the join route and the stage route read the rows the app
 * reads, and the fake Stream answers who can be heard and whether a recording runs.
 */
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
import { recordingDiscardReason } from "../../../lib/stream/recording-decline";
import { clearAllStreamCaches } from "../../../lib/stream-cache";
import {
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "../booking/harness";
import { seedWebinar } from "../booking/harness-seats";
import { seedUser } from "../seed";
import { seedOrgWithExpert } from "../enterprise/harness-org";
import { fakeRooms } from "./harness-call-roles";

jest.mock(
  "../../../lib/stream-client",
  () => jest.requireActual("./harness-call-roles").fakeRoomsClient,
);
const mockCaller: { user: Record<string, unknown> | null } = { user: null };
jest.mock("../../../lib/auth-server", () => ({
  getSession: async () => (mockCaller.user ? { user: mockCaller.user } : null),
}));
jest.mock("../../../lib/auth-helpers", () => ({
  isPrivileged: () => false,
  requireApiAuth: async () => ({ session: { user: mockCaller.user } }),
}));
jest.mock("../../../lib/rate-limit", () => ({
  ...jest.requireActual("../../../lib/rate-limit"),
  applyRateLimit: async () => null,
}));
jest.mock("../../../lib/maintenance", () => ({
  getMaintenanceState: async () => ({ phase: "OFF" }),
}));
jest.mock("../../../lib/compliance/dpdp", () => ({
  ...jest.requireActual("../../../lib/compliance/dpdp"),
  checkConsent: async () => true,
}));
jest.mock("../../../actions/stream/chat/user.action", () => ({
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
    decide: async (userId: string, decision: "GRANTED" | "DECLINED") => {
      await actAs(userId);
      return answer(await decideRoute(request({ decision }), params));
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
  const { userId } = await seedConsultee();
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
  const client = await seedConsultee();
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

  expect(await room.stage(learner, "grant")).toMatchObject({
    status: 409,
    code: "RECORDING_CONSENT_REQUIRED",
  });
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
  // Someone who is in the recording is never told a no worked when it did not.
  room.call.roles.delete(speaker);
  expect((await room.decide(speaker, "DECLINED")).status).toBe(502);
  expect((await room.standing(speaker))?.decision).toBe("DECLINED");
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
  const client = await seedConsultee();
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
