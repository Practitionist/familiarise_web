/**
 * What both sides of a 1:1 read between the session's end and its recording's
 * arrival, from the rows the room and Stream's events write, on real Postgres.
 */
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges.vt")>(
      "../booking/harness-edges.vt",
    )
  ).markupEmailMock(),
);

import prisma from "../../../lib/prisma";
import {
  handleRecordingFailed,
  handleRecordingReady,
} from "../../../lib/stream/recording-handlers";
import { loadRecordingView } from "../../../lib/stream/recording-slots";
import { MIN, seedConsultationRoom, type Room } from "./harness-rooms.vt";

/** A room that recorded and closed ten minutes ago; no file yet. */
async function seedJustEnded() {
  const room = await seedConsultationRoom(1);
  const endedAt = new Date(Date.now() - 10 * MIN);
  await prisma.meeting.update({
    where: { id: room.meetingId },
    data: { recordingStartedAt: room.startsAt, endedAt },
  });
  return room;
}

const bothRead = async (room: Room, now = new Date()) =>
  Promise.all(
    [room.learnerId, room.hostId].map(async (userId) => {
      const view = await loadRecordingView(room.appointmentId, userId, now);
      return view?.slots[0]?.state;
    }),
  );
const both = (state: string) => [state, state];

it("reads Being prepared until the file arrives", async () => {
  const room = await seedJustEnded();
  expect(await bothRead(room)).toEqual(both("preparing"));

  await handleRecordingReady({
    type: "call.recording_ready",
    call_cid: `default:${room.streamCallId}`,
    call_recording: {
      filename: `${room.streamCallId}.mp4`,
      url: "https://us-east.stream-io-cdn.com/rec.mp4",
      start_time: room.startsAt.toISOString(),
      end_time: room.endsAt.toISOString(),
    },
    created_at: new Date().toISOString(),
  });
  expect(await bothRead(room)).toEqual(both("recorded"));
});

it("ends by itself two hours after the room closed", async () => {
  const room = await seedJustEnded();
  expect(await bothRead(room, new Date(Date.now() + 109 * MIN))).toEqual(
    both("preparing"),
  );
  expect(await bothRead(room, new Date(Date.now() + 111 * MIN))).toEqual(
    both("not_recorded"),
  );
});

it("ends at once when Stream reports a failure", async () => {
  const room = await seedJustEnded();
  await handleRecordingFailed({
    type: "call.recording_failed",
    call_cid: `default:${room.streamCallId}`,
    egress_id: "eg-db-tier",
    recording_type: "composite",
    created_at: new Date().toISOString(),
  });
  expect(await bothRead(room)).toEqual(both("not_recorded"));
});

it("ends at once when a participant declined, or was erased, since the file is then discarded", async () => {
  const declined = await seedJustEnded();
  await prisma.recordingConsent.create({
    data: {
      meetingId: declined.meetingId,
      userId: declined.learnerId,
      decision: "DECLINED",
      decidedAt: declined.startsAt,
      noticeVersion: 1,
    },
  });
  expect(await bothRead(declined)).toEqual(both("declined"));

  const erased = await seedJustEnded();
  await prisma.user.update({
    where: { id: erased.learnerId },
    data: { erasedAt: new Date() },
  });
  expect((await bothRead(erased))[1]).toBe("not_recorded");
});
