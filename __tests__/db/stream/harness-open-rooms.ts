/**
 * A stand-in for Stream's open rooms on the database tier: who is a member of each call, who is connected
 * to it and who is blocked, as the real client's writes change them. Chat answers every request.
 * `vi.mock("../../../lib/stream-client", () => openRoomsClient())`, with this module imported inside the factory.
 */
import { vi } from "vitest";
import prisma from "../../../lib/prisma";
import { HOUR_MS, type SeededHost } from "../booking/harness";

interface OpenRoom {
  members: Set<string>;
  blocked: Set<string>;
}

export const openRooms = new Map<string, OpenRoom>();

/** Runs once inside the next membership grant or room create, after the gate admitted the person. */
export const duringGrant = { run: null as null | (() => Promise<unknown>) };

/** Runs at the start of each members read; a throw is Stream's refusal. */
export const onMembersRead = { run: null as null | (() => void) };

/** Who calls the room routes. */
export const caller = { id: "" };

/** `lib/auth-helpers` with {@link caller} signed in. */
export async function callerAuthMock(): Promise<object> {
  return {
    ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
      "../../../lib/auth-helpers",
    )),
    requireApiAuth: async () => ({ session: { user: { id: caller.id } } }),
  };
}

export async function openRoomsClient(): Promise<object> {
  const roomOf = (id: string) => {
    const room = openRooms.get(id);
    if (!room) throw new Error(`No room ${id} at Stream`);
    return room;
  };
  const runDuring = async () => {
    const during = duringGrant.run;
    duringGrant.run = null;
    await during?.();
  };
  const call = (_type: string, id: string) => ({
    getOrCreate: async (body: { data: { members: { user_id: string }[] } }) => {
      openRooms.set(id, {
        members: new Set(body.data.members.map((m) => m.user_id)),
        blocked: new Set(),
      });
      await runDuring();
      return { members: body.data.members };
    },
    get: async () => ({
      call: { ended_at: null, settings: {}, custom: {}, session: null },
    }),
    update: async () => ({}),
    queryMembers: async ({
      filter_conditions,
    }: {
      filter_conditions: { user_id: string | { $in: string[] } };
    }) => {
      onMembersRead.run?.();
      const asked = filter_conditions.user_id;
      const ids = typeof asked === "string" ? [asked] : asked.$in;
      const { members } = roomOf(id);
      return {
        members: ids
          .filter((userId) => members.has(userId))
          .map((user_id) => ({ user_id })),
      };
    },
    updateUserPermissions: async () => ({}),
    updateCallMembers: async (change: {
      update_members?: { user_id: string }[];
      remove_members?: string[];
    }) => {
      const { members } = roomOf(id);
      for (const { user_id } of change.update_members ?? [])
        members.add(user_id);
      for (const userId of change.remove_members ?? []) members.delete(userId);
      if (change.update_members) await runDuring();
    },
    kickUser: async ({ user_id, block }: { user_id: string; block?: true }) => {
      const room = roomOf(id);
      room.members.delete(user_id);
      if (block) room.blocked.add(user_id);
    },
    blockUser: async ({ user_id }: { user_id: string }) => {
      roomOf(id).blocked.add(user_id);
    },
    unblockUser: async ({ user_id }: { user_id: string }) => {
      roomOf(id).blocked.delete(user_id);
    },
  });
  return {
    ...(await vi.importActual<typeof import("../../../lib/stream-client")>(
      "../../../lib/stream-client",
    )),
    isStreamConfigured: () => true,
    withStreamCircuitBreaker: <T>(op: () => Promise<T>) => op(),
    getStreamVideoClient: () => ({ video: { call } }),
    getStreamChatClient: () => ({
      upsertUser: async () => ({}),
      revokeUserToken: async () => undefined,
      deleteUsers: async () => ({ task_id: "task-dbtier" }),
      queryChannels: async () => [],
      channel: () => ({ removeMembers: async () => undefined }),
    }),
  };
}

/** Opens a room for the session with `members` in it and returns the call's id. */
export async function openRoom(occurrenceId: string, members: string[]) {
  const streamCallId = `occurrence-${occurrenceId}`;
  await prisma.meeting.create({
    data: { streamCallId, appointmentOccurrenceId: occurrenceId },
  });
  openRooms.set(streamCallId, {
    members: new Set(members),
    blocked: new Set(),
  });
  return streamCallId;
}

/** An extra session of `parentAppointmentId` that began ten minutes ago, its room open with `members` in it, or not made yet. */
export async function openExtra(
  parentAppointmentId: string,
  host: SeededHost,
  members: string[],
  {
    copies = members,
    closed = false,
  }: { copies?: string[]; closed?: boolean } = {},
) {
  const startsAt = new Date(Date.now() - 10 * 60_000);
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
      participants: {
        create: copies.map((userId) => ({
          userId,
          role: "LEARNER" as const,
          status: "CONFIRMED" as const,
        })),
      },
    },
    select: { id: true, occurrences: { select: { id: true } } },
  });
  const [{ id: occurrenceId }] = extra.occurrences;
  const callId = closed
    ? `occurrence-${occurrenceId}`
    : await openRoom(occurrenceId, [host.userId, ...members]);
  return { id: extra.id, occurrenceId, callId };
}

/** Who is in the room now. */
export const inRoom = (callId: string) =>
  [...(openRooms.get(callId)?.members ?? [])].sort();
