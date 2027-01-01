/**
 * The chat job also reads who is a member of each open webinar and class room: a learner whose seat ended, and who is
 * still a member, is owed a removal that the revocation sweep then drives. Everyone else keeps their place, on real Postgres.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import "./harness-room-routes";

import { reconcileChatChannels } from "../../../lib/stream/chat-channel/reconcile";
import { redriveAccessRevocation } from "../../../lib/stream/access-revocation";
import { oweEndedSeatsInOpenRooms } from "../../../lib/stream/open-room-seats";
import { createRunFailureReporter } from "../../../lib/observability/run-failures";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "../booking/harness";
import { seedWebinar } from "../booking/harness-seats";
import { acceptedPresenter, seat } from "./harness-chat";
import {
  inRoom,
  onMembersRead,
  openRoom,
  openRooms,
} from "./harness-open-rooms";

beforeEach(async () => {
  openRooms.clear();
  // Rooms of other suites are not at this stand-in.
  await prisma.meeting.updateMany({
    where: { endedAt: null },
    data: { endedAt: new Date() },
  });
});

const occurrenceOf = async (appointmentId: string) =>
  (
    await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId },
    })
  ).id;

/** A webinar that began half an hour ago, its room holding everyone who ever had a place in it. */
async function webinarRoom() {
  const webinar = await seedWebinar({
    capacity: 10,
    startsAt: new Date(Date.now() - HOUR_MS / 2),
  });
  const coHost = await seedHost();
  await acceptedPresenter(webinar.planId, coHost.expertProfileId);
  const seated = await seat(webinar, "CONFIRMED", { status: "SUCCEEDED" });
  const left = await seat(webinar, "CANCELLED", { status: "SUCCEEDED" });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId: coHost.userId,
      role: "LEARNER",
      status: "CANCELLED",
    },
  });
  const callId = await openRoom(await occurrenceOf(webinar.appointmentId), [
    webinar.host.userId,
    coHost.userId,
    seated,
    left,
    `support-${randomUUID()}`,
  ]);
  return { webinar, coHost, seated, left, callId };
}

/** One run of the job, then the sweep over what it owes; returns who was owed. */
async function runJobAndSweep(appointmentId: string) {
  const result = await reconcileChatChannels({ limit: 0 });
  const owed = await prisma.streamRevocationOutbox.findMany({
    where: { kind: "SEAT_ACCESS_REVOKE", planId: appointmentId },
  });
  for (const row of owed) {
    expect(
      await redriveAccessRevocation({
        ...row,
        kind: "SEAT_ACCESS_REVOKE",
        userId: row.userId ?? "",
        planId: row.planId ?? "",
      }),
    ).toBeNull();
  }
  return { result, owed: owed.map((row) => row.userId) };
}

it("takes a learner whose seat ended out of an open webinar room, and nobody else", async () => {
  const { webinar, left, callId } = await webinarRoom();
  const before = inRoom(callId);

  const { result, owed } = await runJobAndSweep(webinar.appointmentId);

  expect(owed).toEqual([left]);
  expect(result.roomMembersOwed).toBe(1);
  expect(inRoom(callId)).toEqual(before.filter((id) => id !== left));
});

it("owes nothing once nobody with an ended seat is a member", async () => {
  const { webinar, left, callId } = await webinarRoom();
  openRooms.get(callId)?.members.delete(left);

  const { result, owed } = await runJobAndSweep(webinar.appointmentId);

  expect({ owed, count: result.roomMembersOwed }).toEqual({
    owed: [],
    count: 0,
  });
});

it("leaves the room of a cancelled webinar to the cancellation", async () => {
  const { webinar } = await webinarRoom();
  await prisma.webinar.update({
    where: { id: webinar.webinarId },
    data: { status: "CANCELLED" },
  });

  expect((await runJobAndSweep(webinar.appointmentId)).owed).toEqual([]);
});

const oneRun = (at: number) =>
  oweEndedSeatsInOpenRooms({
    now: new Date(at),
    pastDeadline: () => false,
    failures: createRunFailureReporter("stream"),
    roomsPerRun: 1,
  });
const owedFor = (appointmentId: string) =>
  prisma.streamRevocationOutbox.count({
    where: { kind: "SEAT_ACCESS_REVOKE", planId: appointmentId },
  });

it("reaches every open room over its next runs, though the first rooms hold nobody to remove", async () => {
  const [clean, later] = [await webinarRoom(), await webinarRoom()];
  openRooms.get(clean.callId)?.members.delete(clean.left);

  const start = Date.now();
  const runs = [await oneRun(start), await oneRun(start + 90 * 60_000)];

  expect(runs.map((run) => run.owed).sort()).toEqual([0, 1]);
  expect(await owedFor(later.webinar.appointmentId)).toBe(1);
});

it("keeps what it found when Stream turns a later room away, and says why it stopped", async () => {
  const [first, second] = [await webinarRoom(), await webinarRoom()];
  let read = 0;
  onMembersRead.run = () => {
    read += 1;
    if (read === 2)
      throw Object.assign(new Error("Too many requests"), { status: 429 });
  };
  try {
    const { result } = await runJobAndSweep(first.webinar.appointmentId);
    expect(result).toMatchObject({
      roomMembersOwed: 1,
      stopped: "rate_limited",
    });
  } finally {
    onMembersRead.run = null;
  }
  const owed = [
    await owedFor(first.webinar.appointmentId),
    await owedFor(second.webinar.appointmentId),
  ];
  expect(owed.sort()).toEqual([0, 1]);
});

it("counts a removal it could not write as a failure, never as owed", async () => {
  await webinarRoom();
  const write = vi
    .spyOn(prisma.streamRevocationOutbox, "createMany")
    .mockRejectedValue(new Error("no database"));
  try {
    const result = await reconcileChatChannels({ limit: 0 });
    expect(result).toMatchObject({
      roomMembersOwed: 0,
      roomsFailed: 1,
      success: false,
    });
  } finally {
    write.mockRestore();
  }
});
