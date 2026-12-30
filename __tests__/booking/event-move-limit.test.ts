/**
 * @vitest-environment node
 */

/**
 * A sold webinar or class series moves to new times twice; the third time its
 * host is told to cancel instead. Moves nobody had bought through, moves from
 * before the limit and moves of one session don't count.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildWorld,
  hosted,
  OPEN,
  paidSeat,
  VIEWER,
  WEEK,
} from "../fixtures/class-move-world";
import { retimeClassSeries } from "@/lib/booking/class-retime";
import { eventMovesLeft } from "@/lib/booking/event-move-limit";
import { retimeWebinar } from "@/lib/booking/event-retime";
import { extendRetimeLeave } from "@/lib/booking/retime-leave";
import { sessionMoveReason } from "@/lib/booking/session-move-record";
import { notifyAppointmentRescheduled } from "@/lib/novu/service";
import prisma from "@/lib/prisma";
import { HOST } from "../fixtures/draft-hold-world";
import { freezeDateAt } from "../fixtures/frozen-date";

const half = (n: number) => new Date(OPEN.getTime() + n * 30 * 60_000);
const KINDS = ["webinar", "class"] as const;
type Kind = (typeof KINDS)[number];

const world = (kind: Kind, status = "CONFIRMED") =>
  buildWorld("weekly", 1, [
    paidSeat("learner", { seat: { appointmentId: kind, status } }),
  ]);
/** The n-th move of the one session, each an hour after the last was made and to its own half hour. */
const moveTo = (kind: Kind, n: number) => {
  freezeDateAt(`2026-12-21T0${n}:00:00.000Z`);
  return kind === "webinar"
    ? retimeWebinar({
        appointmentId: "webinar",
        startsAt: half(n - 1),
        actorUserId: HOST.userId,
        viewer: VIEWER,
      })
    : retimeClassSeries({
        hosted,
        starts: [half(n - 1)],
        actorUserId: HOST.userId,
        viewer: VIEWER,
      });
};

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.useRealTimers());

describe.each(KINDS)("a sold %s", (kind) => {
  it("moves twice, and the third time is told to cancel, with nothing written or sent", async () => {
    const w = world(kind);
    await moveTo(kind, 1);
    await expect(eventMovesLeft(prisma, kind)).resolves.toBe(1);
    await moveTo(kind, 2);
    await expect(eventMovesLeft(prisma, kind)).resolves.toBe(0);
    vi.clearAllMocks();
    const rows = w.tx.bookingStatusHistory.rows.length;
    await expect(moveTo(kind, 3)).rejects.toMatchObject({
      code: "MOVE_LIMIT_REACHED",
      message: expect.stringMatching(/moved twice.*cancel/i),
    });
    expect(w.tx.bookingStatusHistory.rows).toHaveLength(rows);
    expect(extendRetimeLeave).not.toHaveBeenCalled();
    expect(notifyAppointmentRescheduled).not.toHaveBeenCalled();
  });

  it("doesn't spend a move on the time it already has", async () => {
    const w = world(kind);
    await moveTo(kind, 1);
    freezeDateAt("2026-12-21T05:00:00.000Z");
    const again =
      kind === "webinar"
        ? retimeWebinar({
            appointmentId: "webinar",
            startsAt: half(0),
            actorUserId: HOST.userId,
          })
        : retimeClassSeries({
            hosted,
            starts: [half(0)],
            actorUserId: HOST.userId,
          });
    await expect(again).rejects.toMatchObject({
      code: "RETIME_NOT_ALLOWED",
      message: expect.stringContaining("already at"),
    });
    expect(w.tx.bookingStatusHistory.rows).toHaveLength(1);
  });

  it.each([["HELD"], ["CANCELLED"]])(
    "isn't sold by a %s seat: such moves are free and don't count later",
    async (status) => {
      const w = world(kind, status);
      await moveTo(kind, 1);
      await moveTo(kind, 2);
      await moveTo(kind, 3);
      const seat = w.tx.appointmentParticipant.rows[0];
      seat.status = "CONFIRMED";
      await expect(eventMovesLeft(prisma, kind)).resolves.toBe(2);
    },
  );

  it("doesn't count moves made before the limit, or of one session", async () => {
    const w = world(kind);
    for (const reason of [
      "Moved to a new time",
      "Moved to a new time",
      sessionMoveReason(OPEN),
    ]) {
      w.tx.bookingStatusHistory.rows.push({
        entity: "OCCURRENCE",
        appointmentId: kind,
        reason,
        createdAt: new Date(OPEN.getTime() - WEEK),
      });
    }
    await expect(eventMovesLeft(prisma, kind)).resolves.toBe(2);
    await expect(moveTo(kind, 1)).resolves.toBeDefined();
  });
});

it("counts a move of several sessions once", async () => {
  const w = buildWorld("weekly", 3);
  freezeDateAt("2026-12-21T01:00:00.000Z");
  const starts = [0, 1, 2].map((i) => new Date(OPEN.getTime() + i * WEEK));
  await retimeClassSeries({ hosted, starts, actorUserId: HOST.userId });
  expect(w.tx.bookingStatusHistory.rows).toHaveLength(3);
  await expect(eventMovesLeft(prisma, "class")).resolves.toBe(1);
});

it("answers a retry of the same operation without undoing a later move of one session, and moves for a new operation", async () => {
  const w = buildWorld("weekly", 2, [paidSeat("learner")]);
  const run = (operationId: string, starts = [half(0), half(1 + 7 * 48)]) => {
    freezeDateAt("2026-12-21T02:00:00.000Z");
    return retimeClassSeries({
      hosted,
      starts,
      actorUserId: HOST.userId,
      viewer: VIEWER,
      operationId,
    });
  };
  const first = await run("op-1");
  // The first run died before its answer was kept; then the host moved session 1 on its own.
  const alone = w.occurrences.rows.find((r) => r.id === "class-session-1")!;
  alone.startsAt = half(2);
  alone.endsAt = half(4);
  vi.clearAllMocks();
  const rows = w.tx.bookingStatusHistory.rows.length;

  await expect(run("op-1")).resolves.toMatchObject({ moved: first.moved });
  expect(alone.startsAt).toEqual(half(2));
  expect(w.tx.bookingStatusHistory.rows).toHaveLength(rows);
  expect(notifyAppointmentRescheduled).not.toHaveBeenCalled();
  expect(extendRetimeLeave).not.toHaveBeenCalled();
  await expect(eventMovesLeft(prisma, "class")).resolves.toBe(1);

  freezeDateAt("2026-12-21T03:00:00.000Z");
  await expect(run("op-2")).resolves.toMatchObject({ moved: 2 });
  expect(alone.startsAt).toEqual(half(0));
});
