/**
 * @vitest-environment node
 */

// A Meeting the upload verify creates has no Stream call and never ends by
// webhook. These pin that the orphan reconciler, attendance settlement and the
// outcome sweep leave it, and the session's outcome and money, as they were.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MeetingEndReason } from "@prisma/client";

const rows: Room[] = vi.hoisted(() => []);
interface Room {
  id: string;
  streamCallId: string;
  extendedSeconds: number;
  lastStreamSessionId: string | null;
  lastJoinedAt: Date | null;
  endedAt: Date | null;
  endedReason: MeetingEndReason | null;
  attendanceSettledAt: Date | null;
  streamReportReadySessionIds: string[];
  occurrence: { id: string; endsAt: Date };
}
type Filter = {
  endedAt?: null | { not: null };
  attendanceSettledAt?: null;
  occurrence?: { endsAt?: { lt?: Date } };
};
/** The parts of a Meeting `where` these sweeps use, applied to the in-memory rooms. */
const admits = vi.hoisted(
  () => (where: Filter, room: Room) =>
    (where.endedAt === undefined ||
      (where.endedAt === null
        ? room.endedAt === null
        : room.endedAt !== null)) &&
    (where.attendanceSettledAt !== null || room.attendanceSettledAt === null) &&
    (!where.occurrence?.endsAt?.lt ||
      room.occurrence.endsAt < where.occurrence.endsAt.lt),
);

const meetingUpdateMany = vi.hoisted(() => vi.fn());
const transaction = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    meeting: {
      findMany: async ({ where }: { where: Filter }) =>
        rows.filter((r) => admits(where, r)),
      findFirst: async ({ where }: { where: Filter }) =>
        rows.find((r) => admits(where, r)) ?? null,
      updateMany: (...a: unknown[]) => meetingUpdateMany(...a),
    },
    meetingPresence: { findMany: async () => [] },
    $transaction: (...a: unknown[]) => transaction(...a),
  },
}));
vi.mock("@/lib/cron/with-cron-lock", () => ({
  withCronLock: async (_n: string, _o: unknown, run: () => Promise<unknown>) =>
    run(),
  readJobCheckpoint: async () => null,
}));
vi.mock("@/lib/observability/run-failures", () => ({
  createRunFailureReporter: () => ({ add: vi.fn(), flush: vi.fn() }),
}));
const callGet = vi.hoisted(() => vi.fn());
vi.mock("@/lib/stream-client", () => ({
  isStreamConfigured: () => true,
  isExpectedStreamError: () => true,
  withStreamCircuitBreaker: (fn: () => unknown) => fn(),
  getStreamVideoClient: () => ({
    video: { call: () => ({ get: () => callGet() }) },
  }),
}));
const readSettledAttendance = vi.hoisted(() => vi.fn());
vi.mock("@/lib/stream/call-presence", () => ({
  readSettledAttendance: (...a: unknown[]) => readSettledAttendance(...a),
}));

import { classifySessionOutcome } from "@/lib/booking/session-outcome";
import {
  isNegativeMoneyOutcome,
  NEGATIVE_MONEY_OUTCOMES,
} from "@/lib/booking/misses";
import { reconcileOrphanedSessions } from "@/lib/meetings/reconcile-orphaned-sessions";
import { settleOccurrenceAttendance } from "@/lib/meetings/settle-attendance";
import { uploadGateRefusal } from "@/lib/stream/recording-upload";

const now = new Date();
const endsAt = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
const startsAt = new Date(endsAt.getTime() - 60 * 60 * 1000);
/** The room as the verify transaction creates it. */
const uploadRoom = (): Room => ({
  id: "m-upload",
  streamCallId: "occurrence-occ-1",
  extendedSeconds: 0,
  lastStreamSessionId: null,
  lastJoinedAt: null,
  endedAt: endsAt,
  endedReason: "STREAM_NOT_FOUND",
  attendanceSettledAt: now,
  streamReportReadySessionIds: [],
  occurrence: { id: "occ-1", endsAt },
});

beforeEach(() => {
  vi.clearAllMocks();
  rows.length = 0;
});

describe("reconcileOrphanedSessions", () => {
  it("never selects the upload's room, so asks Stream nothing and writes nothing", async () => {
    rows.push(uploadRoom());
    const result = await reconcileOrphanedSessions();
    expect(result.processed).toBe(0);
    expect(callGet).not.toHaveBeenCalled();
    expect(meetingUpdateMany).not.toHaveBeenCalled();
  });

  it("would have selected the same room left open, which is why it is born ended", async () => {
    rows.push({ ...uploadRoom(), endedAt: null, endedReason: null });
    callGet.mockRejectedValue(new Error("missing"));
    meetingUpdateMany.mockResolvedValue({ count: 1 });
    const result = await reconcileOrphanedSessions();
    expect(result.processed).toBe(1);
  });
});

describe("attendance settlement", () => {
  it("answers the stored, empty record without reading Stream or writing", async () => {
    const { occurrence, ...meeting } = uploadRoom();
    const settled = await settleOccurrenceAttendance(
      { occurrenceId: occurrence.id, endsAt, meeting },
      { now },
    );
    expect(settled).toEqual({ kind: "settled", intervals: [] });
    expect(readSettledAttendance).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe("the outcome sweep and money", () => {
  type GateRow = Parameters<typeof uploadGateRefusal>[0];
  const plan = {
    expertProfileId: "cp-1",
    recordingEnabled: true,
    collaborators: [],
  };
  const roomless = (completionStatus: string, outcome: string | null) =>
    ({
      id: "occ-1",
      startsAt,
      endsAt,
      isTentative: false,
      deletedAt: null,
      hostCancelledAt: null,
      completionStatus,
      outcome,
      expertProfileId: null,
      meeting: null,
      multipartUploads: [],
      appointment: {
        deletedAt: null,
        webinar: { id: "w-1", webinarPlan: plan },
        participants: [],
      },
    }) as unknown as GateRow;
  const gate = (row: GateRow) =>
    uploadGateRefusal(row, {
      expertProfileId: "cp-1",
      attested: true,
      now,
      retentionDeadline: null,
      selfUploadId: null,
    });

  it("a room on an undecided session would change its verdict, so no room is created for one", () => {
    const input = {
      startsAt,
      endsAt,
      hostUserIds: ["host-1"],
      intervals: [],
      maintenanceWindows: [],
    };
    expect(classifySessionOutcome({ ...input, meeting: null }).outcome).toBe(
      "OFFLINE",
    );
    expect(
      classifySessionOutcome({
        ...input,
        meeting: { endedAt: endsAt, endedReason: "STREAM_NOT_FOUND" },
      }).outcome,
    ).toBe("NOBODY_JOINED");
    expect(gate(roomless("SCHEDULED", null))).toBe("SESSION_OUTCOME_PENDING");
  });

  it("never creates a room on a session whose verdict moves money", () => {
    for (const outcome of NEGATIVE_MONEY_OUTCOMES) {
      expect(gate(roomless("VOIDED", outcome))).not.toBeNull();
    }
  });

  it("creates one only on a decided session whose outcome the sweep no longer writes and the confirm pass never takes", () => {
    for (const outcome of ["OFFLINE", "HELD"]) {
      const status = outcome === "OFFLINE" ? "UNVERIFIED" : "COMPLETED";
      expect(gate(roomless(status, outcome))).toBeNull();
      expect(isNegativeMoneyOutcome(outcome as "OFFLINE" | "HELD")).toBe(false);
    }
    for (const outcome of ["INCONCLUSIVE", "PLATFORM_OUTAGE"]) {
      expect(gate(roomless("UNVERIFIED", outcome))).toBe(
        "SESSION_OUTCOME_PENDING",
      );
    }
  });
});
