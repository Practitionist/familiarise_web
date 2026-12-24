/**
 * @vitest-environment node
 */

/**
 * A class series move, a make-up and a webinar move each refuse a time outside
 * a co-host's published hours, read in the transaction; nothing is written.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  at,
  buildWorld,
  hosted,
  OPEN,
  VIEWER,
  WEEK,
} from "../fixtures/class-move-world.vt";
import { retimeClassSeries } from "@/lib/booking/class-retime";
import { scheduleClassMakeUp } from "@/lib/booking/class-sessions";
import { retimeWebinar } from "@/lib/booking/event-retime";
import {
  COHOST,
  eventAppointment,
  HOST,
} from "../fixtures/draft-hold-world.vt";
import { freezeDateAt } from "../fixtures/frozen-date.vt";
import type { Row } from "../fixtures/mem-db.vt";

const moveSeries = (starts: Date[]) =>
  retimeClassSeries({
    hosted,
    starts,
    actorUserId: HOST.userId,
    viewer: VIEWER,
  });
const doors = {
  "class series move": (start: Date) => moveSeries([start]),
  "make-up": (start: Date) =>
    scheduleClassMakeUp(hosted, "missed", start, { viewer: VIEWER }),
  "webinar move": (start: Date) =>
    retimeWebinar({
      appointmentId: "webinar",
      startsAt: start,
      actorUserId: HOST.userId,
      viewer: VIEWER,
    }),
};
const cases = Object.entries(doors).flatMap(([name, move]) =>
  (["weekly", "custom"] as const).map((hours) => ({ name, move, hours })),
);
const refusedAt = (when: string) => ({
  code: "COHOST_OUTSIDE_HOURS",
  httpStatus: 409,
  message: `Arjun Mehta's published hours don't cover ${when}. Pick another time.`,
});

beforeEach(() => {
  vi.clearAllMocks();
  freezeDateAt("2026-12-21T08:00:00.000Z");
});
afterEach(() => vi.useRealTimers());

describe.each(cases)("$name, co-host on $hours hours", ({ move, hours }) => {
  it("takes a session that ends exactly when the co-host's window does", async () => {
    const world = buildWorld(hours);
    await expect(move(at(1))).resolves.toBeDefined();
    expect(
      world.occurrences.rows.some(
        (row) => (row.startsAt as Date).getTime() === at(1).getTime(),
      ),
    ).toBe(true);
  });

  it.each([
    ["starts when the window ends", 2, "Wed 23 Dec, 12:00 PM"],
    ["runs past the window's end", 1.5, "Wed 23 Dec, 11:30 AM"],
  ])("refuses one that %s, and changes nothing", async (_what, h, when) => {
    const world = buildWorld(hours);
    await expect(move(at(h))).rejects.toMatchObject(refusedAt(when));
    world.expectNothingWritten();
  });

  it("refuses a time the co-host closed after the picker loaded", async () => {
    const world = buildWorld(hours);
    world.beforeWrite.mockImplementation(() => {
      world.coverage.availabilityWindowWeekly.rows.length = 0;
      world.coverage.availabilityWindowCustom.rows.length = 0;
    });
    await expect(move(at(0))).rejects.toMatchObject(
      refusedAt("Wed 23 Dec, 10:00 AM"),
    );
    world.expectNothingWritten();
  });
});

describe.each(Object.entries(doors))("%s", (_name, move) => {
  it("answers a busy co-host as a clash, not as closed hours", async () => {
    const world = buildWorld("weekly");
    world.occurrences.rows.push(
      ...(eventAppointment({
        id: "own-class",
        status: "SCHEDULED",
        host: COHOST,
        sessions: [{ startsAt: at(0), endsAt: at(1) }],
      }).occurrences as Row[]),
    );
    await expect(move(at(0))).rejects.toMatchObject({
      code: "SCHEDULE_CONFLICT",
      message: "Co-host(s) unavailable at the selected time: Arjun Mehta",
    });
  });
});

it("refuses a series move onto the draft the co-host owns and the host co-hosts", async () => {
  const world = buildWorld("weekly");
  world.occurrences.rows.push(
    ...(eventAppointment({
      id: "swapped-draft",
      status: "DRAFT",
      host: COHOST,
      cohostProfileIds: [HOST.profileId],
      sessions: [{ startsAt: at(0), endsAt: at(1) }],
    }).occurrences as Row[]),
  );
  await expect(moveSeries([at(0)])).rejects.toMatchObject({
    code: "SCHEDULE_CONFLICT",
  });
  // Starting as the draft's session ends is no overlap.
  await expect(moveSeries([at(1)])).resolves.toMatchObject({ moved: 1 });
});

it("names the one date of a series the co-host has not published", async () => {
  const world = buildWorld("custom", 4);
  world.coverage.availabilityWindowCustom.rows.pop();
  await expect(
    moveSeries([0, 1, 2, 3].map((i) => new Date(OPEN.getTime() + i * WEEK))),
  ).rejects.toMatchObject(refusedAt("Wed 13 Jan, 10:00 AM"));
  world.expectNothingWritten();
});

it.each(["weekly", "custom"] as const)(
  "reads a co-host's %s hours once, however many sessions move",
  async (hours) => {
    const readsFor = async (sessions: number) => {
      const world = buildWorld(hours, sessions);
      await moveSeries(
        Array.from(
          { length: sessions },
          (_, i) => new Date(OPEN.getTime() + i * WEEK),
        ),
      );
      return [
        world.coverage.expertProfile.findUnique,
        world.coverage.availabilityWindowWeekly.findMany,
        world.coverage.availabilityWindowCustom.findMany,
        world.tx.collaborator.findMany,
      ].map((read) => read.mock.calls.length);
    };
    const one = await readsFor(1);
    expect(one[0]).toBe(1);
    expect(await readsFor(32)).toEqual(one);
  },
);
