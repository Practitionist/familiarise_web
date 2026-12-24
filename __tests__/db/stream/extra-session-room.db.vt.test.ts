/**
 * An extra session's room, on real rows through the real provisioning: a class's extra is a
 * class room with the class's sold capacity, a mentorship's extra a 1:1 room.
 */
import { beforeEach, expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { provisionAppointmentMeeting } from "../../../actions/stream/meetings/meeting.action";
import {
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
  type SeededHost,
} from "../booking/harness";
import { seedClassUnderWay } from "../booking/harness-class-series.vt";

interface CreatedCall {
  settings_override: {
    backstage?: { enabled: boolean };
    video: { camera_default_on: boolean };
    limits: { max_participants: number };
  };
  custom: Record<string, unknown>;
  members: { user_id: string }[];
}
const mockCreated: CreatedCall[] = vi.hoisted(() => []);
vi.mock("../../../lib/stream-client", () => ({
  isStreamConfigured: () => true,
  withStreamCircuitBreaker: <T>(op: () => Promise<T>) => op(),
  streamHttpStatus: () => null,
  streamErrorCode: () => null,
  getStreamChatClient: () => ({ upsertUser: async () => ({}) }),
  getStreamVideoClient: () => ({
    video: {
      call: () => ({
        getOrCreate: async ({ data }: { data: CreatedCall }) => {
          mockCreated.push(data);
          return { members: data.members };
        },
      }),
    },
  }),
}));
const mockCaller: { user: Record<string, unknown> | null } = vi.hoisted(() => ({
  user: null,
}));
vi.mock("../../../lib/auth-server", () => ({
  getSession: async () => (mockCaller.user ? { user: mockCaller.user } : null),
}));
vi.mock("../../../lib/maintenance", () => ({
  getMaintenanceState: async () => ({ phase: "OFF" }),
}));
vi.mock("../../../actions/stream/chat/user.action", () => ({
  upsertUsersToStream: async () => ({ users: {}, droppedIds: [] }),
}));

beforeEach(() => {
  mockCreated.length = 0;
});

/** Adds an extra to a sold booking and opens its room as the host; returns what Stream was sent. */
async function openExtraRoom(parentAppointmentId: string, host: SeededHost) {
  const startsAt = new Date(Date.now() + 5 * 60_000);
  const extra = await prisma.appointment.create({
    data: {
      appointmentType: "EXTRA_SESSION",
      extraOfAppointmentId: parentAppointmentId,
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
  mockCaller.user = {
    id: host.userId,
    role: "USER",
    banned: false,
    expertProfileId: host.expertProfileId,
  };
  const room = await provisionAppointmentMeeting({
    id: extra.occurrences[0].id,
  });
  if (!room.ok) throw new Error(room.refusal);
  return mockCreated[0];
}

it("opens a class room for an extra of a class, capped by the class's seats", async () => {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: 8_000,
    sessions: 8,
    delivered: 2,
  });
  await prisma.class.update({
    where: { id: cls.classId },
    data: { maxParticipants: 20 },
  });

  const call = await openExtraRoom(cls.appointmentId, host);

  expect(call.settings_override.backstage).toMatchObject({ enabled: true });
  expect(call.settings_override.video.camera_default_on).toBe(false);
  expect(call.settings_override.limits.max_participants).toBe(25);
  expect(call.custom).toMatchObject({
    appointmentType: "EXTRA_SESSION",
    roomType: "CLASS",
  });
  expect(call.members.map((m) => m.user_id)).toEqual([host.userId]);
});

it("opens a 1:1 room for an extra of a mentorship, with its learner", async () => {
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

  const call = await openExtraRoom(mentorship.appointmentId, host);

  expect(call.settings_override.backstage).toBeUndefined();
  expect(call.settings_override.video.camera_default_on).toBe(true);
  expect(call.settings_override.limits.max_participants).toBe(6);
  expect(call.custom).toMatchObject({
    appointmentType: "EXTRA_SESSION",
    roomType: "MENTORSHIP",
  });
  expect(call.members.map((m) => m.user_id).sort()).toEqual(
    [host.userId, learner.userId].sort(),
  );
});
