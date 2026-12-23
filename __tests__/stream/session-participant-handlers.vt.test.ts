/**
 * @vitest-environment node
 */

/**
 * The join webhook keeps room state only: a join to the current call after a
 * non-deliberate end clears the end, and nothing about who joined is written.
 * The compare-and-set itself runs on real Postgres in
 * `__tests__/db/stream/room-state-webhooks.db.test.ts`.
 */
import { expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    meeting: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    meetingPresence: { createMany: vi.fn(), updateMany: vi.fn() },
  },
}));
vi.mock("../../lib/stream-logger", () => ({
  streamLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import prisma from "../../lib/prisma";
import { END_REASON_POLICY } from "../../lib/meetings/end-reasons";
import { handleSessionParticipantJoined } from "../../lib/stream/session-handlers";

const db = prisma as unknown as {
  meeting: { updateMany: Mock };
  meetingPresence: { createMany: Mock; updateMany: Mock };
};

it("a join clears only a non-deliberate, rejoinable end older than itself, on the current call, and writes no attendance", async () => {
  await handleSessionParticipantJoined({
    call_cid: "default:occurrence-1",
    type: "call.session_participant_joined",
    created_at: "2026-11-23T04:30:00.000Z",
    session_id: "B",
  });

  const at = new Date("2026-11-23T04:30:00.000Z");
  const newerJoin = {
    OR: [{ lastJoinedAt: null }, { lastJoinedAt: { lt: at } }],
  };
  // The session it names is recorded only after the last join and any recorded end.
  expect(db.meeting.updateMany.mock.calls[0][0]).toEqual({
    where: {
      streamCallId: "occurrence-1",
      AND: [newerJoin, { OR: [{ endedAt: null }, { endedAt: { lt: at } }] }],
    },
    data: { lastJoinedAt: at, lastStreamSessionId: "B" },
  });
  // The watermark moves before the reopen.
  expect(db.meeting.updateMany.mock.calls[1][0]).toEqual({
    where: { streamCallId: "occurrence-1", ...newerJoin },
    data: { lastJoinedAt: at },
  });
  const [{ where, data }] = db.meeting.updateMany.mock.calls[2];
  expect(where.streamCallId).toBe("occurrence-1");
  expect(where.endedAt).toEqual({ lt: new Date("2026-11-23T04:30:00.000Z") });
  expect(
    where.endedReason.in.every(
      (r: keyof typeof END_REASON_POLICY) =>
        !END_REASON_POLICY[r].deliberate && END_REASON_POLICY[r].rejoinable,
    ),
  ).toBe(true);
  expect([...where.endedReason.in].sort()).toEqual([
    "ENDED_EARLY",
    "SESSION_TIMEOUT",
  ]);
  expect(data).toEqual({ endedAt: null, endedReason: null });
  expect(db.meetingPresence.createMany).not.toHaveBeenCalled();
  expect(db.meetingPresence.updateMany).not.toHaveBeenCalled();
});
