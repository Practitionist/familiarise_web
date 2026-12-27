/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { MeetingEndReason } from "@prisma/client";

import {
  END_REASON_POLICY,
  endAllowsHostReopen,
  endBlocksRejoin,
  endReasonPolicy,
  mapStreamCallEndedReason,
  meetingEndReasonSchema,
} from "../../lib/meetings/end-reasons";

describe("Meeting end-reason vocabulary", () => {
  it("maps a call.ended webhook onto the vocabulary and never persists Stream's raw reason", () => {
    const map = (
      args: Partial<Parameters<typeof mapStreamCallEndedReason>[0]>,
    ) =>
      mapStreamCallEndedReason({
        endedBeforeStart: false,
        endedByUserId: null,
        ...args,
      });

    expect(map({ endedBeforeStart: true, endedByUserId: "host" })).toBe(
      "ENDED_EARLY",
    );
    expect(map({ endedByUserId: "host", streamReason: "anything" })).toBe(
      "CALL_ENDED",
    );
    expect(map({})).toBe("CALL_ENDED");
    expect(map({ streamReason: "end_call" })).toBe("CALL_ENDED");
    expect(map({ streamReason: "session_inactivity_timeout" })).toBe(
      "STREAM_ENDED",
    );
    expect(
      meetingEndReasonSchema.safeParse("session_inactivity_timeout").success,
    ).toBe(false);
    // The stored label is not the value: a raw read maps it with endReasonFromStored.
    expect(meetingEndReasonSchema.safeParse("call_ended").success).toBe(false);
  });

  it("keeps the deliberate, rejoin and money columns consistent", () => {
    const rows = Object.values(MeetingEndReason).map(
      (r) => END_REASON_POLICY[r],
    );
    // A deliberate close never lets a participant straight back in.
    expect(rows.filter((r) => r.deliberate && r.rejoinable)).toEqual([]);
    // A rejoinable end needs no host reopen, so the room is never stuck.
    expect(rows.filter((r) => r.rejoinable && r.hostReopenable)).toEqual([]);
    expect(END_REASON_POLICY.CALL_ENDED.money).toBe("host_end");
    expect(END_REASON_POLICY.MAINTENANCE.money).toBe("outage");
    expect(
      Object.values(MeetingEndReason)
        .filter((r) => END_REASON_POLICY[r].money !== "none")
        .sort(),
    ).toEqual(["CALL_ENDED", "MAINTENANCE"]);

    const ended = new Date();
    expect(
      endBlocksRejoin({ endedAt: ended, endedReason: "STREAM_ENDED" }),
    ).toBe(true);
    expect(
      endAllowsHostReopen({ endedAt: ended, endedReason: "STREAM_ENDED" }),
    ).toBe(true);
    expect(
      endBlocksRejoin({ endedAt: ended, endedReason: "SESSION_TIMEOUT" }),
    ).toBe(false);
    expect(
      endAllowsHostReopen({ endedAt: ended, endedReason: "ORG_DEACTIVATED" }),
    ).toBe(false);
    expect(endReasonPolicy(null).deliberate).toBe(true);
  });
});
