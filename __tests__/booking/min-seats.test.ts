/**
 * @vitest-environment node
 */

/** A webinar or class below its host's minimum: who is asked, when it is cancelled, and what never cancels it. */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockBell = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => null));
vi.mock("../../lib/novu/stage-bell", () => ({ stageBell: mockBell }));
const mockEmail = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => []));
vi.mock("../../lib/email/senders/booking", () => ({
  stageMinSeatsEmail: mockEmail,
}));

import {
  assertStillTooFewSeats,
  confirmMinSeats,
  settleMinSeats,
} from "@/lib/booking/min-seats";
import { minSeatsStep } from "@/lib/booking/min-seats-rules";
import type { PrismaLike, Tx } from "@/lib/prisma";

const HOUR = 3_600_000;
const NOW = new Date("2026-12-28T04:30:00Z");
const inHours = (h: number) => new Date(NOW.getTime() + h * HOUR);

describe("the step one event is due", () => {
  const step = (hours: number, paidSeats: number, asked = false) =>
    minSeatsStep({
      minSeats: 6,
      paidSeats,
      firstStart: inHours(hours),
      askedFor: asked ? inHours(hours) : null,
      now: NOW,
    });

  it.each([
    [97, 0, false, "WAIT"],
    [97, 6, false, "WAIT"],
    [96, 6, false, "CONFIRM"],
    [96, 5, false, "ASK"],
    [84, 5, false, "ASK"],
    // Too late to give the host half a day: it runs.
    [83.9, 0, false, "CONFIRM"],
    [80, 5, true, "WAIT"],
    [72.1, 5, true, "WAIT"],
    [72, 5, true, "CANCEL"],
    [72, 6, true, "CONFIRM"],
    [10, 0, true, "CANCEL"],
  ] as const)(
    "%s hours ahead with %s paid, asked %s: %s",
    (hours, paid, asked, expected) => {
      expect(step(hours, paid, asked)).toBe(expected);
    },
  );

  it("asks again when the event moved after the question", () => {
    expect(
      minSeatsStep({
        minSeats: 6,
        paidSeats: 5,
        firstStart: inHours(90),
        askedFor: inHours(60),
        now: NOW,
      }),
    ).toBe("ASK");
  });
});

function row(
  id: string,
  opts: { hours: number; paid: number; asked?: boolean; min?: number },
) {
  const firstStart = inHours(opts.hours);
  return {
    id: `appt-${id}`,
    webinar: {
      id,
      minSeatsAskedFor: opts.asked ? firstStart : null,
      webinarPlan: {
        title: `Webinar ${id}`,
        minSeats: opts.min ?? 6,
        expertProfile: {
          id: "ep-1",
          user: { id: "host", timezone: "Asia/Kolkata" },
        },
      },
    },
    class: null,
    occurrences: [{ startsAt: firstStart }],
    participants: Array.from({ length: opts.paid }, (_, i) => ({
      userId: `u${i}`,
    })),
  };
}

const updateMany = vi.fn(async (_args: unknown) => ({ count: 1 }));
const world = (rows: ReturnType<typeof row>[]) =>
  ({
    appointment: {
      findMany: vi.fn(async () => rows),
      findUnique: vi.fn(async () => rows[0] ?? null),
    },
    webinar: { updateMany },
    class: { updateMany },
  }) as unknown as PrismaLike;

const cancel = vi.fn(async () => true);
const run = (rows: ReturnType<typeof row>[]) => {
  const db = world(rows);
  return settleMinSeats({
    db,
    now: NOW,
    inTx: (write) => write(db as unknown as Tx),
    cancel,
    pastDeadline: () => false,
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  updateMany.mockResolvedValue({ count: 1 });
  cancel.mockResolvedValue(true);
});

describe("one pass", () => {
  it("confirms, asks and cancels each event on its own", async () => {
    const result = await run([
      row("full", { hours: 90, paid: 6 }),
      row("short", { hours: 90, paid: 1 }),
      row("silent", { hours: 71, paid: 2, asked: true }),
    ]);
    expect(result).toEqual({
      confirmed: 1,
      asked: 1,
      cancelled: 1,
      errors: [],
    });
    expect(mockBell).toHaveBeenCalledTimes(1);
    const [[, email]] = mockEmail.mock.calls as unknown as [
      [unknown, { subject: string; summary: string }],
    ];
    expect(email.subject).toBe("Decide if Webinar short should run");
    expect(email.summary).toContain("1 person joined so far");
    expect(email.summary).toContain("your minimum is 6");
    expect(cancel).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: "silent" }),
    );
  });

  it("tells nobody when another door settled the event first", async () => {
    updateMany.mockResolvedValue({ count: 0 });
    const result = await run([row("short", { hours: 90, paid: 1 })]);
    expect(result.asked).toBe(0);
    expect(mockBell).not.toHaveBeenCalled();
    expect(mockEmail).not.toHaveBeenCalled();
  });

  it("reports one event's failure and settles the rest", async () => {
    cancel.mockRejectedValueOnce(new Error("gateway"));
    const result = await run([
      row("bad", { hours: 71, paid: 2, asked: true }),
      row("full", { hours: 90, paid: 6 }),
    ]);
    expect(result.confirmed).toBe(1);
    expect(result.errors).toEqual([expect.stringContaining("bad")]);
  });

  it("writes only an event that is still scheduled and unconfirmed", async () => {
    await run([row("full", { hours: 90, paid: 6 })]);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "full", status: "SCHEDULED", minSeatsConfirmedAt: null },
      data: { minSeatsConfirmedAt: NOW },
    });
  });
});

describe("the cancel's last look", () => {
  const look = (r: ReturnType<typeof row>) =>
    assertStillTooFewSeats(world([r]) as unknown as Tx, r.id);

  it("passes while the asked event is still short", async () => {
    await expect(
      look(row("a", { hours: 71, paid: 5, asked: true })),
    ).resolves.toBeUndefined();
  });

  it.each([
    ["enough seats sold since", row("a", { hours: 71, paid: 6, asked: true })],
    ["the host was never asked", row("a", { hours: 71, paid: 5 })],
  ])("refuses when %s", async (_why, r) => {
    await expect(look(r)).rejects.toMatchObject({ code: "MIN_SEATS_SETTLED" });
  });

  it("refuses when the host confirmed it meanwhile", async () => {
    updateMany.mockResolvedValue({ count: 0 });
    await expect(
      look(row("a", { hours: 71, paid: 5, asked: true })),
    ).rejects.toMatchObject({ code: "MIN_SEATS_SETTLED" });
  });
});

it("lets the host confirm only an event they were asked about", async () => {
  await confirmMinSeats(world([]), { kind: "webinar", eventId: "a" }, NOW);
  expect(updateMany).toHaveBeenCalledWith({
    where: {
      id: "a",
      status: "SCHEDULED",
      minSeatsConfirmedAt: null,
      minSeatsAskedFor: { not: null },
    },
    data: { minSeatsConfirmedAt: NOW },
  });
});
