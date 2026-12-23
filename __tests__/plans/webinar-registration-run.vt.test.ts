/**
 * @vitest-environment node
 */

// Invariant: a public webinar page registers for the run with the soonest live
// session, whatever order the database returns the runs in.

import { describe, expect, it } from "vitest";
import { registrationRun } from "@/lib/plans/webinar-run";

const NOW = new Date("2026-12-05T12:00:00Z");
const HOUR = 60 * 60 * 1000;

function run(
  id: string,
  starts: Array<{ at: number; status?: string; deleted?: boolean }>,
  extra: {
    status?: string;
    deletedAt?: Date | null;
    maxParticipants?: number;
  } = {},
) {
  return {
    id,
    status: extra.status ?? "SCHEDULED",
    deletedAt: extra.deletedAt ?? null,
    maxParticipants: extra.maxParticipants ?? null,
    appointment: {
      deletedAt: null,
      occurrences: starts.map((s, i) => ({
        id: `${id}-occ-${i}`,
        startsAt: new Date(NOW.getTime() + s.at),
        endsAt: new Date(NOW.getTime() + s.at + HOUR),
        completionStatus: s.status ?? "SCHEDULED",
        deletedAt: s.deleted ? new Date(0) : null,
      })),
    },
  };
}

const completed = run("done", [{ at: -48 * HOUR, status: "COMPLETED" }], {
  status: "COMPLETED",
  maxParticipants: 8,
});
const upcoming = run("next", [{ at: 24 * HOUR }], { maxParticipants: 30 });

describe("registrationRun", () => {
  it.each([
    ["completed run first", [completed, upcoming]],
    ["upcoming run first", [upcoming, completed]],
  ])("picks the upcoming run when the %s", (_label, runs) => {
    const chosen = registrationRun(runs, NOW);

    expect(chosen?.run.id).toBe("next");
    expect(chosen?.run.maxParticipants).toBe(30);
    expect(chosen?.nextSession).toEqual(
      upcoming.appointment.occurrences[0].startsAt,
    );
  });

  it("picks the run whose next live session is soonest", () => {
    const later = run("later", [{ at: 72 * HOUR }]);
    const sooner = run("sooner", [{ at: -2 * HOUR }, { at: 6 * HOUR }]);

    expect(registrationRun([later, sooner], NOW)?.run.id).toBe("sooner");
  });

  it("keeps a run whose session is happening now", () => {
    const live = run("live", [{ at: -0.5 * HOUR }]);

    expect(registrationRun([upcoming, live], NOW)?.run.id).toBe("live");
  });

  it("skips cancelled, draft and deleted runs, and dead sessions", () => {
    const cancelled = run("cancelled", [{ at: 1 * HOUR }], {
      status: "CANCELLED",
    });
    const draft = run("draft", [{ at: 2 * HOUR }], { status: "DRAFT" });
    const deleted = run("deleted", [{ at: 3 * HOUR }], { deletedAt: NOW });
    const deadSessions = run("dead", [
      { at: 4 * HOUR, status: "CANCELLED" },
      { at: 5 * HOUR, deleted: true },
    ]);

    expect(
      registrationRun([cancelled, draft, deleted, deadSessions, upcoming], NOW)
        ?.run.id,
    ).toBe("next");
  });

  it("falls back to the run that ran last when nothing is upcoming", () => {
    const older = run("older", [{ at: -96 * HOUR, status: "COMPLETED" }]);

    const chosen = registrationRun([older, completed], NOW);

    expect(chosen?.run.id).toBe("done");
    expect(chosen?.nextSession).toEqual(
      completed.appointment.occurrences[0].startsAt,
    );
  });

  it("falls back to the first listed run, undated, when no run has a live session", () => {
    const cancelled = run("cancelled", [{ at: 1 * HOUR }], {
      status: "CANCELLED",
    });

    expect(registrationRun([cancelled, run("empty", [])], NOW)).toEqual({
      run: expect.objectContaining({ id: "empty" }),
    });
  });

  it("answers null when there is no listed run", () => {
    expect(registrationRun([], NOW)).toBeNull();
    expect(registrationRun(undefined, NOW)).toBeNull();
  });
});
