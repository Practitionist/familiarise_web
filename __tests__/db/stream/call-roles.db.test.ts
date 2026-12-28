/**
 * Who holds which call role, on real Postgres rows: provisioning, the join route, the
 * stage route, the payment pre-add and a collaborator's removal all read the rows the
 * app reads, and the fake Stream answers who can then publish.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { provisionAppointmentMeeting } from "../../../actions/stream/meetings/meeting.action";
import { PATCH as patchMember } from "../../../app/api/organizations/[orgId]/members/[memberId]/route";
import { POST as joinRoute } from "../../../app/api/meetings/[meetingId]/join/route";
import { POST as reopenRoute } from "../../../app/api/meetings/[meetingId]/reopen/route";
import {
  GET as stageHoldersRoute,
  POST as stageRoute,
} from "../../../app/api/meetings/[meetingId]/stage/route";
import { addPaidSeatsToOpenCalls } from "../../../lib/meetings/seat-call-members";
import {
  redriveAccessRevocation,
  revokeCollaboratorAccess,
  revokeEndedSeatAccess,
} from "../../../lib/stream/access-revocation";
import { stageChangedEventSchema } from "../../../lib/meetings/stage-qa";
import { SYSTEM_VIDEO_USER_ID } from "../../../lib/stream/system-users";
import { clearAllStreamCaches } from "../../../lib/stream-cache";
import {
  HOUR_MS,
  seedLearner,
  seedDualRole,
  seedHost,
  seedOneToOne,
} from "../booking/harness";
import {
  acceptedCoInstructor,
  seedClassUnderWay,
} from "../booking/harness-class-series";
import { seedWebinar } from "../booking/harness-seats";
import { seedOrgWithExpert, type SeededOrg } from "../enterprise/harness-org";
import { seedUser } from "../seed";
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
/** The Owner who edits memberships through the members route. */
const mockOperator = vi.hoisted(() => ({ id: "", membershipId: "" }));
vi.mock("../../../lib/auth-helpers", () => ({
  isPrivileged: () => false,
  requireOrgAccess: async () => ({
    member: { id: mockOperator.membershipId, role: "OWNER" },
    org: { canHost: true, canSponsor: false, name: "Host org" },
    session: { user: { id: mockOperator.id, name: "Owner" } },
  }),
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

async function openRoom(appointmentId: string, asUserId: string) {
  await actAs(asUserId);
  const { id } = await prisma.appointmentOccurrence.findFirstOrThrow({
    where: { appointmentId },
    select: { id: true },
  });
  const room = await provisionAppointmentMeeting({ id });
  if (!room.ok) throw new Error(room.refusal);
  return room.streamCallId;
}

async function join(callId: string, userId: string): Promise<number> {
  await actAs(userId);
  const response = await joinRoute({} as NextRequest, {
    params: Promise.resolve({ meetingId: callId }),
  });
  return response.status;
}

async function stage(
  callId: string,
  hostId: string,
  targetUserId: string,
  action: "grant" | "revoke",
): Promise<number> {
  await actAs(hostId);
  const response = await stageRoute(
    new NextRequest(`http://localhost/api/meetings/${callId}/stage`, {
      method: "POST",
      body: JSON.stringify({ targetUserId, action }),
    }),
    { params: Promise.resolve({ meetingId: callId }) },
  );
  return response.status;
}

/** Who the stage route tells this person is on stage; the status alone when it refuses. */
async function onStage(callId: string, asUserId: string) {
  await actAs(asUserId);
  const response = await stageHoldersRoute(
    new NextRequest(`http://localhost/api/meetings/${callId}/stage`),
    { params: Promise.resolve({ meetingId: callId }) },
  );
  return response.ok ? (await response.json()).userIds : response.status;
}

type TeamRole = "CO_HOST" | "GUEST_SPEAKER" | "MODERATOR";

async function teamMember(planId: string, role: TeamRole, user = seedHost()) {
  const member = await user;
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
  return { userId: member.userId, collaboratorId: id };
}

async function seatOn(
  appointmentId: string,
  userId: string,
  organizationId: string | null = null,
) {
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
      name: "Call roles org",
      slug: `call-roles-${crypto.randomUUID()}`,
      status: "ACTIVE",
    },
  });

const learner = async () => (await seedLearner()).userId;

it("a webinar room is system-owned and admits each person under the role their access earns", async () => {
  const org = await seedOrg();
  const webinar = await seedWebinar({
    capacity: 10,
    startsAt: inFiveMinutes(),
  });
  const { appointmentId, planId, host } = webinar;
  const coHost = await teamMember(planId, "CO_HOST");
  const speaker = await teamMember(planId, "GUEST_SPEAKER");
  const moderator = await teamMember(planId, "MODERATOR");
  const buyer = await seatOn(appointmentId, await learner());
  const funded = await seatOn(appointmentId, await learner(), org.id);

  // A learner opens the room first, and still owns nothing of it.
  const callId = await openRoom(appointmentId, buyer);
  const room = fakeRooms.call(callId);
  expect(room.createdBy).toBe(SYSTEM_VIDEO_USER_ID);
  expect(room.roles.has(SYSTEM_VIDEO_USER_ID)).toBe(false);
  const team = {
    [host.userId]: "host",
    [coHost.userId]: "co_presenter",
    [speaker.userId]: "call_member",
    [moderator.userId]: "viewer",
  };
  expect(Object.fromEntries(room.roles)).toEqual(team);

  const everyone = [...Object.keys(team), buyer, funded];
  for (const userId of everyone) expect(await join(callId, userId)).toBe(200);
  expect(Object.fromEntries(room.roles)).toEqual({
    ...team,
    [buyer]: "viewer",
    [funded]: "viewer",
  });
  expect(everyone.filter((id) => room.publishes(id)).sort()).toEqual(
    [host.userId, coHost.userId, speaker.userId].sort(),
  );
  // A view-only role needs no permission write of its own.
  const written = new Set(room.permissionWrites.map((w) => w.user_id));
  expect([moderator.userId, buyer, funded].some((id) => written.has(id))).toBe(
    false,
  );
});

it("a 1:1 room holds its expert as host and an organisation-funded learner as a publishing member, and refuses the organisation's owner", async () => {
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
  const owner = await seedUser("USER", "owner");
  await prisma.orgMembership.create({
    data: { userId: owner.userId, organizationId: org.id, role: "OWNER" },
  });

  const callId = await openRoom(booking.appointmentId, client.userId);
  const room = fakeRooms.call(callId);
  expect(await join(callId, host.userId)).toBe(200);
  expect(await join(callId, client.userId)).toBe(200);
  expect(await join(callId, owner.userId)).toBe(403);

  expect(room.createdBy).toBe(SYSTEM_VIDEO_USER_ID);
  expect(Object.fromEntries(room.roles)).toEqual({
    [host.userId]: "host",
    [client.userId]: "call_member",
  });
  expect(room.publishes(client.userId)).toBe(true);
});

it("a paid buyer joins an open room as a viewer, and a team member who also holds a seat keeps their role", async () => {
  const webinar = await seedWebinar({
    capacity: 10,
    startsAt: inFiveMinutes(),
  });
  const { appointmentId, planId, host } = webinar;
  const speaker = await teamMember(planId, "GUEST_SPEAKER", seedDualRole());
  await seatOn(appointmentId, speaker.userId);
  const callId = await openRoom(appointmentId, host.userId);
  const buyer = await seatOn(appointmentId, await learner());

  await addPaidSeatsToOpenCalls(appointmentId);

  const room = fakeRooms.call(callId);
  expect(room.roles.get(buyer)).toBe("viewer");
  expect(room.publishes(buyer)).toBe(false);
  expect(room.roles.get(speaker.userId)).toBe("call_member");
});

it("a learner on stage stays on it through a rejoin, until a host takes it back", async () => {
  const { appointmentId, host } = await seedWebinar({
    capacity: 10,
    startsAt: inFiveMinutes(),
  });
  const buyer = await seatOn(appointmentId, await learner());
  const callId = await openRoom(appointmentId, host.userId);
  const room = fakeRooms.call(callId);
  await join(callId, buyer);

  expect(await stage(callId, host.userId, buyer, "grant")).toBe(200);
  expect(room.roles.get(buyer)).toBe("viewer");
  expect(room.publishes(buyer)).toBe(true);

  expect(await join(callId, buyer)).toBe(200);
  expect(room.publishes(buyer)).toBe(true);

  expect(await stage(callId, host.userId, buyer, "revoke")).toBe(200);
  expect(await join(callId, buyer)).toBe(200);
  expect(room.publishes(buyer)).toBe(false);
});

/** An extra session of a sold class that starts in five minutes; it copies no seat. */
async function extraOfClass() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: 8_000,
    sessions: 4,
    delivered: 2,
  });
  const startsAt = inFiveMinutes();
  const { id: extraId } = await prisma.appointment.create({
    data: {
      appointmentType: "EXTRA_SESSION",
      extraOfAppointmentId: cls.appointmentId,
      occurrences: {
        create: {
          ordinal: 1,
          startsAt,
          endsAt: new Date(startsAt.getTime() + HOUR_MS),
          isTentative: false,
          expertProfileId: host.expertProfileId,
        },
      },
    },
    select: { id: true },
  });
  return { host, cls, extraId };
}

it("an extra session's room holds the class's roles, and its stage follows the seat on the class", async () => {
  const { host, cls, extraId } = await extraOfClass();
  const coHost = await acceptedCoInstructor(cls.classId);
  const buyer = await seatOn(cls.appointmentId, await learner());
  const stranger = await learner();

  const callId = await openRoom(extraId, buyer);
  const room = fakeRooms.call(callId);
  for (const id of [host.userId, coHost.userId, buyer]) {
    expect(await join(callId, id)).toBe(200);
  }
  expect(room.createdBy).toBe(SYSTEM_VIDEO_USER_ID);
  expect(Object.fromEntries(room.roles)).toEqual({
    [host.userId]: "host",
    [coHost.userId]: "co_presenter",
    [buyer]: "viewer",
  });

  expect(await stage(callId, coHost.userId, buyer, "grant")).toBe(200);
  expect(room.publishes(buyer)).toBe(true);
  expect(await stage(callId, coHost.userId, stranger, "grant")).toBe(403);
  expect(await stage(callId, coHost.userId, host.userId, "revoke")).toBe(403);
  expect(room.events.map((e) => stageChangedEventSchema.parse(e))).toEqual([
    {
      type: "familiarise.stage.changed",
      targetUserId: buyer,
      action: "grant",
      permissions: ["send-audio", "send-video"],
    },
  ]);
});

it("an extra session's room keeps nobody whose place on the class ended while it was made", async () => {
  const { host, cls, extraId } = await extraOfClass();
  const coHost = await acceptedCoInstructor(cls.classId);
  fakeRooms.during("create", () =>
    prisma.collaborator.updateMany({
      where: { expertProfileId: coHost.expertProfileId },
      data: { status: "REMOVED" },
    }),
  );

  const callId = await openRoom(extraId, host.userId);

  expect(Object.fromEntries(fakeRooms.call(callId).roles)).toEqual({
    [host.userId]: "host",
  });
});

it("the seat sync silences a removed presenter before it makes them a viewer, and leaves a learner on stage alone", async () => {
  const { appointmentId, planId, host } = await seedWebinar({
    capacity: 10,
    startsAt: inFiveMinutes(),
  });
  const former = await teamMember(planId, "CO_HOST", seedDualRole());
  await seatOn(appointmentId, former.userId);
  const onStageBuyer = await seatOn(appointmentId, await learner());
  const callId = await openRoom(appointmentId, host.userId);
  const room = fakeRooms.call(callId);
  for (const id of [host.userId, former.userId, onStageBuyer]) {
    await join(callId, id);
  }
  await stage(callId, host.userId, onStageBuyer, "grant");

  // The collaboration ends while Stream refuses the revoke, so it stays owed.
  room.permissionsDown = true;
  await prisma.collaborator.update({
    where: { id: former.collaboratorId },
    data: { status: "REMOVED" },
  });
  await revokeCollaboratorAccess(
    { planType: "webinar", planId },
    former.userId,
  );
  expect(room.publishes(former.userId)).toBe(true);

  // A capture syncs the seats: still no revoke, so the old role stays for the next join to act on.
  await addPaidSeatsToOpenCalls(appointmentId);
  expect(room.roles.get(former.userId)).toBe("co_presenter");

  room.permissionsDown = false;
  await addPaidSeatsToOpenCalls(appointmentId);
  expect(room.roles.get(former.userId)).toBe("viewer");
  expect(room.publishes(former.userId)).toBe(false);
  expect(await join(callId, former.userId)).toBe(200);
  expect(room.publishes(former.userId)).toBe(false);
  expect(room.publishes(onStageBuyer)).toBe(true);
});

it("a learner admitted under the publishing role before becomes a viewer who cannot publish", async () => {
  const { appointmentId, host } = await seedWebinar({
    capacity: 10,
    startsAt: inFiveMinutes(),
  });
  const buyer = await seatOn(appointmentId, await learner());
  const callId = await openRoom(appointmentId, host.userId);
  const room = fakeRooms.call(callId);
  room.roles.set(buyer, "call_member");
  room.overrides.set(buyer, new Map([["send-audio", true]]));

  expect(await join(callId, buyer)).toBe(200);

  expect(room.roles.get(buyer)).toBe("viewer");
  expect(room.publishes(buyer)).toBe(false);
});

it("a learner made co-presenter while the room is open publishes from their next join, whatever was revoked before", async () => {
  const { appointmentId, planId, host } = await seedWebinar({
    capacity: 10,
    startsAt: inFiveMinutes(),
  });
  const person = await seedDualRole();
  await seatOn(appointmentId, person.userId);
  const callId = await openRoom(appointmentId, host.userId);
  const room = fakeRooms.call(callId);
  await join(callId, person.userId);
  await stage(callId, host.userId, person.userId, "revoke");

  await teamMember(planId, "CO_HOST", Promise.resolve(person));
  expect(await join(callId, person.userId)).toBe(200);

  expect(room.roles.get(person.userId)).toBe("co_presenter");
  expect(room.publishes(person.userId)).toBe(true);
});

it("a removed collaborator leaves the room, or stays as a silent viewer on a paid seat", async () => {
  const { appointmentId, planId, host } = await seedWebinar({
    capacity: 10,
    startsAt: inFiveMinutes(),
  });
  const seated = await teamMember(planId, "CO_HOST", seedDualRole());
  await seatOn(appointmentId, seated.userId);
  const unseated = await teamMember(planId, "GUEST_SPEAKER");
  const callId = await openRoom(appointmentId, host.userId);
  const room = fakeRooms.call(callId);
  for (const { userId } of [seated, unseated]) await join(callId, userId);

  for (const { userId, collaboratorId } of [seated, unseated]) {
    await prisma.collaborator.update({
      where: { id: collaboratorId },
      data: { status: "REMOVED" },
    });
    await revokeCollaboratorAccess({ planType: "webinar", planId }, userId);
  }

  expect(room.roles.get(seated.userId)).toBe("viewer");
  expect(room.publishes(seated.userId)).toBe(false);
  expect(room.roles.has(unseated.userId)).toBe(false);
  expect(await join(callId, unseated.userId)).toBe(403);
  expect(await join(callId, seated.userId)).toBe(200);
  expect(room.publishes(seated.userId)).toBe(false);
});

it("a removed collaborator whose account is suspended leaves the room, whatever seat they hold", async () => {
  const { appointmentId, planId, host } = await seedWebinar({
    capacity: 10,
    startsAt: inFiveMinutes(),
  });
  const former = await teamMember(planId, "CO_HOST", seedDualRole());
  await seatOn(appointmentId, former.userId);
  const callId = await openRoom(appointmentId, host.userId);
  await prisma.user.update({
    where: { id: former.userId },
    data: { banned: true, banExpires: null },
  });
  await prisma.collaborator.update({
    where: { id: former.collaboratorId },
    data: { status: "REMOVED" },
  });

  await revokeCollaboratorAccess(
    { planType: "webinar", planId },
    former.userId,
  );

  expect(Object.fromEntries(fakeRooms.call(callId).roles)).toEqual({
    [host.userId]: "host",
  });
});

it("the host and an accepted co-host take a learner off stage; nobody else may, and nobody may take off the people who run the room", async () => {
  const { appointmentId, planId, host } = await seedWebinar({
    capacity: 10,
    startsAt: inFiveMinutes(),
  });
  const coHost = await teamMember(planId, "CO_HOST", seedDualRole());
  await seatOn(appointmentId, coHost.userId);
  const speaker = await teamMember(planId, "GUEST_SPEAKER");
  const buyer = await seatOn(appointmentId, await learner());
  const other = await seatOn(appointmentId, await learner());
  const callId = await openRoom(appointmentId, host.userId);
  const room = fakeRooms.call(callId);
  const everyone = [host, coHost, speaker].map((p) => p.userId);
  for (const id of [...everyone, buyer, other]) await join(callId, id);

  for (const runner of [host.userId, coHost.userId]) {
    expect(await stage(callId, runner, buyer, "grant")).toBe(200);
    expect(await onStage(callId, runner)).toEqual([buyer]);
    // A rejoin keeps the learner on stage and on the list.
    expect(await join(callId, buyer)).toBe(200);
    expect(await onStage(callId, runner)).toEqual([buyer]);

    expect(await stage(callId, speaker.userId, buyer, "revoke")).toBe(403);
    expect(await stage(callId, other, buyer, "revoke")).toBe(403);
    expect(room.publishes(buyer)).toBe(true);

    expect(await stage(callId, runner, buyer, "revoke")).toBe(200);
    expect(room.publishes(buyer)).toBe(false);
    expect(room.roles.get(buyer)).toBe("viewer");
    expect(await onStage(callId, runner)).toEqual([]);
  }

  // The co-host holds a paid seat too, and is still one of the people who run the room.
  expect(await stage(callId, coHost.userId, host.userId, "revoke")).toBe(403);
  expect(await stage(callId, host.userId, coHost.userId, "revoke")).toBe(403);
  expect(room.publishes(host.userId)).toBe(true);
  expect(room.publishes(coHost.userId)).toBe(true);
  expect(await onStage(callId, buyer)).toBe(403);
});

it("creates its owner on Stream once, not on every visit", async () => {
  const { appointmentId, host } = await seedWebinar({
    capacity: 10,
    startsAt: inFiveMinutes(),
  });
  const callId = await openRoom(appointmentId, host.userId);
  await openRoom(appointmentId, host.userId);
  await join(callId, host.userId);

  expect(fakeRooms.upserts).toBe(1);
});

/** A webinar room of an organisation, its expert, and team members who belong to the organisation. */
async function orgRoom() {
  const webinar = await seedWebinar({
    capacity: 10,
    startsAt: inFiveMinutes(),
  });
  const org = await seedOrgWithExpert(webinar.host);
  await prisma.webinarPlan.update({
    where: { id: webinar.planId },
    data: { organizationId: org.orgId },
  });
  const orgTeamMember = async (role: TeamRole) => {
    const person = await seedDualRole();
    const { userId } = await teamMember(
      webinar.planId,
      role,
      Promise.resolve(person),
    );
    const { id: memberId } = await prisma.orgMembership.create({
      data: {
        userId,
        organizationId: org.orgId,
        role: "MEMBER",
        persona: "EXPERT",
        expertProfileId: person.expertProfileId,
      },
      select: { id: true },
    });
    return { userId, memberId };
  };
  return { ...webinar, org, orgTeamMember };
}

/** The organisation's Owner suspends or reinstates a member on the members page. */
async function setStatus(
  org: SeededOrg,
  memberId: string,
  status: "SUSPENDED" | "ACTIVE",
) {
  Object.assign(mockOperator, {
    id: org.ownerUserId,
    membershipId: org.ownerMembershipId,
  });
  const response = await patchMember(
    new NextRequest("http://localhost/api/members", {
      method: "PATCH",
      body: JSON.stringify({ status }),
    }),
    { params: Promise.resolve({ orgId: org.orgId, memberId }) },
  );
  expect(response.status).toBe(200);
}

it("an organisation's expert who is out gets no role in the room's member list, and is refused at the door", async () => {
  const { appointmentId, host, org } = await orgRoom();
  const buyer = await seatOn(appointmentId, await learner());
  await prisma.orgMembership.update({
    where: { id: org.memberId },
    data: { status: "SUSPENDED" },
  });

  const callId = await openRoom(appointmentId, buyer);

  expect(fakeRooms.call(callId).roles.size).toBe(0);
  expect(await join(callId, host.userId)).toBe(403);
  expect(await join(callId, buyer)).toBe(200);
});

it("a co-host suspended before the room opens holds no role, no controls and no stage; on a paid seat they watch", async () => {
  const { appointmentId, host, org, orgTeamMember } = await orgRoom();
  const coHost = await orgTeamMember("CO_HOST");
  const speaker = await orgTeamMember("GUEST_SPEAKER");
  await seatOn(appointmentId, speaker.userId);
  const buyer = await seatOn(appointmentId, await learner());
  for (const { memberId } of [coHost, speaker]) {
    await setStatus(org, memberId, "SUSPENDED");
  }

  const callId = await openRoom(appointmentId, buyer);
  const room = fakeRooms.call(callId);
  expect(Object.fromEntries(room.roles)).toEqual({ [host.userId]: "host" });

  expect(await join(callId, coHost.userId)).toBe(403);
  expect(await stage(callId, coHost.userId, buyer, "grant")).toBe(403);
  expect(await stage(callId, host.userId, coHost.userId, "grant")).toBe(403);
  await addPaidSeatsToOpenCalls(appointmentId);
  expect(room.roles.get(speaker.userId)).toBe("viewer");
  expect(await join(callId, speaker.userId)).toBe(200);
  expect(room.publishes(speaker.userId)).toBe(false);
  expect(room.publishes(coHost.userId)).toBe(false);
});

it("suspending a co-host or speaker takes their place in an open room at once, and reinstating them gives it back on the next join", async () => {
  const { appointmentId, host, org, orgTeamMember } = await orgRoom();
  const coHost = await orgTeamMember("CO_HOST");
  const speaker = await orgTeamMember("GUEST_SPEAKER");
  await seatOn(appointmentId, speaker.userId);
  const callId = await openRoom(appointmentId, host.userId);
  const room = fakeRooms.call(callId);
  for (const { userId } of [host, coHost, speaker]) await join(callId, userId);
  expect(room.publishes(coHost.userId)).toBe(true);
  expect(room.publishes(speaker.userId)).toBe(true);

  for (const { memberId } of [coHost, speaker]) {
    await setStatus(org, memberId, "SUSPENDED");
  }
  expect(room.roles.has(coHost.userId)).toBe(false);
  expect(room.roles.get(speaker.userId)).toBe("viewer");
  expect(room.publishes(speaker.userId)).toBe(false);
  expect(await join(callId, coHost.userId)).toBe(403);
  expect(room.publishes(host.userId)).toBe(true);

  await setStatus(org, coHost.memberId, "ACTIVE");
  expect(await join(callId, coHost.userId)).toBe(200);
  expect(room.roles.get(coHost.userId)).toBe("co_presenter");
  expect(room.publishes(coHost.userId)).toBe(true);
});

it("a suspension Stream could not act on stays owed, and the sweep finishes it", async () => {
  const { appointmentId, planId, host, org, orgTeamMember } = await orgRoom();
  const speaker = await orgTeamMember("GUEST_SPEAKER");
  await seatOn(appointmentId, speaker.userId);
  const callId = await openRoom(appointmentId, host.userId);
  const room = fakeRooms.call(callId);
  await join(callId, speaker.userId);

  room.permissionsDown = true;
  await setStatus(org, speaker.memberId, "SUSPENDED");
  expect(room.publishes(speaker.userId)).toBe(true);
  const owed = await prisma.streamRevocationOutbox.findFirstOrThrow({
    where: { kind: "COLLAB_REVOKE", planId, userId: speaker.userId },
  });

  // A host can still take them off the stage by hand.
  room.permissionsDown = false;
  expect(await stage(callId, host.userId, speaker.userId, "revoke")).toBe(200);
  expect(
    await redriveAccessRevocation({
      ...owed,
      kind: "COLLAB_REVOKE",
      userId: speaker.userId,
      planId,
    }),
  ).toBeNull();
  expect(room.roles.get(speaker.userId)).toBe("viewer");
  expect(room.publishes(speaker.userId)).toBe(false);
});

/** The sweep's turn at the one collaborator revocation this person is still owed; null when none is. */
async function sweepOwed(planId: string, userId: string) {
  const owed = await prisma.streamRevocationOutbox.findFirst({
    where: {
      kind: "COLLAB_REVOKE",
      planId,
      userId,
      status: { in: ["PENDING", "RETRY"] },
    },
  });
  if (!owed) return null;
  const error = await redriveAccessRevocation({
    ...owed,
    kind: "COLLAB_REVOKE",
    userId,
    planId,
  });
  return { error };
}

async function reopen(callId: string, hostId: string): Promise<string> {
  await prisma.meeting.update({
    where: { streamCallId: callId },
    data: { endedAt: new Date(), endedReason: "CALL_ENDED" },
  });
  await actAs(hostId);
  const response = await reopenRoute({} as NextRequest, {
    params: Promise.resolve({ meetingId: callId }),
  });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.reopened).toBe(true);
  return body.streamCallId;
}

describe("a team place that changes while a room write is on its way", () => {
  it.each(["opened", "reopened"] as const)(
    "a co-host suspended while the room is being %s holds no role in it, and a seated speaker only watches",
    async (how) => {
      const { appointmentId, host, org, orgTeamMember } = await orgRoom();
      const coHost = await orgTeamMember("CO_HOST");
      const speaker = await orgTeamMember("GUEST_SPEAKER");
      await seatOn(appointmentId, speaker.userId);
      const suspendBoth = async () => {
        for (const { memberId } of [coHost, speaker]) {
          await setStatus(org, memberId, "SUSPENDED");
        }
      };

      let callId: string;
      if (how === "opened") {
        fakeRooms.during("create", suspendBoth);
        callId = await openRoom(appointmentId, host.userId);
      } else {
        const closed = await openRoom(appointmentId, host.userId);
        fakeRooms.during("create", suspendBoth);
        callId = await reopen(closed, host.userId);
      }

      const room = fakeRooms.call(callId);
      expect(Object.fromEntries(room.roles)).toEqual({
        [host.userId]: "host",
        [speaker.userId]: "viewer",
      });
      expect(room.publishes(speaker.userId)).toBe(false);
    },
  );

  it("a place Stream could not take back from the new room stays owed until the sweep takes it", async () => {
    const { appointmentId, planId, host, org, orgTeamMember } = await orgRoom();
    const coHost = await orgTeamMember("CO_HOST");
    fakeRooms.during("create", async () => {
      await setStatus(org, coHost.memberId, "SUSPENDED");
      fakeRooms.during("members", async () => {
        throw Object.assign(new Error("gateway timeout"), { status: 504 });
      });
    });

    const callId = await openRoom(appointmentId, host.userId);
    const room = fakeRooms.call(callId);
    expect(room.roles.get(coHost.userId)).toBe("co_presenter");

    expect(await sweepOwed(planId, coHost.userId)).toEqual({ error: null });
    expect(room.roles.has(coHost.userId)).toBe(false);
  });

  it("a room first saved on a later visit keeps no role its earlier create wrote for someone now suspended", async () => {
    const { appointmentId, host, org, orgTeamMember } = await orgRoom();
    const coHost = await orgTeamMember("CO_HOST");
    const { id } = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId },
      select: { id: true },
    });
    fakeRooms.seedCall(`occurrence-${id}`, [
      { user_id: host.userId, role: "host" },
      { user_id: coHost.userId, role: "co_presenter" },
    ]);
    await setStatus(org, coHost.memberId, "SUSPENDED");

    const callId = await openRoom(appointmentId, host.userId);

    expect(callId).toBe(`occurrence-${id}`);
    expect(Object.fromEntries(fakeRooms.call(callId).roles)).toEqual({
      [host.userId]: "host",
    });
  });

  it.each([false, true])(
    "a member reinstated and back in the room before their removal lands keeps their place (paid seat: %s)",
    async (seated) => {
      const { appointmentId, host, org, orgTeamMember } = await orgRoom();
      const coHost = await orgTeamMember("CO_HOST");
      if (seated) await seatOn(appointmentId, coHost.userId);
      const callId = await openRoom(appointmentId, host.userId);
      const room = fakeRooms.call(callId);
      await join(callId, coHost.userId);

      fakeRooms.during("members", async () => {
        await setStatus(org, coHost.memberId, "ACTIVE");
        expect(await join(callId, coHost.userId)).toBe(200);
      });
      await setStatus(org, coHost.memberId, "SUSPENDED");

      expect(room.roles.get(coHost.userId)).toBe("co_presenter");
      expect(room.publishes(coHost.userId)).toBe(true);
    },
  );

  it("a place that could not be given back stays owed, also when a later suspension has settled its own order", async () => {
    const { appointmentId, planId, host, org, orgTeamMember } = await orgRoom();
    const coHost = await orgTeamMember("CO_HOST");
    const callId = await openRoom(appointmentId, host.userId);
    const room = fakeRooms.call(callId);
    await join(callId, coHost.userId);

    fakeRooms.during("members", async () => {
      await setStatus(org, coHost.memberId, "ACTIVE");
      await setStatus(org, coHost.memberId, "SUSPENDED");
      expect(await sweepOwed(planId, coHost.userId)).toBeNull();
      await setStatus(org, coHost.memberId, "ACTIVE");
      await join(callId, coHost.userId);
      room.permissionsDown = true;
    });
    await setStatus(org, coHost.memberId, "SUSPENDED");
    room.permissionsDown = false;

    expect(await sweepOwed(planId, coHost.userId)).toEqual({ error: null });
    expect(room.roles.get(coHost.userId)).toBe("co_presenter");
    expect(room.publishes(coHost.userId)).toBe(true);
  });

  it("the payment pre-add leaves the role of a speaker reinstated after it read the team", async () => {
    const { appointmentId, host, org, orgTeamMember } = await orgRoom();
    const speaker = await orgTeamMember("GUEST_SPEAKER");
    await seatOn(appointmentId, speaker.userId);
    await setStatus(org, speaker.memberId, "SUSPENDED");
    const callId = await openRoom(appointmentId, host.userId);
    const room = fakeRooms.call(callId);

    fakeRooms.during("query", async () => {
      await setStatus(org, speaker.memberId, "ACTIVE");
      expect(await join(callId, speaker.userId)).toBe(200);
    });
    await addPaidSeatsToOpenCalls(appointmentId);

    expect(room.roles.get(speaker.userId)).toBe("call_member");
    expect(room.publishes(speaker.userId)).toBe(true);
  });

  it("an ended seat's removal leaves the room place of someone who joined the team meanwhile", async () => {
    const { appointmentId, planId, host } = await seedWebinar({
      capacity: 10,
      startsAt: inFiveMinutes(),
    });
    const person = await seedDualRole();
    await seatOn(appointmentId, person.userId);
    const callId = await openRoom(appointmentId, host.userId);
    const room = fakeRooms.call(callId);
    await join(callId, person.userId);
    await prisma.appointmentParticipant.updateMany({
      where: { appointmentId, userId: person.userId },
      data: { status: "CANCELLED" },
    });

    fakeRooms.during("members", async () => {
      await teamMember(planId, "CO_HOST", Promise.resolve(person));
      expect(await join(callId, person.userId)).toBe(200);
    });
    await revokeEndedSeatAccess(appointmentId, [person.userId]);

    expect(room.roles.get(person.userId)).toBe("co_presenter");
    expect(room.publishes(person.userId)).toBe(true);
  });

  it("a stage grant to a learner whose seat ended meanwhile is refused and leaves them no way to publish", async () => {
    const { appointmentId, host } = await seedWebinar({
      capacity: 10,
      startsAt: inFiveMinutes(),
    });
    const buyer = await seatOn(appointmentId, await learner());
    const callId = await openRoom(appointmentId, host.userId);
    const room = fakeRooms.call(callId);
    await join(callId, buyer);

    const setSeat = (status: "CANCELLED" | "CONFIRMED") =>
      prisma.appointmentParticipant.updateMany({
        where: { appointmentId, userId: buyer },
        data: { status },
      });
    fakeRooms.during("permissions", async () => {
      await setSeat("CANCELLED");
      await revokeEndedSeatAccess(appointmentId, [buyer]);
    });
    expect(await stage(callId, host.userId, buyer, "grant")).toBe(403);
    expect(await onStage(callId, host.userId)).toEqual([]);

    // Bought again, the seat admits them as a viewer like anyone else's.
    await setSeat("CONFIRMED");
    expect(await join(callId, buyer)).toBe(200);
    expect(room.roles.get(buyer)).toBe("viewer");
    expect(room.publishes(buyer)).toBe(false);
  });

  it("taking a suspended co-host off stage is refused, and undone, when they run the room again by then", async () => {
    const { appointmentId, host, org, orgTeamMember } = await orgRoom();
    const coHost = await orgTeamMember("CO_HOST");
    await seatOn(appointmentId, coHost.userId);
    await setStatus(org, coHost.memberId, "SUSPENDED");
    const callId = await openRoom(appointmentId, host.userId);
    const room = fakeRooms.call(callId);
    await join(callId, coHost.userId);

    fakeRooms.during("permissions", async () => {
      await setStatus(org, coHost.memberId, "ACTIVE");
      expect(await join(callId, coHost.userId)).toBe(200);
    });
    expect(await stage(callId, host.userId, coHost.userId, "revoke")).toBe(403);

    expect(room.roles.get(coHost.userId)).toBe("co_presenter");
    expect(room.publishes(coHost.userId)).toBe(true);
  });

  it("a join that moves a suspended co-host down to viewer gives way to their reinstatement", async () => {
    const { appointmentId, host, org, orgTeamMember } = await orgRoom();
    const coHost = await orgTeamMember("CO_HOST");
    await seatOn(appointmentId, coHost.userId);
    const callId = await openRoom(appointmentId, host.userId);
    const room = fakeRooms.call(callId);
    await join(callId, coHost.userId);
    room.permissionsDown = true;
    await setStatus(org, coHost.memberId, "SUSPENDED");
    room.permissionsDown = false;

    fakeRooms.during("permissions", async () => {
      await setStatus(org, coHost.memberId, "ACTIVE");
      expect(await join(callId, coHost.userId)).toBe(200);
    });
    expect(await join(callId, coHost.userId)).toBe(200);

    expect(room.roles.get(coHost.userId)).toBe("co_presenter");
    expect(room.publishes(coHost.userId)).toBe(true);
  });
});

it("a room opens although Stream lost the calls' owner since this server last wrote it", async () => {
  const first = await seedWebinar({ capacity: 10, startsAt: inFiveMinutes() });
  await openRoom(first.appointmentId, first.host.userId);
  fakeRooms.users.clear();

  const second = await seedWebinar({ capacity: 10, startsAt: inFiveMinutes() });
  const callId = await openRoom(second.appointmentId, second.host.userId);

  expect(fakeRooms.call(callId).createdBy).toBe(SYSTEM_VIDEO_USER_ID);
  expect(fakeRooms.upserts).toBe(2);
});
