/**
 * Who may be heard in a class room, on real Postgres rows: the speak, lock, stage, consent and join routes run
 * against a fake Stream that answers who can publish, also when a lock and a grant cross each other.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CollaboratorRole, StreamRevocationOutbox } from "@prisma/client";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { provisionAppointmentMeeting } from "../../../actions/stream/meetings/meeting.action";
import { POST as joinRoute } from "../../../app/api/meetings/[meetingId]/join/route";
import {
  GET as readLockRoute,
  POST as lockRoute,
} from "../../../app/api/meetings/[meetingId]/lock/route";
import { POST as decideRoute } from "../../../app/api/meetings/[meetingId]/recording-consent/route";
import { POST as reopenRoute } from "../../../app/api/meetings/[meetingId]/reopen/route";
import { POST as speakRoute } from "../../../app/api/meetings/[meetingId]/speak/route";
import { POST as stageRoute } from "../../../app/api/meetings/[meetingId]/stage/route";
import { POST as startRoute } from "../../../app/api/stream/recordings/start/route";
import {
  claimClassVoice,
  confirmClassVoice,
  dropClassVoice,
} from "../../../lib/meetings/class-voice";
import {
  addStageHolder,
  removeStageHolder,
} from "../../../lib/meetings/stage-holders";
import {
  roomLockAnswerSchema,
  roomLockChangedEventSchema,
  roomLockSchema,
  speakAnswerSchema,
} from "../../../lib/meetings/stage-qa";
import {
  redriveAccessRevocation,
  revokeEndedSeatAccess,
} from "../../../lib/stream/access-revocation";
import {
  inviteCollaborator,
  removeCollaborator,
  respondToInvitation,
} from "../../../lib/collaborators/service";
import * as guards from "../../../lib/enterprise/membership-guards";
import redis from "../../../lib/redis";
import { clearAllStreamCaches } from "../../../lib/stream-cache";
import {
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "../booking/harness";
import {
  acceptedCoInstructor,
  seatClassBuyer,
  seedClassUnderWay,
} from "../booking/harness-class-series";
import { seedWebinar } from "../booking/harness-seats";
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
/** Who is signed in, per request, so requests may run at once. */
const mockCaller = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return new AsyncLocalStorage<Record<string, unknown>>();
});
vi.mock("../../../lib/auth-server", () => ({
  getSession: async () => ({ user: mockCaller.getStore() }),
}));
vi.mock("../../../lib/auth-helpers", () => ({
  isPrivileged: () => false,
  requireApiAuth: async () => ({ session: { user: mockCaller.getStore() } }),
}));
const limited = vi.hoisted(() => ({ on: false }));
vi.mock("../../../lib/rate-limit", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/rate-limit")>(
    "../../../lib/rate-limit",
  )),
  applyRateLimit: async () =>
    limited.on ? new Response("{}", { status: 429 }) : null,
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
  limited.on = false;
});

const inFiveMinutes = () => new Date(Date.now() + 5 * 60_000);

async function actAs<T>(userId: string, run: () => Promise<T>): Promise<T> {
  const profile = await prisma.expertProfile.findUnique({
    where: { userId },
    select: { id: true },
  });
  const user = {
    id: userId,
    role: "USER",
    banned: false,
    expertProfileId: profile?.id ?? null,
  };
  return mockCaller.run(user, run);
}

const request = (body?: unknown) =>
  new NextRequest("http://localhost/api", {
    method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const read = async (response: Response) => ({
  status: response.status,
  body: await response.json(),
});

/** What a page can do in a room, and what Stream then holds. */
async function roomOf(occurrenceId: string, hostId: string) {
  const provisioned = await actAs(hostId, () =>
    provisionAppointmentMeeting({ id: occurrenceId }),
  );
  if (!provisioned.ok) throw new Error(provisioned.refusal);
  let callId = provisioned.streamCallId;
  const { id: meetingId } = await prisma.meeting.findUniqueOrThrow({
    where: { streamCallId: callId },
    select: { id: true },
  });
  const params = () => ({ params: Promise.resolve({ meetingId: callId }) });
  const as = async (userId: string, run: () => Promise<Response>) =>
    read(await actAs(userId, run));
  const room = {
    meetingId,
    get callId() {
      return callId;
    },
    call: () => fakeRooms.call(callId),
    goLive: () => {
      fakeRooms.call(callId).backstage = false;
    },
    enter: async (...userIds: string[]) => {
      for (const id of userIds) {
        expect(
          (await as(id, () => joinRoute(request(), params()))).status,
        ).toBe(200);
        fakeRooms.call(callId).connected.add(id);
      }
    },
    speak: (userId: string) =>
      as(userId, () => speakRoute(request(), params())),
    outcome: async (userId: string) => {
      const { body } = await room.speak(userId);
      return speakAnswerSchema.parse(body).outcome;
    },
    setLock: (userId: string, locked: boolean) =>
      as(userId, () => lockRoute(request({ locked }), params())),
    lock: async (userId = hostId) => {
      const { status, body } = await room.setLock(userId, true);
      expect(status).toBe(200);
      return roomLockAnswerSchema.parse(body);
    },
    isLockedFor: async (userId: string) => {
      const { body } = await as(userId, () =>
        readLockRoute(request(), params()),
      );
      return roomLockSchema.parse(body).locked;
    },
    stage: async (
      targetUserId: string,
      action: "grant" | "revoke",
      permissions?: string[],
    ) =>
      (
        await as(hostId, () =>
          stageRoute(request({ targetUserId, action, permissions }), params()),
        )
      ).status,
    decide: async (userId: string, decision: "GRANTED" | "DECLINED") =>
      (
        await as(userId, () =>
          decideRoute(request({ decision, noticeVersion: 2 }), params()),
        )
      ).status,
    record: async () =>
      (await as(hostId, () => startRoute(request({ meetingId })))).status,
    reopen: async () => {
      await prisma.meeting.update({
        where: { id: meetingId },
        data: { endedAt: new Date(), endedReason: "CALL_ENDED" },
      });
      const { body } = await as(hostId, () => reopenRoute(request(), params()));
      expect(body.reopened).toBe(true);
      callId = body.streamCallId;
    },
    owed: () =>
      prisma.streamRevocationOutbox.findMany({
        where: {
          planId: meetingId,
          kind: "CLASS_VOICE_CHECK",
          status: { not: "SENT" },
        },
      }),
    sweep: async () => {
      for (const order of await room.owed()) {
        expect(await room.redrive(order)).toBeNull();
      }
    },
    /** The sweep's turn at one order as it read it, whatever happened to it since. */
    redrive: async (
      order: StreamRevocationOutbox,
      run: Parameters<typeof redriveAccessRevocation>[1] = {},
    ) => {
      const { userId, ...row } = order;
      if (!userId) throw new Error("an order names its learner");
      return redriveAccessRevocation(
        { ...row, kind: "CLASS_VOICE_CHECK", userId },
        run,
      );
    },
    claim: async (userId: string) => {
      const claim = await claimClassVoice({
        meetingId,
        userId,
        seats: 10,
        byHost: false,
      });
      if (typeof claim === "string") throw new Error(claim);
      return claim;
    },
    /** Every open order was written longer ago than a Stream request can last. */
    age: () =>
      prisma.$executeRaw`
        UPDATE "StreamRevocationOutbox" SET "updatedAt" = now() - interval '1 minute'
        WHERE "planId" = ${meetingId} AND "status" <> 'SENT'`,
    /** What Stream does when a grant lands, however late. */
    land: (userId: string) =>
      fakeRooms
        .call(callId)
        .overrides.set(userId, new Map([["send-audio", true]])),
    heard: (userId: string) => fakeRooms.call(callId).publishes(userId),
  };
  return room;
}

const SHAPE = { price: 8_000, sessions: 4, delivered: 2 };

/** A class of `seats` whose next session starts in five minutes, with paid learners in its live room. */
async function classRoom({ seats = 10, learners = 1, live = true } = {}) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, SHAPE);
  await prisma.class.update({
    where: { id: cls.classId },
    data: { maxParticipants: seats },
  });
  const startsAt = inFiveMinutes();
  const occurrenceId = cls.occurrenceIds[SHAPE.delivered];
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
  });
  const buyers: string[] = [];
  for (let i = 0; i < learners; i++) {
    buyers.push((await seatClassBuyer(cls, SHAPE)).userId);
  }
  const room = await roomOf(occurrenceId, host.userId);
  await room.enter(host.userId, ...buyers);
  if (live) room.goLive();
  return { ...cls, host, occurrenceId, buyers, room };
}

const setRecording = (classId: string, recordingEnabled: boolean) =>
  prisma.class.update({
    where: { id: classId },
    data: { classPlan: { update: { recordingEnabled } } },
  });

describe("an open class room", () => {
  it("lets a learner speak at once with audio and video only, tells the room, and keeps it through a rejoin", async () => {
    const {
      room,
      buyers: [learner],
    } = await classRoom();
    expect(room.heard(learner)).toBe(false);
    expect(await room.isLockedFor(learner)).toBe(false);

    expect((await room.speak(learner)).body).toEqual({
      outcome: "granted",
      permissions: ["send-audio", "send-video"],
    });

    expect(room.call().roles.get(learner)).toBe("viewer");
    expect(room.call().publishes(learner, "send-video")).toBe(true);
    expect(room.call().publishes(learner, "screenshare")).toBe(false);
    expect(room.call().events).toEqual([
      {
        type: "familiarise.stage.changed",
        targetUserId: learner,
        action: "grant",
      },
    ]);
    expect(await room.owed()).toEqual([]);
    await room.enter(learner);
    expect(room.heard(learner)).toBe(true);
  });

  it("gives nothing before the class starts, to people without a place in it, or past the limit", async () => {
    const waiting = await classRoom({ live: false, learners: 2 });
    const [learner, removed] = waiting.buyers;
    expect(await waiting.room.speak(learner)).toMatchObject({
      status: 409,
      body: { reason: "not_live" },
    });

    waiting.room.goLive();
    const other = await classRoom();
    expect((await waiting.room.speak(other.buyers[0])).status).toBe(403);
    await prisma.appointmentParticipant.updateMany({
      where: { appointmentId: waiting.appointmentId, userId: removed },
      data: { status: "CANCELLED" },
    });
    expect((await waiting.room.speak(removed)).status).toBe(403);
    expect((await waiting.room.speak(waiting.host.userId)).body.reason).toBe(
      "heard_by_role",
    );
    limited.on = true;
    expect((await waiting.room.speak(learner)).status).toBe(429);
    expect(waiting.room.call().permissionWrites.map((w) => w.user_id)).toEqual(
      expect.not.arrayContaining([learner, removed, other.buyers[0]]),
    );
  });

  it("takes the voice back when the seat ends while the grant is out", async () => {
    const {
      room,
      appointmentId,
      buyers: [learner],
    } = await classRoom();
    fakeRooms.during("permissions", async () => {
      await prisma.appointmentParticipant.updateMany({
        where: { appointmentId, userId: learner },
        data: { status: "CANCELLED" },
      });
      await revokeEndedSeatAccess(appointmentId, [learner]);
    });
    expect((await room.speak(learner)).body.reason).toBe("access_ended");
    expect(room.call().overrides.get(learner)?.get("send-audio")).toBe(false);
  });

  it("leaves nobody heard when Stream fails, and lets them ask again", async () => {
    const {
      room,
      buyers: [learner],
    } = await classRoom();
    room.call().permissionsDown = true;
    expect((await room.speak(learner)).status).toBe(500);
    expect(room.heard(learner)).toBe(false);
    expect(await room.owed()).toHaveLength(1);

    room.call().permissionsDown = false;
    expect((await room.speak(learner)).status).toBe(429);
    await room.age();
    expect(await room.outcome(learner)).toBe("granted");
    expect(await room.owed()).toEqual([]);
  });

  it("gives no voice in a call that replaced the one found live", async () => {
    const {
      room,
      host,
      buyers: [learner],
    } = await classRoom();
    fakeRooms.during("get", async () => {
      await room.reopen();
      await room.enter(host.userId, learner);
    });
    expect((await room.speak(learner)).status).toBe(429);
    expect(room.call().backstage).toBe(true);
    expect(room.heard(learner)).toBe(false);
    expect(await room.owed()).toEqual([]);
  });

  it("an extra session's room follows the seats of its class", async () => {
    const {
      appointmentId,
      occurrenceId: ownSession,
      host,
      buyers,
    } = await classRoom({ seats: 31 });
    // The host's own session moves away to make room for the extra one.
    await prisma.appointmentOccurrence.update({
      where: { id: ownSession },
      data: {
        startsAt: new Date(Date.now() + 5 * HOUR_MS),
        endsAt: new Date(Date.now() + 6 * HOUR_MS),
      },
    });
    const startsAt = inFiveMinutes();
    const extra = await prisma.appointment.create({
      data: {
        appointmentType: "EXTRA_SESSION",
        extraOfAppointmentId: appointmentId,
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
      select: { occurrences: { select: { id: true } } },
    });
    const occurrenceId = extra.occurrences[0].id;
    const room = await roomOf(occurrenceId, host.userId);
    await room.enter(buyers[0]);
    room.goLive();
    expect(await room.outcome(buyers[0])).toBe("raise_hand");
    expect((await room.setLock(host.userId, false)).status).toBe(200);
    expect(await room.outcome(buyers[0])).toBe("granted");
  });
});

describe("a locked class room", () => {
  it("silences everyone but the hosts and speaking crew, answers a press with a raised hand, and gives nothing back on unlock", async () => {
    const { room, classId, host, buyers } = await classRoom({ learners: 3 });
    const [speaking, invited, quiet] = buyers;
    const coHost = await acceptedCoInstructor(classId);
    await room.enter(coHost.userId);
    expect(await room.outcome(speaking)).toBe("granted");
    expect(
      await room.stage(invited, "grant", ["send-audio", "screenshare"]),
    ).toBe(200);

    expect((await room.setLock(quiet, true)).status).toBe(403);
    expect(await room.lock(coHost.userId)).toEqual({
      locked: true,
      changed: true,
      stillHeard: [],
    });

    for (const id of [speaking, invited]) {
      expect(room.heard(id)).toBe(false);
      expect(room.call().publishes(id, "screenshare")).toBe(false);
    }
    expect(room.call().muted.sort()).toEqual([speaking, invited].sort());
    expect(room.heard(host.userId)).toBe(true);
    expect(room.heard(coHost.userId)).toBe(true);
    expect(roomLockChangedEventSchema.parse(room.call().events.at(-1))).toEqual(
      {
        type: "familiarise.room.lock_changed",
        locked: true,
      },
    );
    expect(await room.outcome(quiet)).toBe("raise_hand");
    expect(await room.isLockedFor(quiet)).toBe(true);
    await room.enter(speaking);
    expect(room.heard(speaking)).toBe(false);

    // Whoever a host brings on after the lock keeps speaking when it is pressed again.
    expect(await room.stage(quiet, "grant")).toBe(200);
    expect((await room.lock()).changed).toBe(false);
    expect(room.heard(quiet)).toBe(true);
    expect(await room.stage(quiet, "revoke")).toBe(200);

    expect((await room.setLock(host.userId, false)).body).toEqual({
      locked: false,
      changed: true,
      stillHeard: [],
    });
    expect(buyers.filter((id) => room.heard(id))).toEqual([]);
    expect(await room.outcome(speaking)).toBe("granted");
  });

  it("is where more than 30 seats start, until a host opens it; more seats later lock nobody out of an open one", async () => {
    const big = await classRoom({ seats: 31 });
    expect(await big.room.isLockedFor(big.buyers[0])).toBe(true);
    expect(await big.room.outcome(big.buyers[0])).toBe("raise_hand");
    expect((await big.room.setLock(big.host.userId, false)).body.changed).toBe(
      true,
    );
    expect(await big.room.outcome(big.buyers[0])).toBe("granted");

    const small = await classRoom({ seats: 30 });
    expect(await small.room.outcome(small.buyers[0])).toBe("granted");
    await prisma.class.update({
      where: { id: small.classId },
      data: { maxParticipants: 60 },
    });
    expect(await small.room.isLockedFor(small.buyers[0])).toBe(false);
  });

  it("stays locked when it is reopened as a new call, and still tries those Stream never met there", async () => {
    const {
      room,
      host,
      buyers: [learner],
    } = await classRoom();
    expect(await room.outcome(learner)).toBe("granted");
    await room.reopen();
    room.call().refusesStrangers = true;
    expect(await room.lock()).toEqual({
      locked: true,
      changed: true,
      stillHeard: [],
    });
    await room.reopen();
    await room.enter(host.userId, learner);
    room.goLive();
    expect(await room.outcome(learner)).toBe("raise_hand");
    expect(room.heard(learner)).toBe(false);
  });

  it("stays locked when Stream refuses the silence, names who is still heard, and finishes on the next press or sweep", async () => {
    const {
      room,
      buyers: [learner, other],
    } = await classRoom({ learners: 2 });
    expect(await room.outcome(learner)).toBe("granted");
    room.call().permissionsDown = true;
    expect(await room.lock()).toEqual({
      locked: true,
      changed: true,
      stillHeard: [learner],
    });
    expect(await room.outcome(other)).toBe("raise_hand");
    expect((await room.lock()).stillHeard).toEqual([learner]);

    const { overrides } = room.call();
    const stillGiven = new Map(overrides.get(learner));
    room.call().permissionsDown = false;
    expect((await room.lock()).stillHeard).toEqual([]);
    expect(room.heard(learner)).toBe(false);

    overrides.set(learner, stillGiven);
    await room.sweep();
    expect(room.heard(learner)).toBe(false);
  });

  it("takes the sound and picture of someone it could not silence once a host lets them only share their screen", async () => {
    const { room, buyers } = await classRoom({ learners: 2 });
    const [sharer, speaker] = buyers;
    expect(await room.outcome(sharer)).toBe("granted");
    room.call().permissionsDown = true;
    expect((await room.lock()).stillHeard).toEqual([sharer]);
    room.call().permissionsDown = false;
    await room.age();

    expect(await room.stage(sharer, "grant", ["screenshare"])).toBe(200);
    expect((await room.lock()).stillHeard).toEqual([]);
    expect(room.heard(sharer)).toBe(false);
    expect(room.call().publishes(sharer, "send-video")).toBe(false);
    expect(room.call().publishes(sharer, "screenshare")).toBe(true);
    expect(room.call().muted).toEqual([sharer]);

    // Whoever a host let speak keeps their voice when they may share as well.
    expect(await room.stage(speaker, "grant")).toBe(200);
    expect(await room.stage(speaker, "grant", ["screenshare"])).toBe(200);
    expect(room.heard(speaker)).toBe(true);
    expect(room.call().muted).toEqual([sharer]);
  });
});

describe("a lock and a voice at the same moment", () => {
  it.each(["the learner's own", "a host's"])(
    "%s grant that lands after the lock's silence is taken back",
    async (whose) => {
      const {
        room,
        host,
        buyers: [learner],
      } = await classRoom();
      fakeRooms.during("permissions", async () => {
        expect((await room.lock()).changed).toBe(true);
      });
      if (whose === "a host's") {
        expect(await room.stage(learner, "grant")).toBe(409);
      } else {
        expect(await room.outcome(learner)).toBe("raise_hand");
      }
      expect(room.heard(learner)).toBe(false);
      expect(await room.owed()).toEqual([]);
      expect(room.heard(host.userId)).toBe(true);
    },
  );

  it("a press while the lock is still silencing others is a raised hand", async () => {
    const {
      room,
      buyers: [learner, late],
    } = await classRoom({ learners: 2 });
    expect(await room.outcome(learner)).toBe("granted");
    fakeRooms.during("permissions", async () => {
      expect(await room.outcome(late)).toBe("raise_hand");
    });
    await room.lock();
    expect([learner, late].filter((id) => room.heard(id))).toEqual([]);
  });

  it("a grant whose request died after the lock is taken by the sweep", async () => {
    const {
      room,
      buyers: [learner],
    } = await classRoom();
    await room.claim(learner);
    await room.lock();
    room.land(learner);
    expect(await room.owed()).toHaveLength(1);

    await room.sweep();
    expect(room.heard(learner)).toBe(false);
  });

  it("many presses and two locks at once end silent and locked", async () => {
    const { room, host, buyers } = await classRoom({ learners: 6 });
    await Promise.all([
      ...buyers.slice(0, 3).map((id) => room.speak(id)),
      room.setLock(host.userId, true),
      ...buyers.slice(3).map((id) => room.speak(id)),
      room.setLock(host.userId, true),
    ]);
    expect(await room.isLockedFor(host.userId)).toBe(true);
    expect(buyers.filter((id) => room.heard(id))).toEqual([]);
  });
});

describe("a second grant to a learner whose first is still on its way", () => {
  it("is refused, so the first keeps the only order: locked away and dead, its late voice is still owed", async () => {
    const {
      room,
      buyers: [learner],
    } = await classRoom();
    await room.claim(learner);
    const first = await room.owed();
    expect((await room.speak(learner)).status).toBe(429);
    expect(await room.stage(learner, "grant")).toBe(409);
    expect(await room.owed()).toEqual(first);
    expect(room.call().permissionWrites.map((w) => w.user_id)).not.toContain(
      learner,
    );

    await room.lock();
    room.land(learner);
    expect(await room.owed()).toHaveLength(1);
    await room.sweep();
    expect(room.heard(learner)).toBe(false);
  });

  it("is refused also when both arrive at one moment", async () => {
    const {
      room,
      buyers: [learner],
    } = await classRoom();
    const answers = await Promise.all(
      Array.from({ length: 4 }, () =>
        claimClassVoice({
          meetingId: room.meetingId,
          userId: learner,
          seats: 10,
          byHost: false,
        }),
      ),
    );
    expect(answers.filter((a) => a === "busy")).toHaveLength(3);
    expect(await room.owed()).toHaveLength(1);
  });

  it("never meets a first that was held up before Stream: that one is dropped, not sent late", async () => {
    const {
      room,
      buyers: [learner],
    } = await classRoom();
    for (const press of [
      async () => (await room.speak(learner)).status,
      () => room.stage(learner, "grant"),
    ]) {
      const realNow = Date.now;
      const clock = vi.spyOn(Date, "now");
      const evaluate = redis.eval.bind(redis);
      let isSlow = false;
      const slowed = vi
        .spyOn(redis, "eval")
        .mockImplementation(
          async (script: string, keys: string[], args: string[]) => {
            if (args.includes(learner)) {
              isSlow = true;
              clock.mockImplementation(() => realNow() + 6_000);
            }
            return evaluate(script, keys, args);
          },
        );
      try {
        expect([409, 429]).toContain(await press());
        expect(isSlow).toBe(true);
      } finally {
        clock.mockRestore();
        slowed.mockRestore();
      }
      const grants = room
        .call()
        .permissionWrites.filter((write) => "grant_permissions" in write);
      expect(grants.map((write) => write.user_id)).not.toContain(learner);
      expect(room.heard(learner)).toBe(false);
      expect(await room.owed()).toEqual([]);
    }
  });

  it("is let through once the first can no longer land, after a refused silence too", async () => {
    const {
      room,
      buyers: [learner],
    } = await classRoom();
    expect(await room.outcome(learner)).toBe("granted");
    room.call().permissionsDown = true;
    expect(await room.stage(learner, "revoke")).toBe(500);
    room.call().permissionsDown = false;
    expect(await room.stage(learner, "grant")).toBe(409);
    await room.age();
    expect(await room.stage(learner, "grant")).toBe(200);
    expect(await room.owed()).toEqual([]);
  });
});

it("a press refused by a lock leaves no order, so the sweep leaves a host's later grant alone", async () => {
  const {
    room,
    buyers: [learner],
  } = await classRoom();
  await room.lock();
  expect(await room.stage(learner, "grant")).toBe(200);

  // The request read an open room just before the lock was saved.
  await claimClassVoice({
    meetingId: room.meetingId,
    userId: learner,
    seats: 10,
    byHost: false,
  });
  expect(await room.owed()).toEqual([]);
  await room.sweep();
  expect(room.heard(learner)).toBe(true);
});

it("a full class pressing at once is all let through", async () => {
  const { room, buyers } = await classRoom({ learners: 12 });
  expect(await Promise.all(buyers.map((id) => room.outcome(id)))).toEqual(
    buyers.map(() => "granted"),
  );
  const { speakingUserIds } = await prisma.meeting.findUniqueOrThrow({
    where: { id: room.meetingId },
    select: { speakingUserIds: true },
  });
  expect(speakingUserIds.sort()).toEqual([...buyers].sort());
  expect(await room.owed()).toEqual([]);
});

describe("a voice Stream did not confirm as taken", () => {
  it("off stage: a refused revoke stays owed, and the next lock names the learner and then silences them", async () => {
    const {
      room,
      buyers: [learner],
    } = await classRoom();
    expect(await room.outcome(learner)).toBe("granted");
    room.call().permissionsDown = true;
    expect(await room.stage(learner, "revoke")).toBe(500);
    expect(await room.owed()).toHaveLength(1);
    expect((await room.lock()).stillHeard).toEqual([learner]);

    room.call().permissionsDown = false;
    expect((await room.lock()).stillHeard).toEqual([]);
    expect(room.heard(learner)).toBe(false);
  });

  it("off stage: a revoke Stream took owes nothing, and one that crosses a grant on its way leaves that grant its own order", async () => {
    const {
      room,
      buyers: [learner],
    } = await classRoom();
    expect(await room.outcome(learner)).toBe("granted");
    expect(await room.stage(learner, "revoke")).toBe(200);
    expect(await room.owed()).toEqual([]);

    const claim = await room.claim(learner);
    expect(await room.stage(learner, "revoke")).toBe(200);
    room.land(learner);
    expect(await confirmClassVoice(claim)).toBe(false);
    await dropClassVoice(claim);
    expect(room.heard(learner)).toBe(false);
    expect(await room.owed()).toEqual([]);
  });

  it("a failed lock, an unlock and a new lock: the learner is still named, then silenced", async () => {
    const {
      room,
      host,
      buyers: [learner],
    } = await classRoom();
    expect(await room.outcome(learner)).toBe("granted");
    room.call().permissionsDown = true;
    expect((await room.lock()).stillHeard).toEqual([learner]);
    await room.setLock(host.userId, false);
    expect(await room.lock()).toEqual({
      locked: true,
      changed: true,
      stillHeard: [learner],
    });

    await room.setLock(host.userId, false);
    room.call().permissionsDown = false;
    expect((await room.lock()).stillHeard).toEqual([]);
    expect(room.heard(learner)).toBe(false);
  });

  it("a lock also silences and orders whoever only the room's stage list names, and never the team", async () => {
    const {
      room,
      host,
      buyers: [learner],
    } = await classRoom();
    const { callId } = room;
    for (const id of [learner, host.userId]) await addStageHolder(callId, id);
    room.land(learner);

    room.call().permissionsDown = true;
    expect((await room.lock()).stillHeard).toEqual([learner]);
    expect((await room.owed()).map((o) => o.userId)).toEqual([learner]);
    room.call().permissionsDown = false;
    await room.sweep();
    expect(room.heard(learner)).toBe(false);
    expect(room.heard(host.userId)).toBe(true);
  });

  it("a stage list that can't be written takes the learner off again, so a lock never counts them as brought on", async () => {
    const {
      room,
      buyers: [learner],
    } = await classRoom();
    expect(await room.outcome(learner)).toBe("granted");
    const down = vi.spyOn(redis, "eval").mockRejectedValue(new Error("down"));
    try {
      expect(await room.stage(learner, "grant")).toBe(500);
    } finally {
      down.mockRestore();
    }
    expect(room.heard(learner)).toBe(false);
    expect(await room.owed()).toEqual([]);
    const { speakingUserIds } = await prisma.meeting.findUniqueOrThrow({
      where: { id: room.meetingId },
      select: { speakingUserIds: true },
    });
    expect(speakingUserIds).toEqual([]);
  });

  it("a stage list that can't be read holds up no lock", async () => {
    const {
      room,
      buyers: [learner],
    } = await classRoom();
    expect(await room.outcome(learner)).toBe("granted");
    const unreadable = vi
      .spyOn(redis, "smembers")
      .mockRejectedValue(new Error("redis is down"));
    try {
      expect(await room.lock()).toMatchObject({ locked: true, stillHeard: [] });
      expect(unreadable).toHaveBeenCalled();
    } finally {
      unreadable.mockRestore();
    }
    expect(room.heard(learner)).toBe(false);
  });

  it("a second lock finds whoever a lost stage list hid from the first, and keeps whom a host brought on since", async () => {
    const {
      room,
      buyers: [hidden, invited],
    } = await classRoom({ learners: 2 });
    await addStageHolder(room.callId, hidden);
    room.land(hidden);
    const unreadable = vi
      .spyOn(redis, "smembers")
      .mockRejectedValue(new Error("redis is down"));
    try {
      await room.lock();
    } finally {
      unreadable.mockRestore();
    }
    expect(room.heard(hidden)).toBe(true);
    expect(await room.stage(invited, "grant")).toBe(200);

    room.call().permissionsDown = true;
    expect((await room.lock()).stillHeard).toEqual([hidden]);
    expect((await room.owed()).map((o) => o.userId)).toEqual([hidden]);
    room.call().permissionsDown = false;
    expect((await room.lock()).stillHeard).toEqual([]);
    expect(room.heard(hidden)).toBe(false);
    expect(room.heard(invited)).toBe(true);
  });
});

describe("the sweep and a late cleanup", () => {
  it("start no Stream call past the deadline, report through the run, and leave the rest owed", async () => {
    const {
      room,
      buyers: [learner],
    } = await classRoom();
    const failures = { add: vi.fn(), flush: vi.fn() };
    await room.claim(learner);
    room.land(learner);
    const [order] = await room.owed();
    const writes = room.call().permissionWrites.length;

    expect(
      await room.redrive(order, { deadlineMs: Date.now() - 1, failures }),
    ).toMatch(/not confirmed/);
    expect(room.call().permissionWrites).toHaveLength(writes);
    expect(failures.add).not.toHaveBeenCalled();

    // The deadline passes while Stream answers the revoke: nobody is asked who is in the room.
    const deadlineMs = Date.now() + 1_000;
    fakeRooms.during(
      "permissions",
      () => new Promise((resolve) => setTimeout(resolve, 1_100)),
    );
    expect(await room.redrive(order, { deadlineMs, failures })).toMatch(
      /not confirmed/,
    );
    expect(room.heard(learner)).toBe(false);
    expect(room.call().muted).toEqual([]);
    expect(await room.owed()).toHaveLength(1);

    room.call().permissionsDown = true;
    expect(await room.redrive(order, { failures })).toMatch(/not confirmed/);
    expect(failures.add).toHaveBeenCalledTimes(1);
  });

  it("leave alone whoever is speaking crew by now, whom an earlier lock could not silence", async () => {
    const { room, classId, host } = await classRoom();
    const { classPlanId } = await prisma.class.findUniqueOrThrow({
      where: { id: classId },
      select: { classPlanId: true },
    });
    const ref = { planType: "class" as const, planId: classPlanId };
    const member = await seedHost();
    const joinTeam = async (role: CollaboratorRole) => {
      const terms = { role, sharePercent: 5 };
      const { expertProfileId, userId } = member;
      const { id } = await inviteCollaborator({
        ref,
        expertProfileId,
        invitedByProfileId: host.expertProfileId,
        ...terms,
      });
      await respondToInvitation({
        collaboratorId: id,
        expertProfileId,
        userId,
        response: "ACCEPTED",
        seenTerms: terms,
      });
      return id;
    };
    const watching = await joinTeam("CONTENT_CREATOR");
    await room.enter(member.userId);
    expect(await room.stage(member.userId, "grant")).toBe(200);
    room.call().permissionsDown = true;
    expect((await room.lock()).stillHeard).toEqual([member.userId]);
    room.call().permissionsDown = false;
    const [order] = await room.owed();

    await removeCollaborator({
      ref,
      collaboratorId: watching,
      removedByUserId: host.userId,
    });
    await joinTeam("GUEST_LECTURER");
    await room.enter(member.userId);
    expect(room.heard(member.userId)).toBe(true);
    expect(await room.owed()).toEqual([order]);

    expect(await room.redrive(order)).toBeNull();
    expect(room.heard(member.userId)).toBe(true);
    expect(room.call().muted).toEqual([]);
  });

  it("neither take nor give up a voice while its owner's role can't be read", async () => {
    const {
      room,
      buyers: [learner],
    } = await classRoom();
    await room.claim(learner);
    room.land(learner);
    const [order] = await room.owed();
    const unread = vi
      .spyOn(guards, "barredFromHosting")
      .mockRejectedValueOnce(new Error("database is away"));

    await expect(room.redrive(order)).rejects.toThrow("database is away");
    expect(unread).toHaveBeenCalledOnce();
    expect(room.heard(learner)).toBe(true);
    expect(await room.owed()).toEqual([order]);

    expect(await room.redrive(order)).toBeNull();
    expect(room.heard(learner)).toBe(false);
  });

  it("leave a newer grant to the same learner alone, on the list and at Stream", async () => {
    const {
      room,
      buyers: [learner],
    } = await classRoom();
    const older = await room.claim(learner);
    const [stale] = await room.owed();
    await room.age();
    expect(await room.outcome(learner)).toBe("granted");

    expect(await room.redrive(stale)).toBeNull();
    await dropClassVoice(older);

    expect(room.heard(learner)).toBe(true);
    expect((await room.lock()).stillHeard).toEqual([]);
    expect(room.heard(learner)).toBe(false);
  });

  it("an older grant that lands after a newer one was confirmed and locked away is still taken back", async () => {
    const {
      room,
      buyers: [learner],
    } = await classRoom();
    const older = await room.claim(learner);
    await room.age();
    expect(await room.outcome(learner)).toBe("granted");
    await room.lock();
    room.land(learner);

    expect(await confirmClassVoice(older)).toBe(false);
    await dropClassVoice(older);
    expect(room.heard(learner)).toBe(false);
    expect(await room.owed()).toEqual([]);
  });
});

it.each([
  { seats: 30, locked: false, seatsLater: 31 },
  { seats: 31, locked: true, seatsLater: 30 },
])(
  "a host's choice that only repeats what $seats seats say is kept when they become $seatsLater, and announces nothing",
  async ({ seats, locked, seatsLater }) => {
    const { room, classId, host } = await classRoom({ seats });
    expect((await room.setLock(host.userId, locked)).body).toEqual({
      locked,
      changed: false,
      stillHeard: [],
    });
    expect(room.call().events).toEqual([]);
    await prisma.class.update({
      where: { id: classId },
      data: { maxParticipants: seatsLater },
    });
    expect(await room.isLockedFor(host.userId)).toBe(locked);
  },
);

describe("a class that may be recorded", () => {
  it("lets only a learner who allowed it speak, takes the voice on a later no, and records with whoever said yes", async () => {
    const {
      room,
      classId,
      buyers: [yes, no],
    } = await classRoom({ learners: 2 });
    await setRecording(classId, true);

    expect((await room.speak(no)).body.reason).toBe("recording_consent_needed");
    expect(await room.decide(no, "DECLINED")).toBe(200);
    expect((await room.speak(no)).status).toBe(409);
    expect(await room.decide(yes, "GRANTED")).toBe(200);
    expect(await room.outcome(yes)).toBe("granted");

    expect(await room.record()).toBe(200);
    expect(room.call().heardAtStart).toContain(yes);
    expect(room.call().heardAtStart).not.toContain(no);
    expect((await room.speak(no)).status).toBe(409);

    expect(await room.decide(yes, "DECLINED")).toBe(200);
    expect(room.heard(yes)).toBe(false);
    expect((await room.speak(yes)).status).toBe(409);
    expect(room.call().recording).toBe(true);
  });

  it("a no given while the grant is out takes it back", async () => {
    const {
      room,
      classId,
      buyers: [learner],
    } = await classRoom();
    await setRecording(classId, true);
    await room.decide(learner, "GRANTED");
    fakeRooms.during("permissions", async () => {
      expect(await room.decide(learner, "DECLINED")).toBe(200);
    });
    expect((await room.speak(learner)).body.reason).toBe(
      "recording_consent_needed",
    );
    expect(room.heard(learner)).toBe(false);
  });

  it("a learner the stage list has lost is silenced by their no, and before a recording starts", async () => {
    const {
      room,
      classId,
      buyers: [decides, silent],
    } = await classRoom({ learners: 2 });
    for (const id of [decides, silent]) {
      expect(await room.outcome(id)).toBe("granted");
      await removeStageHolder(room.callId, id);
    }
    await setRecording(classId, true);

    expect(await room.decide(decides, "DECLINED")).toBe(200);
    expect(room.heard(decides)).toBe(false);
    expect(room.heard(silent)).toBe(true);

    expect(await room.record()).toBe(200);
    expect(room.call().heardAtStart).not.toContain(decides);
    expect(room.call().heardAtStart).not.toContain(silent);
  });

  it("a recording made possible later waits for a learner who is already speaking", async () => {
    const {
      room,
      classId,
      buyers: [learner],
    } = await classRoom();
    expect(await room.outcome(learner)).toBe("granted");
    await setRecording(classId, true);
    expect(await room.record()).toBe(409);
    expect(await room.decide(learner, "GRANTED")).toBe(200);
    expect(await room.record()).toBe(200);
  });
});

it("a webinar and a 1:1 have neither a lock nor a voice to ask for, and a webinar's stage writes nothing here", async () => {
  const webinar = await seedWebinar({
    capacity: 10,
    startsAt: inFiveMinutes(),
  });
  const attendee = await seedLearner();
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId: attendee.userId,
      role: "LEARNER",
      status: "CONFIRMED",
    },
  });
  const host = await seedHost();
  const client = await seedLearner();
  const startsAt = inFiveMinutes();
  const oneToOne = await seedOneToOne(
    "consultation",
    host,
    client,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "APPROVED", isTentative: false },
  );
  for (const [appointmentId, hostId, learnerId] of [
    [webinar.appointmentId, webinar.host.userId, attendee.userId],
    [oneToOne.appointmentId, host.userId, client.userId],
  ]) {
    const { id } = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId },
      select: { id: true },
    });
    const room = await roomOf(id, hostId);
    await room.enter(hostId, learnerId);
    room.goLive();
    expect((await room.speak(learnerId)).body.reason).toBe("not_a_class");
    expect((await room.setLock(hostId, true)).body.reason).toBe("not_a_class");
    if (appointmentId === webinar.appointmentId) {
      expect(room.heard(learnerId)).toBe(false);
      expect(await room.stage(learnerId, "grant")).toBe(200);
      expect(room.heard(learnerId)).toBe(true);
    }
    expect(await room.owed()).toEqual([]);
    expect(
      await prisma.meeting.findUniqueOrThrow({
        where: { id: room.meetingId },
        select: { isRoomLocked: true, speakingUserIds: true },
      }),
    ).toEqual({ isRoomLocked: null, speakingUserIds: [] });
  }
});
