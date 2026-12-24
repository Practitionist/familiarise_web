/**
 * @vitest-environment node
 */

/**
 * A release back to the plan re-checks the session's start on the database
 * clock as its write lands, not on the time read earlier in the transaction:
 * a session that has started by then is not released, and that one reading is
 * returned for the caller's other timed rules.
 */
import { expect, it, vi } from "vitest";
const transition = vi.hoisted(() => vi.fn(async () => 1));
vi.mock("@/lib/booking/transitions", () => ({
  transitionOccurrenceCompletion: (...a: unknown[]) => transition(...(a as [])),
}));
vi.mock("@/lib/booking/backup-interest", () => ({
  stageNoticesForFreedWindows: vi.fn(async function () {
    return {
      bells: [],
      emails: [],
    };
  }),
}));

import { releaseToPlan } from "@/lib/booking/session-return";

const NOW = new Date("2026-12-12T10:00:00.000Z");
const occ = {
  id: "occ-1",
  appointmentId: "appt-1",
  expertProfileId: "cp-1",
  appointment: { organizationId: null },
} as never;

const LANDED = new Date("2026-12-12T10:00:00.250Z");

it.each([
  { clear: true, result: { kind: "released", at: LANDED } },
  { clear: false, result: { kind: "late" } },
])(
  "a write the clock still clears is $result.kind, with the reading that decided it",
  async ({ clear, result }) => {
    const queryRaw = vi.fn(async () => [{ clear, at: LANDED }]);
    const tx = { $queryRaw: queryRaw } as never;

    await expect(
      releaseToPlan(tx, occ, {
        now: NOW,
        leadMs: 0,
        strictlyAfter: true,
        reason: "DROPPED_BY_EXPERT",
        actorUserId: "u-1",
      }),
    ).resolves.toEqual(result);
    const [sql] = queryRaw.mock.calls[0] as unknown as [{ sql: string }];
    // One reading: the lead check and the returned instant are the same clock_timestamp().
    expect(sql.sql.match(/clock_timestamp\(\)/g)).toHaveLength(1);
  },
);
